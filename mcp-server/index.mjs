import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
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
  if (!sim.result) throw new Error('Simulation returned no result');
  return scValToNative(sim.result.retval);
}

function formatCheck(c) {
  return {
    symbol: enumName(c.symbol),
    price_usd: toDecimal(c.price),
    peg_target: toDecimal(c.peg),
    deviation_bps: Number(c.deviation_bps),
    status: enumName(c.status),
    reason: enumName(c.reason),
    price_age_seconds: Number(c.price_age),
    confidence: Number(c.confidence),
  };
}

function formatPlan(p) {
  return {
    from: enumName(p.from),
    status: enumName(p.status),
    urgency: Number(p.urgency),
    rationale: enumName(p.rationale),
    recommended_safe_haven: p.recommended == null ? null : enumName(p.recommended),
    candidates: (p.candidates || []).map(enumName),
  };
}

const server = new Server(
  { name: 'depeg-guard-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'check_all_stablecoins',
      description: 'Check real-time peg health, deviation, and confidence for all monitored stablecoins on Stellar Testnet.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'check_stablecoin_health',
      description: 'Check real-time peg health for a specific stablecoin (e.g., USDC, USDT, DAI) before executing an agent payment or swap.',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string', description: 'Stablecoin symbol, e.g. USDC, USDT, DAI' },
        },
        required: ['symbol'],
      },
    },
    {
      name: 'get_rescue_plan',
      description: 'Get an on-chain rescue plan and qualified safe-haven recommendation for a stablecoin.',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string', description: 'Stablecoin symbol, e.g. USDC, USDT, DAI' },
        },
        required: ['symbol'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    let data;
    if (name === 'check_all_stablecoins') {
      const raw = await readContract('check_all');
      data = raw.map(formatCheck);
    } else if (name === 'check_stablecoin_health') {
      const sym = String(args.symbol || '').toUpperCase();
      const raw = await readContract('check', [nativeToScVal(sym, { type: 'symbol' })]);
      data = formatCheck(raw);
    } else if (name === 'get_rescue_plan') {
      const sym = String(args.symbol || '').toUpperCase();
      const raw = await readContract('rescue_plan', [nativeToScVal(sym, { type: 'symbol' })]);
      data = formatPlan(raw);
    } else {
      throw new Error(`Unknown tool: ${name}`);
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `DepegGuard RPC error: ${err.message || err}` }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
