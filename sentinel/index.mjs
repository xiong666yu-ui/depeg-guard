import {
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const GUARD_ID = 'CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23';
const READ_SOURCE = 'GDD3OFBH4H74S6RJVRFSG3VOFHLB4CKP22UMQS5RPF7PGJ254XJHSI2A';
const PRICE_SCALE = 100_000_000_000_000n;
const INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 60_000);
const WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL || '';

const rpcServer = new rpc.Server(RPC_URL);
const contract = new Contract(GUARD_ID);
const enumName = (v) => (Array.isArray(v) ? v[0] : v);

function toDecimal(raw) {
  if (raw === null || raw === undefined) return null;
  const v = BigInt(raw);
  if (v === 0n) return null;
  const whole = v / PRICE_SCALE;
  const frac = (v < 0n ? -v : v) % PRICE_SCALE;
  return `${v < 0n ? '-' : ''}${whole}.${frac.toString().padStart(14, '0').slice(0, 6)}`;
}

async function readContract(method, args = []) {
  const account = await rpcServer.getAccount(READ_SOURCE);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await rpcServer.simulateTransaction(tx);
  if (sim.error) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

async function sendAlert(payload) {
  if (!WEBHOOK_URL) return;
  try {
    await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('[sentinel] webhook delivery failed:', err.message);
  }
}

async function tick() {
  const ts = new Date().toISOString();
  const checks = await readContract('check_all');
  const alerts = [];

  for (const c of checks) {
    const symbol = enumName(c.symbol);
    const status = enumName(c.status);
    const price = toDecimal(c.price);
    const dev = Number(c.deviation_bps);
    const conf = Number(c.confidence);

    console.log(`[${ts}] ${symbol} | status=${status} | price=${price ?? 'N/A'} | dev=${dev}bps | conf=${conf}%`);

    if (status !== 'Healthy') {
      const plan = await readContract('rescue_plan', [nativeToScVal(symbol, { type: 'symbol' })]);
      alerts.push({
        symbol,
        status,
        urgency: Number(plan.urgency),
        rationale: enumName(plan.rationale),
        recommended_safe_haven: plan.recommended == null ? null : enumName(plan.recommended),
      });
    }
  }

  if (alerts.length > 0) {
    console.warn(`[${ts}] ALERT_TRIGGERED:`, JSON.stringify(alerts));
    await sendAlert({ source: 'DepegGuard Sentinel', timestamp: ts, alerts });
  }
}

const runOnce = process.argv.includes('--once');
await tick();
if (!runOnce) {
  setInterval(() => tick().catch((e) => console.error('[sentinel] tick error:', e.message)), INTERVAL_MS);
}
