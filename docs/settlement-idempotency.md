# Settlement idempotency: one match, one settlement

TESTNET ONLY. How the engine and the chains make sure a match never settles twice, and
what happened when match `dfdddca9-1ffe-43ce-990b-96bb8fb67bd6` (iceberg e2e on Solana
devnet, 2026-12-01) needed two settlement attempts.

## 1. Root cause of the retry of match dfdddca9 (worker as of ec8e8cd)

### How the worker sends and retries (before the fix)

- `src/worker/worker.ts` `process()`: per round it (1) asks the adapter whether the match
  is already settled (`findSettlement`: the `["settled", match_id]` record), (2) checks
  expiry, (3) checks both delegations, (4) writes `settling` / `submitted` with
  `attempts + 1` and calls `adapter.settle`.
- `src/adapters/solana-adapter.ts` `settle()`: replay guard, build with a fresh blockhash,
  simulate, then `send` once (`skipPreflight: true, maxRetries: 0`: the RPC node forwards
  the transaction once and never rebroadcasts it) and `confirm` (web3.js
  `confirmTransaction` with the blockhash strategy: it waits for the signature or until
  the block height passes `lastValidBlockHeight`).
- Every RPC exception, including `confirm` throwing "block height exceeded", a 429, a
  timeout or a dropped websocket, becomes a **transient** `SettlementFailure`. The worker
  writes the row back to `pending` **with `tx_hash = null`**, sleeps the backoff
  (2 s, 4 s, ...) and starts a new round. That round checks the record and, when it does
  not exist yet, **builds and sends a new transaction** with a new blockhash.

### What happened (production logs, Railway, and devnet reads)

| Time (UTC) | Event |
|---|---|
| 18:55:40.823 | `settle_attempt` attempt 1: signature `4rSZbY4fVD1jddovrQf4yeWdm7Va7PDHRtj8dhmrWhaLChkM4geky5N2FhPiGfVEyNr2dj3mh7tHwsWM6QYMn9Xo` |
| 18:56:19.789 | `settle_retry`: `RPC: Signature 4rSZbY... has expired: block height exceeded.`, backoff 2000 ms |
| 18:56:22.114 | `settle_attempt` attempt 2 |
| 18:56:23.326 | `settled` with `3YAKjLWsmmJrkTJLUwsqJ5PNRDWuRNP4ujEKQAeXvGs7YrknPBThSPUaLj54jACdJPPQ6RTU6z67vsuMWJ23bhGp` |

Read-only devnet checks (2026-12-04): `getSignatureStatuses([4rSZbY...],
searchTransactionHistory)` returns `null` and `getTransaction` returns `null`: attempt 1
**never landed**. The settlement record `5vifpHoPxXD3RjZjfPNpAdAAjjitJCWafHzQyKEt1jKe` has
exactly one transaction, `3YAK...`. One settlement, no duplicate.

**Most likely cause:** attempt 1 was sent once with `maxRetries: 0` and never rebroadcast;
the packet was dropped before a leader included it (normal on the public devnet RPC under
load). Its blockhash then expired (~39 s later), `confirm` reported it, and the worker sent
attempt 2, which landed in about a second. The retry itself was correct here: the
blockhash had expired, so attempt 1 could no longer land.

### Can the worker retry while attempt 1 might still land? Yes (before the fix)

Plainly: **yes**. Any transient error thrown *after* `send` (a 429 or timeout during
`confirm`, a websocket drop, "fetch failed") sends the worker into a retry 2-5 s later,
while attempt 1's blockhash is still valid and attempt 1 may still land. The round's
`findSettlement` only sees a record that already landed, so the worker builds and sends
attempt 2. The tx hash of attempt 1 is not kept (`tx_hash` reset to null), so nothing
looks at attempt 1 again. Expiry and the "give up" path have the same gap: a match can be
failed as `expired` (or after `maxAttempts`) while attempt 1 is still in flight and then
lands, so the trade settles on-chain while the engine says it failed.

The chain still prevents a **double settlement**: both attempts carry the same
`match_id`, and only one can create the record (section 2). But the losing attempt costs
a fee, and a second bug made the race unsafe for the engine's books:

- When attempt 2 *lands and fails* because attempt 1 created the record first,
  `confirm` returns `InstructionError [0, Custom 0]` (system program: account already in
  use) and the adapter maps it with **empty logs** (`mapTransactionError(err, [])`), so the
  "already in use" log line that means "already settled" is never seen. The failure comes
  out as a permanent `account` error and the worker **fails the match** (quantity back to
  the book) although it settled on-chain.

The EVM adapter already kept the hash of a sent transaction in memory and waited for it
(`resolveInflight`), but only within one process: a restart lost it, and a transaction
the node forgot (`getTransaction` null) was taken as dropped even though its nonce was
still unused and it could still be mined.

Fixed in step 3 (below).

## 2. On-chain idempotency, per chain (read only)

Sources read: `niara-exchange-solana` at `ed7d32c`, `niara-contracts` at `ffbfa68`. That
the deployed bytecode matches these sources was not re-verified here (no chain reads of
program data or contract code).

| Chain | Deployed at | Match id recorded | Checked before any transfer | Never cleared | Test |
|---|---|---|---|---|---|
| Solana devnet | program `B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v` | PDA `["settled", match_id]` created with Anchor `init`: `programs/niara_exchange/src/instructions/settle.rs:121-129`, seed `constants.rs:46`, account `state.rs:406-412` | `init` fails ("already in use") before the handler body runs, so no token moves on a replay; `settle.rs:121` | `state.rs:407` "Never closed"; no `close` of `SettlementRecord` anywhere in `programs/niara_exchange/src` | `programs/niara_exchange/tests/test_settle.rs:242` `same_match_id_cannot_settle_twice` |
| Base Sepolia, Robinhood Chain testnet, Tempo testnet | `NiaraSettlement` `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F` on all three (`README.md:738, 901, 1058`) | `mapping(bytes16 => bool) settledMatches`: `src/NiaraSettlement.sol:63` | `if (settledMatches[matchId]) revert MatchAlreadySettled(matchId)`: `NiaraSettlement.sol:150`; set to true before any external call (checks-effects-interactions) at `:185`; `settle` is also `nonReentrant` (`:148`) | no write other than `:185`; the contract is not upgradeable (no proxy/UUPS in the source) | `test/NiaraSettlement.t.sol:1063, 1083`; invariant `test/invariant/Handler.sol:436` |

E4a3g: the replay guard is per contract. Base Sepolia's NiaraSettlement moves to
`0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE` (niara-contracts 477b109, the deadline
version) in the E4d window, whose `settledMatches` starts empty: no Base Sepolia match may
be pending or settling across the switch (`docs/deploy-railway.md` §8, step 0). The
address the engine uses is `public.chains.settlement_program` only (§7). E4a3h: an order
admitted under the old contract never settles through the new one. Each order records its
address (`orders.settlement_program`), the worker refuses a match of another address
(final, `settlement_changed`, nothing sent), and the service cancels those orders when the
row changes (`docs/decisions.md`, "Settlement address per order").

**Verdict: both chains reject a second settlement of the same match id. No program or
contract fix is needed.** One documentation nit, not a defect: the NatSpec at
`NiaraSettlement.sol:61-62` calls the Solana record `["settled", order_id]`; it is
`["settled", match_id]`. To fix in `niara-contracts` when convenient.

The engine's own guarantees stay layered on top of these (single worker by advisory lock,
the unique `settlements.match_id`, the record check before every send), but **the
on-chain check is the real guarantee**: everything the engine does only avoids wasted or
racing sends.

## 3. Engine fix: resolve the previous attempt on-chain before any resend

- `SettlementAdapter.settle(match, { onSent })` reports the tx hash the moment the chain
  has it; the worker stores it at once (`settlements.status = submitted`, `tx_hash`), so it
  survives a restart and is visible in `GET /v1/matches/:id` while unresolved.
- `SettlementAdapter.attemptState(match, attempt)` reads the chain and answers `landed`,
  `failed` (final: can never land) or `pending` (may still land). Since E4a3e the
  attempt carries what the database stored before its broadcast (signed bytes, Solana
  last valid block height, EVM nonce), and the answer never depends on the wall clock;
  section 4 has the rules:
  - **Solana**: signature status with history (confirmed/finalized: landed; landed with an
    error: final). No status: final only once the **finalized** block height has passed
    the attempt's stored `lastValidBlockHeight` (its blockhash expired); until then its
    stored bytes are sent again.
  - **EVM**: receipt (success with the match's `Settled` event: landed; reverted, or
    mined without it: final). No receipt: its stored bytes are sent again, and it is
    final only once the operator's **mined** nonce has passed the attempt's nonce.
  - An RPC error while reading is thrown and the worker treats it as `pending`.
- The worker resolves the previous attempt right after the replay-guard check and
  **before** expiry, coverage or a new send. While it is `pending`: no new send, no
  `expired` failure, no "gave up" failure; after `maxAttempts` rounds the match is left
  `settling` with its tx hash for the next run.
- A send that lands and fails (non-transient) is no longer failed blindly: the worker
  checks the replay guard first, and the Solana adapter checks the record after a failed
  confirmation (it returns no logs), so a send that lost the race to an earlier one of
  the same match is recorded as settled by the winner, not failed.
- The on-chain replay guard (section 2) remains the real guarantee; this only stops the
  engine from racing itself.

Tests: `test/worker/worker.test.ts` ("an attempt that may still land is never
duplicated": lands late, expires, RPC error and restart, no expiry while in flight, lost
race), `test/adapters/solana-adapter.test.ts` ("Solana attempt state"),
`test/evm/evm-adapter.test.ts` ("EVM attempt state").

## 4. Killed while sending, and restarts: decided by chain data only (E4a3d, E4a3e)

A SIGKILL (a shutdown drain past its bound, a crash, an OOM kill) can hit the process
while a settlement transaction is being handed to the chain.

**Before E4a3d:** the worker wrote `settling` with `tx_hash = null`, the adapter
broadcast, and only then did `onSent` write the id. A kill between the broadcast and
that write left `tx_hash = null`, and a transaction still in flight was **sent a second
time** by the next start (the chain refuses the second settlement, but it costs a fee).

**E4a3d** recorded the id before the broadcast. But what decides whether an attempt is
final lived only in memory (Solana `lastValidBlockHeight`, EVM nonce and signed bytes),
so after a restart the adapters fell back on the wall clock
(`SOLANA_UNKNOWN_ATTEMPT_MAX_AGE_SECS` = 300, `EVM_UNKNOWN_ATTEMPT_MAX_AGE_SECS` = 600,
measured from the row's `updated_at`). A chain that halts for longer than that would
have had a live attempt declared failed and a second one sent.

**Now (E4a3e):** the clock decides nothing about an attempt. Once the transaction is
signed, the adapter hands the worker its id, its exact signed bytes and its chain's field
(`SettleHooks.onSigned`, `solana-adapter.ts:227`, `evm-adapter.ts:471`), and the worker
writes them in ONE statement (`recordSignedAttempt`, `src/db/settlements.ts:212`;
`worker.ts:345`), into `settlements.signed_tx`, `last_valid_block_height` (Solana) and
`evm_nonce` (EVM) (migration `20261217120000_settlement_attempts`). If that write fails,
nothing is broadcast, then or later: the EVM adapter keeps an attempt in memory only
after it is recorded. These three columns are internal: no grant, policy, view, function
or route serves them (`test/db/settlement-attempts.test.ts`).

How the next start finds the match and its transaction:

1. `nextMatchToSettle` (`src/db/settlements.ts:50`) returns the oldest `pending` or
   `settling` match, with `lastAttempt` = the `submitted` row's id and stored metadata
   (`:108-115`). The worker takes it as `previous` (`worker.ts:262`).
2. Step 1, before anything else: `adapter.findSettlement` (`worker.ts:273`). If the
   match is settled on-chain, it is confirmed with the transaction that settled it.
3. Step 2: `attemptState(previous)` (`worker.ts:278`). `landed`: confirmed with that id.
   `pending`: no new send, no expiry, no failure; after `maxAttempts` rounds the match is
   left `settling` with its id for the next poll (`worker.ts:495`). `failed`: it can
   never land, so a new attempt may be sent.
4. `confirm` (`worker.ts:564`) records the landing slot through `onSettled`, then writes
   `confirmed` with the id.

**Solana: block height only** (`attemptState`, `solana-adapter.ts:142`):
- The id is the transaction's first signature, base58 (`:226`).
- The finalized block height is read BEFORE the signature status (`:148`): once it has
  passed the bound, every block that could hold the transaction is finalized, so the
  status read next sees it if it landed.
- A status decides as before: landed with an error is `failed`; confirmed or finalized
  is `landed`; processed is `pending`.
- No status and finalized block height > stored `last_valid_block_height` (`:162`):
  `failed`, its blockhash expired. Otherwise the stored bytes are sent again (same
  signature, `rebroadcast`, `:195`) and the attempt stays `pending`. A new transaction is
  never built while the blockhash may still be valid. A halted chain (block height
  frozen) keeps the attempt `pending` however long the halt lasts.
- A row written before E4a3e has no stored height. At its first observation by this
  process, H0 = `getBlockHeight("confirmed")` (`lastValidOf`, `:172`), and the attempt
  is final once the finalized height passes H0 + 150 (`BLOCKHASH_VALIDITY_BLOCKS`,
  `:85`). It is logged `legacy_attempt` (warn). The 150 is Agave's `MAX_PROCESSING_AGE`
  ("The maximum age of a blockhash that will be accepted by the leader", solana-sdk
  `clock`), and `getLatestBlockhash` answers `lastValidBlockHeight` = block height + 150 −
  the blockhash's age (Agave `Bank::get_blockhash_last_valid_block_height`), so a
  blockhash in use at H0 is valid at most until H0 + 150. Solana's docs (source:
  `solana-foundation/solana-com`, `apps/docs/content/docs/en/core/transactions/confirmation.mdx`):
  "If the transaction has not landed in a block before that blockhash is more than 150
  blocks old, about 30 seconds at 200ms slots, the network drops it and it can never be
  processed." The cookbook (`apps/docs/content/cookbook/transactions/confirmation.mdx`) says to poll `getBlockHeight` at `finalized` "until it
  returns a block height greater than the previously returned last valid block height".

**EVM: nonce only** (`attemptState`, `evm-adapter.ts:260`):
- The id is keccak256 of the signed bytes (`:469`).
- A receipt decides (`fromReceipt`, `:303`): success with the match's `Settled` event is
  `landed`; reverted, or success without it (a cancellation used the nonce), is
  `failed`.
- No receipt: the stored bytes are sent again (same hash, same nonce, `rebroadcast`,
  `:314`). Whatever the node answers ("already known", "nonce too low", ...) only leads
  to the nonce check, never to a new send.
- `failed` only once the operator's MINED nonce (`latest`) has passed the attempt's
  nonce and there is no receipt for it (`:270`). If the match is settled anyway, by a
  same-nonce sibling (the attempt a replacement replaced, or the reverse), it is
  `landed` with the transaction that settled it (`:275`).
- `pending` otherwise. Blocks, never seconds: once the attempt is the operator's next
  nonce to be mined and has stayed unmined for `EVM_REPLACE_AFTER_BLOCKS` blocks
  (default 50, counted from its first observation by this process, `:284-289`), it is
  `stuck`. An attempt behind an earlier unmined nonce waits and is never stuck (`:288`):
  replacing it could not help. A halted chain produces no blocks, so nothing is
  replaced.
- A `stuck` attempt is replaced by the worker (`replaceStuck`, `worker.ts:442`;
  `replace`, `evm-adapter.ts:372`) with the SAME nonce and both fees raised by
  `REPLACEMENT_BUMP_PCT` = 15% over the stuck attempt's (parsed from its stored bytes),
  or the node's current fee if higher (`prepare`, `:490`). geth refuses a replacement
  unless both the fee cap and the tip rise by at least `--txpool.pricebump` ("Price bump
  percentage to replace an already existing transaction", default 10); reth's
  `--txpool.pricebump` defaults to 10 too. If the match can no longer land before
  `expires_at` (the deadline margin, spec §2), the replacement is a cancellation instead
  (a 0-value transfer to the operator, `:455`). Mined, it frees the nonce, the attempt
  is `failed`, and the match fails as expired. If the settle would now revert, the
  replacement is a cancellation too. The replacement is recorded before its broadcast
  like any send and does not count as a new attempt. A fresh nonce is never used while
  the attempt's nonce is unmined.
- A row written before E4a3e has no stored nonce. At its first observation by this
  process (`legacyBound`, `:332`): if the node still has the transaction, its own nonce;
  otherwise P0 = `getTransactionCount("pending")`. The old nonce was taken from that
  count when nothing else of the operator was pending, so it is at most P0. It is logged
  `legacy_attempt` (warn, with `p0` and `source`). Final once the mined nonce passes the
  bound; when stuck, the replacement uses nonce P0. **If the old nonce was lower than P0,
  both transactions can be mined, and NiaraSettlement's replay guard (`settledMatches`)
  is what refuses the second settlement.**

**An RPC that answers another id** (`src/adapters/rpc-id-guard.ts`): our id is
authoritative and is the one recorded; the RPC's is never stored. Every mismatch, on a
send (`solana-adapter.ts:232`, `evm-adapter.ts:478`) or a rebroadcast, is logged
`rpc_id_mismatch` (error: chain, the RPC's host only, expected and returned id) and
counted per chain. The send is treated as possibly broadcast: no new send; the attempt
goes through `attemptState` with our id. After `RPC_ID_MISMATCH_LIMIT` = 3 in one
process, nothing more is SENT on that chain until the service restarts (no settlement, no
replacement, no rebroadcast): `settlement_paused` (error, reason `rpc_untrusted`). The
worker leaves that chain's matches as they are (`paused`, `worker.ts:333`). Reads,
expiry and order admission are unchanged. `/health` shows `settlementRpc` per chain
(`{ idMismatches, paused }`, `main.ts:199`).

Tests:
- `test/worker/restart-after-kill.test.ts`, per chain (the killed worker hangs in its
  send):
  - killed right after the broadcast, the transaction landing before the restart;
  - killed right after the broadcast, still in flight at the restart (no send; recorded
    once it lands);
  - killed after recording but before the broadcast (Solana: the same bytes again while
    the blockhash is valid, then exactly one new send; EVM: the same bytes again, mined).
- `test/worker/deterministic-restart.test.ts`:
  - Solana: a halted chain with the clock an hour ahead; a kill before the broadcast,
    then the rebroadcast lands; a legacy row and H0; a refused record write.
  - EVM: a dropped transaction; stuck, then replaced; stuck at expiry, then cancelled;
    the nonce used by another transaction; a legacy row and P0; a refused record write.
  - Wrong RPC ids: logged, the chain paused after 3, `/health`.
- Unit tests: `test/adapters/solana-adapter.test.ts`, `test/evm/evm-adapter.test.ts`,
  `test/adapters/rpc-id-guard.test.ts`.

## 5. Tracing: one `settlement_attempt` log line per step

Every step of every attempt logs one JSON line (`event: "settlement_attempt"`) with
`matchId`, `chain`, `chainId` (CAIP-2), `attempt`, `txHash` (Solana signature / EVM hash,
null before a send), `outcome` and `errorClass`, plus `error`/`reason`/`fault`/`delayMs`
where they apply. Outcomes: `sent`, `confirmed`, `already_settled`, `in_flight`,
`replaced` (EVM, with `replaces` and `cancel`), `replace_failed`, `not_landed`, `retry`,
`failed`, `unresolved`. Since E4a3f, a match skipped because it depends on an unresolved
one logs `settlement_waiting` (`matchId`, `chain`, `chainId`, `behind`: the match it
waits for) instead, once per poll (§6). Error classes: a `SettlementFailure` kind
(`transient`, `program`, `account`, `operator_funds`, `precondition`), or `expired`,
`coverage`, `unclassified`. Error texts are URL-scrubbed in the worker (`<url>`), and the
service's log function redacts every configured secret on top (database URL, private RPC
URLs, keystore passwords, operator keys). The old `settle_attempt`, `settled`,
`settle_retry`, `settle_failed` and `settle_unknown` events are replaced.

Railway filter for one match: `@event:settlement_attempt @matchId:<uuid>` (or plain
text search for the match id).

## 6. A pending match never blocks other chains or unrelated matches (E4a3f)

### Root cause (worker as of E4a3e, `64c8d7e`)

One drain served every chain: it took the oldest unsettled match across all chains
(`nextMatchToSettle(tx, this.chains, skip)`). An attempt that might still land was
retried inside the run with backoff (`in_flight`, then a transient failure, up to
`maxAttempts` rounds), and then `giveUp` THREW (`worker.ts:513` at `64c8d7e`: "will retry
on the next run"). The throw ended the whole drain. So a halted Solana chain, whose
attempt stays pending by design (§4: final only by block height), stopped every EVM
settlement behind it, every poll, for as long as the halt lasted. A dead RPC on one chain
did the same, after burning its backoff.

### The rule

- **Each chain drains on its own** (`drainChain`, `worker.ts:251`): its own query
  (`nextMatchToSettle(tx, [chain], skip)`), its own poll (`start` / `tickChain`,
  `worker.ts:283-302`: a chain whose drain is still running skips the tick, the others
  do not wait), its own backoff sleeps. `drain()` runs every chain at once
  (`Promise.allSettled`, `worker.ts:233`), so a failing chain does not stop the others
  and the shutdown still waits for all of them.
- **A pending match is skipped, not waited for.** When its previous attempt may still
  land, the worker returns `pending` at once (`worker.ts:354`; after replacing it if it is
  a stuck EVM nonce): no new send, no row write, no expiry. `giveUp` returns `pending`
  instead of throwing when the chain cannot be read or the attempt may still land
  (`worker.ts:568`). The drain adds it to its skip set and goes on. The next poll reads it
  again FIRST (`seq` order), so it keeps its place and nothing behind it overtakes it
  unchecked.
- **What waits behind it** (`dependsOn`, `worker.ts:150`): a later match of the same
  chain that depends on it is `waiting`, skipped unread (`settlement_waiting`, with
  `behind`). A waiting match holds back the matches that depend on it in turn, so one
  wallet's matches still settle in `seq` order. Everything else proceeds.

| Chain kind | Waits behind an unresolved match | Evidence |
|---|---|---|
| EVM | **every** later match of that chain | A new settle takes the operator's nonce from `getTransactionCount(pending)` (`evm-adapter.ts:497`). Behind an unmined nonce N it gets N+1 and cannot be mined first. If the node dropped N, the pending count is N again and the new match would take nonce N, competing with the attempt's rebroadcast of the same nonce (§4: "a fresh nonce is never used while the attempt's nonce is unmined" would no longer hold across matches). The attempt always resolves without help: mined, replaced or cancelled with the same nonce (`replaceStuck`), or its nonce used. |
| Solana | a later match sharing a **wallet** (buyer or seller, either role) or the **asset mint** | A transaction has no sequence number and holds its write locks only while it executes, so an unlanded transaction blocks nothing on-chain. `settle` writes (IDL `niara_exchange.json`): the operator (fee payer, every match), `seller_asset_account`, `buyer_asset_account`, `buyer_payment_account`, `seller_payment_account` (the wallets' token accounts), `fee_ledger` and `fee_vault` (per payment mint: every match of the chain), `cashback_ledger` (per asset listing and payment mint) and `settlement_record` (per match). A shared wallet means the later match's delegation and balance checks read token accounts the pending one may still debit, and the two could land in either order. A shared asset mint shares the writable `cashback_ledger`. The payment mint (USDT, the chain's only payment asset) is common to every match; counting it would serialize the whole chain, and its side is covered by the wallets, whose USDT accounts the settle writes. |
| Another chain | never | Separate drain, separate poll. |

Deferred matches (landed, landing slot unknown) and paused ones (the chain's sends paused
after wrong RPC ids) are skipped as before; they hold nothing back, since a deferred
match has landed and a paused chain sends nothing at all.

### Behaviour changes

- A pending attempt is read once per poll (`WORKER_POLL_SECS`, default 5 s) instead of
  being retried with backoff inside one run: `runOnce` returns `pending` where it used to
  throw "may still land ... will retry on the next run", and a send that lands late is
  confirmed on the next poll.
- `worker_error` is no longer logged for an attempt that may still land or a chain that
  cannot be read; the `unresolved` and `in_flight` lines still are. `worker_error` now
  carries `chain`.

Tests: `test/worker/independent-drains.test.ts`. A halted Solana chain: EVM settles, an
unrelated Solana match settles, same-wallet, same-mint and transitive matches wait, the
pending match is read first when the chain resumes, then its dependents settle in `seq`
order, nothing is sent twice. An EVM pending attempt holds back an unrelated match of its
chain but not Solana. With `start()`, EVM matches added later keep settling while the
Solana RPC hangs. An unreachable chain is `pending` and its dependents wait.
`dependsOn` has its own unit cases.

## 7. The on-chain settle deadline, its clock margins, and the send guards (E4a3g)

### The guarantee

Spec §2: a match never settles after its `expiresAt`, **by UTC** (decision E4p2 in
`niara-exchange-solana`). Since E4p (Solana, `845946a`) and niara-contracts `477b109` (EVM),
`settle` takes a `deadline` and refuses a block whose own clock is past it: inclusive on
both chains (`now <= deadline` passes), with 0 refused (`ZeroDeadline`; Solana also refuses
a negative i64).

A chain's clock lags UTC: a settle accepted at the deadline second exists, in UTC, up to
that chain's lag later. So the engine passes

    deadline = expiresAt − margin(chain)

with `margin` = the worst measured lag, as an upper bound, rounded up to a whole second
(`src/adapters/clock-margin.ts`, `settleDeadline`). A settle then lands by
`expiresAt − margin + lag < expiresAt` in UTC. The margin is at least 1 s, which also turns
the spec's exclusive `expiresAt` into the chains' inclusive deadline.

| | Solana | EVM |
|---|---|---|
| Call | `settle(match_id [u8;16], asset_amount u64, payment_amount u64, deadline i64)`, data 48 bytes: discriminator, match id, the two amounts and the deadline, little-endian (IDL vendored byte for byte, sha256 `d0db7848…`) | `settle(bytes16,address,address,address,address,uint256,uint256,uint64)`, selector `0x332ce398` (was `0x42c4c017`); ABI vendored from the 477b109 build output |
| Clock | `Clock::unix_timestamp` | `block.timestamp` |
| Expired | `SettlementExpired` (6062) | `SettlementExpired(bytes16 matchId, uint64 deadline, uint256 blockTimestamp)` (`0x73e78319`) |
| Zero | `ZeroDeadline` (6061) | `ZeroDeadline()` (`0xf728a305`) |
| Check order | after the replay guard, before any token CPI | after the replay guard, before any external call |

The worker's two margins stay, as liveness margins: no match with less than
`SETTLEMENT_MARGIN_SECS` (60 s) left, and no send within `SETTLE_DEADLINE_MARGIN_SECS` (90 s)
of `expires_at`. The configuration requires `SETTLE_DEADLINE_MARGIN_SECS − margin ≥ 30 s`
on every chain, so a send always keeps 30 s to land before its on-chain deadline.

### How the margins were measured

The lag is measured as a strict upper bound: the time the RPC's answer was **received**
(local clock + the median NTP offset) minus the chain's timestamp.

- **EVM** (`scripts/measure-evm-clock-lag.py`, read-only public RPCs, chain ids checked).
  `eth_getBlockByNumber("latest")` is polled every 0.25 s, and each block is compared at its
  first sight. The first block of a run is dropped. NTP: SNTP rounds to `time.google.com`,
  `time.cloudflare.com` and `pool.ntp.org` before and after each run; median offsets 0.082,
  0.060 and 0.066 s. Three runs on 2026-12-19: 03:44 UTC (90 s), 03:48 (90 s) and 04:02
  (120 s). Raw data: `~/niara-logs/e4a3g/clock-lag-{1,2,3}.json` on the dev machine.
- **Solana**: E4p's 117 reads of the devnet Clock sysvar at processed, confirmed and
  finalized (niara-exchange-solana `docs/devnet-deploy.md`, "Devnet clock vs UTC"),
  recomputed at the answer's receipt.

| Chain | Samples | Lag median (midpoint) | Max (midpoint) | Max (upper bound) | Upper bound > 1 s | > 2 s | Margin |
|---|---|---|---|---|---|---|---|
| Solana devnet | 117 reads | about 1 s | 2.06 s | 2.27 s | | | **3 s** |
| Base Sepolia (84532) | 1 099 blocks | 0.35 s | 0.95 s | 1.06 s | 0.2 % | 0 | **2 s** |
| Robinhood Chain testnet (46630) | 436 blocks | 1.23 s | 2.15 s | 2.60 s | 85.6 % | 3.2 % | **3 s** |
| Tempo testnet (42431) | 542 blocks | 1.20 s | 1.87 s | 2.08 s | 82.3 % | 0.2 % | **3 s** |
| HyperEVM testnet (998) | 253 blocks | 0.51 s | 1.71 s | 2.72 s | 5.1 % | 0.8 % | **3 s** |

Per-run maxima at the midpoint: Base Sepolia 0.95 / 0.88 / 0.89 s, Robinhood 2.15 / 2.01 /
2.00 s, Tempo 1.87 / 1.75 / 1.81 s, HyperEVM 0.96 / 1.33 / 1.71 s. Base Sepolia blocks were
sometimes seen up to 0.72 s **before** their timestamp: its clock can run ahead of UTC,
which only makes the guarantee safer. niara-contracts' README proposes `expiresAt − 1` for
EVM. That is not enough: a 1 s margin would have let a Robinhood, Tempo or HyperEVM settle
land up to 1.7 s after `expiresAt` by UTC.

Every chain of `src/chains.ts` must have a measured margin: `CLOCK_MARGINS` has no
optional entry. `SETTLE_CLOCK_MARGIN_SECS_<CHAIN>` may only raise it, up to 60 s.
Measure again, and raise the margin, if a chain's block production or RPC changes.

### Outcomes

| Refusal | Failure kind | Match fault | Retried |
|---|---|---|---|
| `SettlementExpired`, from a simulation, a landed attempt (Solana `status.err`; EVM: a reverted receipt, simulated again at its block to name the error) or the last round | `expired_on_chain` | `expired` | never |
| `ZeroDeadline`, or a deadline the engine cannot compute (not positive, margin below 1 s) | `engine_bug`, logged `settlement_engine_bug` (error) | `none` | never |

`AttemptState.failed.final` carries such a landed refusal, so the worker fails the match at
once instead of resending (`worker.ts`, `failFinal`).

### Send guards

A settlement is signed or rebroadcast only to code the engine knows:

- **Solana: the niara_exchange program guard** (`src/solana/niara-exchange-program.ts`).
  At start and every `NIARA_EXCHANGE_PROGRAM_CHECK_SECS` (default 300), the ProgramData of
  `B311xH3P…` is read. The first N bytes of its program area are hashed for each known build,
  and everything after them must be zeros (the area of an extended program, and the old
  ELF's own last bytes). Known builds (`src/solana/niara-exchange-programs.json`):
  `2026-11-14-deadline-ignored` (`a2423edf…`, 759 704 bytes: it accepts the 48-byte data
  and ignores the deadline) and `e4p-845946a-deadline-enforced` (`d97bbdf9…`, 765 048
  bytes). Unknown or unreadable: `niara_exchange_program_unknown` (error) and
  `settlement_paused` with reason `unknown_program`; `settlement_resumed` once known.
  `/health` shows `niaraExchangeProgram` (label, `enforcesDeadline`, `sendsPaused`).
- **EVM: the settlement code guard** (`src/evm/settlement-code.ts`). At start and every
  `SETTLEMENT_CODE_CHECK_SECS` (default 300), `eth_getCode` at each settlement chain's bound
  address is hashed (keccak256, the account's codeHash) and compared with the chain's list
  in `src/evm/settlement-code-hashes.json`. Base Sepolia:
  `niara-contracts-477b109-redeploy-phase1`, `0x126ff652…a241`, read on-chain at block
  73651182 (`eth_getCode` and `eth_getProof` agree) and equal to the 477b109 build with its
  listingRegistry immutable filled in (`test/evm/fixtures/`). Robinhood, Tempo and HyperEVM:
  empty, so their sends stay paused until their deadline contracts are deployed and listed.
  Unknown code, no code or unreadable: `settlement_code_unknown` (error) and
  `settlement_paused`, reason `unknown_settlement_code`. A row that names another address
  than the one bound at start: reason `settlement_address_changed`, until a restart binds
  the new one. `/health` shows `settlementCode` per chain.

Both guards pause sends only: reads, expiry, order admission and cancellation are
unchanged. A chain is paused until its first check finds a known build. The worker skips a
paused chain (`sendsPaused`), and the adapters refuse to sign or rebroadcast while paused.

### One source for the settlement address

The EVM NiaraSettlement address is `public.chains.settlement_program`, and nothing else:

- `config/evm-testnets.json` has no `settlement` key; a file that names one is refused
  (`src/evm/settings.ts`).
- The service reads the row once at start and binds it (`bindSettlement`) into the
  adapter, both allowance readers (the spender of the coverage check) and the code guard.
  A settlement chain without a row address refuses to start.
- The EVM listing sync reads the row and updates `quote_asset` only `where
  lower(settlement_program) = lower(<the address it planned with>)`; it never writes
  `settlement_program`. The operator sets it with SQL (`docs/deploy-railway.md` §8).
- `scripts/e2e-evm.ts` takes it from `GET /v1/markets`.

`test/evm/settings.test.ts` checks that `src/`, `scripts/` and `config/` hold no copy of
either deployment's address and no other source.

Tests: `test/solana/codec.test.ts` (the 48 bytes against a fixture built by the program
repo's Anchor coder, the IDL hash, the error codes), `test/adapters/solana-adapter.test.ts`
and `test/evm/evm-adapter.test.ts` (the deadline value per chain, the calldata byte for
byte, the inclusive boundary, simulated and landed `SettlementExpired`, `ZeroDeadline`, the
send gate), `test/worker/worker.test.ts` (final outcomes), `test/solana/niara-exchange-program.test.ts`
and `test/evm/settlement-code.test.ts` (the guards on real binaries and code, unknown,
padded, unreadable, address changed), `test/config.test.ts` (margins and floors).

