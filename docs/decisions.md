# Design decisions

Decisions this repo makes on top of the spec
(`niara-exchange-solana/EXCHANGE-MULTICHAIN-DESIGN.md`). The spec is the
source of truth; where a decision here needs the spec to change, it is
listed under "Spec edits needed" at the end. The first two rounds of proposals are
now in the spec (see "Spec edits applied").

> Testnet only: no real assets, no real money, no regulatory authorization.

## Units

- **Quantity**: asset base units (the mint's or token's smallest unit), always
  a whole number of **lots**. `lot_size` is an off-chain market parameter on
  the listing.
- **Price**: USDT base units **per lot**. The payment of a fill is
  `quantity / lot_size * price`, an exact integer, so a fill never needs
  rounding and is exactly within both limit prices. A per-whole-token price
  would need rounding on fractional fills, and rounding breaks one of the two
  limits at the boundary.
- `lot_size` is part of the signed intent: changing it would change what a
  signed price means, so the engine refuses an order whose lot size is not the
  market's, and refuses a lot change while orders rest.
- TypeScript uses `bigint`; Postgres uses `public.base_units`, an integer
  `numeric` capped at uint256 that rejects fractions instead of rounding them
  (`numeric(78,0)` would round 1.5 to 2).

## Chains

The five v1 chains (`solana-devnet`, `base-sepolia`, `robinhood-testnet`,
`hyperevm-testnet`, `tempo-testnet`) are identified by CAIP-2 ids:
`eip155:<chainId>` and `solana:<first 32 chars of the genesis hash>`. The
`chains` table holds per-chain configuration: settlement program/contract
and USDT (null until deployed), minimum order notional, and maximum intent
validity.

## Order intents (`src/intents`)

Signed fields: version, chain (CAIP-2), settlement program/contract, wallet,
side, asset, quantity, lot size, limit price, payment asset (USDT), nonce
(16 random bytes), **expiry** (unix seconds, required) and, from v2, the
**time in force** (`GTC` or `IOC`, below).

- **Versions.** Plain orders sign v2. v1 is still accepted and means `GTC`; a
  v1 intent that carries `timeInForce` is refused (v1 never signed it, so an
  unsigned field may not change what the wallet agreed to). v2 requires it.
  Icebergs sign **v3** (v2 plus `displayQuantity`, "Iceberg orders" below); a
  v1 or v2 intent that carries `displayQuantity` is refused, and is shown
  whole.

- **Solana**: a fixed, labeled UTF-8 text with the testnet notice, signed with
  `signMessage` (552 bytes for a typical intent). The verifier rebuilds the
  text from the structured intent and never parses signed text. Strict
  ed25519 (`zip215: false`), like the Ed25519 program's `verify_strict`. v2
  changes the first line to `Niara Exchange order intent v2` and adds one line
  after the limit price: `Time in force: GTC (rests in the book until filled,
  cancelled or expired)` or `Time in force: IOC (fills now up to the limit
  price; the rest is cancelled)`. A v1 text is unchanged.
- **EVM**: EIP-712. Domain `{ name: "Niara Exchange", version: "1", chainId,
  verifyingContract: NiaraSettlement }`; type
  `OrderIntent(address wallet,uint8 side,address asset,uint256 quantity,uint256 lotSize,uint256 limitPrice,address paymentAsset,bytes16 nonce,uint64 expiresAt)`
  with `side` 0 = buy, 1 = sell (v1). v2 appends `uint8 timeInForce`
  (0 = GTC, 1 = IOC):
  `OrderIntent(address wallet,uint8 side,address asset,uint256 quantity,uint256 lotSize,uint256 limitPrice,address paymentAsset,bytes16 nonce,uint64 expiresAt,uint8 timeInForce)`.
  Same primary type name and domain (domain `version` stays `"1"`: the
  contract did not change); the type hash differs, so a v1 and a v2 digest
  never coincide. Only 65-byte, `v` 27/28, low-s signatures, as OpenZeppelin
  `ECDSA`.
- **No contract change.** Neither `niara_exchange::settle` nor
  `NiaraSettlement.settle` verifies intents today (the operator is the
  documented trust assumption of spec §3.6), so a new signed field changes no
  program or contract. The on-chain signed-intents milestone must rebuild both
  versions (v1 and v2 texts, both type hashes).
- **Amounts** must fit the on-chain width: u64 on Solana (including the
  notional, which becomes `payment_amount`), uint256 on EVM. In JSON they are
  decimal strings only.
- **Expiry window**: the server refuses `expiresAt <= now` and
  `expiresAt > now + chains.max_intent_validity_secs` (default 30 days, the
  same as the P2P deal limit `MAX_DEAL_DURATION_SECS`).
- **Nonce**: unique per (chain, wallet) (`orders` unique constraint), so a
  signed intent can enter the book only once.
- `admitOrderIntent` is the order service's gate (below). Market checks
  (approved equity, lot size, minimum notional) stay in the engine.

## Cancellation (`src/intents/cancel.ts`)

A wallet cancels one of its orders by signing the order's chain, settlement
program/contract, wallet and **nonce**. The nonce is unique per
(chain, wallet), so it names exactly one order, ever: the cancellation needs
no nonce or expiry of its own, and replaying it only re-cancels a cancelled
order.

Its version is its own (`CANCEL_VERSION = 1`), not the order intent's: a
cancellation names the order by nonce, which is the same in every intent
version, so the v1 cancellation cancels v1 and v2 orders alike and did not
change with v2.

- **Solana**: `signMessage` text, verified like the order intent (rebuilt from
  the structured cancellation, strict ed25519). Its first line differs from
  the order intent's, so neither text can be taken for the other:

  ```
  Niara Exchange cancel order v1
  TESTNET ONLY: no real assets, no real money.

  Chain: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1
  Program: <program id>
  Wallet: <wallet>
  Order nonce: <32 lowercase hex chars>
  ```
- **EVM**: EIP-712 with the order intent's domain and
  `CancelOrder(address wallet,bytes16 nonce)`; same signature rules (65 bytes,
  `v` 27/28, low `s`). The digest never equals an order intent's.
- `admitCancelIntent` checks the chain configuration (program) and the
  signature; the service then looks the order up by (chain, wallet, nonce).
- **Off-chain only.** The service takes the order out of the book. Until
  `settle` verifies intents on-chain (spec §3.6), the on-chain guarantee that
  a cancelled order never settles is the wallet revoking its delegate or
  allowance. An on-chain `cancel_intent` belongs to the on-chain
  signed-intents milestone, not to this one.
- **Recorded** (migration `20261120130000_cancel_reasons`): every path that
  takes an order out of the book writes `orders.cancel_reason`, in the same
  transaction as the new status:

  | Reason | Status | Written by |
  |---|---|---|
  | `by_wallet` | cancelled | `POST /v1/orders/cancel`; `cancel_signature` holds the wallet's signature exactly as sent |
  | `self_trade_prevention` | cancelled | the engine, newest order of a wallet that would trade with itself |
  | `below_min_notional` | cancelled | the engine, remainder or next match below the minimum |
  | `ioc_unfilled` | cancelled | the engine, the unmatched remainder of an IOC order (migration `20261124120000`) |
  | `settlement_changed` | cancelled | the service, an order admitted under another settlement program/contract than its chain's current one (migration `20261219120000`, E4a3h) |
  | `expired` | expired | the expiry sweep, matching, or a failed match |
  | `stale` | stale | the delegate check, or a failed match (`match_reversals`) |

  The reason follows the status (table check); the signature is present
  exactly for `by_wallet`. The signed message is not stored: it is rebuilt
  from the order (chain, wallet, nonce), the chain's settlement
  program/contract and the cancellation version (1), as for the order intent. Once
  written, the signature never changes and the reason changes only from
  `stale` (a stale order can still be cancelled by its wallet, and becomes
  `by_wallet`). The service derives the reason from the engine's events
  (`closingOf` in `src/service/persist.ts`); the engine is unchanged. Neither
  column is readable by `anon`/`authenticated`.

## Matching engine (`src/engine`)

- Deterministic: no clock, no randomness, no I/O. The caller passes `now` and
  the match id generator (`randomMatchId`, a CSPRNG UUID v4, in production).
  The engine checks that each id is a fresh UUID v4, which also rules out the
  all-zero id (`ZeroMatchId` on-chain).
- Price-time priority, where time is arrival order in the engine (`seq`), not
  wall-clock time. A fill trades at the **maker's** limit price.
- **Self-trade prevention: cancel newest.** When an incoming order would cross
  a resting order of the same wallet, the incoming order's remainder is
  cancelled (after filling better-priced orders of other wallets) and the
  resting order stays. The book therefore never crosses.
- **Settlement margin** (60 s by default): an order is accepted and matched
  only while `expiresAt - now > margin`, so a match leaves time to settle. A
  match's `expiresAt` is the earlier of its two orders' expiries.
- Only `approved` `equity` markets take orders. `fixed_income`, `credit` and
  `currency` (P2P escrow) are refused with `not_order_book_asset`. A
  suspended market keeps its resting orders, which match again after
  reinstatement.
- `markStale` takes an order out of the book when the on-chain delegate or
  allowance no longer covers it (spec §3.5). The on-chain check runs outside
  the engine.
- **Minimum order notional** (spec §9.12 item 1), per chain: an order below
  it is refused at entry; a match below it is never made; a remainder below
  it, valued at its own limit price, is cancelled (`below_min_notional`)
  instead of resting. When the next match would fall below the minimum, the
  order whose remainder limits that match is cancelled: the resting order
  (matching then continues with the next one; this happens to an order left
  below a raised minimum) or the incoming order (matching stops; a buyer whose
  remainder is worth less than the minimum at the best ask). The engine never
  skips the best price to reach a larger match. **Final** (confirmed by the
  founder on 2026-11-20).
- **Time in force**: a `GTC` order's remainder rests; an `IOC` order matches
  at once up to its limit and its remainder is cancelled (`ioc_unfilled`).
  Details in "Time in force and market orders" below.
- **Iceberg** (`displayQuantity`, GTC only): only a visible slice rests; a
  used-up slice is refreshed at the same price with a new time priority.
  Price-time priority uses each order's priority (its `seq`, or the sequence
  of its latest slice). Details in "Iceberg orders" below.
- **Restart**: `restore` rebuilds the books from the non-terminal orders in
  their original `seq`, with their fills, on a fresh engine; `exportState`
  returns everything that decides future behavior (markets, each book's
  priority order, live orders, next sequences).

## Schema (`supabase/migrations`)

- Tables `chains`, `listings`, `orders`, `matches`, `settlements`; enums for
  asset class, listing, order, match and settlement status;
  `settlements.match_id` unique; composite foreign keys keep orders, matches
  and settlements on one market and chain.
- Triggers keep signed order fields immutable, keep fills monotonic and
  terminal statuses terminal, and re-check every match (sides, market, no
  self-trade, price within both limits, `payment_amount * lot_size =
  quantity * price`, UUID v4 id).
- RLS on every table. `anon`/`authenticated` read `chains`, approved
  equity/currency listings, and the price-level columns of live orders
  (`order_book` view, `security_invoker`), never wallets, ids, nonces or
  signatures. They write nothing. The service role (the order service, which
  verifies the signatures, and later the worker) inserts and updates; nobody
  deletes.
- Tested against PGlite 0.4.6 (Postgres 17.5 in WASM, in process).
- `20261116120000_exchange_schema` is applied to the remote
  `niara-exchange-dev` (by the founder, through the Supabase dashboard
  tooling, not from this repo). `20261116130000_fk_indexes` (indexes covering
  the composite foreign keys `matches (chain_id, asset)` and
  `settlements (match_id, chain_id)`) is applied too (by the founder; seen
  on the remote on 2026-11-16). This repo never applies migrations to the
  remote.

- **`20261122120000_listing_metadata`** (site item 6): `listings.symbol`
  and `listings.name`, nullable text, filled by both listing syncs from the
  token's own on-chain metadata (the Token-2022 `TokenMetadata` extension of
  a Solana mint, `symbol()` and `name()` of an EVM token). Never guessed and
  never taken from the config files (whose `symbol` stays a review label,
  printed next to the on-chain one when they differ). Checks: trimmed, no
  control characters, 1–32 characters for the symbol and 1–128 for the
  name; a published value outside them is stored as null and reported by
  the sync. Display only: a symbol is not unique, the address is the
  identity. Anon reads them through the existing table-level grant and row
  policy. The order service requires it (it refuses to start, naming it,
  until it is applied). **Ready for the founder to apply; not applied by
  this repo.** After applying it, re-run both syncs with `--apply` to fill
  the columns.
- Solana metadata kept outside the mint (a `MetadataPointer` to another
  account, or Metaplex) is not read, the same as the site's reader; such a
  listing gets null symbol and name. Which devnet mints carry the extension
  is not checked here (no chain access); the sync's dry run shows it.

## Order service (`src/service`)

- **One Node process, one instance.** Hono HTTP API: `POST /v1/orders`
  (`{ intent, signature }`), `POST /v1/orders/cancel`
  (`{ cancel, signature }`), `GET /v1/orders?chain=&wallet=`,
  `GET /v1/orders/:id`, `GET /v1/matches?chain=&wallet=`,
  `GET /v1/matches/:id`, `GET /v1/trades/:chain/:asset`, `GET /v1/markets`,
  `GET /v1/books/:chain/:asset`, `GET /health`. Amounts are decimal strings
  in JSON.
- **Single instance, enforced.** On start the service takes a session-level
  Postgres advisory lock (`pg_try_advisory_lock(hashtextextended(
  'niara-exchange-engine/order-service', 0))`) on its only database
  connection; a second instance finds it taken and refuses to start. The lock
  lives as long as the connection: if the connection drops, the process exits
  (another instance may already hold the lock) and its supervisor restarts
  it. The transaction pooler (Supabase port 6543) cannot hold a session lock
  and is refused by the configuration.
- **One transaction per state change.** Each change runs under one
  in-process mutex and in one transaction as `service_role`: the database
  checks (nonce, open orders), the engine call, then the order, its matches
  and every order it changed are written together. The engine is in memory,
  so a failed write leaves it ahead of the database: the service then answers
  503 to everything and the process exits; the restart rebuilds from the
  database, and the same signed intent can be submitted again (its nonce was
  not consumed).
- **Chain reads out of the lock (E4a3).** That mutex is held only for the book
  mutation and its write, never for a chain read: one slow RPC call must not
  stall matching. An order's aggregate coverage is read on-chain first,
  tagged with the slot (Solana) or block (EVM) it reflects, then recomputed
  from the engine and the database and checked under a per-(chain, wallet,
  mint) lock; the maker checks run outside the mutex and the book is looked at
  again under it (a maker the order would now reach unchecked is checked
  first). No time-of-check/time-of-use gap: the settlement worker records each
  settlement, with its landing slot, in an in-memory ledger before writing it;
  snapshots are read at that slot or later, and one taken while a settlement
  of its wallet and mint was recorded is read again, as is one older than
  `SNAPSHOT_MAX_LAG_SLOTS` / `SNAPSHOT_MAX_LAG_BLOCKS` behind the newest seen
  or `SNAPSHOT_MAX_AGE_SECS`; after 3 reads the order is refused (503
  `chain_unavailable`). The sweep uses the same snapshot check
  (`src/service/coverage-snapshot.ts`).
- **The exposure read is atomic, and the database must say it serializes
  (E4a3b).** An admission's exposure has two halves: resting orders (the
  in-memory engine) and unsettled legs (the database). `committed()` reads
  both without the global mutex. A fill moves a need from the first half to
  the second, so a read made between `engine.place` and the match row's
  commit would count it in neither. That cannot happen because (1) the
  database serializes: one connection, and a query or transaction called
  while a transaction is open waits for it (`pg.ts` queues every call;
  PGlite in the tests takes the same lock for a query as for a transaction);
  and (2) every engine mutation runs inside a transaction callback
  (`exclusive` / `inTransaction`) with its writes, and the exposure is read
  inside one too. A mutation and an exposure read therefore never overlap.
  (1) is now explicit: `Database.serialized: true` (pgDatabase, the PGlite
  test database), and `OrderService` refuses a database without it
  (`UnserializedDatabaseError`, pointing to
  `src/service/coverage-snapshot.ts`). Audited mutation paths, all inside a
  transaction callback: placement (`placeChecked`: stale makers, then
  `place`), cancellation (`cancelOrder`), `markStale` (the sweep's verdicts),
  expiry (`sweepExpired`), the W6 cancellations (at admission, the re-check
  endpoint, the sweep, `failMatch`), match reversal (`failMatch`), market
  updates (`refreshMarkets`). The rebuild reads in one transaction and fills
  a new engine before the service exists. The audit found one read that did
  not follow the rule: the sweep's `staleUncovered` read the engine outside
  any transaction, then the database. A placement queued ahead of that read
  could run in between, so the same 5M counted as a resting order and as its
  unsettled leg, and an innocent order was staled. It now reads both halves
  in one transaction, like admission, and checks the snapshot after that read
  (as admission does).
- **An unknown landing slot is never replaced (E4a3b).** The ledger takes a
  settlement only at its real landing slot (Solana: `getSignatureStatuses`
  with `searchTransactionHistory`; EVM: the receipt's block). The E4a3 code
  used the newest slot seen when that read answered null or failed. That
  slot can be lower than the real one, and a lagging node's snapshot taken
  between the two (within the lag bound) still held the settled tokens while
  the database no longer counted the leg: exposure under-counted, and an
  order admitted that could not settle. Now an unknown slot records nothing,
  and the worker does not write the match settled: its rows stay as they were
  (`pending` or `settling`, still in the exposure). The result is `deferred`,
  the rest of the poll's drain skips the match (so it neither spins nor holds
  back the matches behind it), and the next poll finds it settled on-chain
  again and reads the slot again. A transaction that landed is never marked
  failed for this. Each poll logs `landing_slot_unknown` (`level: warn`);
  after `WORKER_MAX_ATTEMPTS` polls it logs `landing_slot_unresolved`
  (`level: error`) on every poll until the slot is read. The match stays
  unsettled for as long as that takes, by choice: an unsettled leg makes
  admission refuse more (safe), while a settled leg on a guessed slot can
  make it admit what cannot settle. The lines name the RPC by its host only
  (`rpcHost`, kept by the log redaction like `tls_upstream`); every URL in the
  error text is masked.
- **Server role.** The service connects to Postgres directly and runs every
  transaction after `set local role service_role`, so the migration's grants
  apply to it (insert and update, never delete). The login role must be a
  member of `service_role` (checked on start). The Supabase service role key
  (a REST credential) is not used.
- **Sequences.** `orders.seq` and `matches.seq` store the engine's arrival
  and match sequences (`overriding system value`), so the database and the
  engine share one time priority and the next sequences continue from the
  stored maxima after a restart.
- **Addresses.** The engine works with checksummed EVM addresses (as
  admission returns them). `orders.asset` and `matches.asset` reuse the
  listing's stored spelling, because they reference `listings` by foreign key.
- **Abuse limits.** Nonce unique per (chain, wallet), checked before the
  engine and by the unique constraint (409); at most
  `MAX_OPEN_ORDERS_PER_WALLET` non-terminal, unexpired orders per wallet and
  chain (429); request bodies above `MAX_BODY_BYTES` refused before parsing
  (413). Bad signatures get 401, other admission refusals 422.
- **Public book**: price levels of matchable orders only (an order within the
  settlement margin of its expiry is hidden before the sweep), never wallets,
  order ids or nonces.
- **Housekeeping.** Timers sweep expired orders (`EXPIRY_SWEEP_SECS`) and
  re-read chains and listings (`MARKET_REFRESH_SECS`); a lot size change while
  orders rest is refused and logged.
- **Settlement** is the worker's (below), in the same process; with
  `WORKER_ENABLED=off`, matches stay `pending`.
- **A wallet's orders** (`GET /v1/orders?chain=&wallet=&limit=&before=`,
  site item 2): every status, newest first by `seq`, pages of 50 (at most
  100; `before` is the previous page's last `seq`, `next` is null on the last
  page). Each order carries its nonce (what a signed cancellation names),
  `cancelReason`, the failed-match counters and `createdAt`; never the intent
  or cancellation signature. The wallet is matched in its canonical spelling
  (checksummed on EVM).
  **Unsigned, testnet only.** Anyone can list any wallet's orders by
  address. On testnet that is accepted: nothing of value is at stake, and a
  settled trade's wallets and amounts are public on-chain anyway. **A mainnet deployment must require the
  wallet's sign-in** (a short-lived, wallet-signed read token) for this
  endpoint and for `GET /v1/matches?chain=&wallet=`: a wallet's resting
  orders, limit prices, expiries and nonces, tied to its address, show what
  it is about to trade and help front-run it, which the public book (price
  levels only, no wallets) does not.
- **One order** (`GET /v1/orders/:id`, site item 3): read from the
  database, so it answers any status and orders the engine no longer holds
  after a restart; the order (as in the wallet list), its `matchIds`, and its
  matches oldest first with their settlement (status, attempts, tx hash,
  error, `settledAt` once confirmed). Matches carry order ids, never wallets.
  Public by id: order ids are random UUID v4s handed to the wallet at
  placement.
- **A wallet's matches** (`GET /v1/matches?chain=&wallet=&limit=&before=`,
  site item 4): the matches where the wallet bought or sold, newest first,
  paged like the orders; each with the wallet's `side`, `role` (maker or
  taker) and `orderId`, the match terms, and the settlement with the same
  fields as `GET /v1/matches/:id` (status, attempts, tx hash, error), so a
  fill that happened after the site's tab closed still shows its explorer
  link. No counterparty wallet. Unsigned on testnet, sign-in on mainnet (as
  the orders above).
- **Trades of a market** (`GET /v1/trades/:chain/:asset?limit=&before=&since=`,
  site item 5): matches confirmed on-chain only (match `settled`, settlement
  `confirmed`), newest first, pages of 100 (at most 500); each with
  `matchedAt` (the trade time, for candles), `settledAt`, price, quantity,
  payment amount, taker side and tx hash. No wallets and no order ids: the
  same public data a block explorer shows. `since` (unix seconds) keeps
  trades matched at or after it. A matched but unsettled match is not a
  trade: it may still fail and be reversed.
- **Markets** (`GET /v1/markets`, site items 7 and 8): every v1 chain, from
  the service's catalog (as last read from `chains` and `listings`, re-read
  every `MARKET_REFRESH_SECS`; no database read per request): its CAIP-2
  id, settlement program, quote asset (with decimals, symbol and name when
  it is listed), minimum notional, intent validity, `ordersAccepted`
  (program and quote asset configured) and `settlementEnabled`, and its
  markets (approved equity listings: asset, on-chain symbol and name,
  decimals, lot size). `settlementEnabled` is derived from the worker: true
  exactly for the chains the running worker holds an adapter for, i.e.
  Solana devnet plus `EVM_SETTLEMENT_CHAINS` (each marked reviewed in
  `config/evm-testnets.json`, which the service checks on start), and false
  everywhere with `WORKER_ENABLED=off`. A chain with `ordersAccepted` but
  not `settlementEnabled` matches orders whose matches stay `pending`.
- **CORS** (for the Niara site, `niara-site/docs/engine-changes-needed.md`
  item 1). Only the exact origins in `CORS_ORIGINS` (comma-separated
  `scheme://host[:port]`; `http://localhost:3000` for now, the Vercel domain
  once deployed) get `Access-Control-Allow-Origin`, echoed back with
  `Vary: Origin`; `*`, wildcards and anything with a path are refused by the
  configuration. Methods `GET, POST, OPTIONS`, request header `content-type`,
  no credentials (the API has no cookies or sessions), preflights cached
  600 s. The headers are set on every response, errors included, so the
  browser can read a 4xx body. CORS only limits browsers: it is not access
  control, and every endpoint stays safe to call from anywhere.

## Configuration (`src/config.ts`, `.env.example`)

Environment variables only (`npm start` runs `node --env-file=.env`):
`DATABASE_URL` (required, secret), `HOST`, `PORT`, `MAX_BODY_BYTES`,
`MAX_OPEN_ORDERS_PER_WALLET`, `SETTLEMENT_MARGIN_SECS`, `EXPIRY_SWEEP_SECS`,
`MARKET_REFRESH_SECS`, `SOLANA_RPC_URL` (optional, devnet only),
`DELEGATE_CHECK`, `WORKER_ENABLED`, `SOLANA_OPERATOR_KEYPAIR` (a path),
`WORKER_POLL_SECS`, `WORKER_MAX_ATTEMPTS`, `SETTLE_DEADLINE_MARGIN_SECS`,
`CORS_ORIGINS`. The service refuses to start when a `NEXT_PUBLIC_*` variable names a server
secret (service role, password, database URL, private or operator key,
keypair, JWT secret) or contains the database URL, its password,
`SUPABASE_SERVICE_ROLE_KEY` or a private RPC URL. Logs never show any part of
the database URL.

## Tooling

TypeScript 7.0.2 (strict), vitest 5.0.5 with one worker, fast-check 4.10.2,
@noble/ed25519 3.2.0, @scure/base 2.4.0, viem 2.57.14, pg 8.23.1,
hono 4.13.16, @hono/node-server 2.1.6 (the first release with the fixes for
GHSA-qv5m-9pm6-hqp3 and GHSA-jpvv-r467-5p4w), all pinned exactly; new
packages are at least two weeks old when added. vitest's hook timeout is
240 s: PGlite takes up to a minute to start in a worker on the dev machine.
`.npmrc` sets `legacy-peer-deps` because npm 10 crashes resolving vitest 5's
optional peer chain; `vite` and `@types/node` are pinned directly instead.

**Test isolation after a timeout (E4a3c).** When a test times out, vitest moves on
while the test's promise keeps running. In the E4a3b baseline, a placement from the
timed-out first test of `service.test.ts` ran into the next test's reset. Each
engine numbers its orders from seq 1, so the late placement and the next test's
both wrote seq 1. The second one hit `orders_seq_key`, its service went fatal, and
the next test got a 503. The fix is in the components, not in the tests:
`OrderService`, `SettlementWorker` and `Sweeper` count their in-flight operations
(`src/service/in-flight.ts`) and have `close(timeoutMs)`. `close` refuses new
operations, waits for the running ones, and throws `DrainTimeoutError`, naming
them, past the bound. Once the drain has timed out (E4a3d: not before, so that a
graceful shutdown lets the running placements finish), the service starts no
transaction (503 `stopping`, rolled back, not fatal, also for a transaction that
was already waiting for the connection). The worker picks no new match and starts no new
attempt. Every test file that starts one closes it in `afterEach`
(`test/helpers/teardown.ts`, 30 s per component). A stall longer than that fails
the teardown loudly, and the stalled operation can still write nothing.
`test/service/teardown-isolation.test.ts` proves it with a placement stalled past
its test's timeout. `src/service/main.ts` does not call `close` yet: production
shutdown is unchanged.

**Hermetic tests, explicit sibling checks (E4a3h).** No test reads another
repository's working tree, the home directory or a `/mnt` path, or runs a
subprocess (`test/vendored.test.ts` scans `test/`). The checks that did are now
these:
- the niara_exchange IDL against `~/niara-exchange-solana` (`codec.test.ts`);
- the NiaraSettlement ABI and its runtime-code fixture against niara-contracts'
  build output (`evm-adapter.test.ts`, `settlement-code.test.ts`). Both used to
  return early when the repository was absent;
- the two niara_exchange binaries (`niara-exchange-program.test.ts`);
- the niara_wallet build and registry (`niara-wallet-program.test.ts`);
- the niara_wallet IDL through `git show` (`niara-wallet-idl.test.ts`).

Each artifact is compared with the hash and source commit recorded in
`vendored.json`. The comparison with the sibling repositories moved to
`scripts/check-vendored.sh` (read only, paths from `NIARA_*_DIR`). It also runs the
exchange program guard's classification on both real binaries, as deployed and
zero-padded. It runs before every vendoring and every deploy
(`docs/deploy-railway.md` §7). A skipped test used to pass silently on a machine
without the siblings; now the suite means the same everywhere, and a missing sibling
is an explicit `ABSENT`.

**Property test timeouts (E4a3h).** The 300-run "no overfill" property once took
5.5 s under load, past vitest's default 5 s. Every property test of 100 or more
fast-check runs (21 tests; fast-check's default is 100) now has an explicit timeout
from `test/helpers/property-timeouts.ts`, declared through `propIt`
(`test/helpers/property-it.ts`). A name missing from the table throws at collection,
and `test/property-timeouts.test.ts` fails if a property of 100 or more runs uses a
plain `it`. Run counts are unchanged.

- **Measured** on 2026-12-19 under `mem-cap.sh`, one vitest at a time, with vitest's
  timeout lifted (`--testTimeout=600000`) so that a slow run is measured instead of
  cut at 5 s. Each test ran 20 times by itself (`vitest run <file> -t <name>`) and 20
  times inside the full suite (the suite's own configuration: one fork worker, no file
  parallelism, run as two shards). `scripts/measure-property-tests.ts` takes and
  tabulates the samples; the samples and reports are in `~/niara-logs/e4a3h-c`.
- **What the data shows.** Medians run from 6 ms to 1 s, and most worst cases sit
  within 1.3× the median. Five samples were far slower: 8.7 s and 11.1 s alone (tests
  6 and 13), and 4.8 s, 5.0 s and 1.8 s for the three wallet layouts, back to back in
  one suite run. Two earlier runs of test 13, capped at 5 s, timed out back to back.
  These slow runs came at separate moments, and hit whichever test was running. The
  inputs are not the cause: 18 000 generated command sequences of the engine
  properties (60 seeds × 300 runs through their shared `run`) each ran in under 27 ms,
  and 60 000 inputs of the minimum-notional property passed in 67 s. The machine (WSL on the 8 GB laptop) stalls for up to 10.3 s; dmesg shows
  no cause at those times. A timeout of 3× a test's own worst would leave the tests
  no stall happened to hit (most of them) below the length of a stall.
- **The rule.** timeout = ceil(3 × worst) seconds. "Worst" is the larger of the
  test's worst observed time (alone or in the suite) and its slower median plus the
  longest stall seen in any measurement (10 284 ms: the largest excess of a sample
  over its test's median). The multiple 3 covers a stall up to about three times the
  longest one seen. A hung property then fails after about 31 to 34 s instead of 5 s.

  | # | Property test | Runs | Alone p50 / max (ms) | Suite p50 / max (ms) | Worst observed (ms) | Timeout (s) |
  |---|---|---|---|---|---|---|
  | 0 | engine/engine.property.test.ts: no overfill: each order's fills sum to its filled quantity, and net... | 300 | 654 / 708 | 656 / 802 | 802 | 33 |
  | 1 | engine/engine.property.test.ts: price within both limits, exact payment, USDT quote | 300 | 638 / 799 | 478 / 628 | 799 | 33 |
  | 2 | engine/engine.property.test.ts: quantity conservation: quantity = filled + remaining for every orde... | 300 | 672 / 835 | 432 / 496 | 835 | 33 |
  | 3 | engine/engine.property.test.ts: no self-match, and the book never crosses | 300 | 620 / 822 | 365 / 407 | 822 | 33 |
  | 4 | engine/engine.property.test.ts: only approved equity markets match; every match id is a unique UUID... | 300 | 556 / 637 | 359 / 419 | 637 | 33 |
  | 5 | engine/engine.property.test.ts: determinism: the same input sequence always gives the same matches ... | 300 | 960 / 1075 | 739 / 797 | 1075 | 34 |
  | 6 | engine/engine.property.test.ts: determinism holds apart from the ids: other id seeds change only th... | 100 | 537 / 8684 | 216 / 263 | 8684 | 33 |
  | 7 | engine/engine.property.test.ts: minimum notional: no match below the market's minimum, and no remai... | 300 | 630 / 674 | 356 / 403 | 674 | 33 |
  | 8 | engine/engine.property.test.ts: reversals: every order's released + voided equals its reversed matc... | 300 | 611 / 660 | 409 / 468 | 660 | 33 |
  | 9 | engine/engine.property.test.ts: IOC: never rests in the book, after any command (placement, release... | 300 | 571 / 636 | 374 / 416 | 636 | 33 |
  | 10 | engine/engine.property.test.ts: IOC: never fills beyond its signed limit price | 300 | 508 / 620 | 322 / 368 | 620 | 33 |
  | 11 | engine/engine.property.test.ts: IOC: its unfilled remainder is always cancelled at placement, as io... | 300 | 627 / 718 | 431 / 500 | 718 | 33 |
  | 12 | engine/engine.property.test.ts: iceberg: a resting slice is always a positive part of min(display, ... | 300 | 512 / 679 | 330 / 366 | 679 | 33 |
  | 13 | engine/engine.property.test.ts: iceberg: never a match above its visible slice while it rests, GTC ... | 300 | 839 / 11122 | 381 / 432 | 11122 | 34 |
  | 14 | engine/restore.test.ts: the rebuilt state equals the state before the restart, and both eng... | 200 | 183 / 506 | 160 / 287 | 506 | 32 |
  | 15 | intents/market-order.test.ts: rounds so the cap never exceeds the slippage, and never crosses bel... | 500 | 38 / 70 | 49 / 59 | 70 | 31 |
  | 16 | intents/market-order.test.ts: is exactly what the service checks at admission (orderNeed on the w... | 100 | 10 / 14 | 6 / 9 | 14 | 31 |
  | 17 | solana/niara-wallet-idl.test.ts: window (806 bytes): every encodable wallet decodes to its id, passk... | 200 | 200 / 268 | 243 / 4788 | 4788 | 32 |
  | 18 | solana/niara-wallet-idl.test.ts: day_counter (534 bytes): every encodable wallet decodes to its id, ... | 200 | 184 / 239 | 153 / 4981 | 4981 | 32 |
  | 19 | solana/niara-wallet-idl.test.ts: legacy (313 bytes): every encodable wallet decodes to its id, passk... | 200 | 170 / 239 | 129 / 1807 | 1807 | 32 |
  | 20 | units.test.ts: round-trips | 100 | 8 / 9 | 7 / 9 | 9 | 31 |

  To measure again (one heavy process at a time):
  `mem-cap.sh node scripts/measure-property-tests.ts alone 20`; the suite runs with
  `vitest run --shard=k/2 --testTimeout=600000 --reporter=default --reporter=json
  --outputFile.json=<file>`, then `... suite <files>` and `... table`, which prints the
  timeouts to copy into the table.

## Solana devnet settlement (`src/solana`, `src/adapters`, `src/worker`)

- **The deployed niara_wallet program is checked (E4a3b).** As Niara Wallet
  does (`GET /api/program`), the engine reads the program's ProgramData at
  start (after the TLS policy, before listening) and every
  `NIARA_WALLET_PROGRAM_CHECK_SECS` (default 3600 s; 2 RPC calls per check,
  about 650 KB, its own setting rather than the sweep's budget). It hashes
  the binary exactly as the wallet's `scripts/record-program-binary.ts`
  records builds: skip the 45-byte header, trim the trailing zero padding,
  sha256. It compares the result with `src/solana/niara-wallet-programs.json`
  (vendored from the wallet's `program-binaries.json`; today
  `w7j-2026-12-16`, `e74be95a…45ee`, 648249 bytes; the wallet repo's own
  build hashes to it). A known build logs `niara_wallet_program` with its
  label. An unknown build, or a read that fails or times out (15 s), logs
  `niara_wallet_program_unknown` (`level: warn`, with the hash and size when
  read) and adds `niaraWalletProgram` to `/health`, whose status does not
  change. The service keeps serving because the Wallet and DelegationRecord
  decoders already answer 503 for a layout they do not know. A new wallet
  build means a new entry in the vendored list, after its layouts are
  checked.

- **IDL, not hand-written layouts.** The `niara_exchange` IDL is vendored in
  `src/solana/idl` (a test checks it equals the Solana repo's build, whose
  bytes match the program deployed on devnet). A small Borsh codec driven by
  the IDL encodes `settle` and decodes `Config`, `Listing` and the `Settled`
  event; it throws on any IDL type it does not know. `@anchor-lang/core` and
  `@solana/spl-token` are not used: spl-token pulls `bigint-buffer`
  (GHSA-3gc7-fjrx-p6mg, no fix). Only `@solana/web3.js` 1.98.4, whose
  remaining advisories are moderate and transitive (`jayson` →
  `stream-json`, `uuid`).
- **Devnet only.** Every Solana entry point (adapter, sync, e2e, service)
  checks the RPC's genesis hash and refuses anything but devnet.
- **Adapter.** `settle(match_id = the 16 bytes of the match UUID,
  asset_amount = quantity, payment_amount)`, between the parties'
  associated token accounts (the intent names wallets, not token accounts).
  Order per match: if `["settled", match_id]` exists, nothing is sent and the
  transaction that created it is returned (`alreadySettled`; the oldest
  successful signature of the record); else build, sign (operator only),
  **simulate** (a failed simulation is never sent), send once, confirm. A
  retry after an ambiguous confirmation starts again from the record check.
  Program errors map to the IDL's name and message (`DelegateNotSet (6025):
  Token account has not delegated to the vault authority`); Anchor
  constraint errors are read from the logs; an "already in use" record means
  settled; RPC trouble (and unknown RPC errors) and `Config.paused` are
  transient. The adapter refuses an operator key that is not
  `Config.settlement_operator`.
- **Operator key.** A path in `SOLANA_OPERATOR_KEYPAIR`; the file must be
  outside the repository and mode 600; errors never quote it; it is never
  logged.
- **Delegate check (spec §3.5), both legs.** `settle` moves both legs
  through the vault PDA, so a sell order is covered by its asset account
  (delegate = vault, delegated and balance ≥ remaining) and a buy order by
  its USDT account (≥ remaining / lot × limit price). At admission (E4a2):
  the new order, its wallet's live orders and unsettled match legs on the
  same mint must fit min(delegated, balance) together (422
  `allowance_not_covered` / `allowance_exceeded` / `balance_too_low`; this
  replaced the per-order `delegate_not_covered`). Before matching: the resting
  orders it would cross are checked best first until enough covered quantity
  is found, and uncovered ones are marked `stale` in the same transaction as
  the placement. If the chain cannot be read the order is refused (503), not
  matched unchecked. Before settling: the worker checks the match's two
  needs; an uncovered order is marked stale and the match fails. The checks
  before matching and settling are per order (one maker, one leg); the
  aggregate is checked at admission and by the sweep (`SWEEP_SECS`: newest
  orders stale first until the rest fits).
- **Worker.** In the order service process (the advisory lock makes it the
  only one). Oldest match first (`pending`, or `settling` after a crash). Per
  match: (1) already settled on-chain? confirm, send nothing (this comes
  first: after a crash mid-send the delegation is already consumed, and a
  coverage check would fail a settled match); (2) fail if `expires_at` has
  passed, or is less than `SETTLE_DEADLINE_MARGIN_SECS` (90 s) away: a sent
  transaction can land up to a blockhash lifetime later, and spec §2 says a
  match never settles after `expiresAt`, which the chain does not check yet;
  (3) delegate check; (4) `settling` + attempt recorded, adapter call;
  (5) `settled` + `confirmed` (tx hash), or `failed` + readable error.
  Transient errors: exponential backoff 2 s doubling, capped at 60 s, at
  most `WORKER_MAX_ATTEMPTS` (6) rounds, each restarting at (1); after the
  last, one final on-chain check before failing. One match at a time, in
  order (a retrying match holds the ones behind it). Before (5) writes
  `settled`, the landing slot goes into the admission ledger; a match whose
  slot is unknown is `deferred` instead: left unsettled, skipped for the rest
  of the poll, read again on the next one (E4a3b, above).
- **Never twice:** one worker; the record check before every send; the
  adapter's own check; the program's `init` of the record; the unique
  `settlements.match_id`.
- **Listing sync.** Reads the program's `Listing` accounts (read-only),
  upserts the Approved ones with a lot size from the reviewed
  `config/solana-devnet.json` (none is guessed: a listing without one is
  skipped), updates the status of mirrored ones that are no longer
  Approved, and sets `chains.settlement_program` and `chains.quote_asset`
  (checked against `Config.fee_mint`). Dry run by default; `--apply` writes
  only when the config is marked reviewed; a lot size never changes while
  the market has live orders. `listings.tx_hash` is left null: reading
  accounts does not say which transaction changed them.
- **Secrets in logs.** No part of `DATABASE_URL` is logged (the startup log
  says "set, not shown"), and every logged error goes through
  `redactSecrets` (URL, user, host, password, a private RPC URL and its
  query values, the service key): driver errors can quote them.

- **The settlement id is recorded before the broadcast (E4a3d).** A kill
  between the broadcast and the write of the transaction's id left `tx_hash`
  null, and the next start sent a second transaction for a match whose first
  one was still in flight. Now the adapters report the id once the transaction
  is signed (`onSigned`): the Solana signature, or keccak256 of the signed EVM
  bytes. The worker stores it before anything is broadcast. No migration:
  `settlements.tx_hash` already existed. (E4a3d decided a restarted attempt's
  finality by its age, 300 s on Solana and 600 s on EVM; E4a3e replaced that
  with chain data only, below.) Details and file:line evidence:
  `docs/settlement-idempotency.md` §4.
- **Restart rules from chain data only, never the wall clock (E4a3e).** What
  decides an attempt's finality lived only in memory, so after a restart the
  adapters fell back on the clock; a chain halted for longer would have had a
  live attempt declared failed and a second one sent. Now:
  - **The attempt's metadata is stored before its broadcast.** Migration
    `20261217120000_settlement_attempts` adds `settlements.signed_tx`,
    `last_valid_block_height` (Solana) and `evm_nonce` (EVM). A check applies
    only when signed bytes are set, so rows written before stay valid. (E4a3f:
    the check states the shape only; a trigger binds the field to
    `public.chains.kind`, with no chain id in the migration, and the service
    refuses to start when `public.chains.kind` disagrees with `src/chains.ts`.)
    `onSigned` writes the id, the bytes and the chain's field in one
    statement; if it fails, nothing is broadcast. The columns are internal
    (no grant, policy, view, function or route; proven by a test). The
    service refuses to start without the migration.
  - **Solana: block height only.** A status decides as before. With no status,
    the attempt is failed once the FINALIZED block height passes the stored
    last valid height; until then the stored bytes are sent again (same
    signature) and it stays pending, so a halted chain keeps it pending. The
    finalized height is read before the status. A row written before the
    migration is bounded at first sight by H0 = the confirmed block height,
    final once finalized passes H0 + 150 (Agave's `MAX_PROCESSING_AGE`), and
    logged `legacy_attempt`.
  - **EVM: nonce only.** A receipt decides; landed needs the match's `Settled`
    event. Without one, the stored bytes are sent again (same hash and nonce).
    Any refusal only leads to the nonce check. The attempt is failed only once
    the mined nonce has passed its nonce and the match is not settled; a
    same-nonce sibling that settled it counts as landed. As the operator's
    next nonce, unmined for `EVM_REPLACE_AFTER_BLOCKS` blocks (default 50,
    5 to 100000), it is replaced with the SAME nonce and both fees raised 15%;
    geth and reth refuse less than 10% (`--txpool.pricebump`). It is replaced
    by a 0-value cancellation instead once the match can no longer land
    before expiry, or when the settle would now revert. A row without a nonce
    is bounded at first sight by its node-known nonce, or else by P0 = the
    pending nonce count (logged `legacy_attempt`); its replacement uses that
    nonce. If the old nonce was lower than P0, NiaraSettlement's replay guard
    is what refuses a second settlement.
  - **An RPC that answers another transaction id.** Our id stays
    authoritative and the RPC's is never stored. Each mismatch is logged
    `rpc_id_mismatch` (error) and treated as possibly broadcast (no new send).
    After 3 in one process the chain's sends pause until a restart
    (`settlement_paused`, `rpc_untrusted`): no settlement, replacement or
    rebroadcast. Reads, expiry and admission are unchanged, and `/health`
    shows `settlementRpc`.

  `SOLANA_UNKNOWN_ATTEMPT_MAX_AGE_SECS` and `EVM_UNKNOWN_ATTEMPT_MAX_AGE_SECS`
  are gone. Details and file:line evidence: `docs/settlement-idempotency.md`
  §4. **Deploy order:** apply the migration in production before
  `git push origin main:production` (`docs/deploy-railway.md`).
- **A pending match never blocks other chains or unrelated matches (E4a3f).**
  Before, one drain served every chain and stopped on an attempt that might
  still land (`giveUp` threw), so a halted Solana chain stopped every EVM
  settlement. Now each chain drains and polls on its own; a pending match
  (an attempt may still land, or the chain cannot be read) is skipped for the
  rest of the drain and read again first on the next poll, so it keeps its
  place. Behind it wait only the later matches of its chain that depend on
  it: on EVM all of them (a new settle takes the operator's pending nonce,
  so it cannot be mined first and could take the unmined nonce itself); on
  Solana those sharing a wallet (either side) or the asset mint (no sequence
  numbers, write locks only during execution). A waiting match holds back its
  own dependents. A pending attempt is now read once per poll instead of
  retried with backoff within a run. Details:
  `docs/settlement-idempotency.md` §6.
- **Block numbers are read from the node, never viem's cache (E4a3f).**
  viem's `getBlockNumber()` answers from a per-client cache for its polling
  interval (4 s), so the EVM listing sync's scan bound could lag the head.
  Every EVM block number in `src/` now goes through `latestBlockNumber`
  (`src/evm/client.ts`, `eth_blockNumber` each call): the adapter's block
  counts and `Settled` log search, the coverage reads, the admission ledger's
  start, and the listing sync. Solana's `getSlot` and `getBlockHeight` call
  the RPC each time. A test fails if `src/` calls `getBlockNumber` anywhere
  else.
- **The settle deadline, in UTC, on every chain (E4a3g).** `settle` takes
  `deadline = expiresAt − margin(chain)` and the chain refuses a block past it
  (inclusive). The margin is the chain's worst measured clock lag behind UTC,
  as a strict upper bound (receipt time minus chain time), rounded up: Solana
  3 s (devnet Clock at most 2.27 s behind), Base Sepolia 2 s (1.06 s),
  Robinhood 3 s (2.60 s), Tempo 3 s (2.08 s), HyperEVM 3 s (2.72 s). A settle
  accepted at the deadline therefore lands before `expiresAt` by UTC. The
  margins live in `src/adapters/clock-margin.ts`, which has an entry for every
  chain (no chain settles without a measurement). `SETTLE_CLOCK_MARGIN_SECS_<CHAIN>`
  may only raise one, up to 60, leaving 30 s of `SETTLE_DEADLINE_MARGIN_SECS`.
  Solana: the 48-byte instruction data, from the vendored E4p IDL (sha256
  `d0db7848…`). `SettlementExpired` is final (`expired_on_chain`, fault
  `expired`) and `ZeroDeadline` is an engine bug (`engine_bug`, fault `none`,
  logged at error), whether it comes from a simulation, a landed attempt or the
  last round; neither is retried. Measurements and method:
  `docs/settlement-idempotency.md` §7 (`scripts/measure-evm-clock-lag.py`).
- **The niara_exchange program guard (E4a3g).** Sends go only to a known
  build. The ProgramData's program area is hashed over each known build's
  length, and the rest must be zeros (an `extend` before an upgrade only adds
  zeros). Two builds are known: `2026-11-14-deadline-ignored` (`a2423edf…`,
  accepts the 48 bytes, ignores the deadline) and
  `e4p-845946a-deadline-enforced` (`d97bbdf9…`). It is checked at start and
  every `NIARA_EXCHANGE_PROGRAM_CHECK_SECS` (300). While the program is unknown
  or unreadable, Solana sends and rebroadcasts pause (`settlement_paused`,
  `unknown_program`); orders are unaffected. `/health` shows which build is
  live. Unlike the niara_wallet guard, which only reports, this guard blocks
  sends: a settle encoded for a program it was not checked against could move
  funds under other rules.

## EVM testnet settlement (`src/evm`, `src/adapters/evm-adapter.ts`)

Base Sepolia, Robinhood Chain testnet and Tempo testnet; HyperEVM once
deployed. Same shape as Solana: one adapter per chain behind
`SettlementAdapter`, the same worker, the same fault rules.

- **ABIs vendored, not hand-written.** `src/evm/abi/` holds the ABIs of
  NiaraSettlement, ListingRegistry, CashbackDistributor and NativeAssetToken,
  generated from `niara-contracts/out` (forge build of 2026-11-15, source
  unchanged since, commit `ffbfa68`; that repo's working tree differs from it
  only in line endings). viem 2.57.14 encodes, decodes and signs; no other
  EVM package.
- **Per-chain settings in `config/evm-testnets.json`** (public values only,
  each with its source): contract addresses and the operator from the
  niara-contracts README ("v1 deployments"; the three chains share
  addresses because the deployer used nonces 0 to 10 on each), the first
  block of each deployment (event scans start there), gas rules and the
  reviewed lot sizes. A chain settles, and the sync writes, only when the
  file marks it `"reviewed": true`; every address is checked on-chain before
  use (NiaraSettlement's `feeToken`, `listingRegistry` and
  `cashbackDistributor`, and the operator's `SETTLEMENT_OPERATOR_ROLE`).

  | Chain | Pricing | Gas limit | Cap | Source |
  |---|---|---|---|---|
  | Base Sepolia | EIP-1559 | estimate × 1.30 | none | README "Network quirks": forge's default 130 |
  | Robinhood testnet | EIP-1559 | estimate × 2.00 | none | README: 200 (L1 data component follows the L1 price) |
  | Tempo testnet | Tempo `0x76`, fee in pathUSD `0x20c0…0000` | estimate × 2.00 | 30,000,000 | README "Tempo fees": the node's own estimate is already Tempo-priced for calls against current state (phase 2 needed 1.0×, ran at 200); 30M is the block's general gas limit |
  | HyperEVM testnet | legacy (`gasPrice`) | estimate × 1.30 | 3,000,000 | not deployed; legacy per the founder (not recorded in niara-contracts); 3M is the small-block cap |

  The Tempo demo carried explicit limits instead (`TEMPO_GAS_SETTLE` =
  2,120,000) because forge could not estimate calls that depended on earlier
  transactions of the same run; `settle` here is estimated against the
  chain as it is.
- **Chain id guard.** Every EVM entry point checks `eth_chainId` against
  the chain it expects; mainnets are not listed anywhere.
- **Adapter.** `settle(bytes16 matchId = the 16 bytes of the match UUID,
  asset, mockUSDT, buyer, seller, quantity, paymentAmount)`. Per match:
  (1) `settledMatches(matchId)` true: nothing is sent, the transaction that
  emitted the match's `Settled` event is returned (`alreadySettled`); a
  transaction this adapter already sent for the match and still pending is
  waited for, never sent again; (2) **simulate** with `eth_call` from the
  operator: a revert is never sent, and its custom error is decoded from
  the settlement's or the token's ABI (`ERC20InsufficientAllowance(...)`);
  `MatchAlreadySettled` means settled; (3) gas = estimate × multiplier,
  refused above the cap; fees per the chain's pricing; the operator must
  hold gas limit × max fee (on Tempo: its pathUSD balance, the cost
  converted from attodollars); (4) sign locally, send once, await the
  receipt (a timeout is transient and the transaction stays in flight). A
  reverted receipt re-reads the replay guard. `EnforcedPause` and RPC
  trouble are transient; a lost role is a setup error; the operator's
  missing gas is `operator_funds`.
- **Finding the settle transaction.** `Settled.matchId` is not indexed, so
  the lookup filters by the indexed asset, payment token and buyer and
  scans back from the latest block in chunks (halved when an RPC refuses
  the range), down to the deployment block. Only used for matches already
  settled on-chain (crash recovery, replays).
- **Operator key.** The `niara-evm-operator` Foundry keystore (Web3 Secret
  Storage v3, scrypt N = 8192 + AES-128-CTR), at the path niara-contracts
  uses: `~/.foundry/keystores` on Windows, reached from WSL as
  `/mnt/c/Users/<you>/.foundry/keystores/niara-evm-operator`
  (`EVM_OPERATOR_KEYSTORE`); its password in
  `EVM_OPERATOR_KEYSTORE_PASSWORD`. Decrypted once, in memory, with Node's
  crypto (MAC checked first); the file must be outside the repository. Its
  mode is not checked: the key is encrypted, and DrvFs shows every Windows
  file as 0777. Neither the password nor the key is ever logged; every
  `*PASSWORD*` variable is redacted from logs and refused in
  `NEXT_PUBLIC_*`.
- **Allowance check (the EVM equivalent of spec §3.5).** `settle` moves
  both legs with `transferFrom`, so the spender is NiaraSettlement: a sell
  order needs `allowance(wallet, NiaraSettlement)` and balance ≥ remaining
  on the asset token; a buy order the same on mockUSDT for remaining / lot ×
  limit price. Used exactly like the Solana delegate check (before matching
  and before settling). A chain refusal named `ERC20InsufficientAllowance`,
  `ERC20InsufficientBalance` or `SafeERC20FailedOperation` makes the worker
  re-check both legs to find the side at fault, as `DelegateNotSet` does on
  Solana.
- **Service.** `EVM_SETTLEMENT_CHAINS` lists the EVM chains the worker
  settles on (and checks allowances on); each must be deployed and reviewed
  in the config file, and the operator keystore and its password are then
  required. Empty by default: EVM matches stay `pending`.
- **Listing sync** (`scripts/sync-evm-listings.ts --chain <chain>`). Finds
  every token the ListingRegistry ever emitted a listing event for
  (`ListingSubmitted`, `ListingQuoted`, `ListingApproved`,
  `ListingSuspended`, `ListingDelisted`) from the deployment block, in
  chunks (halved when an RPC refuses the range), then reads each token's
  **current** state with `getListing`: the events find tokens, the contract
  decides. Then the Solana rules: Approved listings are upserted with the
  reviewed lot size (none guessed), others only get their status updated
  if mirrored, a lot size never changes under live orders, and
  `chains.settlement_program` / `quote_asset` are set (checked against
  NiaraSettlement's `feeToken` and `listingRegistry`). Addresses are stored
  checksummed; an existing row keeps its stored spelling (orders reference
  it). Unlike Solana, `listings.tx_hash` is set: the token's latest
  `ListingApproved` transaction. Dry run by default; `--apply` writes only
  when the chain is marked reviewed.
- **Nonces.** One worker, one transaction at a time, nonce from the
  `pending` count. The in-flight record is in memory: after a restart, a
  transaction still pending is not known, so a second send (next nonce) is
  possible; it can only revert `MatchAlreadySettled` once the first lands
  (gas lost, never a second settlement).
- **The settlement address has one source: `public.chains.settlement_program`
  (E4a3g).** `config/evm-testnets.json` has no `settlement` key (a file with one
  is refused). The service reads the row once at start and binds it into the
  adapter, the allowance readers (the coverage spender) and the code guard. It
  refuses to start without the row for a chain in `EVM_SETTLEMENT_CHAINS`. The
  listing sync reads the row and never writes it. Its `quote_asset` update is
  conditional on the row still holding the address it planned with, so a
  concurrent change writes nothing. This replaces the listing sync's earlier
  rule above (`chains.settlement_program` set from the config). The address
  changes only by the operator's SQL, at a contract redeploy
  (`docs/deploy-railway.md` §8). A row changed while the service runs pauses
  that chain's sends until a restart binds it.
- **Deadline settle and the settlement code guard (E4a3g).** The ABI is
  vendored from niara-contracts 477b109's build output:
  `settle(bytes16,address,address,address,address,uint256,uint256,uint64)`,
  selector `0x332ce398`; the old `0x42c4c017` is no longer in the ABI. A settle
  mined reverted is simulated again at its block to name the error, so a
  landed `SettlementExpired` is final too. Sends go only to known code: at start
  and every `SETTLEMENT_CODE_CHECK_SECS` (300), the keccak256 of `eth_getCode` at
  the bound address is compared with `src/evm/settlement-code-hashes.json`. That
  is one hash per deployment, since the immutables are in the runtime code.
  Base Sepolia: `0x126ff652…a241`, read from the chain and equal to the build
  with its registry immutable. Robinhood, Tempo and HyperEVM have no entry until
  their deadline contracts are deployed. Unknown code: that chain's sends pause
  (`unknown_settlement_code`). Admission is unchanged.

## Failed matches after both orders were filled (migration `20261120120000`)

A match fills both orders when it is made; settlement comes later and can fail
(a delegation revoked, the chain refusing, expiry). Before this migration the
innocent side's quantity was lost: `filled_quantity` cannot decrease.

- **Counters, all monotonic.** `filled_quantity` keeps its meaning (total ever
  matched). New: `settled_quantity` (settled on-chain), `released_quantity`
  (given back from failed matches, the order was not at fault),
  `voided_quantity` (lost, it was at fault). Net matched = filled − released −
  voided; remaining = quantity − net; in flight = filled − settled − released −
  voided. Status follows net matched. `filled` is no longer terminal, but the
  guard trigger lets it change only in the same update that releases or voids.
- **Audit.** `match_reversals`: one row per (failed match, order) with kind,
  fault, quantity and reason; append-only (no update or delete, for the
  service too); hidden from clients. Deferred constraint triggers check at
  commit that each order's settled/released/voided equals its settled matches
  and reversal rows, that a failed match has exactly one row per order of its
  quantity, and that a settled match has none. The worker settles the match
  and both orders' `settled_quantity` in one transaction. The service writes
  the exact engine values, so a lower value fails loudly instead of being kept.
- **Faults** (`match_fault`), chosen by the worker: `seller` / `buyer` / `both`
  (the delegate check before settling, or a chain refusal about delegation or
  funds, re-checked on-chain to find the side); `expired`; `none` (another
  refusal, or retries ran out).
- **Who gets what back** (`MatchingEngine.reverse`):
  - at fault: voided, the order becomes stale (its wallet can cancel it);
  - innocent: released, and re-enters the market at its original priority
    (seq) through the matching loop, so the book never crosses (an order that
    arrived while it was out may now cross it); if it is no longer live it
    expires; if it was cancelled, expired or stale the release is accounting
    only;
  - `expired`: both released; an order expiring at or before the match expires,
    the other re-enters;
  - `none`: both released but stale: re-entering, they would match each other
    again and fail the same way in a loop.
- **Restart.** `filled` orders with quantity in flight are restored too (out
  of the book), so a failure after a restart can still give their quantity
  back.
- **Order of rollout.** The service checks for `match_reversals` at start and
  refuses to run until the migration is applied.
- **Fixed on the way:** restore and `loadMatches` ordered by `seq::text` (the
  text output column), so with 10 or more rows seq 10 came before 2 and the
  rebuild refused the orders. Both now order by the table's numeric column; a
  regression test covers it.

## Hosting on Railway (`Dockerfile`, `docs/deploy-railway.md`)

Production testnet API at `https://api.niaraglobal.com`. Testnet only.

- **Build: the Dockerfile, pinned by `railway.json` while Railway reads it
  (E4a3b).** The service settings showed the builder `RAILPACK`, while these
  docs said the Dockerfile builds it, and the build log that would have
  settled it had expired. `railway.json` now sets only `build.builder:
  "DOCKERFILE"` and `build.dockerfilePath: "Dockerfile"` (Railway's Config as
  Code reference, "Specify the builder" and "Dockerfile path"). Railway
  reads a root `railway.json` for a service with no Config File path. Config
  as Code is deprecated, though, and its files stop being read on 2027-01-01
  (an earlier note here said 2026-12-01; Railway's docs say 2027-01-01).
  After that date, what still holds is Railway's rule that a root
  `Dockerfile` is always built, plus the check after each deploy: the build
  log's `Using detected Dockerfile!` and the `tls_policy` line with node
  22.23.4 and openssl 3.5.9. The replacement, Infrastructure as Code
  (`.railway/railway.ts`, applied with `railway config apply`; the file owns
  its services' variables by default), is a separate step. The Dockerfile
  pins Node 22.23.4 and the start command. The healthcheck path, the replica
  count (1) and the restart policy stay service settings, documented in the
  deploy guide.
- **No `railway.json`: the build relies on Dockerfile detection (E4a3c).**
  The file added in E4a3b was removed before it was ever pushed. Railway's
  Config as Code is deprecated: existing files work only for services that
  already use them, until 2027-01-01, and new services cannot opt in. A
  Config File path, once stored, blocks `railway config plan` and is not
  cleared by deleting the file in git. What decides the build is Railway's
  rule that a root `Dockerfile` is always built. The post-deploy checks are
  the build log's `Using detected Dockerfile!`, then the `tls_policy` line.
  The service settings must show no Config File path (deploy guide §1).
  Infrastructure as Code (`.railway/railway.ts`) is not adopted. Adopting it
  is a separate decision, and it must never take over the production
  variables. The E4a3b entry above describes the superseded state.
- **Runtime pinned by tag and digest: Node 22.24.0 (E4a3c).** 22.24.0 is
  the 2026-12-09 security release of the 22.x line (OpenSSL 3.5.10; high- and
  medium-severity `tls`, `https` and `http2` fixes). 22.23.4 predated both the
  November (22.23.5) and the December rounds. The `Dockerfile` now pins
  `node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`,
  the multi-arch index digest that Docker Hub and the registry both served on
  2026-12-17 (linux/amd64 manifest
  `sha256:7d44e1134e45410e9d513b5b0ca605e0d5b2140eee40fcf77e85f3dded87e4ce`,
  config `NODE_VERSION=22.24.0`). A tag alone can be moved; the digest
  cannot. Each Node.js 22 security release is followed by a repin
  (pre-mainnet checklist, item 7). The expected `tls_policy` line is now node
  22.24.0, openssl 3.5.10. The E4a3b entry above keeps its 22.23.4 values as
  history.
- **Graceful shutdown (E4a3d).** Before, SIGTERM stopped the worker's and the
  sweep's timers without waiting, then closed the server and the database, so a
  placement or a settlement in flight could run into a closed connection. Now
  (`src/service/shutdown.ts`): stop accepting HTTP (`server.close()` and
  `closeIdleConnections()`); close the order service, the worker and the sweep
  at once under one bound, `SHUTDOWN_DRAIN_SECS` (default 20, 1–300, refused
  unless below `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` when that is set); close the
  database, which releases the advisory lock; exit 0 (`shutdown_drained`) or, past
  the bound, 1 (`shutdown_drain_timeout`, naming what was still running). Running
  operations finish normally, writes included. Only a drain that timed out stops
  their writes. A second signal is logged and ignored. A request that reaches the
  closed service gets 503 `stopping`, not 500.
- **Bind address and port.** Railway is detected by its injected `RAILWAY_*` ids.
  There `HOST` defaults to 0.0.0.0 (a loopback `HOST` is refused) and `PORT` is
  Railway's. Locally the default stays 127.0.0.1:8787.
- **Keys from variable content.** `SOLANA_OPERATOR_KEYPAIR_JSON`,
  `EVM_OPERATOR_KEYSTORE_JSON` (+ password), next to the file-path variables
  for local use; both forms at once is refused. The content is redacted in
  every printable form (raw, re-serialized, base58/hex/base64 of the key and
  seed, the keystore's secret fields) and never appears in the logged config.
  On a host, a key is only as safe as the host account: acceptable for devnet
  and testnet keys, not for mainnet (KMS/HSM).
- **Database TLS.** Supabase's root CA is public and committed
  (`config/supabase-ca.crt`); it is the default `sslrootcert`. `sslmode` must be
  `verify-full`. Railway connects through Supabase's session-mode pooler
  (IPv4, port 5432, keeps the session lock); the direct host is IPv6-only.
- **Rate limiting.** In-memory per-IP token buckets (the service is one
  process): 300/min reads, 30/min POST by default. The client IP is Railway's
  `X-Real-IP` only (`TRUST_PROXY=railway`, forced on Railway); `X-Forwarded-For`
  is never read, because a client controls it. Railway documents that its edge
  sets `X-Real-IP` but not that it replaces a client's copy: the deploy guide
  has a one-time spoofing check. IPv6 is limited per /64. 429s carry the CORS
  header so the site can show them.
- **CORS.** Production origins `https://niaraglobal.com` and
  `https://www.niaraglobal.com`. Besides `*` and wildcards, plain `http://`
  origins are now refused except for localhost.
- **Redeploys and the single-instance lock.** Railway starts the new deployment
  before stopping the old one, and stops the old one only after the new one
  passes `/health`. Refusing to start on a taken lock would therefore fail
  every redeploy. A starting instance now waits in standby: `/health` answers
  200 "standby" and the API 503 `starting`. It waits up to
  `INSTANCE_LOCK_WAIT_SECS` (600 on Railway, 0 locally) and serves once the
  lock is its. The lock remains the only way to serve or settle. The cost is a
  few seconds of 503s per redeploy. A second replica would only ever stand by
  (and receive traffic it answers with 503), so replicas must stay at 1.
  Everything that can fail on a bad configuration runs before the service
  listens, so a bad deploy fails before it goes live: database connection and
  TLS, RPC chain checks, operator keys.
- **Post-quantum TLS (E4a3).** `tls.DEFAULT_ECDH_CURVE` is set to
  `*X25519MLKEM768:*X25519:P-256:P-384:P-521` before the first connection.
  OpenSSL 3.5's defaults already prefer the hybrid; the list is set anyway so
  that the policy does not depend on a library default, and so that
  X25519MLKEM768 is the only KEM offered. Node reports a KEM group as `{}`, so
  only with a single KEM offered can the `tls_upstream` line name it. On a
  runtime that cannot offer it, the service refuses to start rather than run
  classical: the image pins Node 22.23.4 (OpenSSL 3.5.9), so this only fires on
  a regression, and a failed deploy keeps the previous one serving.
  `engines.node` is `^22.20.0 || >=24.5.0` (the first releases with OpenSSL 3.5).
  The RPC hosts are probed with one extra handshake each: their clients keep
  their sockets in agents. Postgres is read from the live socket. The lines
  keep the host: `redactSecrets(..., { keepHosts: true })`, used for these
  lines only. Details and the inventory: `docs/crypto-policy.md`.
- **RPC credentials stay out of errors (E4a3).** The RPC adapters redact their
  URL's path, query and userinfo from every error at the boundary, in place, so
  viem's error classes still classify. `writeSettlement` stores no URL, because
  `GET /v1/matches/:id` serves `settlements.error`. Before this, a node-fetch or
  viem error quoting a private RPC URL could have reached that public answer.

## Time in force and market orders (intent v2, migration `20261124120000`)

- **IOC** (immediate or cancel): matched at once against the book, at the
  makers' prices, never beyond the signed limit price; whatever is not matched
  is cancelled with `cancel_reason = 'ioc_unfilled'`. An IOC **never rests**:
  not at placement, and not later. Self-trade prevention and the minimum
  notional apply as to any taker (their reasons win when they cut the order
  first); a remainder below the minimum is cancelled as `ioc_unfilled`, since
  it was never going to rest.
- **Failed matches.** An innocent IOC whose match fails gets its quantity
  back as `released`, and that quantity is cancelled (`ioc_unfilled`) instead
  of re-entering the book: re-entering minutes later would not be
  "immediate". An IOC at fault becomes stale, as any order. A filled IOC is
  kept in memory after a restart (a failed match may still release it);
  `restore` refuses an IOC in a resting status.
- **Market order** = an IOC whose signed limit price is a **price cap** the
  client sets from the best opposite price: best ask + slippage for a buy
  (rounded down), best bid - slippage for a sell (rounded up, at least 1).
  **Recommended default 1%, maximum 5%** (`marketOrderLimitPrice`,
  `src/intents/market-order.ts`, refuses more and refuses an empty opposite
  side). The engine knows nothing of slippage and enforces only the signed
  limit, so the cap the wallet sees and signs is the worst price it can get.
- **Approvals.** An IOC buy must be covered for `quantity / lot_size x
  limit_price`, the cap, not the expected price; a sell for its quantity
  (`requiredApproval` = the service's `orderNeed`). Settlement pulls each
  match's `payment_amount` at the maker's price, within the approval. The
  unused allowance (unfilled part, and the gap between the cap and the prices
  paid) is **not reused**: the client approves exactly each order's amount, and
  an approval replaces the previous one (SPL and ERC-20 `approve`), so the next
  order overwrites it; the engine never comes back to an IOC, so nothing counts
  it for that order again. The allowance stays on-chain until then; a wallet
  that wants it gone revokes it.
- **Schema.** `orders.time_in_force` (`gtc`, `ioc`), not null, default `gtc`
  (existing rows, and inserts by a service built before it); immutable like
  the other signed fields. Checks: an IOC is never `open` or
  `partially_filled`; `ioc_unfilled` only on IOC orders; `intent_version = 1`
  implies `gtc`. The new enum value is compared as text only, so the file
  applies in one transaction. Not granted to `anon`/`authenticated`.
- **Deploy order.** Apply the migration, then deploy. The service requires it
  (`REQUIRED_MIGRATIONS`) and checks before listening, so a deployment that
  lands first exits without ever answering `/health` and the previous one
  keeps serving; the previous build keeps working on the migrated schema.

## Iceberg orders (intent v3, migration `20261127120000`)

An iceberg shows only part of its quantity in the book at a time (spec §9.13,
decided for v1). The visible slice is the wallet's decision, so it is signed:
the operator can never show more than the wallet allowed.

- **Intent v3** = v2 + `displayQuantity`, in **asset base units, a whole
  number of lots** (the unit of `quantity`, so the two compare directly).
  Rules, checked at admission (`src/intents/validate.ts`): GTC only (an IOC
  never rests, so it has nothing to hide: `iceberg_requires_gtc`); at least
  one lot, a multiple of the lot size, and less than `quantity`
  (`invalid_display_quantity`; an order shown whole is a v2 order). A v3
  intent is always an iceberg. The engine adds the market check: the display
  quantity at the limit price must meet the chain's minimum order value
  (`display_below_min_notional`). `INTENT_VERSION` stays 2 (plain orders);
  `ICEBERG_INTENT_VERSION` is 3.
- **Solana text**: first line `Niara Exchange order intent v3`, and one line
  after `Time in force`: `Display quantity: <n> (asset base units shown in the
  book at a time)`. The rest is v2's text. 699 bytes for a typical intent
  (43-character addresses, a 7-digit display; v1 552, v2 626), and one more
  byte per extra digit of the display.
- **EIP-712**: same domain, same primary type name, a third type hash:
  `OrderIntent(address wallet,uint8 side,address asset,uint256 quantity,uint256 lotSize,uint256 limitPrice,address paymentAsset,bytes16 nonce,uint64 expiresAt,uint8 timeInForce,uint256 displayQuantity)`
  (`timeInForce` is always 0 = GTC in v3). No contract or program change: as
  for v2, nothing verifies intents on-chain yet; the signed-intents milestone
  must rebuild all three versions.
- **The cancellation keeps its own version (1)**: it names the order by nonce,
  which an iceberg has like any order.

**Matching** (`src/engine/engine.ts`):

- As a **taker**, an iceberg matches its whole remainder (hidden part
  included), like any order. Only what rests is sliced.
- **Resting**, only the visible slice, min(display, remaining), is in the book
  and can be matched. A taker takes at most that slice from it, then moves on.
- **Refresh.** When a slice is fully filled and quantity remains, a new slice of
  min(display, remaining) is shown at the same price with a **new time
  priority**: the next value of the engine's arrival sequence, so it sorts
  behind every order already resting at that price. The same taker can fill
  several refreshed slices in one pass while it is still marketable, taking
  the orders in between in price-time order.
- **A partly filled slice keeps its priority.** If what is left of it is worth
  less than the minimum order value while hidden quantity remains, it is
  refreshed the same way (new slice, new priority) instead of resting below
  the minimum. The last slice is the remainder, under the remainder rule: a
  remainder below the minimum is cancelled (`below_min_notional`), as for any
  order. An iceberg whose full slice is below a minimum raised since it rested
  is cancelled (`below_min_notional`) when matching reaches it, rather than
  shown larger than its display.
- Unchanged: self-trade prevention (cancel newest), whole lots, the maker's
  price as the trade price, the minimum value of every match.
- **Cancel, expiry, stale** take the whole order out (visible and hidden).
- **Failed match.** An innocent iceberg re-enters at the priority it had and
  shows a full slice again; at fault it becomes stale, as any order.
- **Restart.** `orders.visible_quantity` and `orders.priority_seq` are written
  with every state change; `restore` rebuilds each book in (price, priority)
  order. The next arrival sequence continues after the highest of `seq` and
  `priority_seq`.
- **Delegate pre-check.** `uncoveredMakers` counts an iceberg for its visible
  slice only: the incoming order may reach the orders resting behind it before
  the next slice, so they are checked too. Each maker's own check still covers
  its whole remainder.

**Settlement and approvals.** Each fill settles as today. The approval (SPL
delegation, ERC-20 allowance) must still cover the **whole remaining
quantity**, hidden part included: the service checks `remaining`, not the
slice.

**Honest limit.** The on-chain approval is public: anyone can read a wallet's
delegation or allowance and see up to the total it may trade. An iceberg hides
its size from the book, not from the chain. Fills are public too once settled.

**Privacy of the read paths** (audited; `test/service/iceberg.test.ts` checks
that none shows the total or the remainder):

| Read path | Who | What an iceberg shows |
|---|---|---|
| `GET /v1/books/:chain/:asset` | public | the visible slice, inside its price level |
| `order_book` view (Supabase, anon/authenticated) | public | the visible slice (`sum(book_quantity)`) |
| `orders` table (anon/authenticated) | public | live orders' price-level columns and `book_quantity` only; `quantity`, `filled_quantity`, `released_quantity`, `voided_quantity`, `display_quantity`, `visible_quantity`, `priority_seq` are not granted |
| `GET /v1/orders?chain=&wallet=`, `GET /v1/orders/:id` | public (unsigned; order ids reach the counterparty through matches) | `quantity` and `remaining` are `null`; `displayQuantity`, `visibleQuantity` (0 once out of the book) and the fill counters are shown |
| `GET /v1/matches...`, `GET /v1/trades...` | public | fills only (public on-chain once settled) |
| `POST /v1/orders`, `POST /v1/orders/cancel` answers | the wallet (signed request) | the total and the remainder |
| WebSocket | none exists | |

The wallet's own total: the only signed answers are the placement and the
cancellation. The site keeps the total from the intent the wallet signed and
computes the remainder as quantity - (filled - released - voided), all of
which the public view shows except the quantity. A wallet-signed read of a
wallet's own orders belongs with the mainnet sign-in above.

**Schema** (`20261127120000_iceberg_orders`):

- `display_quantity` (signed, immutable in `orders_guard_update`), checks:
  only with `intent_version >= 3`, `time_in_force = 'gtc'`, at least 1, below
  `quantity`, a multiple of `lot_size`; a v3 row is an iceberg.
- `visible_quantity`: present exactly for icebergs, at most the display, and
  while the order rests, positive and within its remainder.
- `priority_seq`: icebergs only, later than `seq`, unique, and it only moves
  later (guard). Null until the first refresh.
- `book_quantity`, generated: `visible_quantity` for an iceberg, the remaining
  quantity otherwise. It is what `anon`/`authenticated` read now. **Change for
  direct PostgREST readers of `orders`**: `quantity` and the fill counters are
  no longer readable by them (`order_book` keeps its columns; the site reads
  only `order_book`).
- **Deploy order.** Apply the migration, then deploy. The service requires it
  (`REQUIRED_MIGRATIONS`); the previous build keeps working on the migrated
  schema (it writes no iceberg, and `book_quantity` is generated).

## Settlement address per order (E4a3h, migration `20261219120000`)

- **Every order records the address it was admitted under.** That is
  `orders.settlement_program`: the chain's `public.chains.settlement_program` at
  admission, the program (Solana) or NiaraSettlement (EVM) its intent is signed
  for. The service writes it from its catalog (EVM checksummed). It is not
  null, immutable (`orders_guard_update`), and internal: never granted to
  `anon`/`authenticated`, never served. Both orders of a match must carry the
  same one (`matches_check_orders`; EVM compared without letter case, since a row
  may be stored lowercase).
- **Backfill, guarded.** Existing rows get their chain's current row. Nothing
  records which address a live order was admitted under, so the migration
  refuses, and changes nothing (not even the enum), while any order is open,
  partially filled or stale, or while an order's chain has no row. A filled
  order of a still unsettled match gets the row too: that is the address its
  match settles through today, and no row has changed yet (the first change is
  the E4d window, which drains first). An insert that omits the column (the
  build before this one) gets its chain's current row from a trigger. That is
  the address that build's admission checked the intent against.
- **Only orders of the current address trade.** `Market.settlement` is the
  chain's current row ("" when null). The engine refuses a new order of another
  stamp (`settlement_changed`). A released order of another stamp, as a taker,
  is cancelled. A crossing maker of another stamp leaves the book, cancelled,
  when a taker reaches it: it would otherwise block the orders behind it.
  `crossingOrders` skips them. A frozen market (row null) admits, matches and
  cancels nothing: its orders wait for the address to come back or change.
- **A changed row cancels the old address's orders by itself.** The service
  does this at startup (before `service_started`), at each market refresh, and
  after a failed match (released orders). `MatchingEngine.cancelSettlementChanged`
  cancels every open, partially filled or stale order of another stamp (cancel
  reason `settlement_changed`, no wallet signature, final). Each run logs one
  `settlement_changed_orders_cancelled` line per chain: `source`, chain, CAIP-2
  id, the current address, `cancelled`, `admittedUnder` (count per old
  address) and the order ids.
- **The worker checks both orders before a send** (after the expiry check,
  before the passkey checks). A stamp that differs from the current row
  (checksummed on EVM) fails the match at once with fault `none` and error class
  `settlement_changed`. Nothing is sent and it is never retried. Both orders are
  released `stale` and then cancelled `settlement_changed` by the service. While
  the row is null the match is `paused` (left pending, nothing written).
- **The signature binds the address, so it is the second check.** The EIP-712
  domain's `verifyingContract` is `getAddress(i.settlement)`
  (`src/intents/evm.ts:78`). The Solana text's `Program:` line is
  `src/intents/solana.ts:31`. A passkey's challenge is the hash of that text
  (`webauthnIntentChallenge`, `src/intents/solana.ts:84`). With the stamp equal
  to the row, the worker rebuilds each order's intent from its stored fields with
  the current address and verifies the stored signature (`src/intents/reverify.ts`
  `signedFor`; a passkey against its stored assertion, with every origin
  admission accepts). A failure is the same final `settlement_changed`, plus one
  `settlement_signature_mismatch` line at error level: a stamp that disagrees
  with its own signature is a bug or a tampered row. Test fixtures sign real
  intents for this (`test/helpers/signed-orders.ts`). On-chain, neither
  `settle` verifies intents yet: proposed spec edit 22 asks contracts v2 to
  keep the binding.
- **The E4d window no longer cancels by hand** (`docs/deploy-railway.md` §8).
  The migration is applied before the window, under the old build. Then: freeze
  and drain; phase 2; this build with Base Sepolia frozen; the row set to the new
  contract, which cancels the old contract's orders automatically; then
  `EVM_SETTLEMENT_CHAINS`.

## Not done yet

- HyperEVM testnet: no v1 deployment yet; its settings are in the config
  file (legacy gas, 3M small-block cap) but the adapter refuses it.
- A `none` failure leaves both orders stale; nothing re-offers them
  automatically (an operator or the wallets decide).
- A stale order never returns to the book (spec §5 allows
  `stale → open`); its wallet can cancel it and place a new one.
- The engine keeps every order it has seen since start in memory (terminal
  ones too); fine for testnet volumes, to prune before real traffic.
- The match ids made before a restart are not reloaded into the engine's
  duplicate check; a repeated UUID v4 would hit the primary key, fail the
  transaction and restart the service.
- A wallet cannot read its own iceberg's total from the API after placement
  (only the signed placement and cancellation answers show it); a
  wallet-signed read is the mainnet sign-in's work.
- On-chain cancellation (`cancel_intent` on Solana, a `cancelled` mapping on
  EVM) waits for the on-chain signed-intents milestone; until then a
  cancellation is enforced off-chain, and recorded in `orders.cancel_reason`
  and `orders.cancel_signature`.
- Advisory lock contention between two processes is not tested against a
  real server (PGlite is one session). The `pg` adapter and `set local role
  service_role` were checked read-only against the remote database.

## Spec edits applied

The nine edits proposed in the first round are in the spec
(`niara-exchange-solana`, commits `6b04af5` to `c6fbfff`), grouped here by spec commit:

| Proposal | Spec commit |
|---|---|
| §3.5: the off-chain service, not the engine, checks delegates and marks orders stale | `6b04af5` |
| §3.6: intent format (signed fields, Solana text, EIP-712 domain and type); OpenZeppelin `ECDSA` instead of a bare `ecrecover` | `74e2b99` |
| §3.6: `register_intent` (two text intents do not fit one transaction) and cumulative filled quantity per intent, as the on-chain milestone; the operator stays a documented trust assumption until then | `56ec9f7` |
| §2: `Match` defined | `2377ef8` |
| §5: the migration's schema and units | `afb48c7` |
| §9.12 item 2: validity window, 17-byte `SettlementRecord`, closing only after on-chain intent verification | `b8949a8` |
| §9.12 item 1: minimum checked at admission and at match time, remainder below it cancelled | `c6fbfff` |

The second round (items 12 to 16 of "Spec edits needed", both groups that
carried those numbers) is in the spec as of `niara-exchange-solana` `ed7d32c`:

| Proposal | Spec commit |
|---|---|
| §3.4 / §2: EVM `matchId` is `bytes16` (the match UUID's 16 bytes); the replay key is `settledMatches[bytes16]` | `cb8ac71` |
| §3.5: the delegate check's EVM form (`allowance(wallet, NiaraSettlement)` and balance on each leg's token; no vault) | `d44a1e6` |
| Contracts: `Settled.matchId` indexed, deferred to the next contract version (contracts v2, pre-mainnet in §9.13) | `cb8ac71` |
| §3.6: order intent v2 signs `timeInForce` (Solana text line, EIP-712 `uint8 timeInForce`); v1 stays valid as GTC | `c9a822e` |
| §3.6: the cancellation keeps its own version (1) | `c9a822e` |
| §2 / §5: market order = IOC with a client-set price cap; an IOC never rests and is not re-entered after a failed match | `867b9d2` |
| §5: `orders.time_in_force`, `ioc_unfilled`, and the cancellation audit trail as built (migrations `20261120130000`, `20261124120000`) | `04863d5` |
| §3.5: an IOC buy is covered by `quantity / lot_size x limit_price`; its unused allowance is not reused | `d44a1e6` |

## Spec edits needed

These go to `niara-exchange-solana`, which owns the spec.

Item 19 (E4a3h) is the latest: the settlement address per order, the
`settlement_changed` reason and the worker's refusal
(`docs/proposed-spec-edits-e4.md`, Edits 22 to 25).

1. **§3.6, cancellation format.** Record the signed cancellation (Solana text
   and EIP-712 `CancelOrder(address wallet,bytes16 nonce)` above), bound to
   chain, program/contract, wallet and the order's nonce, and that it is
   enforced off-chain only. The on-chain milestone then needs an on-chain
   cancel: once an intent is registered (`["intent", wallet, nonce]` on
   Solana) or carried with `settle` (EVM), an off-chain cancellation does not
   stop the operator from settling it. Proposal: a wallet-signed
   `cancel_intent` that marks the intent account cancelled on Solana, and a
   `cancelled[wallet][nonce]` mapping set by the wallet on EVM; until then,
   revoking the delegate or allowance is the wallet's on-chain guarantee.
2. **§5, "a server function".** Orders (and cancellations) enter through a
   **single-instance Node order service** (`niara-exchange-engine`,
   `src/service`), not a Supabase function: it connects to Postgres directly,
   writes as `service_role`, and holds a Postgres advisory lock so that only
   one instance matches. Suggest replacing "a server function" with that, and
   noting that the matching engine's state is rebuilt from `orders` on start.
3. **§5, `seq`.** `orders.seq` and `matches.seq` are assigned by the engine
   and stored as is (they are the engine's time priority and match sequence),
   not by the database.
4. **§9.12 item 1, which order is cancelled.** "A match below the minimum is
   not made" leaves open what happens to the two orders. Proposal: the order
   whose remainder limits the match is cancelled (the resting one, and
   matching continues; or the incoming one, and matching stops); the engine
   never skips the best price to reach a larger match. This covers resting
   orders left below a raised minimum. The founder confirmed this rule as
   final on 2026-11-20.
5. **§5, cancellation audit trail.** Record `orders.cancel_reason`
   (`by_wallet`, `self_trade_prevention`, `below_min_notional`, `expired`,
   `stale`, tied to the status) and `orders.cancel_signature` (the wallet's
   signature, present exactly for `by_wallet`), as in migration
   `20261120130000_cancel_reasons`.
6. **§2 `SettlementAdapter`.** `settle` returns `{ txHash, alreadySettled }`
   (`alreadySettled`: the replay guard already existed, nothing was sent,
   `txHash` is the transaction that created it), and the interface gains
   `findSettlement(match): Promise<string | null>` (sends nothing).
7. **§3.5, both legs.** The delegate check covers the buyer's USDT
   delegation too: `settle` refuses a buyer whose payment account does not
   delegate (`DelegateNotSet` / `InsufficientDelegation` on that leg). A buy
   order is covered by `remaining / lot_size × limit_price`.
8. **§3.4, token accounts.** Settlement uses the parties' associated token
   accounts; the signed intent names wallets, not token accounts.
9. **§2 and §5, expiry at settlement.** "A match never settles after
   `expiresAt`" is enforced off-chain only until `settle` checks the window:
   the worker does not send within 90 s of `expires_at` (a sent transaction
   can land up to a blockhash lifetime later) and fails the match instead.
10. **§5, failed matches after matching.** Replace the open question with the
    design above (migration `20261120120000`): the counters and their meaning,
    `match_reversals` as the audit trail, the five faults, and who gets the
    quantity back (innocent side re-enters through matching at its original
    priority; the side at fault is voided and stale; `none` leaves both
    stale).
11. **§5, settlement statuses.** Record the meanings: settlements `pending`
    (created or waiting for a retry), `submitted` (handed to the chain),
    `confirmed` (tx hash), `failed` (error); matches `settling` while an
    attempt is in flight.
12. **§3.6, order intent v3 (iceberg).** Add `displayQuantity` to the signed
    fields of an iceberg: asset base units shown in the book at a time, a
    whole number of lots, at least one lot, less than `quantity`; GTC only.
    Solana text: header `Niara Exchange order intent v3` and, after the
    `Time in force` line, `Display quantity: <n> (asset base units shown in
    the book at a time)`; 699 bytes for a typical intent (v1 552, v2 626),
    one more per extra digit of the display, so one v3 text still fits one
    transaction with its Ed25519 instruction (two do not, as for v1). EIP-712:
    same domain and primary type name, type
    `OrderIntent(address wallet,uint8 side,address asset,uint256 quantity,uint256 lotSize,uint256 limitPrice,address paymentAsset,bytes16 nonce,uint64 expiresAt,uint8 timeInForce,uint256 displayQuantity)`.
    A v3 intent is always an iceberg; v1 and v2 stay valid and are shown
    whole; the cancellation keeps its version 1. The on-chain signed-intents
    milestone must rebuild all three versions. No program or contract change.
13. **§2, iceberg matching rules.** As a taker an iceberg matches its whole
    remainder; resting, only its visible slice, min(display, remaining), is
    in the book and can be matched. A fully filled slice is refreshed at the
    same price with a new time priority (the next arrival sequence: behind
    every order already resting), and one taker can fill several refreshed
    slices in one pass while it is still marketable. A partly filled slice
    keeps its priority, unless what is left of it falls below the minimum
    order value while hidden quantity remains: then it is refreshed the same
    way. The display quantity must meet the minimum order value at the limit
    price (refused otherwise); the last slice is the remainder, under the
    remainder rule of §9.12 item 1; an iceberg whose full slice falls below a
    raised minimum is cancelled (`below_min_notional`) rather than shown
    larger than its display. Self-trade prevention, lot units, the maker's
    price and the minimum value of every match are unchanged. An innocent
    iceberg re-entering after a failed match keeps its last priority and
    shows a full slice.
14. **§5, iceberg schema and the public view** (migration
    `20261127120000_iceberg_orders`, answering §9.13 item 2's open question).
    `orders.display_quantity` (signed, immutable; only with
    `intent_version >= 3`, GTC, at least 1, below `quantity`, whole lots),
    `orders.visible_quantity` (the current slice), `orders.priority_seq` (the
    slice's priority after a refresh, from the same sequence as `seq`; only
    moves later; unique) and the generated `orders.book_quantity` (the slice
    of an iceberg, the remainder of any other order). The public
    `order_book` view sums `book_quantity`: **visible slices only**, same
    columns as before. `anon`/`authenticated` no longer read
    `orders.quantity` or the fill counters (they would show the hidden
    quantity), only the price-level columns and `book_quantity`. The service's
    unsigned order reads show `null` quantity and remainder for an iceberg.
15. **§3.5, iceberg approvals and their privacy limit.** An iceberg is covered
    for its whole remainder (hidden part included), as any order; each fill
    settles as today. The approval (SPL delegation, ERC-20 allowance) is
    public, so an observer can read up to the total an iceberg may trade:
    **an iceberg hides size from the book, not from the chain**. Fills are
    public once settled.
16. **§9.13 item 2.** Mark iceberg orders done, pointing to items 12 to 15.
17. **§2 and §5, settlement restart rules (E4a3e).** Replace the wall-clock
    restart path (`sentAt`, `SOLANA_UNKNOWN_ATTEMPT_MAX_AGE_SECS`,
    `EVM_UNKNOWN_ATTEMPT_MAX_AGE_SECS`) with the rules from chain data only:
    the stored attempt metadata, Solana by block height, EVM by nonce with a
    same-nonce replacement of a stuck attempt, the legacy H0/P0 bounds, and the
    RPC id mismatch pause. Exact text: `docs/proposed-spec-edits-e4.md`,
    Edits 13 to 17.
18. **§2, §3.4, §4.2 and §5, the settle deadline and the send guards
    (E4a3g).** The guarantee is in UTC: `deadline = expiresAt − margin(chain)`,
    with the measured margins (Solana 3 s, Base Sepolia 2 s, Robinhood, Tempo
    and HyperEVM 3 s) and the method. `SettlementExpired` and `ZeroDeadline`
    are final outcomes. The engine sends only to known program builds and known
    contract code. The EVM settlement address has one source,
    `chains.settlement_program`. Exact text: `docs/proposed-spec-edits-e4.md`,
    Edits 18 to 21. Two notes for the other repositories: niara-contracts'
    README proposes `expiresAt − 1` (too small: the EVM testnets lag up to
    2.72 s), and niara-exchange-solana's E4p decisions name the EVM margin as
    "from the EVM side's measurement": it is measured here.
19. **§3.6 and §5, the settlement address per order (E4a3h).** The intent binds
    the settlement address (EIP-712 `verifyingContract`, the Solana text's
    `Program:` line, a passkey's challenge over that text), and the binding
    is enforced off-chain until on-chain intent verification, which must keep
    it. `orders.settlement_program`, the `settlement_changed` cancel reason,
    the automatic cancel when `chains.settlement_program` changes, and the
    worker's final refusal. Exact text: `docs/proposed-spec-edits-e4.md`,
    Edits 22 to 25.

