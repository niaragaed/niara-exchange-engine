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
- `SettlementAdapter.attemptState(match, { txHash, sentAt })` reads the chain and answers
  `landed`, `failed` (final: can never land) or `pending` (may still land):
  - **Solana**: signature status with history (confirmed/finalized: landed; landed with an
    error: final). No status: final only once the **finalized** block height has passed
    the attempt's `lastValidBlockHeight` (its blockhash expired). After a restart that
    height is unknown: final only after 5 minutes with no status (a blockhash lives 150
    blocks, about 60-90 s).
  - **EVM**: receipt (success: landed; reverted: final). No receipt: final only once the
    operator's **mined** nonce has passed the attempt's nonce (another transaction used
    it). A transaction the node forgot is not final by itself; a new send would then reuse
    the same free nonce, so at most one of the two can be mined.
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

## 4. Killed while sending: the id is recorded before the broadcast (E4a3d)

A SIGKILL (a shutdown drain past its bound, a crash, an OOM kill) can hit the process
while a settlement transaction is being handed to the chain.

**Before E4a3d:** the worker wrote `settling` with `tx_hash = null`, the adapter
broadcast, and only then did `onSent` write the id (Solana: `send`, then `onSent`;
EVM: `sendRawTransaction`, then `onSent`). A kill between the broadcast and that write
left `tx_hash = null`. The next start reads `lastAttempt` only from a `submitted` row
with a hash (`src/db/settlements.ts:99-102`), so it had nothing to resolve:
- If the transaction had already landed, step 1 (`findSettlement`) found it, and the
  match was recorded correctly.
- If it was still in flight, the new worker **sent a second transaction**. The chain
  allows only one settlement, so the loser fails, but it costs a fee.

`test/worker/restart-after-kill.test.ts` reproduced this on both chains before the fix.

**Now:** the transaction's id is fixed once it is signed, so the adapters hand it to the
worker **before** the broadcast (`SettleHooks.onSigned`), and the worker writes it
(`submitted`, `tx_hash`, `src/worker/worker.ts:313`). If that write fails, nothing is
broadcast. How the next start finds the match and its transaction:

1. `nextMatchToSettle` (`src/db/settlements.ts:44`) returns the oldest `pending` or
   `settling` match, with `lastAttempt = { txHash, sentAt }` (sentAt: the row's
   `updated_at`) (`:99-102`). The worker takes it as `previous` (`worker.ts:240`).
2. Step 1, before anything else: `adapter.findSettlement` (`worker.ts:251`). If the
   match is settled on-chain, it is confirmed with the transaction that settled it.
3. Step 2: `attemptState(previous)` (`worker.ts:256-258`). `landed`: confirmed with that
   id. `pending`: no new send, no failure; after `maxAttempts` rounds the match is left
   `settling` with its id for the next poll (`worker.ts:427-432`). `failed`: it can never
   land, so a new attempt may be sent.
4. `confirm` (`worker.ts:501`) first records the landing slot through `onSettled`
   (`worker.ts:504`; `main.ts:163` reads the Solana signature status slot, `main.ts:169`
   the EVM receipt's block number), then writes `confirmed` with the id.

Per chain:

- **Solana.** The id is the transaction's first signature, base58
  (`solana-adapter.ts:171`). It is recorded (`:173`) before `send` (`:174`).
  `findSettlement` (`:112`) reads the `["settled", match_id]` record, then its oldest
  successful signature (`settleTransactionOf`, `:202`). `attemptState` (`:119`) reads
  the signature status with history. Without a status, and after a restart (its
  `lastValidBlockHeight` unknown), the attempt is `pending` until it is
  `SOLANA_UNKNOWN_ATTEMPT_MAX_AGE_SECS` (300 s, `:65`) old. Its blockhash has long
  expired by then, so it can never land: a signature recorded but never broadcast costs
  at most that wait.
- **EVM.** The id is keccak256 of the signed bytes (`evm-adapter.ts:267`). It is
  recorded (`:271`) before `sendRawTransaction` (`:272`). `findSettlement` (`:176`)
  reads `settledMatches(matchId)` (`isSettled`, `:348`), then the transaction of the
  match's `Settled` event (`settleTransactionOf`, `:355`). `attemptState` (`:181`):
  - a receipt means landed or reverted;
  - otherwise the attempt's nonce against the operator's mined nonce.
  - If the node does not know the transaction and this process signed it, the same
    signed bytes are sent again (`:197-201`): same hash, same nonce, never a second
    transaction.
  - After a restart the bytes are gone. A transaction unknown to the node is then
    `pending` until `EVM_UNKNOWN_ATTEMPT_MAX_AGE_SECS` (600 s, `:80`) after it was
    recorded, since it may never have been broadcast. Then it is `failed`. The new send
    takes the operator's next free nonce, so it competes with the old transaction if
    that one still exists somewhere, and the contract's replay guard settles any tie.

The tests in `test/worker/restart-after-kill.test.ts`, per chain, use the real adapter
over the mocked chain and the real worker on PGlite; the killed worker hangs in its
send:
- killed right after the broadcast, the transaction landing before the restart;
- killed right after the broadcast, still in flight at the restart (no send; recorded
  once it lands);
- killed after recording but before the broadcast (no send while it could land, then
  exactly one).

Each ends with the match `settled` / `confirmed` with the transaction's id, the
landing slot of that transaction, one transaction on the chain, and no failure.

## 5. Tracing: one `settlement_attempt` log line per step

Every step of every attempt logs one JSON line (`event: "settlement_attempt"`) with
`matchId`, `chain`, `chainId` (CAIP-2), `attempt`, `txHash` (Solana signature / EVM hash,
null before a send), `outcome` and `errorClass`, plus `error`/`reason`/`fault`/`delayMs`
where they apply. Outcomes: `sent`, `confirmed`, `already_settled`, `in_flight`,
`not_landed`, `retry`, `failed`, `unresolved`. Error classes: a `SettlementFailure` kind
(`transient`, `program`, `account`, `operator_funds`, `precondition`), or `expired`,
`coverage`, `unclassified`. Error texts are URL-scrubbed in the worker (`<url>`), and the
service's log function redacts every configured secret on top (database URL, private RPC
URLs, keystore passwords, operator keys). The old `settle_attempt`, `settled`,
`settle_retry`, `settle_failed` and `settle_unknown` events are replaced.

Railway filter for one match: `@event:settlement_attempt @matchId:<uuid>` (or plain
text search for the match id).
