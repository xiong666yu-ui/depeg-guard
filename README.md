# DepegGuard

**On-chain depeg detection for Stellar stablecoins — with honest handling of missing data and an AI Agent MCP guardrail.**

> **Live Dashboard**: [https://xiong666yu-ui.github.io/depeg-guard/](https://xiong666yu-ui.github.io/depeg-guard/) (includes one-click `Simulate Depeg` mode)

Stellar went from one USD stablecoin to seven in 2026. More coins means a risk that did not
exist before: any one of them can lose its peg, and you may not notice until it is too late.
DepegGuard watches them on-chain, grades how far each one has drifted from its own peg,
records every judgement on the ledger, and tells both humans and **AI Agents** where to run if they need to.

```mermaid
flowchart LR
  Oracle["Reflector Oracle\n(Testnet CEX & DEX)"] --> Contract["DepegGuard Soroban Contract\n(Check · Record · Rescue Plan)"]
  Contract --> Dashboard["Static Web Dashboard\n(GitHub Pages · Zero Backend)"]
  Contract --> MCP["DepegGuard MCP Server\n(AI Agent Pre-Flight Guardrail)"]
```

It never moves your money. A risk system that tells you when to run is useful; one that
runs for you is a liability.

---

## Live on Stellar testnet

| | |
|---|---|
| Guard contract | [`CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23`](https://lab.stellar.org/r/testnet/contract/CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23) |
| Price source | Reflector External CEX & DEX — [`CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`](https://lab.stellar.org/r/testnet/contract/CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63) |
| Oracle spec | 14 decimals · USD base · 300 s resolution |
| Wasm hash | `c9ed146b7f77ca0558add3dd55bce45fc9acdde2399a88c4094812053afea5d2` |

Recorded checks (real transactions, real oracle data):

| Coin | Transaction |
|---|---|
| USDC | [`614c1638685609fadde2299d088e354d2406743318464fb185e3d91e2abeebb7`](https://stellar.expert/explorer/testnet/tx/614c1638685609fadde2299d088e354d2406743318464fb185e3d91e2abeebb7) |
| USDT | [`cfa4ac72f6275b5f276ea87f07c636eb89d4fd0323b19336d082634806243e31`](https://stellar.expert/explorer/testnet/tx/cfa4ac72f6275b5f276ea87f07c636eb89d4fd0323b19336d082634806243e31) |
| DAI  | [`4dfb7da49309a875f77f1104e878c1984b86971a2c0a085aa348a8521130cbc8`](https://stellar.expert/explorer/testnet/tx/4dfb7da49309a875f77f1104e878c1984b86971a2c0a085aa348a8521130cbc8) |

---

## Run it

### 1. Web Dashboard (or open the [Live Demo](https://xiong666yu-ui.github.io/depeg-guard/))

The dashboard is static and talks to Stellar RPC directly from the browser. No backend,
no wallet required to look at data.

### 2. AI Agent Guardrail (MCP Server)

Any MCP-compatible AI Agent (Claude, Cursor, Antigravity) can call `check_stablecoin_health` or `get_rescue_plan` before executing a payment or swap:

```bash
cd mcp-server && npm install && npm start
```

```bash
cd frontend
node server.mjs
# open http://localhost:3002
```

`server.mjs` uses only Node built-ins, and `dist/bundle.js` is committed, so there is
nothing to install. Node 18+ is enough.

Contract tests:

```bash
cargo test -p depeg-guard
```

Requires Rust with the `wasm32v1-none` target and stellar-cli v25.2.0+.

> On a 16 GB machine, set `CARGO_BUILD_JOBS=2`. The default is one job per logical core,
> and 20 parallel `rustc` processes will exhaust memory and appear to hang.

---

## Who it is for

- **Lending protocols** that need to know when collateral has stopped being collateral
- **Treasuries and payment processors** holding several stablecoins at once
- **DEXes and market makers** who need a depeg signal before their pools do

---

## How it decides

Five states, and the two uncertain ones are kept separate on purpose:

| Status | Meaning |
|---|---|
| `Healthy` | Deviation within the warning threshold |
| `Warning` | Deviation past the warning threshold |
| `Critical` | Deviation past the critical threshold |
| `Stale` | A price exists but is older than `max_age` |
| `Unknown` | The oracle has no price for this asset |

Three rules that most implementations get wrong:

**1. Missing is not zero.** When the oracle returns nothing, DepegGuard reports `Unknown`.
A naive implementation treats the missing value as `0` and screams "100% depeg" — a false
alarm that, in a lending protocol, can trigger wrongful liquidations. The testnet Reflector
oracle really does return `null` for DAI, so this is not a hypothetical.

**2. Pegs are per-coin.** EURC is pegged to the euro, not the dollar. Comparing it to
`1.00 USD` would flag it as 7.7% depegged forever. Every registered coin carries its own
`peg_price`.

**3. Confidence is separate from deviation.** `confidence` measures how much you can trust
the reading (data freshness), not how far the price has moved. A coin can be 12% depegged
with confidence 95 — the reading is solid, the news is bad.

### Rescue advice

`rescue_plan(symbol)` answers "should I run, and where to". An asset qualifies as a safe
haven only if it is flagged `safe_haven`, is currently `Healthy`, **and** has confidence
≥ 80 — which, at `max_age = 600`, means its price is within one oracle refresh cycle
(300 s). If nothing qualifies, the contract says `no_safe_haven` instead of inventing a
destination. Moving from one fire into another smouldering one is worse than standing still.

---

## Tests

22 unit tests, no warnings. They cover every branch of the decision logic: the five states,
signed deviations, clock skew, the zero-price trap, per-coin pegs, confidence decay, and
seven rescue scenarios including a safe haven that is itself depegged.

```
test result: ok. 22 passed; 0 failed; 0 ignored
```

---

## Known limitations

Stated plainly, because a judge should not have to discover them:

- **Rescue is advisory, not automatic.** The testnet AXIS orderbook has no liquidity —
  a quote for 100 EURC returns `Not enough liquidity on the DEX`. The contract gives the
  recommendation; execution is left to the user. On mainnet the same markets (USDC/EURC,
  USDT0/USDC) carry real depth.
- **Testnet has no USDT0 market.** The guard monitors USDT because Reflector prices it,
  but the testnet DEX only lists USDC, EURC, CETES and XLM pairs.
- **EURC is not registered on the deployed instance.** Per-coin pegs are implemented and
  tested, but wiring a live EUR/USD feed needs a second oracle and is not wired up yet.
- **Confidence is a freshness heuristic**, not a statistical measure.

---

## Layout

```text
.
├── contracts/depeg-guard/
│   ├── src/lib.rs        # contract: judgement, audit trail, rescue advice
│   └── src/test.rs       # 22 tests
├── frontend/
│   ├── app.js            # browser-side contract reads
│   ├── index.html
│   ├── style.css
│   ├── server.mjs        # zero-dependency static server
│   └── dist/bundle.js    # committed build output
├── Cargo.toml
└── README.md
```

## License

MIT
