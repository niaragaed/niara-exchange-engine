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
