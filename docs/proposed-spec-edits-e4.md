# Proposed spec edits: passkey-signed orders (E4a)

For `niara-exchange-solana/EXCHANGE-MULTICHAIN-DESIGN.md`, which is edited only in that
repo. Founder decisions W1-W9 of 2026-12-06 (`docs/wallet-settlement-design.md` §6.4, §7).
The engine side is built in `niara-exchange-engine` (commits bfd33fe, 16c190e, 3ce6a48,
f48c0d9, e5ef485). The exact bytes and rules are in `docs/webauthn-intent-spec.md`, with
the vectors in `docs/webauthn-intent-vectors.json`. Line numbers refer to the spec as of
2026-12-06. Each edit gives the text to add or replace. TESTNET ONLY throughout.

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
>   fault. Orders signed by browser wallets (ed25519, EIP-712) keep the per-order check
>   above, because the site approves each order's exact amount.

### Edit 2: "Aggregate delegations are not summed (known gap)" (line ~424)

Replace the bullet's first sentence with:

> - **Aggregate delegations are not summed for browser wallets (known gap).** The check
>   is per order for ed25519 and EIP-712 orders: ...

(The rest of the bullet is unchanged. Niara wallets are summed, as in Edit 1.)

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
