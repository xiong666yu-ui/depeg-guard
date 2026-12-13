# Agent instructions

DepegGuard — a Soroban contract plus a static frontend. See `README.md` for what it does
and why.

## Layout

- `contracts/depeg-guard/src/lib.rs` — contract (`#![no_std]`)
- `contracts/depeg-guard/src/test.rs` — host-side unit tests
- `frontend/` — static dashboard, talks to Stellar RPC from the browser

## Build and test

```sh
cargo test -p depeg-guard
stellar contract build
```

Use `stellar contract build`, not `cargo build --target wasm32v1-none` — the SDK's build
script rejects the latter. The `wasm32v1-none` target must be installed.

On machines with 16 GB of RAM or less, export `CARGO_BUILD_JOBS=2`. The default is one job
per logical core; 20 parallel `rustc` processes exhaust memory and the build appears to hang
with every process at 0% CPU.

## Frontend

```sh
cd frontend
node server.mjs        # http://localhost:3002
```

`dist/bundle.js` is committed, so nothing needs installing to run it. After editing `app.js`:

```sh
./node_modules/@esbuild/win32-x64/esbuild.exe app.js \
  --bundle --format=esm --target=es2020 --minify --outfile=dist/bundle.js
```

## Invariants

Three rules the contract depends on. Breaking any of them reintroduces a bug that was
deliberately fixed:

1. **A missing oracle price is `Unknown`, never `0`.** Treating it as zero reports a
   100% depeg that does not exist.
2. **Pegs are per-coin.** EURC is pegged to the euro. Never compare a coin to `1.00 USD`
   unless its config says so.
3. **`confidence` measures data freshness only.** It must never be lowered because the
   deviation is large — that conflates "the reading is bad" with "the news is bad".
