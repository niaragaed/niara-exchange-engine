# Passkey-signed order intents and cancellations (WebAuthn)

TESTNET ONLY: no real assets, no real money.

How a Niara Wallet user signs an order intent or a cancellation with a passkey, and
exactly what the engine checks. This is decision W8 of
[wallet-settlement-design.md](wallet-settlement-design.md) (phase 1, option a), with the
founder's decisions W1 to W9 of 2026-12-06. The wallet app (E4b) and the site (E4c) must
produce these bytes; [webauthn-intent-vectors.json](webauthn-intent-vectors.json) holds
valid and invalid vectors for every rule, and the engine's tests check every one of them
(`test/intents/webauthn.test.ts`).

Code: `src/intents/webauthn.ts` (rules), `webauthnIntentChallenge` in
`src/intents/solana.ts`, `webauthnCancelChallenge` in `src/intents/cancel.ts`.

## 1. What the passkey signs (W8)

The order intent and the cancellation keep their fields and their text: the same UTF-8
text a Solana wallet signs with `signMessage` (spec §3.6; `solanaIntentMessage`,
`solanaCancelMessage`). Its `Wallet:` line is the Niara wallet's address (the PDA of the
`niara_wallet` program). Only the signature scheme changes.

```
text      = the signed text, UTF-8, lines joined by "\n", no trailing newline
domain    = "niara-exchange:intent:v1"   (order intent, 24 ASCII bytes)
          | "niara-exchange:cancel:v1"   (cancellation, 24 ASCII bytes)
preimage  = domain || u32_le(byte length of text) || text
challenge = SHA-256(preimage)            (32 bytes)
```

- The two domains have the same length and differ in their bytes, so an order's
  assertion can never pass as a cancellation, or the reverse. They differ from every
  domain the wallet program signs (`niara-wallet:execute:v2`,
  `niara-wallet:charge-session:v1`), so an exchange assertion is never an owner action.
- The length is the text's length in bytes (not characters), little-endian, 4 bytes.
- The engine never parses a signed text: it rebuilds it from the structured intent and
  compares challenges, so two different intents never share one.

The client passes the 32 challenge bytes to the authenticator:

```js
navigator.credentials.get({
  publicKey: {
    challenge,                       // the 32 bytes above, not their encoding
    rpId: "niaraglobal.com",          // or "wallet.niaraglobal.com" (the wallet's own)
    allowCredentials: [{ type: "public-key", id: credentialId }],
    userVerification: "required",    // W4: UV
  },
});
```

The browser then writes `base64url(challenge)` without padding (43 characters) into
clientDataJSON, and the authenticator signs `authenticatorData || SHA-256(clientDataJSON)`
with the passkey (ES256, P-256).

## 2. Worked example

From the vectors file (test data: the passkey was generated for the vectors; `Asset` and
`Payment asset` are patterned placeholders, not mints; `Program` is the devnet
`niara_exchange` program id).

Intent (wire form, as in `POST /v1/orders`):

```json
{
  "version": 2, "chain": "solana-devnet",
  "settlement": "B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v",
  "wallet": "DN1Tye4XkDWqCzpyKHh2LgNj94j3J1zDvHaSU9J59Pvv",
  "side": "buy", "asset": "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR",
  "quantity": "10000000", "lotSize": "1000000", "limitPrice": "25000000",
  "paymentAsset": "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8",
  "nonce": "0123456789abcdef0123456789abcdef", "expiresAt": 1800000000, "timeInForce": "GTC"
}
```

Text (628 bytes):

```
Niara Exchange order intent v2
TESTNET ONLY: no real assets, no real money.

Chain: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1
Program: B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v
Wallet: DN1Tye4XkDWqCzpyKHh2LgNj94j3J1zDvHaSU9J59Pvv
Side: buy
Asset: 8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR
Quantity: 10000000 (asset base units)
Lot size: 1000000 (asset base units)
Limit price: 25000000 (payment base units per lot)
Time in force: GTC (rests in the book until filled, cancelled or expired)
Payment asset: CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8
Nonce: 0123456789abcdef0123456789abcdef
Expires at: 1800000000 (unix seconds)
```

Preimage (656 bytes) starts:

```
6e696172612d65786368616e67653a696e74656e743a7631   "niara-exchange:intent:v1"
74020000                                           628, u32 little-endian
4e696172612045786368616e6765206f7264...            the text
```

Challenge:

```
hex        272f72facf54451f730d450de3352eb9553c84e6f78eb5edcf6938e3162a7492
base64url  Jy9y-s9URR9zDUUN4zUuuVU8hOb3jrXtz2k44xYqdJI
```

clientDataJSON (as the browser returns it):

```
{"type":"webauthn.get","challenge":"Jy9y-s9URR9zDUUN4zUuuVU8hOb3jrXtz2k44xYqdJI","origin":"https://wallet.niaraglobal.com","crossOrigin":false}
```

authenticatorData (37 bytes):

```
625d9fe7b44ea9fe11e3b6c8b9d512113a07bae38c5d81640cb5d9d143ec313a   SHA-256("niaraglobal.com")
05                                                                 flags: UP (0x01) | UV (0x04)
00000001                                                           signCount
```

Signed message: `authenticatorData || SHA-256(clientDataJSON)`, the hash being
`1d4327f17fdcb0b2b9b0ad298aa6028858c8b21458d6f8fa4c6adbf7fbf65132`. Signature (r || s,
low S):
`952216792abffd907d8a8751074f4c4450e83a8e61aeb93885d0c4f9a5882ea002f9822dc4a48757a47cbcd987e6539a8f5d4b7e8486941e3c0fee237d7a2fd0`.

The cancellation of the same order (`Niara Exchange cancel order v1` text, 276 bytes,
domain `niara-exchange:cancel:v1`) has challenge
`cc9a6c87f13c86bf5a460ef1d5cfbbc52bf536a2ddcefb703f4abf72fda99f95`
(`zJpsh_E8hr9aRg7x1c-7xSv1NqLdzvtwP0q_cv2pn5U`).

## 3. Wire form

`POST /v1/orders` takes `{ intent, signature }` and `POST /v1/orders/cancel` takes
`{ cancel, signature }`, as for extension wallets. For a passkey, `signature` is an
object instead of a string:

```json
{
  "scheme": "webauthn",
  "publicKey": "<33 bytes>",
  "authenticatorData": "<37 to 1024 bytes>",
  "clientDataJSON": "<1 to 2048 bytes, exactly as the browser returned it>",
  "signature": "<64 bytes: r || s, S in the lower half>"
}
```

- Every value is **unpadded base64url** of the bytes, canonical (no padding, no other
  alphabet, unused trailing bits zero). Unknown members are refused.
- `publicKey`: the passkey's **compressed** SEC1 P-256 key (0x02 or 0x03, then X), as
  the wallet stores it on-chain. The wallet app knows it from `Wallet.passkeys`.
- `signature`: the authenticator returns DER; the client converts it to raw `r || s`
  (32 bytes each, big-endian) and replaces S by n - S when S > n/2. That is what the
  wallet app already does for the secp256r1 precompile (`derToCompactLowS`). The engine
  refuses a high S, it does not normalize it.
- Passkey signatures are accepted on Solana only (`webauthn_not_supported` on EVM).

Wire format errors answer 400 `invalid_signature_format`. A refused rule answers 401
`webauthn_rejected` with the rule in `detail` (`passkey assertion refused: <rule>`).

## 4. Rules

In this order; the first rule broken is reported. They mirror the wallet program's owner
path (niara-wallet `programs/niara_wallet/src/webauthn.rs`), so the on-chain check of
phase 2 (W9) can accept exactly the same assertions.

| # | Rule | Code |
|---|---|---|
| 1 | `publicKey` is a point of P-256 | `invalid_public_key` |
| 2 | authenticatorData is at least 37 bytes | `authenticator_data_too_short` |
| 3 | clientDataJSON is valid UTF-8 and valid JSON, a top-level object, read as the wallet program reads it: `type`, `challenge`, `origin` each exactly once as strings without escapes; `crossOrigin` absent or a boolean, at most once; no escape in a top-level member name; other members skipped, nested at most 8 deep; nothing after the object | `client_data_malformed` |
| 3b | no `topOrigin` member (a cross-origin iframe) | `top_origin` |
| 4 | `type` is `webauthn.get` | `wrong_type` |
| 5 | `challenge` is exactly the unpadded base64url of the challenge of §1 | `challenge_mismatch` |
| 6 | `crossOrigin` is not `true` | `cross_origin` |
| 7 | `origin` is exactly one of the accepted origins (below) | `origin_not_allowed` |
| 8 | authenticatorData's rpIdHash (bytes 0-31) is SHA-256 of one of that origin's rpIds | `rp_id_mismatch` |
| 9 | flag UP (bit 0x01) | `user_not_present` |
| 10 | flag UV (bit 0x04), decision W4 | `user_not_verified` |
| 11 | S <= n/2 (n = P-256 order) | `high_s` |
| 12 | ECDSA P-256 / SHA-256 verifies over `authenticatorData || SHA-256(clientDataJSON)` | `bad_signature` |

Accepted origins (W3; wallet decision T1 for the rpIds):

| Where | Origin | rpIds |
|---|---|---|
| everywhere | `https://wallet.niaraglobal.com` | `niaraglobal.com` (existing devnet wallets), `wallet.niaraglobal.com` (new wallets) |
| outside production only | `http://localhost:3000` | `localhost` |

Each origin has its own rpIds: the localhost origin with rpId `niaraglobal.com` is
refused. The site `https://niaraglobal.com` is not a signing origin (W2: it opens the
wallet in a popup or a redirect).

Not checked: the signCount (passkeys synced across devices report 0) and the AT flag.
Extensions (ED flag, bytes after the 37th) are allowed, as on-chain.

These rules say an assertion is well formed and signed by `publicKey`. Whether that key
is one of the wallet's current passkeys is checked on-chain by the engine (§6).

## 5. Vectors

[webauthn-intent-vectors.json](webauthn-intent-vectors.json), written by
`node scripts/gen-webauthn-vectors.ts` and committed:

- `challenges[]`: for an intent, its cancellation and a second intent, the text, its
  byte length, the preimage in hex and the challenge in hex and base64url.
- `assertions[]`: each with `mode` (`production`: the production origins;
  `development`: with localhost), `kind` (`intent`: checked against the intent's
  challenge; `cancel`: against the cancellation's), the wire `signature`, the
  clientDataJSON text and the authenticatorData in hex, and `expected`: `valid`, a rule
  code of §4, or `invalid_signature_format` (refused when parsing the wire form).

The wallet app can check that it builds the same `challenges[].challengeHex` from the same
intent, and that its own verifier (`webauthn-check.ts`) agrees on every `assertions[]`
entry. Re-running the generator draws a new test passkey (and ECDSA draws a random
nonce), so keys, wallet address and signatures change; the rules do not.

## 6. The wallet's devices (W6)

After the rules, the order service reads the intent's (or cancellation's) `wallet` on
Solana (`src/solana/niara-wallet.ts`) and requires `publicKey` to be one of its current
passkeys:

- The account must be owned by `niara_wallet` (`62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA`),
  start with the `Wallet` discriminator, hold at most 4 passkeys, and sit at its own PDA
  `["wallet", id, bump]`: the checks of `Wallet::load`. Otherwise 422 `not_a_niara_wallet`.
- Since the program upgrade of 2026-12-16 (niara-wallet 4a8dc50) a Wallet account has one
  of three layouts, all read: 806 bytes (current, sliding 24-hour windows), 534 (UTC-day
  counters) and 313 (before the approval policy); a wallet keeps its layout until its
  first owner action grows it to 806. A Wallet account of any other size, or malformed,
  is NOT taken as "not a Niara wallet" (that would cancel its orders): it answers 503
  `chain_unavailable`, and the re-check, the sweep and the settlement worker cancel
  nothing for it.
- The deployed program itself is checked too (E4a3b, `src/solana/niara-wallet-program.ts`):
  at start and every `NIARA_WALLET_PROGRAM_CHECK_SECS` (default 3600), the sha256 of its
  ProgramData (after the 45-byte header, trailing zeros trimmed, the method of the
  wallet's `scripts/record-program-binary.ts`) is compared with the builds the engine
  knows (`src/solana/niara-wallet-programs.json`: `w7j-2026-12-16`). A build it does not
  know, or a program it cannot read, is logged (`niara_wallet_program_unknown`) and
  shown on `/health` (`niaraWalletProgram`). Nothing else changes: the decoders above
  already refuse what they cannot read.
- `publicKey` must equal, byte for byte, one of `Wallet.passkeys[].pubkey` (compressed).
  Otherwise 401 `unknown_passkey`. Any current device may sign an order or cancel any of
  the wallet's orders.
- A wallet that cannot be read answers 503 `chain_unavailable` (try again).
- At admission the answer may come from a cache younger than `NIARA_WALLET_CACHE_SECS`
  (default 15 s). The settlement worker never uses it: it reads the wallet again before
  each settlement.
- A Niara wallet's orders are all passkey-signed: a cancellation signed with another
  scheme than its order is refused (422 `wrong_signature_scheme`).

**A passkey removed after signing** cancels the orders it signed that are still open,
partially filled or stale, with reason `passkey_removed` (no wallet signature:
`cancel_signature` null). Two places find it:

- **At admission**, when the same wallet sends a passkey-signed order: its current
  passkeys were just read (the cache only ever moves forward in time, so a key missing
  from them was removed after it signed), and its live orders signed by any other key are
  cancelled first, in their own transaction, before the W7 aggregate is computed (§7). A
  removed passkey's orders thus never hold the allowance against the wallet's new ones.
- **Before each settlement**, the worker reads the wallet of each passkey-signed order of
  the match on-chain (never the cache). If the signing passkey is gone, or the wallet is
  no longer a Niara wallet, nothing is sent: in one transaction the passkey's live orders
  are cancelled, the match fails with that side at fault (spec §3.5: its quantity is
  voided, the other side's released), and the failed side's own order, if the reversal
  left it stale, is cancelled too. The removed passkey's orders leave the book before
  the innocent side re-enters it, so it cannot match one of them again. An RPC error is
  retried, never taken as a removal.

Two more paths reach a removed passkey's resting orders without waiting for a match:

- **On request** (`POST /v1/wallets/:wallet/passkeys/recheck`, no body, no auth): the
  wallet app calls it after removing a passkey. No live passkey orders: `200
  {"cancelled": []}` without reading the chain. Otherwise the wallet is read on-chain now
  (`confirmed`; the admission cache is bypassed, then dropped for the wallet) and its live
  orders signed by a passkey that is no longer a device are cancelled: `200 {"cancelled":
  [order ids]}`. `503 chain_unavailable` if the read fails (nothing cancelled). At most 6
  per minute per wallet and 30 per minute per client IP (429 with Retry-After). CORS
  allows `https://wallet.niaraglobal.com` on this route only.
- **The sweep** (every `SWEEP_SECS`, 30 by default): every wallet with live passkey
  orders is read (up to 100 per `getMultipleAccounts`), and the same orders are cancelled.
  A failed read changes nothing.

In both, the orders are read from the database before the chain, so an order signed by a
passkey added in between is never cancelled.

Stored with the order (migration `20261206120000_webauthn_signatures`):
`orders.signature_scheme = 'webauthn'`, `orders.signer_public_key` (the signing passkey),
`orders.intent_signature` = base64url of `r || s`, and the whole assertion in
`webauthn_assertions` (purpose `intent`; a cancellation's under purpose `cancel`, with
`orders.cancel_signature`), enough to verify each signature again.

## 7. The trading allowance (W5, W7)

A Niara wallet does not approve one order at a time: it grants one standing SPL
delegation per mint to the exchange's vault authority (`ApproveDelegation`, decision D3),
and the wallet program keeps a delegation record of it (`["delegation", wallet, mint,
delegate]` under `niara_wallet`: amount, `expires_at`; 7 days by default, 30 at most,
W5). Every passkey-signed order of the wallet on that mint draws on the same delegation.

**At admission** (`src/solana/allowance.ts`, `OrderService.checkAllowance`), with the
delegate checks on (`DELEGATE_CHECK`), for the order's mint (a sell: the asset; a buy: the
payment asset):

| Check | Refusal |
|---|---|
| The mint exists; the wallet's associated token account for it exists, is initialized and not frozen, and delegates to the vault authority (`84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U` for the devnet program) | 422 `allowance_not_covered` |
| The delegation record exists, is owned by `niara_wallet`, has the `Delegation` discriminator and size (194 bytes), and names this wallet, mint, vault authority and token account | 422 `allowance_not_covered` |
| `expires_at > now` | 422 `allowance_expired` |
| `expires_at >= order.expiresAt`: a resting order never outlives its allowance | 422 `allowance_expires_first` |
| W7: the needs of the wallet's open orders on this mint (engine) + its unsettled match legs on it (`pending` or `settling`) + this order's need `<=` the token account's delegated amount | 422 `allowance_exceeded` |
| The same sum `<=` the token account's balance | 422 `balance_too_low` |
| The chain cannot be read | 503 `chain_unavailable` |

An order's need is what `settle` may still pull for it: a sell, its remaining quantity;
a buy, `remaining / lotSize * limitPrice` (the most it can pay). A match leg's
is its quantity (seller) or payment amount (buyer). The delegated amount is the token
account's current `delegated_amount`, which goes down as settlements pull from it: so a
settled match is no longer counted, and an unsettled one is. The book and the database are
read before the chain, so a settlement landing in between is counted twice (refused), never
missed. A wallet's orders on other mints are not counted against this one.

**What settle pulls from the buyer.** On both chains a buy leg takes exactly its payment
amount from the buyer, no more: the protocol fee comes out of that amount on the way to
the seller and is never charged to the buyer on top. The seller, who receives the USDT,
bears the fee. So the buyer's need above is the whole of its exposure, and the seller's
need is its asset quantity alone. Each chain handles the rest in its own way. The code
read: `~/niara-exchange-solana` at `ed7d32c` and `niara-contracts` at `ffbfa68`, whose
two settlement files have no uncommitted changes.

| | Solana: `niara_exchange::settle` | EVM: `NiaraSettlement.settle` |
|---|---|---|
| Buyer's authorization | SPL delegation of the payment account to the vault PDA, which must cover `payment_amount` (`settle.rs:185`) | ERC-20 allowance to NiaraSettlement |
| Fee | `ceil(payment_amount * fee_bps / 10_000)`, `fee_bps <= MAX_FEE_BPS` = 50 (`math.rs:18-25`, `constants.rs:15`) | `ceil(paymentAmount * feeBps / 10_000)`, `feeBps <= MAX_FEE_BPS` = 50, immutable cap; changes are timelocked (`NiaraSettlement.sol:44`, `:174`) |
| Seller receives | `payment_amount - fee`, which must be > 0 (`ZeroSellerProceeds`, `settle.rs:195`) | `paymentAmount - feeCharged`, which must be > 0 (`ZeroSellerProceeds`, `:176`) |
| Where the fee goes | The program's fee vault, pulled from the buyer's account by a second `transfer_checked` (`settle.rs:221-230`) | The CashbackDistributor, pulled from the buyer by a second `transferFrom`, then `recordFee` (`:191-195`) |
| Cashback | `floor(fee * cashback_bps / 10_000)` when the asset's `Listing.cashback_eligible`. Bookkeeping only: it stays in the fee vault, recorded in the fee ledger and the listing's cashback ledger (`settle.rs:232-241`), and the issuer withdraws it later (`withdraw.rs`) | `floor(fee * cashbackBps / 10_000)` (the distributor's rate) when the asset token's `cashbackEligible()`. Credited to `cashbackBalance[asset][USDT]` (`CashbackDistributor.sol:98-115`), and the issuer wallet withdraws it later (`withdraw`, `:173`) |
| Short delivery | `transfer_checked` with the mint's decimals | Every leg is checked by balance delta, so a fee-on-transfer token reverts |

The balance is checked in aggregate too (E4a2): the sum must fit min(delegated amount,
balance).

**Before each settlement** (`SettlementWorker`), for each side whose order is
passkey-signed, the record and token account are read again (never cached): the record
must still be valid `SETTLE_DEADLINE_MARGIN_SECS` from now, and the delegated amount and
balance must cover that leg. Otherwise the match fails with that side at fault (spec §3.5;
the innocent side's quantity returns to the book); an RPC error is retried.

Orders signed with ed25519 and EIP-712 are summed the same way (E4a2), against the SPL
delegation to the vault authority or the ERC-20 allowance to NiaraSettlement, which have
no expiry. The site must therefore approve the running total of a wallet's orders on a
mint, not each order's amount alone (an approval replaces the previous one).

**After admission** the sweep (every `SWEEP_SECS`) recomputes each (chain, wallet, mint)
aggregate; when it no longer fits, the newest orders become `stale` until the rest fits.

**What the wallet app and the site must do (E4b, E4c):** approve, per mint, enough for all
the open orders the user means to keep, and renew before `expires_at`; sign each order
with `expiresAt <= expires_at` of the allowance on its mint (the app should cap the order's
expiry to it); show `allowance_exceeded` as "raise the trading allowance" and
`allowance_expires_first` / `allowance_expired` as "renew the trading allowance".
