# niara-exchange-engine

> **Testnet only.** No real assets, no real money, no regulatory authorization.

Off-chain side of the Niara Exchange (design spec:
`niara-exchange-solana/EXCHANGE-MULTICHAIN-DESIGN.md`, §2, §3.6, §5): wallets
sign order intents, the order service admits them and the matching engine
pairs `Equity` orders per (chain, asset), and the settlement worker settles
each match on-chain through a `SettlementAdapter`: **Solana devnet**, and the
EVM testnets **Base Sepolia, Robinhood Chain testnet and Tempo testnet**
(HyperEVM testnet once deployed). An EVM chain settles only when it is listed
in `EVM_SETTLEMENT_CHAINS`, marked reviewed in `config/evm-testnets.json` and has
`public.chains.settlement_program` set; otherwise its matches stay `pending`.
Every `settle` carries an on-chain deadline, `expires_at` minus the chain's
measured clock margin, so a match never settles after `expires_at` by UTC
(`docs/settlement-idempotency.md` §7).

Matching is off-chain and centralized by design; settlement is atomic and
on-chain. This is not a decentralized exchange.

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
scripts/check-vendored.sh    # before every vendoring and every deploy
```

The test suite reads nothing outside this repository. Artifacts vendored from the
sibling repositories (the niara_exchange IDL and builds, the NiaraSettlement ABI and
runtime code, the other contract ABIs, the niara_wallet IDL and build) are checked
against the hash and source commit recorded in `vendored.json`
(`test/vendored.test.ts`). `scripts/check-vendored.sh` compares them with the sibling
repositories themselves, read only (paths: `NIARA_EXCHANGE_SOLANA_DIR`,
`NIARA_CONTRACTS_DIR`, `NIARA_WALLET_DIR`, `NIARA_LOGS_DIR`). It prints `MATCH`,
`MISMATCH` or `ABSENT` per artifact with the recorded commit and the sibling's
`HEAD`, and exits non-zero unless all match. Run it before vendoring anything new
(then update `vendored.json`) and before every deploy.

See `CLAUDE.md` for the repo rules and `docs/decisions.md` for the design
decisions made on top of the spec. What must happen before any mainnet use is in
`docs/pre-mainnet-checklist.md`.

## Database

Supabase project `niara-exchange-dev` (Postgres 17). Migrations live in
`supabase/migrations` and are tested here against PGlite (in process).

| Migration | Remote `niara-exchange-dev` |
|---|---|
| `20261116120000_exchange_schema` | **Applied** (by the founder, through the Supabase dashboard tooling) |
| `20261116130000_fk_indexes` | **Applied** (by the founder; `matches_chain_asset_idx` seen on the remote on 2026-11-16) |
| `20261120120000_match_reversals` | **Applied** (by the founder; seen in `supabase_migrations.schema_migrations` on 2026-11-20). Failed matches after both orders were filled: settled/released/voided counters and the `match_reversals` audit table |
| `20261120130000_cancel_reasons` | **Applied** (by the founder, 2026-11-22). `orders.cancel_reason` and `orders.cancel_signature`, written on every cancellation, expiry and stale |
| `20261122120000_listing_metadata` | **Applied** (by the founder, 2026-11-22). `listings.symbol` and `listings.name`, from each token's on-chain metadata, filled by both listing syncs |
| `20261217120000_settlement_attempts` | **Not applied** (written 2026-12-17, tested on PGlite only). `settlements.signed_tx`, `last_valid_block_height` (Solana), `evm_nonce` (EVM): what decides whether a settlement attempt is final, written with its id before the broadcast (E4a3e). Internal: no route, view, policy or grant serves them. Must be applied before the deploy that carries it (`docs/deploy-railway.md`) |
| `20261219120000_order_settlement_program` | **Not applied** (written 2026-12-19, tested on PGlite only). `orders.settlement_program`: the settlement program/contract each order was admitted under (E4a3h), backfilled from `public.chains`; the `settlement_changed` cancel reason; both orders of a match must carry the same one. Refuses (and changes nothing) while any order is live. Internal: never granted or served. Must be applied before the deploy that carries it (`docs/deploy-railway.md` §8) |

The order service refuses to start while a migration it writes through is missing, and names it.

- The obsolete September prototype was moved to the schema
  `legacy_prototype_2026_09`, outside the API. This repo only uses `public`.
- **Never apply migrations to the remote from this repo** (no
  `supabase db push`, no migration tooling against the project). Schema
  changes are written here, tested on PGlite and applied by the founder.
- **Data writes** to `niara-exchange-dev` go through the order service, its
  worker and the listing sync (`--apply`), as `service_role`.

## Order service

`src/service`: one Node process with an HTTP API (Hono).

| Endpoint | Body | |
|---|---|---|
| `POST /v1/orders` | `{ intent, signature }` | Submit a signed order intent (Solana `signMessage` text or EIP-712) |
| `POST /v1/orders/cancel` | `{ cancel, signature }` | Cancel an order with a signed cancellation (by chain, wallet and nonce) |
| `GET /v1/orders?chain=&wallet=` | | A wallet's orders, newest first, with nonces (unsigned: testnet only) |
| `GET /v1/orders/:id` | | One order's current state, its matches and their settlements |
| `GET /v1/matches?chain=&wallet=` | | A wallet's matches with settlement status and tx hash (unsigned: testnet only) |
| `GET /v1/matches/:id` | | A match's settlement status and tx hash (no wallets) |
| `GET /v1/trades/:chain/:asset` | | Settled trades of a market (no wallets), for history and candles |
| `GET /v1/markets` | | Chains (orders accepted? settlement enabled?) and their approved equity markets |
| `GET /v1/books/:chain/:asset` | | Public book: price levels only |
| `POST /v1/wallets/:wallet/passkeys/recheck` | (none) | Cancel a Niara wallet's live orders signed by a passkey no longer on it, read on-chain now; `{ cancelled: [ids] }`. No auth; 6/min per wallet, 30/min per IP; CORS also allows `https://wallet.niaraglobal.com` on this route only |
| `GET /health` | | Liveness, with the testnet notice; `niaraWalletProgram` while the deployed niara_wallet program is not a known build; `niaraExchangeProgram` (the live niara_exchange build) and `settlementCode` (per EVM settlement chain, the NiaraSettlement code at the row's address) once checked; `settlementRpc` while the worker runs (status unchanged) |

**Order types.** Plain orders sign intent v2 (v1 is still accepted, as GTC),
which carries a `timeInForce`; icebergs sign v3 (below):

- `GTC`: a limit order; what does not match at once rests in the book.
- `IOC`: matches at once against the book up to the signed limit price; the
  rest is cancelled (`cancelReason: "ioc_unfilled"`) and never rests.
- **Market order** = an `IOC` whose limit price is a price cap the client sets
  from the best opposite price plus (buy) or minus (sell) a slippage:
  **1% by default, 5% at most** (`marketOrderLimitPrice` in
  `src/intents/market-order.ts`). The engine only enforces the signed limit.
  A market buy approves quantity x cap.
- **Iceberg** = a GTC order signed as intent **v3**, which adds
  `displayQuantity` (asset base units, whole lots, at least one lot, less than
  `quantity`, and worth at least the chain's minimum order value at the limit
  price). Only a slice of min(display, remaining) rests in the book; a used-up
  slice is shown again at the same price, behind the orders already resting.
  The public book and the unsigned reads (`GET /v1/orders...`) never show the
  hidden quantity: an iceberg's `quantity` and `remaining` are `null` there,
  with `displayQuantity` and `visibleQuantity` instead. The on-chain approval
  still covers, and shows, the whole remainder (see `docs/decisions.md`).

**Coverage.** With `DELEGATE_CHECK` (on by default), an order is admitted only
if its wallet's live orders, unsettled match legs and the new order on the
mint it spends fit min(approved amount, balance) together: the SPL delegation
to the vault authority (Solana), the Niara wallet's trading allowance
(passkey orders) or the ERC-20 allowance to NiaraSettlement (EVM). A client
approves the running total, not each order's amount alone. Every
`SWEEP_SECS` (30) a sweep re-reads the chain: orders whose aggregate no
longer fits become `stale`, newest first, and orders of a passkey removed
from its wallet are cancelled (`passkey_removed`); at most
`SWEEP_MAX_RPC_CALLS` (200) RPC requests per run. No chain read holds the
matching lock: the approval is read first, tagged with its slot (Solana) or
block (EVM), then checked under a lock of that wallet and mint only; a
snapshot taken while a settlement of that wallet and mint landed, or older than
`SNAPSHOT_MAX_LAG_SLOTS` (150) slots, `SNAPSHOT_MAX_LAG_BLOCKS` (30) blocks or
`SNAPSHOT_MAX_AGE_SECS` (30), is read again (at most 3 reads, then 503
`chain_unavailable`).

**Settlement address.** Every order records the settlement program (Solana) or
NiaraSettlement contract (EVM) of its chain when it was admitted, the address its intent
is signed for (internal, never served). Only orders of the chain's current
`public.chains.settlement_program` match. When the row names another address, at the next
market refresh (`MARKET_REFRESH_SECS`) or at startup, the open, partially filled and stale
orders of the old one are cancelled (`settlement_changed`, logged per chain with counts),
and the worker refuses any match whose orders carry another address or whose stored
signature does not verify for the current one (a final failure, never retried). A chain
with no row (frozen) admits, matches and cancels nothing, and its matches wait.

Lists page with `limit` and `before` (the `next` cursor of the previous page).
Browsers may call the API only from the exact origins in `CORS_ORIGINS`.

Amounts are decimal strings in JSON (base units: quantity in asset base
units, price in USDT base units per lot). Formats: `docs/decisions.md`.

**Run exactly one instance.** Matching state lives in the process, so two
instances would match the same orders twice. The service enforces it: on
start it takes a Postgres advisory lock on its single database connection,
and a second instance finds the lock taken and exits with
`refused_to_start`. If the connection drops, the lock is released with it,
so the process exits too; let the supervisor restart it (it rebuilds the
books from the open orders in the database, in their original sequence).
Use the direct or session-mode connection (port 5432): the transaction
pooler (port 6543) cannot hold the lock and is refused.

```bash
cp .env.example .env   # git-ignored; fill in DATABASE_URL (secret)
npm start              # node --env-file=.env src/service/main.ts
```

Configuration is environment variables only (`.env.example`). Every value is
server-only: the service refuses to start if a `NEXT_PUBLIC_*` variable names
or contains a server secret. It connects to Postgres directly and writes as
`service_role`; it does not use the Supabase service role key.

The settlement worker runs in the same process (so the lock also makes it the
only worker). It needs the Solana settlement operator's keypair **path**
(`SOLANA_OPERATOR_KEYPAIR`, a file outside the repo, mode 600); without it set
`WORKER_ENABLED=off` and matches stay `pending`. For the EVM chains of
`EVM_SETTLEMENT_CHAINS` it also needs the EVM operator's Foundry keystore path
(`EVM_OPERATOR_KEYSTORE`) and its password (`EVM_OPERATOR_KEYSTORE_PASSWORD`).

Tests run on PGlite with the real migrations and a mocked Solana RPC; the
`pg` adapter was checked read-only against the remote database.

### Running it for a browser test of the site (`niara-site`, http://localhost:3000)

In your own Ubuntu (WSL) terminal, with `.env` holding `DATABASE_URL`,
`WORKER_ENABLED=on`, `SOLANA_OPERATOR_KEYPAIR`, `EVM_SETTLEMENT_CHAINS=base-sepolia`,
`EVM_OPERATOR_KEYSTORE`, `EVM_OPERATOR_KEYSTORE_PASSWORD` and
`CORS_ORIGINS=http://localhost:3000`:

```bash
cd ~/niara-exchange-engine
mkdir -p ~/niara-logs
npm start 2>&1 | tee ~/niara-logs/service-$(date -u +%Y%m%dT%H%M%SZ).log
```

It runs in the foreground: leave that terminal open. It is up once it logs
`listening` and one `worker_starting` line per chain (`solana-devnet`,
`base-sepolia`). From a second terminal:

```bash
curl -s http://127.0.0.1:8787/health
curl -s http://127.0.0.1:8787/v1/markets          # settlementEnabled true for solana-devnet and base-sepolia
curl -si -X OPTIONS http://127.0.0.1:8787/v1/orders \
  -H 'Origin: http://localhost:3000' -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type' | grep -i '^access-control-allow-origin'
```

The last one must print `access-control-allow-origin: http://localhost:3000`.
The service listens on 127.0.0.1 only; a browser on Windows reaches it through
WSL's localhost forwarding at http://localhost:8787.

Stop it with **Ctrl+C** in its terminal (it logs `stopping` and releases the
single-instance lock). If the terminal is gone: `pkill -INT -f src/service/main.ts`,
then `ss -ltn | grep 8787` must print nothing. A second `npm start` while one is
running exits with `refused_to_start` (the advisory lock).

### Deploying on Railway (https://api.niaraglobal.com)

See [docs/deploy-railway.md](docs/deploy-railway.md), which covers:

- the `Dockerfile` (Node 22.24.0 with OpenSSL 3.5.10, pinned by tag and digest; `node src/service/main.ts`);
- the service settings, including exactly 1 replica and why;
- every environment variable, secret or not;
- the custom domain (CNAME and TXT records);
- checks from outside: `/health`, `/v1/markets`, CORS, and the rate limit.

On Railway, the operator keys come from `SOLANA_OPERATOR_KEYPAIR_JSON` and
`EVM_OPERATOR_KEYSTORE_JSON` (their content), not file paths. The database is
verified against the committed `config/supabase-ca.crt`.

Post-quantum TLS: every outbound connection offers the hybrid X25519MLKEM768
first. The service refuses to start on a Node.js whose OpenSSL cannot offer it,
and logs one `tls_upstream` line per upstream at startup, with the negotiated
group and the host only. `node --env-file=.env scripts/pq-tls-check.ts` prints
the same lines without starting the service. See
[docs/crypto-policy.md](docs/crypto-policy.md).

## Solana devnet

Program `B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v` (IDL vendored in
`src/solana/idl`). Devnet only: every Solana entry point checks the RPC's
genesis hash.

```bash
# 1. Mirror the program's listings (read-only on-chain). Dry run first; --apply
#    writes, and only once config/solana-devnet.json is marked "reviewed": true.
node --env-file=.env scripts/sync-solana-listings.ts
node --env-file=.env scripts/sync-solana-listings.ts --apply

# 2. Run the service and its worker (single instance).
npm start

# 3. End-to-end on devnet, in another terminal (writes to devnet: one approval
#    transaction and one settle). Log in ~/niara-logs/.
node --env-file=.env scripts/e2e-devnet.ts
```

Before matching and before settling, the service checks on-chain that each
order's wallet delegates enough to the program's vault PDA and holds enough
(sellers: the asset; buyers: USDT). An uncovered resting order is marked
`stale`.

### Browser test on devnet: funding a tester (`scripts/fund-tester.ts`)

Sends a tester's own wallet devnet SOL, mockUSDT and tEQTY in ONE devnet transaction
(simulated first): the demo funder sends the SOL and pays the fees and the rent of
the tester's token accounts (created if missing); the demo "equity-seller" wallet
sends the tokens. Keys stay in `~/.config/niara-exchange/devnet/` and are never
printed. The address must be a wallet (on curve) and not one of the demo keys;
amounts are capped (1 SOL, 10,000 mockUSDT, 100 tEQTY).

```bash
node --env-file=.env scripts/fund-tester.ts <address> --dry-run      # reads and simulates, sends nothing
node --env-file=.env scripts/fund-tester.ts <address>                # 0.2 SOL, 1000 mockUSDT, 20 tEQTY
node --env-file=.env scripts/fund-tester.ts <address> --sol 0.1 --usdt 500 --eqty 5
```

The demo funder needs the SOL sent plus 0.02 SOL (rent and fees): top it up from a
devnet faucet if the script says so.

### Browser test on devnet: a resting order to trade against (`scripts/counter-order.ts`)

With the service running, places ONE resting tEQTY order from a demo investor wallet
("equity-seller" by default; `--wallet equity-buyer` for the other). One devnet
transaction first (fees paid by the demo funder, simulated first): the wallet approves
EXACTLY what the order needs to the program's vault PDA (a sell: the tEQTY; a buy:
quantity x price in mockUSDT). Then it signs the intent and submits it. `approve`
replaces a token account's delegation, so the script refuses while the wallet has
another live order on the same side (it would shrink that order's delegation).

```bash
node --env-file=.env scripts/counter-order.ts --side sell --price 25 --quantity 5 --dry-run   # simulates the approve; sends and submits nothing
node --env-file=.env scripts/counter-order.ts --side sell --price 25 --quantity 5             # the tester buys from it on the site
node --env-file=.env scripts/counter-order.ts --side buy  --price 24 --quantity 3             # the tester sells into it
```

`--engine-url` (default `http://127.0.0.1:8787`) picks the order service: https anywhere,
plain http only for localhost. For the deployed service:

```bash
node --env-file=.env scripts/counter-order.ts --engine-url https://api.niaraglobal.com --side sell --price 25 --quantity 5
```

Prices are mockUSDT per share, quantities whole shares (tEQTY's lot is one share). The
order expires after `--expires-hours` (default 24); the status URL is printed.

### Demo activity on devnet (`scripts/demo-activity.ts`)

**This generates demo activity from wallets Niara controls.** It places real orders,
makes real matches and has the settlement worker settle them on Solana **devnet**, so the
chart and the trade history show settled trades. Both sides of every trade are Niara's
own demo wallets. It is **testnet only** (test tokens `tEQTY` and `mockUSDT`, no real
assets, no real money; any other cluster is refused) and it is **not market activity**:
no outside participant took part, and the prices come from a bounded random walk.

**Any video, screenshot, demo or page that shows these trades must say so**: that they are
testnet trades between wallets the team controls, generated for demonstration.

```bash
node --env-file=.env scripts/demo-activity.ts --dry-run   # checks and simulates everything; sends and submits nothing
node --env-file=.env scripts/demo-activity.ts             # 30 min, at most 20 trades, against https://api.niaraglobal.com
node --env-file=.env scripts/demo-activity.ts --duration 10 --max-trades 8 --engine-url http://127.0.0.1:8787
```

- **Wallets:** the demo run's `equity-seller` and `equity-buyer`, plus up to 4 new demo
  traders (`--traders`, default 4) whose keys are created in
  `~/.config/niara-exchange/devnet/demo-trader-N.json` (mode 600, never printed). They are
  topped up TO capped targets (`--sol 0.01`, `--usdt 500`, `--eqty 20`; caps 0.05 / 2000 /
  50): SOL from the demo funder, tokens from `equity-seller`.
- **Orders:** every 20-60 s one order, alternating a maker (rests at the walk's price:
  25 mockUSDT within +/-3%, 1-5 lots) and a taker (opposite side, another wallet, same price
  and size) that matches it. Each order first approves exactly what it needs to the program's
  vault (one devnet transaction, fees paid by the demo funder, simulated first) and is then
  sent as a signed intent to `--engine-url` (default `https://api.niaraglobal.com`; https
  except for localhost). A wallet never has two live orders on one side, and a wallet side
  is not reused until its match is settled (one delegate per token account).
- **Every trade is a real, settled match:** the script follows each match until the worker
  settles it and logs the transaction with its Explorer link in
  `~/niara-logs/demo-activity-<time>.log`. A failed settlement stops the run. It refuses to
  start if the service's worker does not settle solana-devnet.
- **Settlement SOL:** before starting it checks that the settlement operator
  (`settlement-operator.json`) holds about 0.00075 SOL per planned trade (rent plus fees),
  and refuses if it is short. This assumes the deployed worker uses that same operator key.
- **Limits:** `--duration` 1-240 min (default 30), `--max-trades` 1-200 (default 20). The
  engine's rate limit is respected (at most 3 orders a minute; a 429 waits its
  `Retry-After`).
- **Ctrl+C** (or the end of the run) cancels the script's open orders with signed
  cancellations, then exits. A second Ctrl+C exits at once. Delegations stay on the demo
  wallets' token accounts (nothing is revoked on-chain).

### Browser test on devnet: the site's `.env.local` and the order of steps

The site (`niara-site`) enables ordering on solana-devnet when its chain config is
complete and `GET /v1/markets` reports `ordersAccepted` (and `settlementEnabled` for
the fills to settle). Its `.env.local` for this test (all public values):

```bash
NEXT_PUBLIC_ENGINE_URL=http://localhost:8787
NEXT_PUBLIC_SOLANA_DEVNET_RPC_URL=https://api.devnet.solana.com
NEXT_PUBLIC_SOLANA_DEVNET_PROGRAM_ID=B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v
NEXT_PUBLIC_SOLANA_DEVNET_USDT_MINT=8iWQ7VxYrkUv471vEoZ664eLwDzWinPiCJpRvcTUA24y
NEXT_PUBLIC_SOLANA_DEVNET_EXPLORER_TX=https://explorer.solana.com/tx/{tx}?cluster=devnet
NEXT_PUBLIC_SUPABASE_URL=...        # the niara-exchange-dev project URL
NEXT_PUBLIC_SUPABASE_ANON_KEY=...   # its anon key (public by design, RLS)
```

Open the site at exactly `http://localhost:3000` (the origin in `CORS_ORIGINS`;
`http://127.0.0.1:3000` is another origin and is refused). Restart `next dev` after
editing `.env.local`: `NEXT_PUBLIC_*` values are inlined at build time.

1. `scripts/fund-tester.ts <your devnet wallet>` (dry run first).
2. Start the service with its worker (above) and check `/v1/markets`.
3. `scripts/counter-order.ts --side sell --price 25 --quantity 5`, then buy from it on
   the site (the site asks the wallet to approve the exact mockUSDT and to sign the
   intent); or `--side buy` and sell into it.
4. The worker settles the match; the site shows the transaction on Solana Explorer.

## EVM testnets

`NiaraSettlement.settle` on Base Sepolia (84532), Robinhood Chain testnet
(46630) and Tempo testnet (42431). The registry, distributor and gas rules come
from the niara-contracts v1 deployments (`config/evm-testnets.json`, with each
value's source). The NiaraSettlement address comes from
`public.chains.settlement_program` only (E4a3g): the deadline version of niara-contracts
477b109, whose code hash must be listed in `src/evm/settlement-code-hashes.json`
(Base Sepolia only so far; the other chains' sends stay paused until theirs are
deployed and listed). HyperEVM testnet (998) has no deployment yet. Every EVM
entry point checks the node's chain id; ABIs are vendored in `src/evm/abi`.

- **Settlement.** The replay record (`settledMatches(bytes16)`) is read
  before every send, and `settle` is simulated before every send; gas is the
  node's estimate times the chain's multiplier (Base 1.3, Robinhood 2, Tempo
  2 with the fee paid in pathUSD as a Tempo `0x76` transaction; HyperEVM
  legacy pricing). `matchId` is the match UUID's 16 bytes.
- **Allowance check** (the EVM delegate check): at admission the wallet's
  orders and unsettled legs on a token must fit its allowance to
  NiaraSettlement and its balance together; before matching and before
  settling, each side must have approved NiaraSettlement for, and hold, its
  leg (sellers the asset, buyers mockUSDT). An uncovered resting order is
  marked `stale`.
- **Operator key.** The `niara-evm-operator` Foundry keystore, read from the
  Windows keystore directory niara-contracts uses
  (`/mnt/c/Users/<you>/.foundry/keystores/niara-evm-operator` from WSL), with
  its password from `.env`. Decrypted in memory; never printed.
- **Before enabling a chain:** review its entry in `config/evm-testnets.json`
  and set `"reviewed": true`, set `public.chains.settlement_program` to its
  NiaraSettlement (SQL, by the operator; the listing sync reads it and never
  writes it), then add it to `EVM_SETTLEMENT_CHAINS`.

```bash
# Mirror a chain's ListingRegistry listings (read-only on-chain: eth_call and
# eth_getLogs from the deployment block). Needs DATABASE_URL even for the dry run
# (it reads chains.settlement_program). Dry run first; --apply writes, and only
# once the chain is marked reviewed in config/evm-testnets.json.
node --env-file=.env scripts/sync-evm-listings.ts --chain base-sepolia
node --env-file=.env scripts/sync-evm-listings.ts --chain base-sepolia --apply
```

Applied for `base-sepolia` on 2026-11-22 (chain marked reviewed by the founder): 4
listings (tEQTY, tBOND, mockUSDT, mockBRL) from ListingRegistry events in blocks
59342255 to 62135072, and the chain's settlement contract and mockUSDT set.
Robinhood and Tempo are not reviewed or synced yet.

Re-applied on 2026-11-22 after migration `20261122120000_listing_metadata`
(blocks 59342255 to 62228279) to fill `symbol` and `name` from each token's own
`symbol()` and `name()`; the Solana devnet sync was re-applied the same day from
the mints' Token-2022 metadata. Every listing publishes both:

| Chain | Listing | `symbol` | `name` |
|---|---|---|---|
| base-sepolia | `0x0f1c…bDD7` (equity) | tEQTY | Niara Demo Equity (TEST) |
| base-sepolia | `0x4b69…B5b2` (fixed income) | tBOND | Niara Demo Bond 2030 (TEST) |
| base-sepolia | `0x4ED5…7457` (currency) | mockUSDT | Niara Mock USDT (TESTNET ONLY - NO VALUE) |
| base-sepolia | `0x2624…500B` (currency) | mockBRL | Niara Mock BRL (TESTNET ONLY - NO VALUE) |
| solana-devnet | `8LjQ…zsTo` (equity) | tEQTY | Niara Demo Equity (TEST) |
| solana-devnet | `4EBR…7Jnf` (fixed income) | tDEB | Niara Demo Debenture (TEST) |
| solana-devnet | `8iWQ…A24y` (currency) | mockUSDT | Niara Mock USDT (TEST) |
| solana-devnet | `5EVn…afjk` (currency) | mockBRL | Niara Mock BRL (TEST) |

### End-to-end on Base Sepolia (`scripts/e2e-evm.ts`)

The same shape as the Solana run, with the demo investors of the niara-contracts
Base Sepolia demo: investor B (holds tEQTY) sells 10 tEQTY to investor A (holds
mockUSDT) at 25 mockUSDT; expected fee 1.25 (50 bps, rounded up), cashback 0.25
(20% of the fee), seller receives 248.75. Writes to Base Sepolia: two approvals
(one per wallet, each paying its own gas) and the worker's `settle`. Run once on
2026-11-22, every check passed: `docs/base-sepolia-e2e-2026-11-22.md`.

Before running it: apply migration `20261120130000_cancel_reasons`; mark
`base-sepolia` reviewed in `config/evm-testnets.json`; apply the listing sync for
it; set `EVM_SETTLEMENT_CHAINS=base-sepolia`, `EVM_OPERATOR_KEYSTORE`,
`EVM_OPERATOR_KEYSTORE_PASSWORD` and the two investors' keystore passwords in
`.env`; start the service.

```bash
node --env-file=.env scripts/e2e-evm.ts --dry-run   # every read-only check, nothing sent
node --env-file=.env scripts/e2e-evm.ts             # log in ~/niara-logs/
```
