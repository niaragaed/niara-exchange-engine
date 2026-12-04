# Trading from a Niara Wallet: order intents and settlement

TESTNET ONLY. Design document, no code. How a Niara Wallet user (a passkey-controlled,
program-owned wallet) places orders on the Niara Exchange and settles from that wallet.

Sources read (read only): `niara-exchange-engine` at `cc8baef`, `niara-exchange-solana` at
`ed7d32c`, `niara-wallet` at `0b9c70a`, `niara-site` at `bc3b5ad`. Paths are relative to
each repository's root. Facts about other platforms that could not be confirmed from a
primary source are marked **(to confirm)**.

Status of every proposal here: **proposed, for the founder's review**. Nothing in this
document is built.

---

## 1. Current state

### 1.1 How an order intent is signed and verified today

**Signing (site).** The trade page signs with a Wallet Standard wallet (Phantom, Backpack,
Solflare...; `niara-site/src/components/web3/SolanaWalletProvider.tsx:3-4`): `signIntent`
calls the wallet's `signMessage` on the intent text
(`niara-site/src/components/trade/useChainActions.ts:71-75`), and cancellations the same way
(`:98`). The key is the wallet's ed25519 keypair; `wallet` in the intent is its public key.

**The signed message (engine).** UTF-8 text, one field per line, version in the first line
(`src/intents/solana.ts:21-48`): chain (CAIP-2), program, wallet, side, asset, quantity, lot
size, limit price, time in force (v2+), display quantity (v3, iceberg), payment asset, nonce,
expiry. The format is spec §3.6 (`niara-exchange-solana/EXCHANGE-MULTICHAIN-DESIGN.md:583-611`).

**Verification (engine).**
- `admitOrderIntent` (`src/intents/verify.ts:48-86`) validates the intent and verifies the
  signature (`:81`); a mismatch is refused `bad_signature` (`:86`, HTTP 401).
- Solana: strict RFC 8032 ed25519 over the text, against `intent.wallet` as the public key
  (`src/intents/solana.ts:64-72`, `zip215: false`). EVM: EIP-712 (`src/intents/evm.ts`).
- Then the order must be covered on-chain before it enters the book (spec §3.5): its need
  (`orderNeed`, `src/solana/coverage.ts:30-42`: a sell needs the asset quantity, a buy
  quantity x limit price) is checked against the token account's delegate and delegated
  amount (`src/service/order-service.ts:433-443`). Each order is checked **on its own**
  against the account's whole delegation.
- The signature is stored with the order (`orders.intent_signature text not null`,
  `supabase/migrations/20261116120000_exchange_schema.sql:163-164`).

**Verification at settlement (on-chain): none.** `settle` takes the operator's signature only
(`niara-exchange-solana/programs/niara_exchange/src/instructions/settle.rs:28-32`, `has_one =
settlement_operator`); `seller` and `buyer` are unchecked accounts that do not sign
(`settle.rs:57-64`). It never sees an intent. This is the documented trust assumption of spec
§3.6 (`EXCHANGE-MULTICHAIN-DESIGN.md:532-547`): "the settlement operator is trusted to respect
matched prices and to fill each signed order at most once; on-chain verification of signed
intents is the next milestone". The milestone's design (`register_intent` with the Ed25519
program, an `["intent", wallet, nonce]` account with cumulative fills,
`EXCHANGE-MULTICHAIN-DESIGN.md:549-569`) is not built.

### 1.2 How settlement pulls funds

- Each side delegates its token account to the program's vault PDA
  `84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U` (`seeds = [VAULT_SEED]`, `settle.rs:95-97`).
  On the site, `approveExact` approves exactly the order's need
  (`niara-site/src/components/trade/useChainActions.ts:145`); counter-order does the same
  (`scripts/counter-order.ts`).
- `settle` requires the token accounts to be owned by the seller and buyer
  (`token::authority = seller/buyer`, `settle.rs:66-92`), checks that each pulled account's
  delegate is the vault and its delegated amount covers the leg (`settle.rs:184-185`,
  `require_delegation` at `:259-273`), and moves both legs and the fee with `transfer_checked`
  signed by the vault PDA (`settle.rs:197-199`, `:275-300`).
- The engine's adapter passes the parties' **associated** token accounts
  (`src/adapters/solana-adapter.ts:236-238`), and the worker re-checks both delegations before
  each send (`src/worker/worker.ts:197`, `:351`).

What protects the user today: the delegation (amount, and the token program's own rules), the
operator key, and the engine. What does not: anything on-chain that ties a transfer to the
user's signed price and quantity.

### 1.3 The Niara Wallet, as far as it matters here

- A wallet is a PDA of `niara_wallet` (`niara-wallet/programs/niara_wallet/src/state.rs:110-121`)
  with up to 4 passkeys (`state.rs:12`), each a **compressed P-256 public key** and a credential
  id hash (`state.rs:77-82`), a nonce and an approval threshold.
- The owner path is `execute`: 1 to 4 WebAuthn assertions verified through the secp256r1
  precompile (`webauthn.rs:145-233`); clientDataJSON type, challenge, origin, rpIdHash, UP and UV
  flags, `crossOrigin` false and no `topOrigin` (`webauthn.rs:189-199`, `:365`, `:399`). The
  origin must be one of the config's (rpId, origin) pairs (`state.rs:40-51`,
  `relying_party` at `:71-72`), at most 4 (`state.rs:13`).
- Configured pairs on devnet: (`localhost`, `http://localhost:3000`) and
  (`niaraglobal.com`, `https://wallet.niaraglobal.com`)
  (`niara-wallet/docs/devnet-deploy.md:84-91`). The app maps every `*.niaraglobal.com` host to
  rpId **`niaraglobal.com`** (`niara-wallet/app/src/lib/config.ts:40-47`).
- **D3, scoped SPL delegation (decided, built on devnet).** `ApproveDelegation` (action 16,
  `actions.rs:113-129`) approves a delegate only from a list compiled into the program
  (`delegation.rs:15-33`). On devnet the list is exactly the Exchange vault authority
  `84kn8Yg…uu8U` (`delegation.rs:16-18`). Each delegation has an amount and an expiry of at
  most 30 days (`delegation.rs:42-48`, `MAX_DELEGATION_SECS` at `state.rs:35`; DL2), a record PDA
  `["delegation", wallet, mint, delegate]` (`delegation.rs:35-40`), needs the wallet's threshold
  (`actions.rs:183`), and can be revoked with one passkey; `expire_delegation` lets anyone revoke
  it after expiry (`lib.rs:117`). The token account must be the wallet's
  (`actions.rs:506`), and holds at most one delegate (spec §4).
- **Charges session key (decided, built).** A non-extractable WebCrypto P-256 key, opened by a
  passkey for at most 12 hours (`state.rs:24`), recorded in a `ChargeSession` PDA, verified
  through the same precompile with its own domain-separated message and a nonce
  (`niara-wallet/docs/program-v2-spec.md:707-770`). It can create and revoke charges only; it
  never moves funds.

---

## 2. The problem

A Niara wallet's address is a **PDA**: by construction it is off the ed25519 curve, so no
private key exists for it and nothing can produce an ed25519 signature that verifies against
it. The engine's Solana check (`src/intents/solana.ts:64-72`) can therefore never accept an
intent whose `wallet` is a Niara wallet. Wallet Standard `signMessage` does not apply either:
the Niara wallet is not a browser extension, and its authority is the user's passkeys (P-256,
WebAuthn), not a Solana keypair.

The funds side is already solved: the wallet's token accounts are owned by the wallet PDA, so
they pass `token::authority = seller/buyer` (`settle.rs:66-92`), and D3 lets the wallet delegate
them to exactly the vault authority `settle` uses. **Only the intent signature is missing.**

Two further gaps matter more for a wallet than for an extension:

1. **Standing delegations.** With a browser extension, the site approves the exact need of each
   order. A Niara wallet allows one delegate per token account (spec §4), and granting needs the
   wallet's threshold (`actions.rs:183`, possibly several devices). Per-order approval would be
   unusable, so in practice the user grants one **trading allowance** per mint (an amount and an
   expiry of at most 30 days) and places several orders against it. The engine checks each
   order separately against the whole delegation (`order-service.ts:433-443`), so it would
   admit orders that add up to more than the allowance.
2. **Operator trust.** With a standing allowance and no on-chain intent check (§1.1), the
   operator can move up to the whole allowance at any price. The amount is capped, but price and
   quantity are not, until on-chain intent verification exists.

---

## 3. Options

Common to every option:
- The intent's `wallet` is the wallet PDA. The intent text and fields stay the same; only the
  **signature scheme** changes.
- Funds move through the D3 delegation to `84kn8Yg…uu8U` (option c changes this).
- Domain separation: the bytes a passkey or key signs for an intent must never also be a valid
  wallet `execute` payload, charge-session message or ed25519 intent. Each scheme below hashes
  the intent under its own domain string (for example `niara-exchange:intent:v1`), distinct from
  `niara-wallet:execute:v2` (`webauthn.rs:17`) and `niara-wallet:charge-session:v1`.

### a. The passkey signs each intent (WebAuthn assertion)

**Flow.** The client builds the intent and computes `challenge = sha256(domain | intent text)`.
The user taps a passkey (`navigator.credentials.get` with that challenge), and the client sends
`{ intent, signature: { scheme: "webauthn", authenticatorData, clientDataJSON, signature,
passkeyIndex } }`. Cancellations are signed the same way with their own domain.

**Engine checks.**
- Read the wallet account: the owner is the `niara_wallet` program, the address is
  `intent.wallet`, and the size is a known layout (legacy or current, `state.rs:108-121`).
- The signing key is one of the wallet's **current** passkeys.
- clientDataJSON: `type` is `webauthn.get`, the challenge equals base64url of the intent hash,
  `crossOrigin` is false, there is no `topOrigin`, and the origin is in the engine's **intent
  origin list**. authenticatorData: rpIdHash is sha256 of that origin's rpId, and the UP and UV
  flags are set. The same rules as `webauthn.rs:189-199`.
- The P-256 signature verifies over `authenticatorData | sha256(clientDataJSON)`, normalized to
  low-S, as the on-chain precompile requires (SIMD-0075).
- Before each settlement (worker), re-check that the signing passkey is still on the wallet. A
  passkey removed since signing invalidates the order: cancel it (decision W6).

**Settlement-program checks.** These make it impossible for Niara or the engine to trade
without the user. They form the on-chain intent milestone, extended to WebAuthn:
- `register_intent` verifies the assertion in its own transaction. That means exactly one
  secp256r1 instruction with a self-contained signature, plus the same clientDataJSON and flag
  checks as `webauthn.rs`, rebuilt from the canonical intent.
- It reads the `niara_wallet` Wallet account directly (owner = the wallet program id, the PDA
  address = `intent.wallet`) and requires the signing key to be one of its passkeys.
- The accepted origins are the program's own list, set behind its admin timelock. Option: read
  the wallet config's relying parties instead (decision W3).
- It creates `["intent", wallet, nonce]` with the terms and the cumulative fill.
- `settle` requires both intent accounts. It checks side, asset, payment asset, price within
  each limit, `filled + quantity <= quantity`, the expiry window and the iceberg rules, and
  records the fill. The delegation stays the hard cap.

A single assertion is about 182 bytes in the secp256r1 instruction (offsets, 64-byte signature,
33-byte key, about 69-byte message) plus the compact clientDataJSON. It fits one
`register_intent` per transaction, the same structure as the ed25519 design of §3.6.

**Security.**
- The signer is the user's own device and UV is required, so no Niara key can sign an order.
- The challenge is domain-separated, so an intent assertion can never be replayed as an
  `execute`. Even a malicious page that asks the passkey to sign an `execute` payload is stopped
  on-chain unless its origin is in the wallet's relying-party list (§4).
- Exposure is bounded by the delegation's amount and expiry, and by price and quantity once
  on-chain verification exists.

**UX.**
- One passkey tap per order and per cancel. That's fine for a few orders a day, tiresome for
  active trading.
- A one-time trading allowance per mint (threshold taps), renewed at most every 30 days.

**Changes per repo.**
- engine: the scheme, wallet-account read, origin list, aggregate coverage (§3, gap 1),
  passkey re-check, storage of the scheme.
- wallet: a signing page (§4); "Trading allowance" UX on top of `ApproveDelegation`. No
  program change for the off-chain phase.
- site: "Connect with Niara Wallet" and the signing round trip.
- exchange-solana: nothing for the off-chain phase; `register_intent` with WebAuthn for the
  on-chain phase.

### b. A trading key of the wallet signs intents (scoped, expiring)

**Flow.**
- With one passkey tap, the user opens a **trading session**: a new wallet action
  `OpenTradingSession { session_key, expires_at, scope }`. It is modeled on the charges session
  (`program-v2-spec.md:707-770`): a non-extractable WebCrypto P-256 key, a PDA
  `["trading_session", wallet, sha256(key)]` recording the opening passkey, an expiry (for
  example at most 24 h) and a **scope**: the exchange program id, markets or mints, and a maximum
  notional per order and per session.
- The session key signs intents (P-256, its own domain, no tap). The session can be revoked with
  one passkey, and dies when its opening device is removed.

**Engine checks.**
- The intent signature verifies against a session key.
- The `TradingSession` account exists, is owned by the wallet program and belongs to
  `intent.wallet`. It has not expired, its opening passkey is still on the wallet, and the order
  is within its scope (market and notional; the engine tracks the session's cumulative
  notional).

**Settlement-program checks.** Option b needs the same `register_intent`, with the session
signature in place of the assertion. It must read the `TradingSession` account (owner, wallet,
expiry, opening device still present, scope), check that the scope names this exchange program,
and keep the cumulative notional per session on-chain, or the operator could exceed it.

**Security.**
- The session key never leaves the browser (non-extractable). But script running on the page
  that holds it (XSS, a compromised dependency) can **use** it to sign orders, without the user
  seeing each one, until it expires.
- Damage is bounded by the scope, the expiry and the delegation.
- The key should live on the wallet origin, not on niaraglobal.com (§4), so the site's attack
  surface does not hold a signing key.

**UX.**
- One tap per session, then orders and cancels are instant. This is the right model for active
  traders and for an API or agent.
- The cost: a wallet program change and more on-chain state.

**Changes per repo.**
- wallet program: the new action, account and errors (appended, as for charges); app: the
  session UI, key storage and the signing endpoint.
- engine: the session scheme, scope tracking and on-chain reads.
- exchange-solana: session-signed `register_intent`.
- site: none beyond (a).

### c. Settlement calls into the wallet program

**Flow.** There is no standing delegation. `settle` CPIs into a new `niara_wallet` instruction,
for example `exchange_debit`, which moves the leg from the wallet's token account with the wallet
PDA as signer (`invoke_signed` in the wallet program).

**What this does and does not solve.**
- It removes the standing SPL delegate, so spending stays inside the wallet program. Its
  limits could then apply: today delegated amounts are outside the daily allowance (DL3,
  `program-v2-spec.md:257-262`).
- It does **not** solve authorization. The wallet program still has to know the user approved
  this trade, so it needs an (a) or (b) signature checked on-chain anyway, now in the wallet
  program or by reading the exchange's intent account.

**Wallet-program checks.** The caller must be the exchange program, from a list compiled per
cluster like D3. The debit must match a registered intent of this wallet: the program reads the
exchange's `["intent", wallet, nonce]` account (owner = exchange program) and checks the leg
against its terms and cumulative fill, so that **neither** program alone can debit the wallet.
On top of that come the wallet's own limits.

**Security.** This is the strongest model on paper, because the wallet enforces its own rules
at every debit. But it couples the two programs (each must trust the other's id and account
layout), widens both audits, adds CPI depth (settle → wallet → token program), and makes every
exchange program upgrade a wallet-security event.

**UX.** The same as (a) or (b), minus the allowance step.

**Changes per repo.** Both programs, plus engine and adapters. The largest change by far.

### Comparison

| | a. passkey per intent | b. trading session key | c. settle CPIs into wallet |
|---|---|---|---|
| Who can sign an order | the user's device, UV, each time | a browser key for hours, within scope | as (a) or (b) |
| Wallet program change | none (off-chain phase) | new action and account | new instruction and caller allowlist |
| Exchange program change | `register_intent` (WebAuthn) for on-chain phase | `register_intent` (session) | CPI path and intent account read by wallet |
| Taps | 1 per order and per cancel | 1 per session | as (a) or (b) |
| Fit | first release, low order rate | active traders, API, agents | later, if delegation must go entirely |

---

## 4. "Connect with Niara Wallet" on niaraglobal.com

**Key fact.** The wallet's passkeys use rpId `niaraglobal.com` (`app/src/lib/config.ts:42`).
WebAuthn lets a page use an rpId that is its own domain or a registrable suffix of it, so the
browser **already** lets `https://niaraglobal.com` request assertions from these passkeys. The OS
prompt shows the rpId (`niaraglobal.com`), not which subdomain asked. The only thing that stops a
niaraglobal.com page from authorizing wallet `execute` actions today is the **on-chain origin
list** (`state.rs:40-51`, checked at `webauthn.rs:192-195`).

### Option 1: add `https://niaraglobal.com` to the wallet's relying-party list

- Effect: every assertion made on niaraglobal.com becomes valid for **everything** the owner
  path does: transfers, adding a passkey, delegations. The trusted surface for the user's funds
  grows from the wallet app to the whole site: marketing pages, trade UI, third-party scripts,
  every deploy of `niara-site`.
- It uses one of only 4 slots (`state.rs:13`), and changing the list is an admin action (spec §1,
  timelock planned).
- The site would render what the user signs, so the wallet's own presentation and warnings are
  lost.

### Option 2: popup or redirect to wallet.niaraglobal.com, which signs and returns

- The site opens `https://wallet.niaraglobal.com/sign?request=...` in a popup (or a redirect on
  mobile). The wallet app shows the intent in its own UI, the user taps the passkey there, and
  the app returns `{ wallet, intent, signature }` to the site: `postMessage` to the exact opener
  origin, or a redirect to a return URL from an allowlist.
- The origin in clientDataJSON is `https://wallet.niaraglobal.com`. The wallet's relying-party
  list is unchanged, and the engine's intent-origin list is the same single origin.
- An iframe is not an option: the wallet app sends `frame-ancestors 'none'`
  (`app/src/lib/security/csp.ts:38`), and the program refuses cross-origin and `topOrigin`
  assertions (`webauthn.rs:365`, `:399`). Keep it that way.
- Popup details for the build:
  - the site needs `Cross-Origin-Opener-Policy: same-origin-allow-popups` (or none) to keep
    the `opener` link;
  - the wallet checks the requesting origin against its own allowlist (`https://niaraglobal.com`
    and the preview hosts if wanted);
  - `postMessage` always uses an explicit target origin, and the site checks `event.origin`;
  - the request carries a nonce echoed in the reply.
- The same channel serves "connect" (return the wallet address, no signature or a signed
  login challenge), the trading-allowance step (an `ApproveDelegation` `execute`, signed and
  relayed by the wallet app itself), and option (b)'s session.

**Which keeps the trusted origin list tight: option 2.** The on-chain list stays
`{ wallet.niaraglobal.com }` (plus localhost on devnet), and the engine accepts intent assertions
from that origin only. niaraglobal.com never holds a signing capability and never renders what
is signed.

Hardening worth deciding (W10): with option 2 nothing needs the bare `niaraglobal.com`. If new
wallets were created under rpId `wallet.niaraglobal.com`, a compromised sibling subdomain could
not even request an assertion from the browser. Existing passkeys keep rpId `niaraglobal.com`, so
this only helps new wallets or re-enrollment.

---

## 5. EVM chains later (Base, Robinhood Chain, Tempo)

The Niara wallet exists only on Solana today. Tempo is an open decision in the wallet spec (T1,
T2: `niara-wallet/docs/program-v2-spec.md:591-592`, `:662-690`).

- **Wallet form.** A passkey smart account (a contract wallet). Intents stay EIP-712 (spec
  §4.3), but the signer is a contract: the engine verifies with **ERC-1271**
  (`isValidSignature` through `eth_call`; viem's typed-data verification supports contract
  signers). The account's `isValidSignature` checks a WebAuthn assertion over the EIP-712 digest
  with the P-256 precompile.
- **P-256 on-chain.**
  - Base: the RIP-7212 `P256VERIFY` precompile at `0x100`, since Fjord.
  - Robinhood Chain: depends on its Arbitrum Orbit version supporting RIP-7212 **(to
    confirm)**.
  - Tempo: understood to offer native WebAuthn/P-256 accounts and access keys with spending
    limits and expiry **(to confirm against docs.tempo.xyz, as the wallet spec T2 says)**.
  - Without the precompile, P-256 is verified in Solidity at a much higher gas cost.
- **Funds.** EVM settlement pulls through `transferFrom` on allowances to `NiaraSettlement`
  (§3.5 on EVM). The D3 equivalent is a smart-account module allowing `approve` only to
  `NiaraSettlement`, with an amount and an expiry. On Tempo, native access keys might carry it
  **(to confirm)**.
- **On-chain intent checks.** These are simpler than on Solana. `NiaraSettlement.settle` can
  verify both intents in the call (ECDSA for EOAs, ERC-1271 for contract wallets) and keep
  `filled[intentHash]` (spec §3.6, `EXCHANGE-MULTICHAIN-DESIGN.md:561-566`). No registration
  transaction is needed. ERC-1271 calls into the user's account during settlement: bound their
  gas, and settle under `nonReentrant` (already there, `NiaraSettlement.sol:148`).
- **Option (b) on EVM** maps to a session key module in the smart account, or to Tempo's access
  keys. Option (c) maps to the account pulling for the exchange. Neither is needed for a first
  version.
- **The connect flow (§4) is chain independent.** The popup returns a Solana intent signature
  or an EIP-712 or ERC-1271 one.

---

## 6. Recommendation, open decisions, work

### 6.1 Recommendation

1. **Now (testnet): option (a), signed in a popup on wallet.niaraglobal.com (§4, option 2),
   with funds through the existing D3 delegation to `84kn8Yg…uu8U`.** It needs no wallet program
   change and no exchange program change, and it reuses a delegation already allowlisted and
   tested on devnet. The engine gains a WebAuthn signature scheme, the wallet-account read, an
   aggregate coverage check per (wallet, mint) and the passkey re-check. The wallet app gains a
   signing page and a "Trading allowance" screen, and the site a "Connect with Niara Wallet"
   button.
2. **State the trust assumption in the wallet's allowance screen.** Until on-chain intent
   verification exists, the operator can move up to the allowance at any price, as with every
   delegated order today (spec §3.6). The screen must say so plainly.
3. **Before mainnet: on-chain intent verification for every scheme.** That means
   `register_intent` accepting ed25519 (extensions) and WebAuthn (Niara wallets), reading the
   wallet's passkeys on-chain, plus `settle` checking both intents and cumulative fills. This is
   the existing §3.6 milestone, widened. It is what makes "neither Niara nor the engine can trade
   without the user" true.
4. **Later, for active traders or an API: option (b)**, a scoped and expiring trading session,
   built like the charges session. The key lives on the wallet origin.
5. **Not now: option (c).** It needs (a) or (b) anyway, couples two programs and widens both
   audits. Revisit only if standing delegations must disappear entirely.
6. **Do not add `https://niaraglobal.com` to the wallet's relying-party list.**

### 6.2 Open decisions

| # | Decision | Proposal | Owner |
|---|---|---|---|
| W1 | Signing scheme for Niara wallets | (a) passkey per intent now; (b) trading session later; (c) not planned | founder |
| W2 | Connect flow | popup or redirect to wallet.niaraglobal.com; no new relying party | founder |
| W3 | Where the accepted intent origins live (engine, and later on-chain) | engine config `{ https://wallet.niaraglobal.com }`; on-chain: the exchange's own list behind its timelock, not the wallet config's | founder + code |
| W4 | Passkeys required per intent | 1 (UV); the threshold already guards the allowance grant; optionally the threshold above a notional | founder |
| W5 | Default trading allowance | proposed 7 days (the app's default for delegations), at most DL2 (30 days); amount chosen by the user | founder |
| W6 | A passkey removed after signing | cancel that passkey's resting orders (engine re-checks at admission and before each settlement) | founder + code |
| W7 | Coverage with a standing allowance | aggregate per (wallet, mint): the sum of open orders' needs must fit the delegated amount | code |
| W8 | Domain strings and the exact signed bytes for WebAuthn intents and cancels | `niara-exchange:intent:v1` / `niara-exchange:cancel:v1`, sha256 of domain and the existing intent text | code, spec edit |
| W9 | On-chain intent verification before mainnet covers WebAuthn too | yes (widen the §3.6 milestone) | founder |
| W10 | rpId for new wallets | keep `niaraglobal.com` (works with existing passkeys) or move new wallets to `wallet.niaraglobal.com` | founder |
| W11 | EVM Niara wallet (and Tempo) | follow the wallet spec's T1 and T2; ERC-1271 verification in engine and contract when built | founder |

Facts to confirm before building: secp256r1 precompile activation on Solana mainnet-beta
(SIMD-0075 is accepted; devnet works, as the wallet uses it), RIP-7212 on Robinhood Chain, and
Tempo's account model.

### 6.3 Work per repo (estimates in working days, one engineer)

**Phase 1: option (a), off-chain verification, popup connect (testnet).**

| Repo | Work | Days |
|---|---|---|
| niara-exchange-engine | WebAuthn scheme for intents and cancels (P-256, low-S, clientDataJSON and flag checks); wallet-account decode and passkey membership; intent-origin config; signature scheme stored with the order (new column: a migration, written here, applied on request); aggregate coverage per (wallet, mint); worker re-check of the signing passkey; tests | 6-8 |
| niara-wallet (app only) | `/sign` page: request parsing, intent rendering, passkey assertion, `postMessage` or redirect return with origin allowlist; "Trading allowance" screen over `ApproveDelegation` with the trust-assumption notice; tests | 5-6 |
| niara-site | "Connect with Niara Wallet": popup round trip, a wallet type beside Wallet Standard in the trade context, allowance step instead of `approveExact`, coverage read for the wallet's ATA, COOP header; tests | 3-4 |
| niara-exchange-solana | none in code; spec edits (§3.6 schemes, §6 connect flow): proposed from here, applied there | 0.5-1 |
| devnet e2e | wallet user sells and buys against a demo wallet, cancel, allowance expiry | 1-2 |
| **Phase 1 total** | | **15-21** |

**Phase 2: on-chain intent verification (before mainnet; removes the operator trust
assumption).**

| Repo | Work | Days |
|---|---|---|
| niara-exchange-solana | `register_intent` for ed25519 and WebAuthn (precompile parsing as in `webauthn.rs`), wallet-account read, intent accounts with cumulative fills, `settle` checks, tests, audit scope | 12-16 |
| niara-exchange-engine | register intents before settling, adapter accounts, worker flow, tests | 4-6 |
| niara-wallet | commit to a stable, versioned Wallet layout and passkey encoding for outside readers | 1-2 |
| **Phase 2 total** | | **17-24** |

**Phase 3, optional: option (b) trading sessions.** Wallet program 4-6, wallet app 3-4, engine
2-3, exchange program 3-4 (if phase 2 is built), site 1: **13-18 days**.

**Option (c), if ever:** about 20-30 days across both programs, plus a joint audit.

### 6.4 Spec edits needed (niara-exchange-solana, not edited from here)

- §3.6: a signature-scheme field (ed25519, WebAuthn, later session); the WebAuthn challenge
  (domain and hash of the intent text); `register_intent` accepting WebAuthn and reading the
  Niara wallet's passkeys; the trust-assumption sentence extended to standing allowances.
- §3.5: standing allowances (one delegate per token account, amount plus expiry) and aggregate
  coverage per (wallet, mint).
- §6 (frontend): "Connect with Niara Wallet" as a popup to the wallet origin; no new relying
  party.
