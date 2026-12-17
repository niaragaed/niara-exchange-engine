# Proposed spec edits: passkey-signed orders (E4a) and aggregate coverage (E4a2)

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
