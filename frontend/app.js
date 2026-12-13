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
  Healthy: { label: 'Healthy', cls: 'st-ok', hint: 'Within warning threshold' },
  Warning: { label: 'Warning', cls: 'st-warn', hint: 'Exceeded warning threshold' },
  Critical: { label: 'Critical', cls: 'st-crit', hint: 'Exceeded critical threshold' },
  Stale: { label: 'Stale', cls: 'st-stale', hint: 'Oracle data too old to trust' },
  Unknown: { label: 'Unknown', cls: 'st-unknown', hint: 'No oracle price for this asset' },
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

function renderLedBar(absBps, status, hasPrice) {
  const totalTicks = 16;
  if (!hasPrice) {
    return `<span class="led-bar">${'<i class="led-tick"></i>'.repeat(totalTicks)}</span>`;
  }
  const cls =
    status === 'Critical' ? 'on-crit' :
    status === 'Warning' ? 'on-warn' : 'on-ok';
  const ratio = Math.min(absBps / 250, 1);
  const lit =
    status === 'Critical' ? Math.max(12, Math.round(ratio * totalTicks)) :
    status === 'Warning' ? Math.max(7, Math.round(ratio * totalTicks)) :
    Math.max(3, Math.min(6, Math.round(ratio * 10) + 3));
  let html = '<span class="led-bar">';
  for (let i = 0; i < totalTicks; i++) {
    html += `<i class="led-tick ${i < lit ? cls : ''}"></i>`;
  }
  html += '</span>';
  return html;
}

function renderRows(checks) {
  const tbody = $('rows');
  tbody.innerHTML = '';

  for (const c of checks) {
    const meta = STATUS_META[c.status] || {
      label: c.status,
      cls: 'st-unknown',
      hint: '',
    };
    const price = toDecimal(c.price);
    const peg = toDecimal(c.peg);

    const tr = document.createElement('tr');
    tr.className = meta.cls;

    const sym = String(c.symbol);
    const coinCls =
      sym === 'USDC' ? 'coin-usdc' :
      sym === 'USDT' ? 'coin-usdt' :
      sym === 'DAI'  ? 'coin-dai'  : 'coin-def';
    const coinGlyph =
      sym === 'USDC' ? '$' :
      sym === 'USDT' ? '₮' :
      sym === 'DAI'  ? '◈' : sym.slice(0, 1);

    const absBps = Math.abs(Number(c.deviation_bps));
    const devCls =
      price === null ? 'neutral' :
      c.status === 'Critical' ? 'crit' :
      c.status === 'Warning' ? 'warn' : '';
    const confNum = Number(c.confidence);
    const confFillCls =
      c.status === 'Critical' ? 'crit' :
      c.status === 'Warning' || (confNum > 0 && confNum < 80) ? 'warn' : '';

    tr.innerHTML = `
      <td>
        <div class="asset-cell">
          <span class="coin-icon ${coinCls}">${escapeHtml(coinGlyph)}</span>
          <span>${escapeHtml(sym)}</span>
        </div>
      </td>
      <td class="num">${price === null ? '<span class="dash">—</span>' : '$' + price}</td>
      <td class="num muted">${peg === null ? '—' : '$' + peg}</td>
      <td>
        ${
          price === null
            ? `<div class="dev-stack"><span class="dev-val neutral">—</span>${renderLedBar(0, c.status, false)}</div>`
            : `<div class="dev-stack"><span class="dev-val ${devCls}">${bpsToPercent(c.deviation_bps)}</span>${renderLedBar(absBps, c.status, true)}</div>`
        }
      </td>
      <td>
        <div class="conf-stack">
          <span class="cfnum">${confNum}%</span>
          <span class="bar"><span class="fill ${confFillCls}" style="width:${confNum}%"></span></span>
        </div>
      </td>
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
  const circum = 100.53;
  const clamped = Math.max(0, Math.min(1, ratio));
  el.style.strokeDashoffset = (circum * (1 - clamped)).toFixed(2);
}

function renderSummary(checks) {
  const total = checks.length || 1;
  const count = (s) => checks.filter((c) => c.status === s).length;
  const okCount = count('Healthy');
  const warnCount = count('Warning') + count('Critical');
  const unknownCount = count('Unknown') + count('Stale');

  $('sum-total').textContent = checks.length;
  $('sum-ok').textContent = okCount;
  $('sum-warn').textContent = warnCount;
  $('sum-unknown').textContent = unknownCount;

  const kpiAlert = $('kpi-alert');
  if (kpiAlert) kpiAlert.classList.toggle('has-alert', warnCount > 0);
  const warnSub = $('sum-warn-sub');
  if (warnSub) warnSub.textContent = warnCount > 0 ? 'Depeg Active' : 'Low Risk';

  document.body.classList.toggle('alert-mode', warnCount > 0);

  const ages = checks.map((c) => Number(c.price_age)).filter((a) => a > 0);
  const oldestAge = ages.length ? Math.max(...ages) : 0;
  $('sum-age').textContent = ages.length ? `${oldestAge}s` : '—';

  setRingProgress('ring-total', checks.length > 0 ? 1 : 0);
  setRingProgress('ring-ok', okCount / total);
  setRingProgress('ring-warn', warnCount > 0 ? Math.max(0.28, warnCount / total) : 0.08);
  setRingProgress('ring-unknown', unknownCount > 0 ? Math.max(0.2, unknownCount / total) : 0);
  setRingProgress('ring-age', ages.length ? Math.max(0.2, 1 - oldestAge / 900) : 0);

  const callout = $('telemetry-callout');
  const calloutText = $('callout-text');
  const sparkAlert = $('spark-alert');
  const sparkAlertArea = $('spark-alert-area');
  const alerted = checks.find((c) => c.status === 'Critical' || c.status === 'Warning');

  if (callout && calloutText) {
    if (alerted) {
      callout.classList.add('alert');
      calloutText.innerHTML = `${escapeHtml(alerted.symbol)} PEG DEVIATION DETECTED: <strong>${bpsToPercent(alerted.deviation_bps)}</strong>`;
      if (sparkAlert) sparkAlert.setAttribute('points', '0,22 18,20 36,19 54,14 72,18 90,10 108,16 124,7 140,12');
      if (sparkAlertArea) sparkAlertArea.setAttribute('d', 'M0 22 L18 20 L36 19 L54 14 L72 18 L90 10 L108 16 L124 7 L140 12 L140 28 L0 28 Z');
    } else {
      callout.classList.remove('alert');
      const un = checks.find((c) => c.status === 'Unknown' || c.status === 'Stale');
      calloutText.textContent = un
        ? `ALL PRICED PEGS NOMINAL · ${un.symbol} ORACLE FEED PENDING`
        : 'ALL MONITORED PEGS NOMINAL · REFLECTOR ORACLE SYNCED';
      if (sparkAlert) sparkAlert.setAttribute('points', '0,19 16,18 32,20 48,17 64,19 80,18 96,20 112,18 128,19 140,18');
      if (sparkAlertArea) sparkAlertArea.setAttribute('d', 'M0 19 L16 18 L32 20 L48 17 L64 19 L80 18 L96 20 L112 18 L128 19 L140 18 L140 28 L0 28 Z');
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
  const box = $('rescue-box');
  const glow = $('rescue-glow');
  const shown = plans.filter((p) => Number(p.urgency) > 0);

  if (shown.length === 0) {
    box.classList.remove('crit');
    if (glow) glow.classList.remove('crit-glow');
    sub.textContent = 'All Guards Armed · Nominal';
    list.innerHTML = `
      <div class="step-row"><span class="step-text">1. All monitored pegs nominal</span><span class="step-tag"><i class="tag-dot"></i>READY</span></div>
      <div class="step-row"><span class="step-text">2. Safe haven routing armed</span><span class="step-tag">STANDBY</span></div>
      <div class="step-row"><span class="step-text">3. On-chain proof recording</span><span class="step-tag">ARMED</span></div>
    `;
    metaEl.textContent = 'NON-CUSTODIAL · ZERO FUND ACCESS · SOROBAN VERIFIED';
    return;
  }

  const top = shown[0];
  const isCrit = top.status === 'Critical';
  box.classList.toggle('crit', isCrit);
  if (glow) glow.classList.toggle('crit-glow', isCrit);
  sub.textContent = `${top.from} DEPEG MITIGATION · URGENCY ${Number(top.urgency)}`;

  const haven = top.recommended ? escapeHtml(top.recommended) : 'MANUAL CHECK';
  list.innerHTML = `
    <div class="step-row"><span class="step-text">1. ${escapeHtml(RATIONALE_TEXT[top.rationale] || String(top.rationale))}</span><span class="step-tag"><i class="tag-dot"></i>${isCrit ? 'URGENT' : 'READY'}</span></div>
    <div class="step-row"><span class="step-text">2. Route liquidity to ${haven}</span><span class="step-tag">${top.recommended ? 'READY' : 'HOLD'}</span></div>
    <div class="step-row"><span class="step-text">3. Record ${escapeHtml(top.from)} proof on Soroban</span><span class="step-tag">ARMED</span></div>
  `;
  metaEl.textContent = `SUGGESTED HAVEN: ${haven} · NON-CUSTODIAL JUDGMENT ONLY`;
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

function setStatus(text, kind = 'info') {
  const el = $('live');
  el.textContent = text;
  el.className = `hud-pill live ${kind}`;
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

async function refresh() {
  isSimulating = false;
  const simBtn = $('btn-simulate');
  if (simBtn) {
    simBtn.classList.remove('active');
    setSimButtonLabel('Simulate Depeg (USDT → $0.88)');
  }
  const btn = $('btn-refresh');
  btn.disabled = true;
  setStatus('Reading on-chain data…', 'info');

  try {
    const checks = await fetchChecks();
    renderRows(checks);
    renderSummary(checks);

    try {
      const plans = await fetchPlans(checks);
      renderPlans(plans);
    } catch (e) {
      console.warn('Failed to fetch rescue plans:', e);
    }
    const now = new Date().toLocaleTimeString('en-US', { hour12: false });
    setStatus(`Synced · ${now}`, 'ok');
    $('err').hidden = true;
  } catch (e) {
    setStatus('Fetch failed', 'err');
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
  const simBtn = $('btn-simulate');
  if (simBtn) {
    simBtn.classList.add('active');
    setSimButtonLabel('Exit Simulation (Restore Live)');
  }
  simulateDepeg();
}

function simulateDepeg() {
  const simChecks = [
    {
      symbol: 'USDC',
      price: 99990000000000n,
      peg: PRICE_SCALE,
      deviation_bps: -1,
      status: 'Healthy',
      reason: 'WithinPeg',
      price_age: 45,
      confidence: 94,
    },
    {
      symbol: 'USDT',
      price: 88000000000000n,
      peg: PRICE_SCALE,
      deviation_bps: -1200,
      status: 'Critical',
      reason: 'DeviationCritical',
      price_age: 45,
      confidence: 94,
    },
    {
      symbol: 'DAI',
      price: 0n,
      peg: PRICE_SCALE,
      deviation_bps: 0,
      status: 'Unknown',
      reason: 'NoPrice',
      price_age: 0,
      confidence: 0,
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
    {
      from: 'DAI',
      status: 'Unknown',
      urgency: 35,
      rationale: 'verify_manually',
      recommended: null,
      candidates: [],
    },
  ];

  renderRows(simChecks);
  renderSummary(simChecks);
  renderPlans(simPlans);
  $('err').hidden = true;
  setStatus('SIMULATION MODE · Click "Refresh Live" to restore', 'warn');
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
    if (el) el.textContent = `UTC ${new Date().toISOString().slice(11, 19)}`;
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
