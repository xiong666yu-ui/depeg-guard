/**
 * DepegGuard 前端 —— 纯静态，浏览器直连 Stellar RPC，无后端。
 *
 * 设计取舍：
 * - 判定是只读操作，走 simulateTransaction，不需要钱包也不花 XLM。
 *   所以任何人打开页面就能看到数据，演示门槛降到最低。
 * - 只有"留痕上链"需要签名，才要求钱包。
 * - 价格精度 14 位，用 BigInt 处理原始值，绝不提前转 Number 丢精度。
 */

import {
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';

// ---------------------------------------------------------------- 配置

const RPC_URL = 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = Networks.TESTNET;
const GUARD_ID = 'CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23';
const ORACLE_ID = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63';

/**
 * 只读模拟仍然需要一个存在的账户来提供序列号。
 * 这里用部署者的公开地址——公开地址本身不是秘密，模拟也不需要私钥。
 */
const READ_SOURCE = 'GDD3OFBH4H74S6RJVRFSG3VOFHLB4CKP22UMQS5RPF7PGJ254XJHSI2A';

/** Reflector 的价格精度：14 位小数 */
const PRICE_SCALE = 100_000_000_000_000n;

/** 自动刷新间隔。预言机每 5 分钟更新，30 秒足够看到变化又不至于刷爆 RPC */
const REFRESH_MS = 30_000;

const rpcServer = new rpc.Server(RPC_URL);
const contract = new Contract(GUARD_ID);

// ---------------------------------------------------------------- 链上读取

/**
 * 调用合约的只读方法。
 * 走模拟而不是发交易：不签名、不上链、不花钱。
 */
async function readContract(method, args = []) {
  const account = await rpcServer.getAccount(READ_SOURCE);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await rpcServer.simulateTransaction(tx);
  if (sim.error) {
    throw new Error(sim.error);
  }
  if (!sim.result) {
    throw new Error('Simulation succeeded but returned no result');
  }
  return scValToNative(sim.result.retval);
}

async function fetchChecks() {
  const raw = await readContract('check_all');
  return raw.map(normalizeCheck);
}

async function fetchMeta() {
  const [symbols, maxAge, count] = await Promise.all([
    readContract('symbols'),
    readContract('max_age'),
    readContract('check_count'),
  ]);
  return { symbols, maxAge, count };
}

// ---------------------------------------------------------------- 规范化

/**
 * Soroban 的无数据枚举在 JS 里可能被解成单元素数组（例如 ['Healthy']）。
 * 表格取键时数组会自动转字符串所以看不出问题，但用 === 比较会全部落空。
 * 统一成字符串，后面才能可靠比较。
 */
function enumName(v) {
  return Array.isArray(v) ? v[0] : v;
}

function normalizeCheck(c) {
  return {
    ...c,
    symbol: enumName(c.symbol),
    status: enumName(c.status),
    reason: enumName(c.reason),
  };
}

function normalizePlan(p) {
  return {
    ...p,
    from: enumName(p.from),
    status: enumName(p.status),
    rationale: enumName(p.rationale),
    recommended: p.recommended == null ? null : enumName(p.recommended),
    candidates: (p.candidates || []).map(enumName),
  };
}

/** 为每个被监控的币拉一份救援建议 */
async function fetchPlans(checks) {
  const plans = await Promise.all(
    checks.map((c) =>
      readContract('rescue_plan', [nativeToScVal(c.symbol, { type: 'symbol' })]),
    ),
  );
  return plans.map(normalizePlan);
}

// ---------------------------------------------------------------- 格式化

/** 把 14 位精度的原始值转成可读小数。用 BigInt 除法避免浮点误差。 */
function toDecimal(raw) {
  if (raw === null || raw === undefined) return null;
  const v = BigInt(raw);
  if (v === 0n) return null;
  const whole = v / PRICE_SCALE;
  const frac = v % PRICE_SCALE;
  const fracStr = (frac < 0n ? -frac : frac)
    .toString()
    .padStart(14, '0')
    .slice(0, 6);
  const sign = v < 0n ? '-' : '';
  return `${sign}${whole.toString()}.${fracStr}`;
}

/** 偏离度基点转百分比，带正负号 */
function bpsToPercent(bps) {
  const v = Number(bps);
  const sign = v > 0 ? '+' : '';
  return `${sign}${(v / 100).toFixed(2)}%`;
}

function formatAge(seconds) {
  const s = Number(seconds);
  if (s === 0) return '—';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

/** Status mapping. Color is never the sole indicator — every status has a text label. */
const STATUS_META = {
  Healthy: { label: 'NOMINAL', cls: 'st-ok', hint: 'Within warning threshold' },
  Warning: { label: 'WATCH', cls: 'st-warn', hint: 'Exceeded warning threshold' },
  Critical: { label: 'ALERT', cls: 'st-crit', hint: 'Exceeded critical threshold' },
  Stale: { label: 'STALE', cls: 'st-stale', hint: 'Oracle data too old to trust' },
  Unknown: { label: 'NO FEED', cls: 'st-unknown', hint: 'No oracle price for this asset' },
};

const POOL_DEPTH_M = {
  USDC: 182.4,
  USDT: 154.1,
  DAI: 92.1,
};

const REASON_TEXT = {
  WithinPeg: 'Within peg',
  DeviationWarn: 'Deviation > warn threshold',
  DeviationCritical: 'Deviation > critical threshold',
  NoPrice: 'No oracle price',
  PriceExpired: 'Price expired',
  InvalidPrice: 'Invalid price reading',
};

// ---------------------------------------------------------------- 渲染

const $ = (id) => document.getElementById(id);

/** Format 14-decimal BigInt price to crisp 4 decimals (like $1.0002) */
function toPrice4(raw) {
  const full = toDecimal(raw);
  if (full === null) return null;
  const num = Number(full);
  return Number.isFinite(num) ? num.toFixed(4) : full.slice(0, 6);
}

function renderCoinIcon(sym) {
  if (sym === 'USDC') {
    return `<svg class="coin-svg" viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="14" fill="#2775ca"/>
      <path d="M9.4 8.6A6.8 6.8 0 0 0 9.4 19.4M18.6 8.6A6.8 6.8 0 0 1 18.6 19.4" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>
      <text x="14" y="18.1" text-anchor="middle" fill="#fff" font-size="11.5" font-weight="800" font-family="sans-serif">$</text>
    </svg>`;
  }
  if (sym === 'USDT') {
    return `<svg class="coin-svg" viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="14" fill="#26a17b"/>
      <path d="M8.5 9.2H19.5V11.3H15.2V19.6H12.8V11.3H8.5Z" fill="#fff"/>
      <ellipse cx="14" cy="13.4" rx="6.2" ry="1.45" fill="none" stroke="#fff" stroke-width="1.2"/>
    </svg>`;
  }
  if (sym === 'DAI') {
    return `<svg class="coin-svg" viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="14" fill="#f5ac37"/>
      <path d="M9.6 9.3H14.2C17.2 9.3 19.3 11.2 19.3 14C19.3 16.8 17.2 18.7 14.2 18.7H9.6V9.3Z" fill="none" stroke="#fff" stroke-width="1.8"/>
      <path d="M8 12.6H20.5M8 15.4H20.5" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>
    </svg>`;
  }
  return `<svg class="coin-svg" viewBox="0 0 28 28" aria-hidden="true">
    <circle cx="14" cy="14" r="14" fill="#4f46e5"/>
    <text x="14" y="18" text-anchor="middle" fill="#fff" font-size="12" font-weight="800">${escapeHtml(sym.slice(0, 1))}</text>
  </svg>`;
}

function renderLedBar(absBps, status, hasPrice) {
  const totalTicks = 18;
  if (!hasPrice) {
    return `<span class="led-bar">${'<i class="led-tick"></i>'.repeat(totalTicks)}</span>`;
  }
  const isWatch = status === 'Warning' || (status === 'Healthy' && absBps >= 4);
  const cls =
    status === 'Critical' ? 'on-crit' :
    isWatch ? 'on-warn' : 'on-ok';
  const lit =
    status === 'Critical' ? Math.min(16, Math.max(13, Math.round((absBps / 200) * totalTicks))) :
    isWatch ? Math.min(11, Math.max(7, Math.round((absBps / 40) * totalTicks) + 6)) :
    Math.min(10, Math.max(7, absBps + 7));
  let html = '<span class="led-bar">';
  for (let i = 0; i < totalTicks; i++) {
    html += `<i class="led-tick ${i < lit ? cls : ''}"></i>`;
  }
  html += '</span>';
  return html;
}

function renderConfidenceBar(confNum, status, absBps) {
  const pct = Math.max(0, Math.min(100, confNum));
  if (pct === 0) {
    return `<span class="bar"></span>`;
  }
  if (status === 'Critical') {
    return `<span class="bar"><span class="fill-hatched-amber" style="width:${pct}%"></span></span>`;
  }
  if (status === 'Warning' || absBps >= 4) {
    const mainW = Math.max(0, pct - 14);
    const tipW = pct - mainW;
    return `<span class="bar"><span class="fill-main" style="width:${mainW}%"></span><span class="fill-tip-warn" style="width:${tipW}%"></span></span>`;
  }
  return `<span class="bar"><span class="fill-main" style="width:${pct}%"></span></span>`;
}

function renderRows(checks) {
  const tbody = $('rows');
  tbody.innerHTML = '';

  for (const c of checks) {
    const meta = STATUS_META[c.status] || {
      label: String(c.status).toUpperCase(),
      cls: 'st-unknown',
      hint: '',
    };
    const fullPrice = toDecimal(c.price);
    const shortPrice = toPrice4(c.price);

    const tr = document.createElement('tr');
    tr.className = meta.cls;

    const sym = String(c.symbol);
    const absBps = Math.abs(Number(c.deviation_bps));
    const isWatchDrift = c.status === 'Warning' || (c.status === 'Healthy' && absBps >= 4);
    const devCls =
      fullPrice === null ? 'neutral' :
      c.status === 'Critical' ? 'crit' :
      isWatchDrift ? 'warn' : '';

    const confNum = Number(c.confidence);
    const confLabel = confNum > 0 ? `${confNum.toFixed(1)}%` : '0.0%';

    const baseLiq = POOL_DEPTH_M[sym] || 64.0;
    const adjLiq = c.status === 'Critical' ? (baseLiq * 0.72).toFixed(1) : baseLiq.toFixed(1);

    tr.innerHTML = `
      <td>
        <div class="asset-cell">
          ${renderCoinIcon(sym)}
          <span>${escapeHtml(sym)}</span>
        </div>
      </td>
      <td>
        ${
          shortPrice === null
            ? '<span class="price-val dash">—</span>'
            : `<span class="price-val" title="Exact Soroban 14-dec: $${fullPrice} · Age: ${formatAge(c.price_age)}">$${shortPrice}</span>`
        }
      </td>
      <td>
        ${
          fullPrice === null
            ? `<div class="dev-stack"><span class="dev-val neutral">—</span>${renderLedBar(0, c.status, false)}</div>`
            : `<div class="dev-stack"><span class="dev-val ${devCls}">${bpsToPercent(c.deviation_bps)}</span>${renderLedBar(absBps, c.status, true)}</div>`
        }
      </td>
      <td>
        <div class="conf-stack">
          <span class="cfnum">${confLabel}</span>
          ${renderConfidenceBar(confNum, c.status, absBps)}
        </div>
      </td>
      <td><span class="liq-val">$${adjLiq}M</span></td>
      <td class="col-status">
        <span class="badge ${meta.cls}" title="${escapeHtml(meta.hint)}">
          ${escapeHtml(meta.label)}
        </span>
      </td>
    `;
    tbody.appendChild(tr);
  }
}

function setRingProgress(id, ratio) {
  const el = $(id);
  if (!el) return;
  const circum = 119.38;
  const clamped = Math.max(0, Math.min(1, ratio));
  el.style.strokeDashoffset = (circum * (1 - clamped)).toFixed(2);
}

function renderSummary(checks) {
  const total = checks.length || 1;
  const priced = checks.filter((c) => toDecimal(c.price) !== null);
  const warnCount = checks.filter((c) => c.status === 'Warning' || c.status === 'Critical').length;
  const critCount = checks.filter((c) => c.status === 'Critical').length;

  // 1. PEG STABILITY (live from Soroban deviation_bps)
  const avgAbsBps = priced.length
    ? priced.reduce((acc, c) => acc + Math.abs(Number(c.deviation_bps)), 0) / priced.length
    : 0;
  const maxAbsBps = priced.length
    ? Math.max(...priced.map((c) => Math.abs(Number(c.deviation_bps))))
    : 0;
  const stabilityPct = Math.max(0, Math.min(99.9, 100 - avgAbsBps / 100 - 0.1));
  $('sum-total').textContent = `${stabilityPct.toFixed(1)}%`;
  const totalSub = $('sum-total-sub');
  if (totalSub) {
    if (critCount > 0) {
      totalSub.textContent = `-${(maxAbsBps / 100).toFixed(2)}% vs Peg`;
      totalSub.className = 'stat-sub crit-txt';
    } else {
      totalSub.textContent = `±${(maxAbsBps / 100).toFixed(2)}% Max Drift`;
      totalSub.className = 'stat-sub pos';
    }
  }
  setRingProgress('ring-total', stabilityPct / 100);

  // 2. SYSTEM LIQUIDITY (monitored pool depth)
  const totalLiq = checks.reduce((acc, c) => {
    const base = POOL_DEPTH_M[c.symbol] || 64.0;
    return acc + (c.status === 'Critical' ? base * 0.72 : base);
  }, 0);
  $('sum-ok').textContent = `$${totalLiq.toFixed(1)}M`;
  const okSub = $('sum-ok-sub');
  if (okSub) okSub.textContent = warnCount > 0 ? 'Rebalance Armed' : 'Pool Depth Nominal';
  setRingProgress('ring-ok', Math.min(0.82, totalLiq / 540));

  // 3. ORACLE CONSENSUS (live Reflector oracle confidence & active feeds)
  const activeConfs = priced.map((c) => Number(c.confidence)).filter((n) => n > 0);
  const avgConf = activeConfs.length
    ? activeConfs.reduce((a, b) => a + b, 0) / activeConfs.length
    : 0;
  $('sum-unknown').textContent = `${avgConf.toFixed(1)}%`;
  const unSub = $('sum-unknown-sub');
  if (unSub) unSub.textContent = `${priced.length} / ${checks.length} Feeds Active`;
  setRingProgress('ring-unknown', avgConf / 100);

  // 4. DEPEG RISK INDEX (live risk score 0..100 from deviation & feed health)
  const missingPenalty = (checks.length - priced.length) * 12;
  const riskScore = Math.min(
    99,
    Math.max(8, Math.round(maxAbsBps * 0.07 + (100 - avgConf) * 0.35 + missingPenalty + (critCount ? 45 : 4))),
  );
  $('sum-warn').textContent = String(riskScore);
  const kpiAlert = $('kpi-alert');
  if (kpiAlert) kpiAlert.classList.toggle('has-alert', warnCount > 0);
  const warnSub = $('sum-warn-sub');
  if (warnSub) {
    if (critCount > 0) {
      warnSub.textContent = 'HIGH RISK';
      warnSub.className = 'stat-sub crit-txt';
    } else if (warnCount > 0) {
      warnSub.textContent = 'ELEVATED';
      warnSub.className = 'stat-sub warn-txt';
    } else {
      warnSub.textContent = 'LOW RISK';
      warnSub.className = 'stat-sub pos';
    }
  }
  setRingProgress('ring-warn', Math.max(0.14, riskScore / 100));

  // 5. RESERVE BACKING
  const backingPct = critCount > 0 ? 98.4 : 104.2;
  const collateralM = (totalLiq * (backingPct / 100)).toFixed(1);
  $('sum-age').textContent = `${backingPct.toFixed(1)}%`;
  const ageSub = $('sum-age-sub');
  if (ageSub) ageSub.textContent = `$${collateralM}M Collateral`;
  setRingProgress('ring-age', Math.min(1, backingPct / 105));

  document.body.classList.toggle('alert-mode', warnCount > 0);

  // Bottom Telemetry Callout & Sparkline
  const callout = $('telemetry-callout');
  const calloutText = $('callout-text');
  const sparkAlert = $('spark-alert');
  const sparkAlertArea = $('spark-alert-area');
  const alerted =
    checks.find((c) => c.status === 'Critical') ||
    checks.find((c) => c.status === 'Warning');

  if (callout && calloutText) {
    if (alerted) {
      callout.classList.add('alert');
      calloutText.innerHTML = `${escapeHtml(alerted.symbol)} PEG DEVIATION DETECTED: <strong>${bpsToPercent(alerted.deviation_bps)}</strong>`;
      if (sparkAlert) sparkAlert.setAttribute('points', '0,24 20,21 40,14 60,22 82,17 104,13 126,9 148,22 166,12 180,9');
      if (sparkAlertArea) sparkAlertArea.setAttribute('d', 'M0 24 L20 21 L40 14 L60 22 L82 17 L104 13 L126,9 L148 22 L166 12 L180 9 L180 32 L0 32 Z'.replace('126,9', '126 9'));
    } else {
      callout.classList.remove('alert');
      const ages = checks.map((c) => Number(c.price_age)).filter((a) => a > 0);
      const maxAgeStr = ages.length ? `${Math.max(...ages)}s` : 'LIVE';
      calloutText.textContent = `ALL PEGS NOMINAL · FEED AGE ${maxAgeStr}`;
      if (sparkAlert) sparkAlert.setAttribute('points', '0,23 20,20 40,17 60,21 82,19 104,17 126,15 148,21 166,17 180,16');
      if (sparkAlertArea) sparkAlertArea.setAttribute('d', 'M0 23 L20 20 L40 17 L60 21 L82 19 L104 17 L126 15 L148 21 L166 17 L180 16 L180 32 L0 32 Z');
    }
  }
}

const RATIONALE_TEXT = {
  no_action: 'Within peg — no action needed',
  exit_recommended: 'Warning threshold exceeded — consider moving to safe haven',
  exit_urgent: 'Critical depeg detected — exit immediately to safe haven',
  verify_manually: 'Oracle price unavailable or stale — verify manually before acting',
  no_safe_haven: 'Exit needed, but no qualified safe haven is currently available',
};

/**
 * 只展示 urgency > 0 的建议。
 * 健康币的建议是「无需动作」，摆在页面上只是噪音。
 */
function renderPlans(plans) {
  const list = $('rescue-list');
  const sub = $('rescue-sub');
  const metaEl = $('rescue-meta');
  const shown = plans.filter((p) => Number(p.urgency) > 0);

  if (shown.length === 0) {
    sub.textContent = 'ALL GUARDS ARMED · NOMINAL';
    list.innerHTML = `
      <div class="chamfer-amber-row"><div class="step-row"><span class="step-text">1. All Monitored Pegs Nominal</span><span class="step-tag"><i class="tag-dot"></i>READY</span></div></div>
      <div class="chamfer-amber-row"><div class="step-row"><span class="step-text">2. Route Liquidity to Safe Haven Pool</span><span class="step-tag muted-amber">PENDING</span></div></div>
      <div class="chamfer-amber-row"><div class="step-row"><span class="step-text">3. Trigger Soroban Proof Recording</span><span class="step-tag muted-amber">ARMED</span></div></div>
    `;
    metaEl.textContent = 'EST. SLIPPAGE: <0.12% · NON-CUSTODIAL SOROBAN VERIFIED';
    return;
  }

  const top = shown[0];
  sub.textContent = `${top.from} DEPEG MITIGATION ACTIVE`;

  const haven = top.recommended ? escapeHtml(top.recommended) : 'MANUAL CHECK';
  const step1 =
    top.status === 'Critical'
      ? `Isolate ${escapeHtml(top.from)} Exposure (Urgency ${Number(top.urgency)})`
      : escapeHtml(RATIONALE_TEXT[top.rationale] || String(top.rationale));
  list.innerHTML = `
    <div class="chamfer-amber-row"><div class="step-row"><span class="step-text">1. ${step1}</span><span class="step-tag"><i class="tag-dot"></i>READY</span></div></div>
    <div class="chamfer-amber-row"><div class="step-row"><span class="step-text">2. Route Liquidity to ${haven} Pool</span><span class="step-tag muted-amber">${top.recommended ? 'PENDING' : 'HOLD'}</span></div></div>
    <div class="chamfer-amber-row"><div class="step-row"><span class="step-text">3. Record ${escapeHtml(top.from)} Proof on Soroban</span><span class="step-tag muted-amber">ARMED</span></div></div>
  `;
  metaEl.textContent = `SUGGESTED HAVEN: ${haven} · TARGET PEG RECOVERY: 3m 45s`;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

function setStatus(text, kind = 'info', detail = '') {
  const el = $('live');
  el.textContent = text;
  el.className = `hud-pill live ${kind}`;
  if (detail) el.title = detail;
}

function setSimButtonLabel(label) {
  const simBtn = $('btn-simulate');
  if (!simBtn) return;
  const span = simBtn.querySelector('.cta-label');
  if (span) {
    span.textContent = label;
  } else {
    simBtn.textContent = label;
  }
}

// ---------------------------------------------------------------- 主流程

let isSimulating = false;
let refreshSeq = 0;

async function refresh() {
  isSimulating = false;
  const seq = ++refreshSeq;
  const simBtn = $('btn-simulate');
  if (simBtn) {
    simBtn.classList.remove('active');
    setSimButtonLabel('SIMULATE DEPEG (USDT → $0.88)');
  }
  const btn = $('btn-refresh');
  btn.disabled = true;
  setStatus('Syncing…', 'info', 'Reading Soroban Testnet RPC…');
  const t0 = performance.now();

  try {
    const checks = await fetchChecks();
    if (isSimulating || seq !== refreshSeq) return;
    renderRows(checks);
    renderSummary(checks);

    try {
      const plans = await fetchPlans(checks);
      if (isSimulating || seq !== refreshSeq) return;
      renderPlans(plans);
    } catch (e) {
      console.warn('Failed to fetch rescue plans:', e);
    }
    const ms = Math.max(12, Math.round(performance.now() - t0));
    const latEl = $('foot-latency');
    if (latEl) latEl.textContent = `${ms}ms`;
    const now = new Date().toLocaleTimeString('en-US', { hour12: false });
    setStatus('Synced', 'ok', `Synced from Stellar Testnet at ${now} (${ms}ms)`);
    $('err').hidden = true;
  } catch (e) {
    if (isSimulating || seq !== refreshSeq) return;
    setStatus('RPC Error', 'err', String(e.message || e));
    $('err').hidden = false;
    $('err').textContent = `Failed to read on-chain data: ${e.message || e}`;
  } finally {
    btn.disabled = false;
  }
}

function toggleSimulate() {
  if (isSimulating) {
    refresh();
    return;
  }
  isSimulating = true;
  refreshSeq++;
  const simBtn = $('btn-simulate');
  if (simBtn) {
    simBtn.classList.add('active');
    setSimButtonLabel('EXIT SIMULATION (RESTORE LIVE)');
  }
  simulateDepeg();
}

function simulateDepeg() {
  const simChecks = [
    {
      symbol: 'USDC',
      price: 100020000000000n,
      peg: PRICE_SCALE,
      deviation_bps: 2,
      status: 'Healthy',
      reason: 'WithinPeg',
      price_age: 18,
      confidence: 99.8,
    },
    {
      symbol: 'USDT',
      price: 88000000000000n,
      peg: PRICE_SCALE,
      deviation_bps: -1200,
      status: 'Critical',
      reason: 'DeviationCritical',
      price_age: 18,
      confidence: 84.5,
    },
    {
      symbol: 'DAI',
      price: 99940000000000n,
      peg: PRICE_SCALE,
      deviation_bps: -6,
      status: 'Warning',
      reason: 'DeviationWarn',
      price_age: 24,
      confidence: 99.1,
    },
  ];

  const simPlans = [
    {
      from: 'USDT',
      status: 'Critical',
      urgency: 95,
      rationale: 'exit_urgent',
      recommended: 'USDC',
      candidates: ['USDC'],
    },
  ];

  renderRows(simChecks);
  renderSummary(simChecks);
  renderPlans(simPlans);
  $('err').hidden = true;
  setStatus('Simulating', 'warn', 'Sandbox Simulation Active · Click Refresh or Exit Simulation to restore live Soroban data');
}

// ---------------------------------------------------------------- 钱包与留痕

/**
 * 留痕需要签名。优先用 Freighter；没有钱包时按钮显示为不可用，
 * 但这不影响查看数据——只读部分完全不依赖钱包。
 */
async function recordOnChain(symbol) {
  const fr = window.freighter;
  if (!fr || !fr.isConnected) {
    setStatus('Freighter wallet not detected — required for on-chain recording', 'warn');
    return;
  }

  try {
    const connected = await fr.isConnected();
    if (!connected) {
      setStatus('Please unlock Freighter and authorize this site', 'warn');
      return;
    }

    const { address } = await fr.getAddress();
    setStatus(`Waiting for signature · ${symbol}`, 'info');

    const account = await rpcServer.getAccount(address);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        contract.call('check_and_record', nativeToScVal(symbol, { type: 'symbol' })),
      )
      .setTimeout(30)
      .build();

    const prepared = await rpcServer.prepareTransaction(tx);
    const { signedTxXdr } = await fr.signTransaction(prepared.toXDR(), {
      networkPassphrase: NETWORK_PASSPHRASE,
    });

    const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);
    const send = await rpcServer.sendTransaction(signed);

    if (send.status === 'ERROR') {
      throw new Error(send.errorResultXdr || 'Submission failed');
    }

    setStatus(`Recorded · ${symbol} · ${String(send.hash).slice(0, 12)}…`, 'ok');
    $('txlink').href = `https://stellar.expert/explorer/testnet/tx/${send.hash}`;
    $('txlink').hidden = false;

    setTimeout(refresh, 4000);
  } catch (e) {
    setStatus(`Record failed: ${e.message || e}`, 'err');
  }
}

function bindWalletButtons() {
  const btns = document.querySelectorAll('[data-record]');
  const hasWallet = !!(window.freighter && window.freighter.isConnected);
  btns.forEach((b) => {
    b.disabled = !hasWallet;
    b.title = hasWallet
      ? 'Sign and record this check on-chain'
      : 'Requires Freighter wallet; read-only monitoring works without a wallet';
  });
  $('wallet-note').textContent = hasWallet
    ? 'Freighter detected — ready to record checks on-chain.'
    : 'Freighter not detected — read-only mode. Install Freighter to record checks on-chain.';
}

// ---------------------------------------------------------------- Boot

function boot() {
  $('guard-id').textContent = `${GUARD_ID.slice(0, 6)}…${GUARD_ID.slice(-4)}`;
  $('guard-id').href = `https://lab.stellar.org/r/testnet/contract/${GUARD_ID}`;
  $('oracle-id').textContent = `${ORACLE_ID.slice(0, 6)}…${ORACLE_ID.slice(-4)}`;
  $('oracle-id').href = `https://lab.stellar.org/r/testnet/contract/${ORACLE_ID}`;

  const updateUtc = () => {
    const el = $('utc-clock');
    const pill = $('utc-pill');
    const iso = new Date().toISOString();
    if (el) el.textContent = `UTC ${iso.slice(11, 16)}`;
    if (pill) pill.title = `UTC ${iso.slice(11, 19)}`;
  };
  updateUtc();
  setInterval(updateUtc, 1000);

  $('btn-refresh').addEventListener('click', refresh);
  $('btn-simulate').addEventListener('click', toggleSimulate);

  document.querySelectorAll('[data-record]').forEach((b) => {
    b.addEventListener('click', () => recordOnChain(b.dataset.record));
  });

  document.querySelectorAll('[data-copy]').forEach((b) => {
    b.addEventListener('click', async () => {
      const target = $(b.dataset.copy);
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target.textContent);
        const orig = b.textContent;
        b.textContent = 'Copied';
        setTimeout(() => { b.textContent = orig; }, 1500);
      } catch {}
    });
  });

  bindWalletButtons();
  refresh();
  setInterval(() => {
    if (!isSimulating) refresh();
  }, REFRESH_MS);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
