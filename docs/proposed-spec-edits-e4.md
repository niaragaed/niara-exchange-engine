# Proposed spec edits: passkey-signed orders (E4a), aggregate coverage (E4a2), settlement restart rules (E4a3e), the settle deadline (E4a3g) and the settlement address per order (E4a3h)

For `niara-exchange-solana/EXCHANGE-MULTICHAIN-DESIGN.md`, which is edited only in that
repo. Founder decisions W1-W9 of 2026-12-06 (`docs/wallet-settlement-design.md` §6.4, §7).
The engine side is built in `niara-exchange-engine` (E4a: commits bfd33fe, 16c190e,
3ce6a48, f48c0d9, e5ef485; E4a2: 4b94835 aggregate coverage for every scheme, 159e216
passkey re-check endpoint, a717e72 periodic sweep). The exact bytes and rules are in
`docs/webauthn-intent-spec.md`, with the vectors in `docs/webauthn-intent-vectors.json`.
Line numbers refer to the spec as of 2026-12-06. Each edit gives the text to add or
replace. TESTNET ONLY throughout.

E4a2 closes the "aggregate delegations are not summed" gap for every scheme (Edits 1, 2,
10, 11, 12) and adds two ways to take a removed passkey's orders out of the book (Edit 6)
and a sweep for coverage that drifts after admission (Edit 12).

E4a3b (5c3184b, 8320bda) sharpens Edit 2 and Edit 12. An unknown landing slot is never
replaced by a stand-in: the match stays unsettled until the slot can be read. The sum is
read atomically against fills, at admission and in the sweep.

E4a3e (288eca7, 00529b5, 37b4edf, 9861ee9, a54dfae) replaces the wall-clock restart rules
of §2 and §5 with rules from chain data only (Edits 13 to 17). Each attempt is stored
with its signed bytes and the field that decides its finality (Solana
`lastValidBlockHeight`, EVM nonce) before its broadcast. A Solana attempt is final by
block height only, an EVM attempt by nonce only, a stuck EVM attempt is replaced with the
same nonce, and an RPC that answers a send with another transaction id is never trusted.
The engine side is described in `docs/settlement-idempotency.md` §4. Line numbers for
Edits 13 to 17 refer to the spec as of 2026-12-17.

E4a3f extends Edit 14 (the field an attempt carries follows `chains.kind`, never a chain
id) and Edit 17 (a pending match never blocks other chains or the matches of its chain
that do not depend on it). The engine side is in `docs/settlement-idempotency.md` §6.

E4a3g (ec8cbf4 Solana, 6452032 EVM) adds the settle deadline in UTC, the send guards and
the single source of the EVM settlement address (Edits 18 to 21). It complements the
spec edits niara-exchange-solana keeps for E4s2 (its `docs/decisions.md`, "Spec edits
waiting for E4s2", items 1, 6, 9 and 10): those state the Solana side and leave the EVM
margin "from the EVM side's measurement", which is given here. The engine side is in
`docs/settlement-idempotency.md` §7. Line numbers for Edits 18 to 21 refer to the spec
as of 2026-12-19 (niara-exchange-solana `de092e1`).

---

E4a3h binds every order to the settlement program or contract it was admitted under
(Edits 22 to 25): `orders.settlement_program`, the `settlement_changed` cancel reason, the
worker's refusal and the automatic cancel when `chains.settlement_program` changes. The
engine side is in `docs/decisions.md` ("Settlement address per order"). Line numbers for
Edits 22 to 25 refer to the spec as of 2026-12-19 (niara-exchange-solana `de092e1`).

## §2 Architecture overview

### Edit 13: `SettlementAdapter` interface and the paragraph below it (lines ~115-142)

Replace the interface with:

> ```ts
> interface SentAttempt {
>   txHash: string;                     // Solana signature / EVM keccak256(signed bytes):
>                                       //   computed by us, never the RPC's answer
>   signedTx: Uint8Array | null;        // the exact signed bytes, rebroadcast as they are
>   lastValidBlockHeight: number | null; // Solana only
>   evmNonce: number | null;            // EVM only
> }                                     // all three null on a row from before E4a3e
>
> interface SettlementAdapter {
>   chain: 'solana-devnet' | 'base-sepolia' | 'robinhood-testnet'
>        | 'hyperevm-testnet' | 'tempo-testnet';
>   settle(match: Match, hooks?: {
>            onSigned?(attempt: SentAttempt & { signedTx: Uint8Array }): Promise<void>;
>            onSent?(txHash: string): Promise<void> })
>     : Promise<{ txHash: string; alreadySettled: boolean }>;
>   // sends nothing new: what became of an attempt sent earlier (may rebroadcast its
>   // own stored bytes, same id)
>   attemptState(match: Match, attempt: SentAttempt)
>     : Promise<{ state: 'landed'; txHash: string } | { state: 'failed'; reason: string }
>             | { state: 'pending'; reason: string; stuck?: true }>;
>   // EVM only: same nonce, higher fees; a cancellation when the match cannot land
>   // before its expiry
>   replace?(match: Match, stuck: SentAttempt, o: { cancel: boolean }, hooks?: ...)
>     : Promise<{ txHash: string; cancel: boolean }>;
>   findSettlement(match: Match): Promise<string | null>;  // sends nothing
>   isListed(asset: string): Promise<boolean>;
> }
> ```

In the paragraph below it, replace "`onSigned` hands the worker the transaction's id once
it is signed and **before** it is broadcast; if the worker's write of it fails, nothing
is broadcast." with:

> `attemptState` decides from chain data only (block heights, nonces, receipts), never
> from the wall clock (§5, settlement worker). `onSigned` hands the worker the
> transaction's id, its signed bytes and its chain's finality field (Solana
> `lastValidBlockHeight`, EVM nonce) once it is signed and **before** it is broadcast;
> the worker writes all of it in one statement, and if that write fails, nothing is
> broadcast, then or later. The id is ours: an RPC that answers a send with another id
> is never trusted (§5).

### Edit 18: "A match never settles after `expiresAt`" (line ~178) and "Who enforces that today" (lines ~197-204)

Replace the sentence at line ~178 with:

> A match never settles after `expiresAt`, **by UTC**.

Replace the "Who enforces that today" paragraph with:

> **Who enforces that.** The chain, against its own clock: `settle` takes a
> `deadline` (Solana `i64`, EVM `uint64`) and refuses a block past it
> (`SettlementExpired`; inclusive: `now <= deadline` passes) and a zero deadline
> (`ZeroDeadline`; Solana also refuses a negative one). A chain's clock lags UTC,
> so the engine passes `deadline = expiresAt − margin(chain)`, where the margin is
> the chain's worst measured lag behind UTC rounded up to a whole second (at least
> 1 s). The lag is measured as an upper bound: the time an RPC answer was received
> (NTP-corrected) minus the chain's timestamp, for each new block (EVM, polled every
> 0.25 s) or Clock read (Solana). A settle accepted at its deadline then lands before
> `expiresAt` by UTC.
>
> | Chain | Samples (2026-12-18/19) | Worst lag (upper bound) | Margin |
> |---|---|---|---|
> | Solana devnet | 117 Clock reads | 2.27 s | 3 s |
> | Base Sepolia | 1 099 blocks | 1.06 s | 2 s |
> | Robinhood Chain testnet | 436 blocks | 2.60 s | 3 s |
> | Tempo testnet | 542 blocks | 2.08 s | 3 s |
> | HyperEVM testnet | 253 blocks | 2.72 s | 3 s |
>
> A chain is settled only with a measured margin; configuration may raise a margin,
> never lower it. The two off-chain margins stay as liveness margins (fail before
> sending rather than send a settle that would be refused): the engine does not match
> an order with less than `SETTLEMENT_MARGIN_SECS` (60 s) left, and the worker does not
> send within `SETTLE_DEADLINE_MARGIN_SECS` (90 s) of `expires_at`, which must exceed
> every chain's margin by at least 30 s. `SettlementExpired` is a final failure (reason
> `expired_on_chain`, fault `expired`, never retried); `ZeroDeadline` is an engine bug
> (final, fault `none`, logged at error level).

### Edit 19: after the `SettlementAdapter` paragraph (Edit 13)

Add:

> A `failed` attempt state may carry the final refusal that made it fail
> (`SettlementExpired`, `ZeroDeadline`); the worker then fails the match at once.
> On EVM a reverted receipt is simulated again at its block to name the refusal.
>
> **Send guards.** An adapter signs and rebroadcasts only to code the engine has
> been checked against. On Solana, the deployed `niara_exchange` ProgramData is
> hashed over each known build's length, with zeros required after it. On EVM, the
> keccak256 of `eth_getCode` at the chain's settlement address (the codeHash, one per
> deployment because of the immutables) is compared with a vendored list. Both are
> checked at start and on an interval (300 s by default). While a chain's code is
> unknown or unreadable, its settlement sends pause (`settlement_paused`: reason
> `unknown_program` on Solana, `unknown_settlement_code` on EVM); reads, expiry, order
> admission and cancellation go on. The health endpoint shows the live build per
> chain. An EVM chain whose `chains.settlement_program` changes while the service runs
> pauses (`settlement_address_changed`) until a restart binds the new address.

---

## §3.5 Custody model

### Edit 1: after "Aggregate delegations are not summed (known gap)" (line ~429)

Add a bullet:

> - **Niara wallets: standing allowances, summed (decisions W5, W7).** A Niara Wallet
>   (passkey smart account, program `niara_wallet`) does not approve each order. It grants
>   one standing SPL delegation per mint to the vault authority (`ApproveDelegation`, wallet
>   decision D3), with an amount and an expiry kept in a delegation record of the wallet
>   program (`["delegation", wallet, mint, delegate]`; 7 days by default, 30 at most). For
>   these wallets the check is **aggregate per (wallet, mint)**. The needs of the wallet's
>   open orders on the mint, plus its unsettled match legs on it, plus the new order's
>   need, must fit the token account's `delegated_amount`. The record must also exist,
>   name the wallet, mint, vault authority and token account, and not expire before the
>   order (`expires_at >= order.expiresAt`). Refusals are `allowance_not_covered`,
>   `allowance_expired`, `allowance_expires_first`, `allowance_exceeded` and
>   `balance_too_low`. Before settling, the worker reads the record and the token account
>   again (never cached). The record must still be valid `SETTLE_DEADLINE_MARGIN_SECS`
>   from now, and the leg must be covered; otherwise the match fails with that side at
>   fault. The sum is the same for every scheme (the aggregate coverage bullet above,
>   Edit 2); what Niara wallets add is the record and its expiry.

### Edit 2: "Aggregate delegations are not summed (known gap)" (line ~422)

Replace the whole bullet (the gap is closed) with:

> - **Aggregate coverage at admission (all schemes).** One token account has one
>   delegate and one ERC-20 allowance has one spender, so all of a wallet's orders on a
>   mint draw on the same approval. A new order is admitted only if, for its chain, its
>   wallet and the mint it spends (a sell: the asset; a buy: the payment asset), the
>   needs of the wallet's live orders (open, partially filled) on that mint, plus its
>   unsettled match legs on it (`pending`, `settling`), plus the new order's need, are at
>   most **min(delegated amount, balance)**. The approval read on-chain is, for Solana
>   ed25519 orders, the SPL delegation of the wallet's associated token account to the
>   vault authority (`84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U` for the devnet
>   program; classic `approve` has no expiry); for Solana `webauthn` orders, the Niara
>   wallet's trading allowance (Edit 1, with expiry); for EVM `eip712` orders,
>   `allowance(wallet, NiaraSettlement)` and `balanceOf(wallet)`. The chain is read
>   first, outside the matching lock, tagged with its slot (Solana) or block (EVM, the
>   allowance and the balance at that one block); the sum is then recomputed from the book
>   and the database under a per-(chain, wallet, mint) lock and checked against that
>   snapshot. A settlement is never missed. The settlement worker records each one, with
>   the slot (Solana) or block (EVM) it landed in, before writing it settled. The snapshot
>   must be read at that slot or later. A snapshot taken while a settlement of the same
>   wallet and mint was recorded is read again, and so is one that is too old
>   (`SNAPSHOT_MAX_LAG_SLOTS`, `SNAPSHOT_MAX_LAG_BLOCKS`, `SNAPSHOT_MAX_AGE_SECS`). After
>   3 reads the order is refused (503 `chain_unavailable`).
>   The landing slot is never guessed. If the RPC does not report it, or the read fails,
>   nothing stands in for it: neither the chain head nor the last slot seen. The match is
>   not written settled. It stays `settling`, so its legs remain in the sum, and the
>   worker reads the landing slot again on each later poll. Meanwhile the chain has
>   already lowered the delegated amount, so the sum counts that settlement twice and can
>   only refuse more, never admit more. Past the worker's attempt limit the worker logs it
>   at error level and keeps reading; such a match is never marked failed, because its
>   settlement did land.
>   The sum is read atomically. Its two halves are the book (the wallet's live orders) and
>   the database (its unsettled legs), and a fill moves a need from the first to the
>   second. Every change to the book is made in the same database transaction that writes
>   its outcome, the sum is read inside a transaction too, and the service runs on a
>   database connection that runs one transaction at a time. So each read sees a fill
>   either wholly before it or wholly after it, never half done. The same holds for the
>   sweep's read (Edit 12). Refusals (422):
>   `allowance_not_covered` (no token account, frozen, another delegate or none, unknown
>   mint or token, or for Niara wallets no valid delegation record), `allowance_exceeded`
>   (the sum is above the delegated amount or allowance), `balance_too_low` (the sum is
>   above the balance), `allowance_expired` and `allowance_expires_first` (Niara wallets
>   only); 503 `chain_unavailable` when the chain cannot be read. Behind
>   `DELEGATE_CHECK`. Orders already resting when this ships are not cancelled; new
>   admissions count them, and the sweep (Edit 12) stales the newest of an over-committed
>   wallet. Without it, a wallet could open N orders each covered alone but not together:
>   the book showed liquidity that could not settle, and each failed match reversed an
>   innocent counterparty.

### Edit 10: "When the service checks" bullet (line ~413)

Replace "Before matching, it checks the new order (refused with `delegate_not_covered` if
uncovered)" with:

> At admission, it checks the new order together with its wallet's other orders and
> unsettled matches on the same mint (aggregate coverage, below; refusals
> `allowance_not_covered`, `allowance_exceeded`, `balance_too_low`, ...). Before
> matching, it checks

(The rest of the bullet is unchanged: the resting orders it would cross are still
checked one by one, and the worker still checks both legs before settling.)

### Edit 11: "IOC and market orders approve their cap" bullet (line ~399)

Replace "The unused allowance is **not reused**: each order approves exactly its own
amount, and an approval **replaces** the previous one (SPL `approve`, ERC-20 `approve`),
so what an IOC left unused (...) is overwritten by the next order's approval instead of
carried over." with:

> An approval **replaces** the previous one (SPL `approve`, ERC-20 `approve`), and all of
> a wallet's orders on a mint share it, so a client approves the **running total**: the
> needs of the wallet's live orders on the mint, plus its unsettled match legs on it,
> plus the new order's need (aggregate coverage, below). Approving only the new order's
> amount would uncover the others, and the new order is then refused
> (`allowance_exceeded`). What an IOC left unused is released when it ends, because it
> no longer counts in the total.

### Edit 12: new bullet after the Niara wallets bullet (Edit 1)

> - **Coverage drift and removed passkeys: the sweep.** Every `SWEEP_SECS` (30 by
>   default, 10 to 300) the service re-reads the chain. (a) For each (chain, wallet,
>   mint) with resting orders it recomputes the aggregate above; if it no longer fits
>   (delegation revoked, allowance expired, balance moved), orders become `stale`
>   (reason `stale`) **from the newest to the oldest** (highest order sequence first)
>   until the rest fits; a revoked or expired approval stales them all. Unsettled matches
>   are not touched: the worker's re-check before settlement handles them. (b) The
>   wallets with live passkey-signed orders are read in batches of at most 100 (one
>   `getMultipleAccounts` each), and the orders of a passkey that is no longer a device
>   are cancelled (`passkey_removed`, §3.6). A chain read that fails changes nothing for
>   that wallet. One run makes at most `SWEEP_MAX_RPC_CALLS` (200 by default) RPC
>   requests; at the cap it stops and logs it, and the next run carries on where it
>   stopped. Step (a) reads the sum atomically, as admission does (Edit 2). It checks the
>   snapshot's freshness after that read, so a settlement recorded during the read is
>   caught. A snapshot that fails the check stales nothing for that wallet in this run.

---

## §3.6 Trust assumption: signed order intents

### Edit 3: opening paragraph (line ~535)

Replace "users sign an **order intent** (Solana: `signMessage` ed25519, verified on-chain
via the Ed25519 program + instructions sysvar; EVM: EIP-712, verified with OpenZeppelin
`ECDSA`)" with:

> users sign an **order intent** with one of three **signature schemes**: `ed25519`
> (Solana browser wallets, `signMessage`; on-chain via the Ed25519 program and the
> instructions sysvar), `webauthn` (Niara Wallet users on Solana: a passkey assertion,
> P-256; on-chain via the secp256r1 precompile, parsed as the wallet program's
> `webauthn.rs` does) and `eip712` (EVM wallets, verified with OpenZeppelin `ECDSA`).
> A later scheme may cover trading sessions (option b, not decided).

### Edit 4: "Status." bullet (line ~541)

Append:

> Passkey signatures are verified off-chain too, and the signing passkey must be one of
> the wallet's current devices, read on-chain (§3.6, passkey-signed intents). The trust
> assumption also covers **standing allowances** (§3.5). Within a Niara wallet's
> allowance on a mint, the operator could settle up to the delegated amount, across any
> of the wallet's orders on that mint, until on-chain intent verification exists. Decision
> W9: that verification covers WebAuthn before mainnet.

### Edit 5: "`register_intent` (Solana)" bullet (line ~551)

Append:

> `register_intent` accepts both Solana schemes. For `webauthn` it verifies the P-256
> assertion with the secp256r1 precompile, checks the clientDataJSON and the
> authenticator data with the same rules as the off-chain verifier (type, challenge,
> origin, rpIdHash, UP and UV, low S, no `crossOrigin` or `topOrigin`), and reads the
> Niara wallet account to require that the key is one of its current passkeys. The
> challenge is the one below, so the off-chain and on-chain checks verify the same bytes.

### Edit 6: new subsection after "#### Order cancellation" (line ~716)

> #### Passkey-signed intents and cancellations (WebAuthn, decisions W1-W8)
>
> A Niara Wallet user signs each order intent and each cancellation with one passkey
> assertion (W1), made on `https://wallet.niaraglobal.com` (W2). The site opens it as a
> popup or redirect; there is no new relying party. The text is the Solana text above,
> unchanged. The passkey signs a 32-byte challenge derived from it:
>
> ```
> challenge = SHA-256( domain || u32_le(byte length of text) || text )
> domain    = "niara-exchange:intent:v1"   order intents (24 bytes)
>             "niara-exchange:cancel:v1"   cancellations (24 bytes)
> ```
>
> The clientDataJSON carries it as unpadded base64url (43 characters). The assertion is
> valid when all of the following hold:
>
> - `type` is `webauthn.get`;
> - `challenge` is the one above;
> - `origin` is exactly `https://wallet.niaraglobal.com`, with `http://localhost:3000`
>   accepted only outside production (W3);
> - `crossOrigin` is absent or false, and there is no `topOrigin`;
> - rpIdHash is SHA-256 of `niaraglobal.com` (wallets created before the move) or of
>   `wallet.niaraglobal.com`;
> - the UP and UV flags are set (W4: one passkey, with user verification);
> - the signature is a P-256 ECDSA signature with low S (high S is refused, not
>   normalized), over `authenticatorData || SHA-256(clientDataJSON)`.
>
> The key must be a current device of the intent's `wallet`, a `niara_wallet` account at
> its own PDA. Any current device may sign an order or cancel any of the wallet's orders.
>
> **A passkey removed after signing (W6)** cancels the orders it signed that are still
> live, with reason `passkey_removed` (§5). The engine checks at admission, when the
> wallet's next passkey order arrives, and before every settlement of such an order. At
> settlement it reads the wallet on-chain and never trusts a cached answer; if the key is
> gone, nothing is sent and the match fails with that side at fault.
>
> Two more paths keep a removed passkey's orders out of the book. **On request:** after
> removing a passkey, the Niara Wallet app calls `POST
> /v1/wallets/:wallet/passkeys/recheck` (no body, no auth: the engine trusts only the
> chain). If the wallet has no live passkey-signed orders the answer is `200
> {"cancelled": []}` without any chain read. Otherwise the engine reads the wallet's
> devices now (commitment `confirmed`, bypassing and then dropping its admission cache
> for the wallet), cancels every live order whose signer is no longer a device, and
> answers `200 {"cancelled": [order ids]}`; `503 chain_unavailable` if the read fails
> (nothing cancelled), `400 invalid_wallet` for a non-base58 address. Limits: 6 per
> minute per wallet and 30 per minute per client IP, `429` with `Retry-After`. Only this
> route allows the origin `https://wallet.niaraglobal.com` (CORS). **Periodically:** the
> sweep (§3.5) does the same for every wallet with live passkey orders. In both, the
> orders are read before the chain, so an order signed by a passkey added in between is
> never cancelled.
>
> The wire form, the verifier's rule codes and test vectors (a worked example included)
> are in `niara-exchange-engine/docs/webauthn-intent-spec.md` and
> `docs/webauthn-intent-vectors.json`.

---

### Edit 22: new bullet after "Status." (Edit 4), the settlement address in the signature

Add:

> **The intent binds the settlement address.** The EIP-712 domain's `verifyingContract`
> is the chain's NiaraSettlement, and the Solana text's `Program:` line is the
> niara_exchange program id. A passkey's challenge is the hash of that same text, so it
> binds the program too. Until on-chain intent verification exists, the binding is
> enforced off-chain. Admission checks the intent against `chains.settlement_program`,
> and the order records that address (`orders.settlement_program`, §5). The worker refuses
> a match whose orders carry another address than the current row, or whose stored
> signature does not verify for it (final, `settlement_changed`). On-chain intent
> verification (contracts v2, the signed-intents milestone) must keep the binding:
> NiaraSettlement computes its domain separator with `address(this)`, and
> niara_exchange checks that the `Program:` line equals its own program id. Then an
> intent signed for a replaced contract or program cannot settle through its successor
> even if the operator sends it.

## §4.2 EVM vs Solana differences (intentional)

### Edit 20: new bullet under "Aligned on both chains" (line ~1375)

Add:

> - **settle deadline**: both chains take a deadline after the amounts and check it
>   after the replay guard and before any transfer, inclusively, against their own
>   clock: Solana `deadline: i64` (≤ 0 refused, `ZeroDeadline` 6061;
>   `SettlementExpired` 6062, logging both sides), EVM `uint64 deadline`
>   (`settle(bytes16,address,address,address,address,uint256,uint256,uint64)`, selector
>   `0x332ce398`; 0 refused, `ZeroDeadline()`; `SettlementExpired(bytes16 matchId,
>   uint64 deadline, uint256 blockTimestamp)`). The engine sets it from `expiresAt`
>   and the chain's clock margin (§2).

---

## §5 Off-chain

### Edit 7: `orders(...)` table (line ~1328)

Add `signature_scheme` and `signer_public_key` to the column list, and append:

> `signature_scheme` is `ed25519`, `eip712` or `webauthn` (§3.6), and must be one of
> its chain's (`ed25519`/`webauthn` on Solana, `eip712` on EVM). `signer_public_key` is
> the signing passkey (compressed P-256, 33 bytes), present exactly for `webauthn`
> orders. For those, `intent_signature` (and `cancel_signature`) is the base64url of the
> 64-byte `r || s`. The whole assertion (authenticator data, clientDataJSON, signature,
> key) is kept in `webauthn_assertions(order_id, purpose 'intent' | 'cancel', ...)`, so
> every passkey signature can be verified again. A deferred check makes each `webauthn`
> order have its intent assertion by its signer, and its cancel assertion exactly when it
> has a `cancel_signature`. Migration: `20261206120000_webauthn_signatures`.

### Edit 8: cancellation audit trail table (line ~1440)

Add to the `cancelled` row:

> or `passkey_removed` (the passkey that signed it is no longer one of its wallet's
> devices, §3.6; `webauthn` orders only; no `cancel_signature`)

In the paragraph below, replace "a recorded reason is final except `stale`, which can
become `by_wallet`" with:

> a recorded reason is final except `stale`, which can become `by_wallet` (the wallet
> cancels it) or `passkey_removed`

### Edit 21: `chains(...)` table (line ~1519)

After "`settlement_program` and `quote_asset` (USDT) stay null until deployed." add:

> `settlement_program` is the one source of the chain's program or contract address:
> the engine keeps no other copy (no constant, no configuration key). The operator
> sets it when a program or contract is deployed or replaced; the listing sync reads
> it and never writes it. The service binds it at start into settlement, the
> allowance checks (the EVM spender) and the code guard (§2), and refuses to start
> for a settlement chain without it. Replacing an EVM NiaraSettlement starts an empty
> replay guard and needs new allowances: no match of that chain may be pending or
> settling across the change, and orders signed for the old address are cancelled
> first.

### Edit 23: `orders(...)` table (line ~1328), the settlement address per order

Add `settlement_program` to the column list (after Edit 7's columns), and append:

> `settlement_program` is the `chains.settlement_program` in force when the order was
> admitted: the program or contract its intent is signed for (§3.6). It is not null and
> immutable, and it is internal (never granted to clients, never served). Both orders of a
> match carry the same one (EVM addresses compared without letter case). Only orders whose
> `settlement_program` equals their chain's current row are matched. Migration
> `20261219120000_order_settlement_program`, which backfills existing rows from `chains`
> and refuses while any order is open, partially filled or stale.

### Edit 24: cancellation audit trail table (line ~1440), `settlement_changed`

Add to the `cancelled` row (after Edit 8's text):

> or `settlement_changed` (the chain's settlement program or contract changed after the
> order was admitted: it can never settle where it was signed to; no `cancel_signature`)

In the paragraph below, extend Edit 8's sentence: `stale` can also become
`settlement_changed`.

### Edit 25: `chains(...)` table (Edit 21) and the settlement worker, a changed address

In Edit 21, replace "and orders signed for the old address are cancelled first." with:

> and the orders admitted under the old address leave the book by themselves. When the
> service reads a row that names another address, at its market refresh or at startup, it
> cancels that chain's open, partially filled and stale orders of another
> `settlement_program` (`settlement_changed`) and logs the count per chain. A row set to
> null freezes the chain: nothing is admitted, matched or cancelled, and its matches wait.

In the settlement worker's checks before a send (after the expiry check), add:

> Both orders' `settlement_program` must equal the chain's current
> `chains.settlement_program`, and their stored signatures must verify for it (§3.6).
> Otherwise the match fails at once with fault `none` (`settlement_changed`): nothing is
> sent, it is never retried, and both orders, released as `stale`, are then cancelled
> `settlement_changed`. While the row is null the match is left pending.

### Edit 14: `settlements(...)` table and the `submitted` status (lines ~1547, ~1563)

Replace the `settlements` bullet with:

> - `settlements(id, match_id, chain_id, tx_hash, status, error, attempts, signed_tx,
>   last_valid_block_height, evm_nonce)`: `match_id` unique, so a match is settled at
>   most once off-chain. `signed_tx` holds the exact signed bytes of the attempt in
>   `tx_hash`; `last_valid_block_height` (Solana) or `evm_nonce` (EVM) the field that
>   decides when it is final. They are bound only when `signed_tx` is set, so rows
>   written before E4a3e keep all three null: a check states the shape (`tx_hash` set,
>   exactly one of the two fields), and a trigger states which one from
>   `chains.kind` (a `solana` chain stores `last_valid_block_height`, an `evm` chain
>   `evm_nonce`; a chain of no known kind is refused). No chain id is written in the
>   rule, so a chain added later needs no schema change; the service refuses to start
>   when `chains.kind` and its own chain table disagree. The three columns are
>   internal: no grant, policy, view, function or route serves them, and the trigger
>   function is executable by no client role. Migration:
>   `20261217120000_settlement_attempts`.

In "What the settlement and match statuses mean", replace "`submitted`: an attempt is
signed and its transaction id is stored in `tx_hash`, **before** the transaction is
broadcast (each attempt counts once)" with:

> `submitted`: an attempt is signed and its transaction id, signed bytes and finality
> field are stored, **before** the transaction is broadcast (each attempt counts once;
> an EVM replacement of a stuck attempt does not count as a new one)

### Edit 15: settlement worker, "The transaction id is stored before the broadcast" (line ~1700)

Replace the bullet with:

> - **The attempt is stored before the broadcast.** Once a transaction is signed its id
>   is fixed (Solana: its first signature; EVM: keccak256 of the signed bytes). The
>   adapter hands the worker the id, the signed bytes and the chain's finality field
>   (`onSigned`); the worker writes them in one statement (`settlements.status =
>   submitted`, `tx_hash`, `signed_tx`, `last_valid_block_height` or `evm_nonce`) before
>   anything is broadcast, and a failed write means nothing is broadcast. A process
>   killed at any point after that, including during the broadcast, leaves in the
>   database everything the next start needs to resolve the attempt on-chain, without
>   any clock.

In "Each round resolves the previous attempt before it sends again", replace "with its
stored attempt (`tx_hash`, and when it was recorded)" with "with its stored attempt
(`tx_hash`, `signed_tx` and the finality field)", and add to step 2:

> `pending` with `stuck` (EVM) means the worker replaces the attempt (`replace`, same
> nonce, higher fees), as a cancellation if the match can no longer land
> `SETTLE_DEADLINE_MARGIN_SECS` before `expires_at`; nothing is replaced while the
> chain's sends are paused (Edit 17).

### Edit 16: settlement worker, "Restart path, per chain" (lines ~1728-1746)

Replace the bullet with:

> - **Restart path, per chain: chain data only, never the wall clock.** The engine must
>   be correct without relying on the on-chain replay guards, and must never wait
>   forever on an attempt that can no longer land. What `attemptState` reads:
>   - **Solana: block height only.** The finalized block height is read first, then
>     the signature status, with history. A status decides: `confirmed`/`finalized`
>     means landed (landed with an error is final). No status and the **finalized**
>     block height is greater than the stored `last_valid_block_height`: `failed`, the
>     blockhash expired. Otherwise the stored bytes are sent again (same signature) and
>     the attempt stays `pending`, so a halted chain keeps it `pending` for as long as
>     the halt lasts, and a signature recorded but never broadcast is broadcast from
>     its stored bytes while it can still land. A row without a stored height (written
>     before E4a3e) is bounded at its first observation by H0 =
>     `getBlockHeight("confirmed")`: final once the finalized height passes H0 + 150
>     (`MAX_PROCESSING_AGE`, "the maximum age of a blockhash that will be accepted by
>     the leader"), logged `legacy_attempt`. `findSettlement` reads the
>     `["settled", match_id]` record, then its oldest successful signature.
>   - **EVM: nonce only.** A receipt decides: success with the match's `Settled` event
>     means landed; reverted, or success without the event (a cancellation used the
>     nonce), is final. No receipt: the stored signed bytes are sent again (same hash,
>     same nonce); "already known", "nonce too low" or any other refusal leads only to
>     the nonce check, never to a new send. `failed` only once the operator's **mined**
>     nonce (`latest`) has passed the attempt's nonce and the match is not settled (a
>     same-nonce sibling that settled it makes the attempt landed). An attempt that is
>     the operator's next nonce to be mined and stays unmined for
>     `EVM_REPLACE_AFTER_BLOCKS` blocks (default 50, counted from its first observation
>     by the process) is `stuck` and is replaced with the **same nonce** and both fees
>     raised 15% (geth and reth refuse a replacement below `--txpool.pricebump`,
>     default 10%). A fresh nonce is never used while the attempt's nonce is unmined,
>     and a halted chain produces no blocks, so nothing is replaced. A row without a
>     stored nonce (written before E4a3e) is bounded at its first observation by the
>     node-known nonce of its transaction, or else by P0 = `getTransactionCount
>     ("pending")`, logged `legacy_attempt`; if stuck, the replacement uses nonce P0.
>     When the old nonce was lower than P0, both can be mined, and the contract's
>     replay guard (`settledMatches`) refuses the second settlement. `findSettlement`
>     reads `settledMatches(matchId)`, then the transaction of the match's `Settled`
>     event.

### Edit 17: settlement worker, new bullet after "Restart path, per chain"

Add:

> - **An RPC that answers a send with another transaction id.** Our id is
>   authoritative and is the one recorded; the RPC's is never stored. Each mismatch, on
>   a send or a rebroadcast, is logged `rpc_id_mismatch` (error: chain, the RPC's host
>   only, expected and returned id), and the send is treated as possibly broadcast: no
>   new send, the attempt is resolved on-chain by our id. After 3 mismatches on a chain
>   in one process, nothing more is sent on that chain until the service restarts (no
>   settlement, replacement or rebroadcast; `settlement_paused`, reason
>   `rpc_untrusted`); reads, expiry and order admission are unchanged. `/health` shows
>   `settlementRpc` per chain (`idMismatches`, `paused`).
>
> - **A pending match never blocks other chains or unrelated matches (E4a3f).** Each
>   chain drains and polls on its own, so one chain's halt, RPC failure or pause never
>   delays another. A match whose attempt may still land, or whose chain cannot be read,
>   is left as it is for that poll and read again first on the next one (it keeps its
>   place in `seq` order). Only the later matches of its chain that depend on it wait:
>   on an EVM chain all of them (a new settle takes the operator's pending nonce count,
>   so it cannot be mined before the unmined nonce and could even take that nonce); on
>   Solana those that share a wallet (buyer or seller) or the asset mint with it (a
>   transaction has no sequence number and holds write locks only while it executes).
>   A waiting match holds back its own dependents, so one wallet's matches settle in
>   `seq` order. The others proceed.

---

## §6 Frontend and Register

### Edit 9: Wallets bullet (line ~1482)

Replace it with:

> - Wallets: wagmi v3 (EVM) + Solana Wallet Standard (Phantom, Solflare, Backpack), and
>   **"Connect with Niara Wallet"**. It opens `https://wallet.niaraglobal.com` as a popup
>   (or a redirect where popups are blocked) to connect and to sign each order and each
>   cancellation with the user's passkey (§3.6); the site is not a relying party. The site
>   shows the wallet's trading allowance per mint (amount and expiry, §3.5) and asks to
>   raise or renew it when an order is refused with `allowance_exceeded`,
>   `allowance_expires_first` or `allowance_expired`. It never sends an order that expires
>   after the allowance on its mint.
>
> - Browser wallets (Phantom etc., EVM wallets): before signing an order, the site
>   approves the wallet's **running total** on the mint the order spends (its live
>   orders' needs, its unsettled match legs and the new order's need; §3.5), not the new
>   order's amount alone. It reads the live orders from `GET /v1/orders` and the
>   unsettled matches from `GET /v1/matches`. A refusal `allowance_exceeded` means
>   "approve more"; `balance_too_low` means the wallet holds less than its open orders
>   need together.
