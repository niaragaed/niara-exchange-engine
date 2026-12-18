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

### Root cause (worker as of E4a3e, `7dd5080`)

One drain served every chain: it took the oldest unsettled match across all chains
(`nextMatchToSettle(tx, this.chains, skip)`). An attempt that might still land was
retried inside the run with backoff (`in_flight`, then a transient failure, up to
`maxAttempts` rounds), and then `giveUp` THREW (`worker.ts:513` at `7dd5080`: "will retry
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
