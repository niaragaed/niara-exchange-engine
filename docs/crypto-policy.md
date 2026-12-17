# Crypto policy: niara-exchange-engine

Status: E4a3, 2026-12-16. TESTNET ONLY: no real assets, no real money.

This is the exchange engine's part of the Niara crypto policy. The policy itself, with
its classification and algorithm registry, lives in `niara-wallet`
(`docs/crypto-policy.md`, W7c–W7i). This document follows its structure. It inventories
the engine (order service, matching engine, settlement worker, sweep) and does not
restate the rules.

The founder's rule (2026-12-08) applies unchanged: post-quantum protection comes first
across Niara. The threat to remove is **"harvest now, decrypt later"**, where traffic
recorded today is decrypted once a cryptographically relevant quantum computer exists.

Sources are official documents or measurements made from this repository; each is named
where it is used. Anything not confirmed by one is marked **(unconfirmed)**.

## 1. Rules for this repository

| Need | Rule |
|---|---|
| Outbound TLS (every connection the engine opens) | TLS 1.3 offering the hybrid **X25519MLKEM768** first, with a key share. Classical groups are offered after it, only for servers that do not speak it yet. Set once, before the first connection (`src/net/tls-policy.ts`). |
| A runtime that cannot offer X25519MLKEM768 | The service **refuses to start** (`refused_to_start`, exit 2). The deployment fails and the previous one keeps serving. |
| Visibility | One `tls_upstream` log line per upstream at startup, with the negotiated group. It names the **host only**: never a path, query, user, password, port or key. |
| RPC credentials | A private RPC URL's key never appears in a log line, an error message, the database or an API answer (§3.3). |
| Signatures | Fixed by the chains and wallets (Ed25519, secp256k1, P-256). They stay until those ecosystems offer post-quantum options (§4). |

## 2. Outbound TLS connections

The engine opens exactly three kinds of outbound connection, all through Node.js's own
OpenSSL. The image pins `node:22.24.0-bookworm-slim` by tag and digest (`Dockerfile`), which
bundles OpenSSL 3.5.10 (`process.versions.openssl`). `src/sync/metadata.ts` makes no network call,
and the engine opens no websocket.

| Connection | Client library (version) | TLS stack | Can it offer X25519MLKEM768? | Enabled | Server's answer (measured 2026-12-16 on Node 22.23.4, again 2026-12-17 on 22.24.0 with `scripts/pq-tls-check.ts`: same verdicts) |
|---|---|---|---|---|---|
| Solana devnet RPC (`SOLANA_RPC_URL`, default `https://api.devnet.solana.com`) | `@solana/web3.js` 1.98.4 → `node-fetch` 2.7.0 → `node:https` | `node:tls`, OpenSSL 3.5.10 | **Yes** (OpenSSL 3.5, below) | yes | `api.devnet.solana.com`: **X25519MLKEM768** |
| EVM testnet RPCs (`BASE_SEPOLIA_RPC_URL`, `ROBINHOOD_TESTNET_RPC_URL`, `TEMPO_TESTNET_RPC_URL`, `HYPEREVM_TESTNET_RPC_URL`; public defaults in `src/evm/client.ts`) | `viem` 2.57.14, `http` transport → Node's global `fetch` (undici 6.29.2, bundled with Node) | `node:tls`, OpenSSL 3.5.10 | **Yes** | yes | `sepolia.base.org`, `rpc.testnet.chain.robinhood.com`, `rpc.moderato.tempo.xyz`, `rpc.hyperliquid-testnet.xyz`: **X25519MLKEM768** |
| Supabase Postgres (`DATABASE_URL`, session pooler, `sslmode=verify-full` against `config/supabase-ca.crt`) | `pg` 8.23.1, SSLRequest then `tls.connect` (`pg/lib/stream.js`) | `node:tls`, OpenSSL 3.5.10 | **Yes** (client side) | yes | `aws-0-us-west-2.pooler.supabase.com`: **X25519, classical**. A handshake offering only X25519MLKEM768 is refused with alert 71 (`insufficient_security`, `openssl s_client -groups X25519MLKEM768`) |

**Why every client can offer it.** OpenSSL 3.5.0 added ML-KEM ("Support for PQC algorithms
(ML-KEM, ML-DSA and SLH-DSA)"). It also changed the defaults: "The default TLS supported
groups list has been changed to include and prefer hybrid PQC KEM groups", and "The
default TLS keyshares have been changed to offer X25519MLKEM768 and X25519"
([OpenSSL 3.5 release notes](https://openssl-library.org/news/openssl-3.5-notes/)). Node.js
leaves the groups to OpenSSL unless told otherwise: `tls.DEFAULT_ECDH_CURVE` is `'auto'`,
and `ecdhCurve` takes "a colon separated list of curve NIDs or names"
([Node.js 22 TLS docs](https://nodejs.org/docs/latest-v22.x/api/tls.html)). Node.js
22.20.0 is the first 22.x release to bundle OpenSSL 3.5 (3.5.2). 22.19 and earlier bundle
3.0.x, which has no ML-KEM ([Node.js 22.20.0 release notes](https://nodejs.org/en/blog/release/v22.20.0)).
`engines.node` is therefore `^22.20.0 || >=24.5.0`, and the service refuses to start on a
runtime that cannot offer the group anyway.

**What the engine sets, and why.** OpenSSL 3.5's defaults already offer the hybrid first.
`applyTlsPolicy()` still sets `tls.DEFAULT_ECDH_CURVE` to
`*X25519MLKEM768:*X25519:P-256:P-384:P-521` (`*` sends a key share for that group), so:

1. the policy does not depend on a library default or on an `openssl.cnf`;
2. X25519MLKEM768 is the **only** key-encapsulation group offered, which is what lets the
   log line name it (§2.1).

The three clients follow that default. `pg` passes its `ssl` options to `tls.connect`
(`pg/lib/connection.js`, `upgradeToSSL`). node-postgres's docs say the `ssl` object "will
be passed to the constructor for the node TLSSocket" ([node-postgres, SSL](https://node-postgres.com/features/ssl)).
`node:https` and undici both call `tls.connect`. No library documents this for every
client, so it is **proven by a test** instead (`test/net/tls-policy.test.ts`): a loopback
server that accepts only X25519MLKEM768 is reached by `tls.connect`, `node:https`, `fetch`
and `pg` once the policy is applied, and refuses all four when the process default is
classical.

### 2.1 The startup lines

At startup, before the first connection, the service logs the policy:

    {"event":"tls_policy","pq":true,"groups":"*X25519MLKEM768:*X25519:P-256:P-384:P-521","node":"22.24.0","openssl":"3.5.10"}

Then it logs one line per upstream:

    {"event":"tls_upstream","upstream":"postgres","host":"aws-0-us-west-2.pooler.supabase.com","via":"connection","tls":"TLSv1.3","group":"X25519","pq":false,"cipher":"TLS_AES_256_GCM_SHA384"}
    {"event":"tls_upstream","upstream":"solana-rpc","host":"api.devnet.solana.com","via":"probe","tls":"TLSv1.3","group":"X25519MLKEM768","pq":true,"cipher":"TLS_AES_256_GCM_SHA384"}
    {"event":"tls_upstream","upstream":"evm-rpc:base-sepolia","host":"sepolia.base.org","via":"probe",...}

- `via: "connection"`: read from the live connection. This applies to Postgres: pg's
  socket after the TLS upgrade.
- `via: "probe"`: the RPC clients keep their sockets inside their HTTP agents, so the
  service makes **one extra TLS handshake** per host with the same settings. It sends no
  HTTP request and makes no RPC call, so it learns only what those clients negotiate.
  The probes run in the background, so a slow host delays only its own line. A failed
  probe logs `"tls":false` with an error **code** (`timeout`, `ECONNREFUSED`, an OpenSSL
  code), never a message.
- `group`: Node has no "negotiated group" call. `getEphemeralKeyInfo()` names classical
  groups (`X25519`, `prime256v1` → `P-256`) and answers `{}` for a KEM (measured; the
  docs only say it "returns an empty object when the key exchange is not ephemeral").
  With X25519MLKEM768 the only KEM offered, `{}` on TLS 1.3 can only mean X25519MLKEM768.
  With any other offer the line says `"group":"unknown"`.
- `host`: from `new URL(...).hostname` only. The line goes through `redactSecrets` with
  hosts kept: every other part of a configured URL is still removed.

Without starting the service, the same records can be printed with
`node --env-file=.env scripts/pq-tls-check.ts`. It makes one handshake per host and no
HTTP request, RPC call or Postgres login. The 2026-12-16 run is the "measured" column
above. The production RPC URL may differ from the public defaults (for example a private
`SOLANA_RPC_URL`). **The production `tls_upstream` lines are the ones that count.** For
the record, niara-wallet measured Alchemy's Solana hosts refusing X25519MLKEM768 on
2026-12-13 (its §3.5.2). If production uses one, its line will read `"pq":false`.

### 2.2 Inbound TLS

Railway's edge terminates the HTTPS of `api.niaraglobal.com`. The service itself listens
on plain HTTP behind it. Whether Railway's edge negotiates X25519MLKEM768 with browsers is
**(unconfirmed)**: no Railway statement found. It is outside this repository's code.

## 3. Inventory

### 3.1 Signatures (class S: forgery risk once a quantum computer exists; no past data exposed)

| Use | Algorithm | Where verified or made |
|---|---|---|
| Order and cancel intents, Solana wallets | Ed25519 over the `signMessage` text | `src/intents/verify.ts`, `cancel.ts` |
| Order and cancel intents, EVM wallets | secp256k1 ECDSA over EIP-712 | `src/intents` |
| Order and cancel intents, Niara Wallet passkeys | WebAuthn ES256 (P-256) | `src/intents/webauthn.ts` |
| Settlement transactions, Solana | Ed25519 operator keypair | `src/adapters/solana-adapter.ts` |
| Settlement transactions, EVM | secp256k1 operator key | `src/adapters/evm-adapter.ts` |

### 3.2 Keys and data at rest

| Item | Protection | Class |
|---|---|---|
| EVM operator keystore (`EVM_OPERATOR_KEYSTORE`) | Ethereum keystore v3: scrypt + **AES-128-CTR**, MAC checked first (`src/evm/keystore.ts`), the format `cast wallet` writes | S (key at rest). AES-128 keeps about 64-bit strength against Grover's algorithm. Testnet key, see §4 |
| Solana operator keypair (`SOLANA_OPERATOR_KEYPAIR*`) | plaintext JSON, in a Railway sealed variable or a file outside the repo | S |
| Database (orders, matches, settlements) | Supabase's encryption at rest, provider-managed **(unconfirmed here)** | Mostly public by design: signed intents, on-chain settlements |
| Logs (Railway) | plaintext lines, secrets redacted | C-short |

### 3.3 RPC credentials (hygiene)

A private RPC URL can carry its key in the path (`/v2/<key>`), the query
(`?api-key=<key>`) or the userinfo. HTTP clients quote the URL in their errors: node-fetch
says "request to <url> failed", and viem puts `URL: <url>` in its messages and the URL in
`HttpRequestError.url`. Those errors went to logs and, through the `settlements.error`
column, to the public `GET /v1/matches/:id`. Three layers now keep the key out:

1. **At the boundary.** `connectionRpc` (Solana) and `httpTransport` (EVM) remove their
   URL's credentials from every error they throw, in place, so the error class (and the
   classification in `src/evm/errors.ts`) is unchanged. The host stays
   (`net/url-secrets.ts`).
2. **What is stored.** `writeSettlement` masks any URL before it writes the error text.
3. **What is logged.** Every service log line goes through `redactSecrets`, which now also
   masks a key quoted alone from a path segment. Worker and sweep texts go through
   `scrubUrls`.

`describeConfig` never prints a private RPC URL ("(custom, not shown)"). Tests: a real
web3.js `Connection` and a real viem client against a closed port quote a fake key before
the boundary and never after it (`test/net/url-secrets.test.ts`).

## 4. What is still classical, and the plan

| Area | Today | Plan | Trigger |
|---|---|---|---|
| Engine → Supabase Postgres | X25519 (the pooler refuses the hybrid). Order flow, wallets and match data cross it: mostly public on-chain later, but order intents before matching are not | Ask Supabase for X25519MLKEM768 on the pooler. The client side is ready: the engine already offers it, so the switch needs no code change. Watch the `tls_upstream` `postgres` line | Supabase support |
| Engine → private RPC providers | Depends on the provider (Alchemy: classical, niara-wallet §3.5.2) | Use a provider that accepts X25519MLKEM768 (niara-wallet recommends Helius for Solana devnet). The `tls_upstream` line shows the verdict on every start | Before any private RPC URL is set; before mainnet |
| Railway edge → browsers (inbound) | Unknown | Ask Railway, or measure from a browser | Before mainnet |
| Signatures (§3.1) | Ed25519, secp256k1, P-256 | Follow Solana, Ethereum and WebAuthn/FIDO post-quantum work. Nothing deployable is confirmed **(unconfirmed)** | When the chains or authenticators ship it |
| EVM operator keystore | AES-128-CTR (keystore v3) | Testnet key. Before mainnet, keep the operator key in a KMS/HSM or a 256-bit envelope (AES-256-GCM) instead of keystore v3 | Before mainnet |
| Runtime | Node.js 22.24.0, OpenSSL 3.5.10, pinned by tag and digest in the `Dockerfile` | Any move to another Node.js version is a reviewed commit. Each Node.js 22 security release is followed by a repin, by digest (pre-mainnet checklist, item 7). The service refuses to start if the runtime cannot offer X25519MLKEM768. Move to Node.js 26 LTS before Node.js 22's end of life (§4.1) | Each image change; §4.1 before 2027-04-30 |

### 4.1 Pre-mainnet: Node.js 22's end of life, and the move to Node.js 26 LTS

**Node.js 22 ("Jod") reaches end of life on 2027-04-30.** After that date it gets no
security fixes, including fixes to the OpenSSL it bundles. That OpenSSL is the TLS stack of
every outbound connection in §2. Sources, read on 2026-12-17:

- nodejs.org, Previous Releases, row `| v22 | Jod | Apr 24, 2024 | Dec 07, 2026 | LTS |`.
  The columns are first released, last updated and status. The page gives no end-of-life date.
- The Node.js Release working group's schedule gives the dates:
  `"v22": { … "lts": "2024-10-29", "maintenance": "2025-10-21", "end": "2027-04-30",
  "codename": "Jod" }`. So Node.js 22 has been in Maintenance LTS since 2025-10-21, with
  security fixes only.

**Plan: Node.js 26 LTS ("Lithium").** The schedule gives `"lts": "2026-10-28"`,
`"maintenance": "2027-10-20"` and `"end": "2029-04-30"`, so Node.js 26 is in Active LTS
today. nodejs.org lists `v26.15.1` as the latest LTS. Node.js 24 is not the target: it has
been in maintenance since 2026-10-20 and ends on 2028-04-30.

niara-wallet already runs Node.js 26 in production: Node.js 26.x on Vercel, 26.15.0 with
OpenSSL 3.5.10, offering X25519MLKEM768 by default (niara-wallet `docs/crypto-policy.md`).
One runtime for both services also means one TLS stack to watch.

**A separate step after the E4d deploy, never folded into it.** E4d ships the image tested
in this repository: Node.js 22.24.0 with OpenSSL 3.5.10. The move to Node.js 26 is its own
reviewed commit and its own deploy:

1. Pin `node:26.<x>.<y>-bookworm-slim` in the `Dockerfile`, with an exact version.
   `engines.node` (`^22.20.0 || >=24.5.0`) already admits it.
2. Locally on Node.js 26, under `mem-cap.sh`: `npm ci --ignore-scripts`, the typecheck and
   the full test suite. The suite covers PGlite, `@solana/web3.js`, viem, and the bundled
   undici behind `fetch`, whose version changes with Node.
3. Deploy. Check the build log line, then the `tls_policy` line: it must show the new
   `"node"` and `"openssl"` with `"pq":true`. Every `tls_upstream` line must give the same
   verdict as before. If X25519MLKEM768 regressed, the service would refuse to start
   (§1), so a regression fails the deploy and cannot pass unnoticed.
4. Update §2, this table, `docs/deploy-railway.md` (the expected `tls_policy` values) and
   `docs/decisions.md`.

Until then, Node.js 22 patch releases stay within policy, and the security ones are
mandatory. The pin moved from 22.23.4 to 22.24.0 in E4a3c: 22.24.0 is the 2026-12-09
security release of the 22.x line ("This is a security release"), with OpenSSL 3.5.10 and
high- and medium-severity fixes in `tls`, `https` and `http2`, among them
CVE-2026-143942 "tls: reset authorized when renegotiating" (High), CVE-2026-143943 "tls:
handle bracketed IPv6 server identities" (High) and CVE-2026-144276 "https: prevent
per-request identity check reuse" (Medium) (nodejs.org, Node.js 22.24.0 release notes).
22.23.4 also missed the November round, 22.23.5 (2026-11-11, `"security": true` in
nodejs.org's `dist/index.json`). The bundled undici moves to 6.29.2 with it.

## 5. Sources

- OpenSSL 3.5 release notes: https://openssl-library.org/news/openssl-3.5-notes/
- Node.js 22 TLS documentation (`ecdhCurve`, `tls.DEFAULT_ECDH_CURVE`, `getEphemeralKeyInfo`): https://nodejs.org/docs/latest-v22.x/api/tls.html
- Node.js 22.20.0 release (bundles OpenSSL 3.5.2): https://nodejs.org/en/blog/release/v22.20.0
- Node.js 22.24.0 security release (OpenSSL 3.5.10): https://nodejs.org/en/blog/release/v22.24.0
- Node.js security releases: https://nodejs.org/en/blog/vulnerability
- Node.js Previous Releases (status of v22, v24 and v26): https://nodejs.org/en/about/previous-releases
- Node.js Release working group schedule (LTS, maintenance and end-of-life dates): https://github.com/nodejs/Release (`schedule.json`)
- node-postgres, SSL: https://node-postgres.com/features/ssl
- Hybrid ML-KEM in TLS, draft-ietf-tls-ecdhe-mlkem: https://datatracker.ietf.org/doc/draft-ietf-tls-ecdhe-mlkem/
- NIST FIPS 203 (ML-KEM): https://csrc.nist.gov/pubs/fips/203/final
- Niara crypto policy (niara-wallet `docs/crypto-policy.md`), for the rules, the classification and the RPC provider survey.
