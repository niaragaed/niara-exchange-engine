# Deploying the order service on Railway (api.niaraglobal.com)

**TESTNET ONLY.** The service matches signed order intents and settles them on Solana
devnet and EVM testnets (Base Sepolia). There are no real assets and no real money. It
holds no regulatory authorization. Nothing here applies to a mainnet deployment.

What runs: one Railway service built from this repository's `Dockerfile`:

- Node 22.24.0 (OpenSSL 3.5.10), pinned by tag and digest.
- Started with `node src/service/main.ts`.
- One process holding three things:
  - the HTTP API;
  - the matching engine (in memory, rebuilt from the database on start);
  - the settlement worker, which signs with the operator keys.

The database is the Supabase project `niara-exchange-dev`. Schema changes stay
migrations applied by hand; a deploy never applies one.

## 1. Create the service

1. **Make the code reachable.** In Railway: New project, then Deploy from GitHub repo.
   Pick `niara-exchange-engine` and the branch to deploy. Railway builds from GitHub,
   so the commits must be pushed first. The alternative is `railway up` from a local
   checkout with the Railway CLI.
2. **Builder: the `Dockerfile`, by detection.** The service settings may show the builder
   as `RAILPACK`, the default for new services. That does not decide the build:

   - **Detection.** "Railway will always build with a Dockerfile if it finds one"
     (Config as Code reference, "Specify the builder"). "When building a service,
     Railway will look for and use a Dockerfile at the root of the source directory",
     and "the Dockerfile must be named Dockerfile with a capital D" (Dockerfiles, "How it
     works"). This repository has exactly that file, and nothing else selects the
     builder: there is no `railway.json`, no `railway.toml` and no `.railway/` here, and
     `RAILWAY_DOCKERFILE_PATH` is not set.
   - **No Config File path.** The service settings must show no Config File path. A
     stored path survives the file: "Deleting the file in git does not clear the stored
     path", and "If the path is still set and the file is gone from the deployed commit,
     the build reports that the config file was not found" (Infrastructure as Code,
     "Migrating from Config as Code"). If one is shown, clear it in the service settings
     before the next deploy. Clearing it changes no other setting.

   **After every deploy, check first,** in this order:

   1. The build log shows Railway's detection line, `Using detected Dockerfile!`
      (Dockerfiles: "Railway notifies you when it's using the Dockerfile in the build
      process with the following message in the logs"), then the
      `FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8e…` step.
   2. The deploy log's `tls_policy` line, right after `starting`, shows
      `"node":"22.24.0"` and `"openssl":"3.5.10"` (with `"pq":true`). Railpack would
      bring another Node build and another OpenSSL. If the versions differ, the image
      was not built from this `Dockerfile`: stop and find out why before going on.

   **Background: Config as Code is deprecated.** Railway's Config as Code page: "Existing
   railway.json / railway.toml files continue to work for services that already use them
   until 2027-01-01 (hard cutoff). New services cannot opt into Config as Code." E4a3b
   added a `railway.json` that only set the builder; it was never pushed, and E4a3c
   removed it, so the cutoff does not touch this service. Its successor, Infrastructure as
   Code (`.railway/railway.ts`, applied with `railway config plan` / `apply`), is not
   used here. "By default the file owns every variable on its services", so adopting it
   is a separate decision, and never one that takes over the production variables.

   The other settings below are service settings in the dashboard.
3. **Service settings** (the service's Settings tab):

   | Setting | Value | Why |
   |---|---|---|
   | Healthcheck path | `/health` | A deployment goes live only once this returns 2xx |
   | Healthcheck timeout | `300` s (default) | The first start rebuilds the books and connects to the RPCs |
   | Replicas | **1**, one region | See "Why exactly one replica" |
   | Restart policy | On failure, max 10 retries | The service exits on purpose when it loses the database (it then restarts and rebuilds) |
   | Serverless / app sleeping | **Off** | A sleeping service runs no settlement worker and no expiry sweep |
   | Public networking | HTTP domain only. **No TCP proxy** | A TCP proxy bypasses Railway's edge, and with it the `X-Real-IP` header the rate limit trusts |
   | Volumes | None | The service keeps no local state. A volume also forces downtime on every redeploy |
   | Region | Close to the Supabase project | Every request makes database round trips |

4. **Variables.** Set them as in section 3 before the first deploy. Mark every secret
   as **sealed**: Railway then hides the value in the dashboard and never shows it again.

## 2. Why exactly one replica

The service must run as exactly one instance:

- **The books.** The order books live in memory, and each match is decided in one
  process under one mutex. Two instances would build two diverging books from the same
  orders.
- **The worker.** The settlement worker sends on-chain transactions with the operator
  keys. Two workers could both try to settle the same match. The on-chain program and
  contracts refuse a second settlement, but the second attempt still costs gas, and its
  failure path would mark a settled match failed.
- **The rate limit** is kept in memory, per instance.

**How it's enforced.** On start the service takes a Postgres advisory lock
(`pg_try_advisory_lock`) on its single database connection. Only the holder serves and
settles. The lock lives as long as that connection does. If the connection drops, the
process exits, Railway restarts it, and it rebuilds from the database. This is also why
`DATABASE_URL` must be a direct or session-mode connection: the transaction pooler (port
6543) cannot hold a session lock, and the service refuses it.

**During a redeploy:**

1. Railway starts the new deployment while the previous one still runs, and stops the
   previous one only once the new one passes `/health`.
2. The previous deployment still holds the lock, so the new instance does not exit. It
   waits in **standby** for up to `INSTANCE_LOCK_WAIT_SECS` (600 s on Railway). In
   standby:
   - it listens on `PORT`;
   - `/health` answers 200 `{"status":"standby"}`, so Railway can switch traffic and stop
     the previous deployment;
   - every API path answers `503 {"error":"starting"}` with `Retry-After: 5`.
3. When the previous deployment stops, its connection closes and the lock is released.
4. The new instance takes the lock, rebuilds its books, logs `serving`, and starts the
   worker.

Expect a few seconds of 503s on each redeploy. Set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`
(section 3) so that the previous deployment shuts down cleanly rather than being killed.

**How the previous deployment shuts down (E4a3d).** Railway sends it SIGTERM, then
SIGKILL `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` later (Railway's variable reference: "The
SIGTERM to SIGKILL buffer time (in seconds), its default value is 0"). On SIGTERM (or
SIGINT) the service, in this order (`src/service/shutdown.ts`):

1. Stops accepting HTTP: no new connection, and idle keep-alive connections are closed.
   A request that still arrives on a busy connection gets `503 {"error":"stopping"}`.
2. Lets the order service, the settlement worker and the sweep finish what they are
   doing, under one bound, `SHUTDOWN_DRAIN_SECS` (default 20). A placement that is
   running completes and is stored. The worker starts no new attempt; a settlement
   transaction already handed to the chain is still recorded.
3. Closes the database connection, which releases the single-instance lock, so the new
   deployment can take over.
4. Exits 0 once everything drained, 1 if the bound was hit.

`SHUTDOWN_DRAIN_SECS` must stay below `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`, so the
database is closed before the SIGKILL. The service refuses to start otherwise, when that
variable is visible to it. With the recommended 30 and the default 20, 10 s are left for
the database close and the exit.

**Logs to look for** in the previous deployment's log:

| Line | Meaning |
|---|---|
| `stopping` (`signal`, `drainBoundSecs`) | SIGTERM received; the drain starts |
| `shutdown_drained` (`elapsedMs`) | Everything finished; the database is closed next; exit 0 |
| `shutdown_drain_timeout` (`level: error`, `stillRunning`, `elapsedMs`) | The bound was hit. `stillRunning` names each operation, such as `order service: submitOrder` or `settlement worker: drain`. The database is closed anyway; exit 1. Nothing is lost: a placement that had not written was refused, and a settlement in flight is resumed by the new deployment from its transaction id, recorded before the broadcast, and the chain is checked before any send (`docs/settlement-idempotency.md` §4) |
| `shutdown_signal_ignored` | A second signal during the shutdown: the drain goes on |
| `shutdown_db_close_failed` | Closing the database failed; exit 1. The lock goes with the connection anyway |

Neither `shutdown_drained` nor `shutdown_drain_timeout` after a `stopping` means that the
process was killed first: `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` is too short, or unset.

**If a second replica were configured,** it would stay in standby while still receiving
its share of traffic, so those requests would get 503s. After 600 s it would exit and be
restarted, over and over. It would never serve or settle, because the lock still refuses
it, but the API would degrade. Keep replicas at 1.

The same applies to a local `npm start` against the same database while Railway runs.
Locally the wait is 0, so it exits at once with `refused_to_start`. Stop any local
instance before the first Railway deploy, or the Railway instance stays in standby until
the local one stops.

Before the operator keys are loaded, the service fails the deployment rather than going
live if any of these is wrong:

- the configuration;
- the post-quantum TLS policy: the runtime must be able to offer X25519MLKEM768
  (`tls_policy` line, [crypto-policy.md](crypto-policy.md));
- the database connection, including TLS;
- the RPC chain checks (genesis hash, chain id);
- the operator keys.

## 3. Environment variables

**Secret** values go only into Railway variables, sealed. Never put one in a file in the
repository or in a `NEXT_PUBLIC_*` variable. The service refuses to start if a
`NEXT_PUBLIC_*` variable names or contains a server secret. No secret is ever logged:
- The startup line shows each variable's presence or name, never a secret value.
- Every log line goes through redaction.

### Set by Railway (do not set)

| Variable | Notes |
|---|---|
| `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID` | Injected. Their presence means "on Railway", which sets the defaults for `HOST`, `TRUST_PROXY` and `INSTANCE_LOCK_WAIT_SECS` |
| `PORT` | Railway injects one. Setting `PORT=8787` explicitly is also fine: Railway then routes the domain to 8787. Range 1–65535 |

### Required

| Variable | Secret | Railway value | Notes |
|---|---|---|---|
| `DATABASE_URL` | **yes** | `postgresql://LOGIN_ROLE:PASSWORD@<pooler host>:5432/postgres?sslmode=verify-full` | Use Supabase's **session-mode pooler** (port 5432, host `*.pooler.supabase.com`), as in the local `.env`. The direct host `db.<ref>.supabase.co` is IPv6-only, and Railway's outbound traffic may not reach it. Never port 6543 (refused). The login role must be a member of `service_role`. TLS: `sslmode` must be `verify-full` (added if absent; weaker modes refused). Without `sslrootcert`, the server is verified against the committed `config/supabase-ca.crt`, so no file has to be uploaded. Do not copy the local `sslrootcert=/home/...` path: that file does not exist on Railway, and the service would refuse to start |
| `CORS_ORIGINS` | no | `https://niaraglobal.com,https://www.niaraglobal.com` | Exact origins, comma-separated. `*` and any wildcard are refused. `http://` is refused except for localhost. Add `http://localhost:3000` only to test a local site against the deployed API |
| `SOLANA_OPERATOR_KEYPAIR_JSON` | **yes** | The content of `~/.config/niara-exchange/devnet/settlement-operator.json` (a JSON array of 64 numbers) | Required while the worker is on. Paste it without displaying it (section 4) |
| `EVM_SETTLEMENT_CHAINS` | no | `base-sepolia` | EVM testnets the worker settles on. Empty means none. Each must be marked reviewed in `config/evm-testnets.json` and have `public.chains.settlement_program` set (its NiaraSettlement address, read at start; E4a3g) |
| `EVM_OPERATOR_KEYSTORE_JSON` | **yes** | The content of the Foundry keystore `niara-evm-operator` (one line of JSON) | Required while `EVM_SETTLEMENT_CHAINS` is set. It is encrypted, but treat it as secret anyway |
| `EVM_OPERATOR_KEYSTORE_PASSWORD` | **yes** | The keystore's password | Required with the keystore |

### Hosting and abuse limits (defaults are right for Railway)

| Variable | Secret | Railway value | Notes |
|---|---|---|---|
| `HOST` | no | *unset* | Default 0.0.0.0 on Railway, 127.0.0.1 locally. `::` also works. A loopback value is refused on Railway |
| `TRUST_PROXY` | no | *unset* | Default `railway` on Railway: the client IP for rate limiting is only the `X-Real-IP` header that Railway's edge sets (several values: the last); requests without a usable one share one bucket. `none` (the TCP peer) is the local default and is refused on Railway. `X-Forwarded-For` is never read |
| `RATE_LIMIT_READS_PER_MIN` | no | `300` (default) | Per client IP (IPv6: per /64). GET, preflights and unknown paths. At most that many in any 60 s (sliding window) |
| `RATE_LIMIT_WRITES_PER_MIN` | no | `30` (default) | Per client IP. Every POST, whatever its answer (4xx included), in a window of its own: the 31st in any 60 s is refused. Over the limit: 429 `rate_limited` with `Retry-After` |
| `MAX_BODY_BYTES` | no | `16384` (default) | Larger bodies get 413 |
| `MAX_OPEN_ORDERS_PER_WALLET` | no | `50` (default) | Per wallet, per chain |
| `INSTANCE_LOCK_WAIT_SECS` | no | *unset* (600) | How long a new deployment waits in standby for the previous one to release the lock (section 2). 0–3600 |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | no | `30` | Railway's own: the time between SIGTERM and SIGKILL for the previous deployment. Railway's default is 0, an immediate kill. 30 s lets it drain and close the database connection cleanly (section 2) |
| `SHUTDOWN_DRAIN_SECS` | no | *unset* (20) | How long a shutdown waits for in-flight work before closing the database anyway and exiting 1 (section 2). 1–300. **Must stay below `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`**: the service refuses to start otherwise when that variable is set |
| `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` | no | `0` | Railway's own: how long the previous deployment stays up after the new one is live. The new one cannot serve before the previous one stops, so any overlap only lengthens the 503 window |

### Matching, settlement and chains (defaults are fine)

| Variable | Secret | Default | Notes |
|---|---|---|---|
| `SETTLEMENT_MARGIN_SECS` | no | `60` | An order matches only while it has more than this left before expiry |
| `EXPIRY_SWEEP_SECS` | no | `30` | How often expired orders are swept |
| `MARKET_REFRESH_SECS` | no | `60` | How often chains and listings are re-read |
| `DELEGATE_CHECK` | no | `on` | On-chain delegate and allowance checks before matching and settling (spec §3.5) |
| `SNAPSHOT_MAX_LAG_SLOTS` | no | `150` | An on-chain coverage snapshot more than this many Solana slots behind the newest seen is read again (E4a3) |
| `SNAPSHOT_MAX_LAG_BLOCKS` | no | `30` | The same, in blocks, on EVM chains |
| `SNAPSHOT_MAX_AGE_SECS` | no | `30` | A snapshot older than this is read again; after 3 reads the order is refused (503 `chain_unavailable`) |
| `WEBAUTHN_ALLOW_LOCALHOST` | no | `off` | Development only: refused on Railway. Production accepts passkey assertions from `https://wallet.niaraglobal.com` only |
| `NIARA_WALLET_CACHE_SECS` | no | `15` | How long a Niara wallet's devices read on-chain answer admission checks; settlement always reads the chain |
| `NIARA_WALLET_PROGRAM_CHECK_SECS` | no | `3600` | How often the deployed niara_wallet program is checked against the builds the engine knows (also once at start; 2 RPC calls each). 60–86400 |
| `NIARA_EXCHANGE_PROGRAM_CHECK_SECS` | no | `300` | How often the deployed niara_exchange program is checked against its two known builds (also once at start). While it is not a known build, no Solana settlement is sent (E4a3g). 60–86400 |
| `SETTLEMENT_CODE_CHECK_SECS` | no | `300` | How often the code at each EVM settlement chain's NiaraSettlement (`public.chains.settlement_program`) is checked against the known deployments (also once at start; one `eth_getCode` per chain). While unknown, that chain sends nothing (E4a3g). 60–86400 |
| `SETTLE_CLOCK_MARGIN_SECS_<CHAIN>` | no | *unset* (the measured margin: Solana 3, Base Sepolia 2, Robinhood 3, Tempo 3, HyperEVM 3) | The settle deadline is `expires_at` minus this. It can only be raised above the measured margin, up to 60, and must leave 30 s of `SETTLE_DEADLINE_MARGIN_SECS` (docs/settlement-idempotency.md §7). Example: `SETTLE_CLOCK_MARGIN_SECS_BASE_SEPOLIA` |
| `WORKER_ENABLED` | no | `on` | `off` = matches stay pending (no keys needed) |
| `WORKER_POLL_SECS` | no | `5` | |
| `WORKER_MAX_ATTEMPTS` | no | `6` | |
| `SETTLE_DEADLINE_MARGIN_SECS` | no | `90` | A settlement is sent only if it can land this long before expiry |
| `EVM_REPLACE_AFTER_BLOCKS` | no | `50` | Blocks an EVM settlement transaction may stay unmined as the operator's next nonce before it is replaced with the same nonce and fees 15% higher (cancelled instead once the match can no longer land before expiry). Blocks, never seconds. 5–100000 |
| `SOLANA_RPC_URL` | **yes if private** | *unset* (the public devnet RPC) | A provider URL with an API key is a secret. Devnet is enforced by genesis hash |
| `BASE_SEPOLIA_RPC_URL` | **yes if private** | *unset* (`https://sepolia.base.org`) | Chain id checked on start |
| `ROBINHOOD_TESTNET_RPC_URL`, `TEMPO_TESTNET_RPC_URL`, `HYPEREVM_TESTNET_RPC_URL` | **yes if private** | *unset* | Only read for chains listed in `EVM_SETTLEMENT_CHAINS` |

### Do not set on Railway

| Variable | Why |
|---|---|
| `SOLANA_OPERATOR_KEYPAIR`, `EVM_OPERATOR_KEYSTORE` | File paths, for local use. They point at files that don't exist on Railway. Setting a path together with its `_JSON` variable is refused |
| `SUPABASE_SERVICE_ROLE_KEY` | Not used: the service talks to Postgres directly |
| `EVM_INVESTOR_A_KEYSTORE_PASSWORD`, `EVM_INVESTOR_B_KEYSTORE_PASSWORD` | Used only by `scripts/e2e-evm.ts`, never by the service |
| Any `NEXT_PUBLIC_*` | Frontend-only (the site's Vercel project). The service refuses one that carries a secret |
| `NODE_ENV` | Set to `production` in the image |

## 4. Putting the keys into Railway without displaying them

Copy each file to the Windows clipboard from WSL, then paste it into a new **sealed**
variable in the dashboard (Variables, New variable). The value never shows in the
terminal or in the shell history.

```bash
clip.exe < ~/.config/niara-exchange/devnet/settlement-operator.json   # SOLANA_OPERATOR_KEYPAIR_JSON
clip.exe < /mnt/c/Users/<you>/.foundry/keystores/niara-evm-operator     # EVM_OPERATOR_KEYSTORE_JSON
```

Clear the clipboard afterwards (copy anything else). Type the keystore password into its
own sealed variable. Never paste a key into a chat, an issue or a commit.

**On Railway the keys are only as safe as the Railway account and project.** Anyone with
access to the project's variables can read the unsealed ones, and every deployment sees
all of them. These are devnet and testnet keys with no real value. A mainnet operator key
would need a KMS or HSM, not an environment variable.

## 5. Custom domain: api.niaraglobal.com

1. **Add the domain in Railway.** Go to the service's Settings, Networking, Public
   Networking, then **+ Custom Domain**. Enter `api.niaraglobal.com`. If Railway asks for
   a target port, use the service's `PORT` (8787 if you set it).
2. **Copy the two records Railway shows:**
   - a **CNAME**: `api` → `<something>.up.railway.app`;
   - a **TXT** record for ownership verification.

   The exact values differ per domain and appear only in the dashboard.
3. **Create both records** at the DNS provider of `niaraglobal.com`:
   - Type `CNAME`, name `api`, target the Railway value.
   - Type `TXT`, with the name and value Railway shows.

   Both are required. The domain does not verify with the CNAME alone, and until it
   verifies, requests to it return 404.
4. **If the DNS is on Cloudflare, set the `api` record to DNS only** (grey cloud), not
   proxied. Behind Cloudflare's proxy, Railway's `X-Real-IP` would be a Cloudflare
   address, and the per-IP rate limit would put all clients sharing a Cloudflare edge into
   one bucket. Railway also documents that a proxied setup needs SSL mode Full; Full
   (Strict) does not work.
5. **Wait for the dashboard to show the domain verified** and the certificate issued.
   Railway issues it, usually within an hour of DNS resolving; DNS itself can take longer.
   Check DNS from outside:

   ```bash
   dig +short CNAME api.niaraglobal.com     # the *.up.railway.app target
   dig +short TXT <the TXT name Railway shows>
   ```

The site (Vercel, `https://niaraglobal.com` and `https://www.niaraglobal.com`) then sets
`NEXT_PUBLIC_ENGINE_URL=https://api.niaraglobal.com` in its own Vercel project, not here.

## 6. Verifying from outside

Run these from any machine; they use only public endpoints.

**Health.** Expect `{"status":"ok","testnet":true,"commit":"<short sha>",...}`. `"standby"`
appears only for the few seconds of a redeploy switch-over (section 2). `commit` is the
first 7 characters of `RAILWAY_GIT_COMMIT_SHA`, which Railway provides for deployments
from the GitHub repository (Variables Reference, Git variables); it is `"unknown"` when
the variable is not set (a local run, or a deployment not made from git) and should then
be checked in the Railway dashboard (the deployment's commit).

```bash
curl -sS https://api.niaraglobal.com/health
```

**Post-quantum TLS (deploy logs).** Right after `starting`, look for `tls_policy` with
`"pq":true`. Then look for one `tls_upstream` line per upstream: `postgres`, `solana-rpc`,
and `evm-rpc:<chain>` for each settlement chain. Each line gives the host, `tls` and
`group`. `"group":"X25519MLKEM768","pq":true` means the link has post-quantum key
exchange. The Supabase pooler answered `X25519` (classical) on 2026-12-16; that is
expected until Supabase supports the hybrid. A private RPC URL that shows `"pq":false`
should be replaced (docs/crypto-policy.md §4). The lines name hosts only, never a path,
query or key.

**Niara Wallet program (deploy logs).** After `tls_policy` and the first
`tls_upstream` lines, expect `niara_wallet_program` with `"label":"w7j-2026-12-16"`.
`niara_wallet_program_unknown` means the program on devnet is a build this engine has
not been checked against, or could not be read. `/health` then also carries a
`niaraWalletProgram` field, while its status stays `ok`. Passkey orders keep working
only while their accounts decode. Check the wallet's recorded builds and vendor the new
one (`src/solana/niara-wallet-programs.json`) after reviewing its account layouts.

**Settlement RPCs (health and logs, E4a3e).** While the worker runs, `/health` also
carries `settlementRpc`: per settlement chain, `idMismatches` (how often its RPC answered
a send with another transaction id than the one computed from the signed bytes) and
`paused`. Its status stays `ok`. Expect `{"idMismatches":0,"paused":false}` for every
chain. Each mismatch logs `rpc_id_mismatch` (error: the chain, the RPC's host, the
expected and the returned id). After 3 on a chain, the process logs `settlement_paused`
(error, `"reason":"rpc_untrusted"`), and nothing more is sent on that chain until the
service restarts. Matches on that chain wait; reads and order placement keep working.
Replace the RPC (its URL variable, section 3), then redeploy or restart. Two more lines
to recognise:
- `legacy_attempt` (warn): a settlement recorded before migration
  `20261217120000_settlement_attempts`, bounded from chain data at first sight.
- `settlement_attempt` with `"outcome":"replaced"`: an EVM transaction stuck for
  `EVM_REPLACE_AFTER_BLOCKS` blocks, replaced with the same nonce and higher fees.

**niara_exchange program (deploy logs and health, E4a3g).** Expect
`niara_exchange_program` with the live build's label: `2026-11-14-deadline-ignored` until
the program is upgraded (§8, step 6), then `e4p-845946a-deadline-enforced`. `/health`
carries `niaraExchangeProgram` (`status`, `label`, `enforcesDeadline`, `sendsPaused`).
`niara_exchange_program_unknown` with `settlement_paused` (`"reason":"unknown_program"`)
means the program on devnet is not a build this engine knows, or could not be read:
nothing is signed or sent on Solana until a check finds a known build again
(`settlement_resumed`). Orders and cancellations keep working.

**Settlement code (deploy logs and health, E4a3g).** For each EVM settlement chain, expect
`settlement_code` with the address from `public.chains.settlement_program` and its label
(Base Sepolia: `niara-contracts-477b109-redeploy-phase1`). `/health` carries
`settlementCode` with `"status":"known"` and `"sendsPaused":false` per chain. On
`settlement_code_unknown`, that chain sends nothing (`settlement_paused`):
- `"reason":"unknown_settlement_code"`: the code at the address is not in
  `src/evm/settlement-code-hashes.json`, there is no code, or it could not be read.
- `"reason":"settlement_address_changed"`: the row now names another address than the one
  the process bound at start. Restart the service to bind the new one.

**Markets.**

```bash
curl -sS https://api.niaraglobal.com/v1/markets | jq '.chains[] | {id, ordersAccepted, settlementEnabled, markets: [.markets[] | .symbol]}'
```

Expect `solana-devnet` and `base-sepolia` with `ordersAccepted: true` and
`settlementEnabled: true`. Base Sepolia's `settlementProgram` is
`0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE` after the E4d window (§8). `settlementEnabled: false` means the worker has no adapter for
that chain: check `WORKER_ENABLED`, `EVM_SETTLEMENT_CHAINS` and the keys. The markets
list each approved equity listing with its symbol and name.

**CORS.**

1. A preflight from the site must be allowed. Expect `204` with
   `access-control-allow-origin: https://niaraglobal.com`,
   `access-control-allow-methods: GET,POST,OPTIONS` and
   `access-control-allow-headers: content-type`, and no
   `access-control-allow-credentials`.

   ```bash
   curl -sS -i -X OPTIONS https://api.niaraglobal.com/v1/orders \
     -H "Origin: https://niaraglobal.com" \
     -H "Access-Control-Request-Method: POST" \
     -H "Access-Control-Request-Headers: content-type"
   ```

2. Repeat with `-H "Origin: https://www.niaraglobal.com"`. Expect that origin echoed.
3. Another origin must not be allowed. Expect no `access-control-allow-origin` header at
   all, never `*`.

   ```bash
   curl -sS -i https://api.niaraglobal.com/health -H "Origin: https://evil.example" | grep -i access-control || echo "no CORS header: refused"
   ```

4. In a browser at `https://niaraglobal.com`, open the devtools console and run the
   following. It should print the markets with no CORS error.

   ```js
   fetch("https://api.niaraglobal.com/v1/markets").then(r => r.json()).then(console.log)
   ```

**Rate limit, and that `X-Real-IP` cannot be spoofed.** Railway documents that its edge
sets `X-Real-IP`. Whether it also *replaces* a copy sent by the client is not
documented, so test it once after the first deploy.

Two runs of 31 POSTs with the body `{}`: the service answers 400 to it, and nothing
is parsed into an order or written. Wait a minute between the two runs, so the first
does not fill the window of the second.

```bash
# 1. Plain: the 31st POST in a minute is refused.
for i in $(seq 1 31); do
  curl -sS -o /dev/null -w "%{http_code} " -X POST https://api.niaraglobal.com/v1/orders \
    -H "content-type: application/json" --data '{}'
done; echo
sleep 61
# 2. Each request claims a different X-Real-IP: it must not buy a fresh allowance.
for i in $(seq 1 31); do
  curl -sS -o /dev/null -w "%{http_code} " -X POST https://api.niaraglobal.com/v1/orders \
    -H "content-type: application/json" -H "X-Real-IP: 198.51.100.$i" --data '{}'
done; echo
```

- **Expected, both runs:** thirty `400` and then a `429`.
- **If run 1 ends in `400`,** the limit is not enforced. Stop and report it.
- **If only run 2 ends in `400`,** the edge passed the forged header through in place
  of its own: anyone could dodge the limit. Stop and report it. Do not run this check
  behind Cloudflare's proxy (section 5).

Your address then waits up to a minute before it can POST again; reads are unaffected.

**Logs** (Railway, the service's Deployments tab, View logs). These lines should appear:

- `starting`: the configuration. Its `platform` is `railway`, `host` is `0.0.0.0`,
  `trustProxy` is `railway`, `databaseTls` is "server verified against the committed
  Supabase CA", and the operator keys appear as "env ... (set, not shown)".
- `listening`, then `service_started` and `serving`.
- `worker_starting`, once per chain, with the operator's public address.

There must be no `solana_program_mismatch`, no `config_error`, and no `settlement_paused`. A `refused_to_start`
after `waiting_for_instance_lock` means another instance held the lock for the whole
wait, for example a local `npm start` against the same database.

## 7. Checklist of manual steps

1. **Prepare the code and the database.**
   - Push the branch Railway deploys. Nothing has been pushed from here.
   - Stop any local instance that uses the same database.
   - Confirm every migration in the README table is applied. The service refuses to
     start with `SchemaNotReadyError` otherwise.
   - Run `scripts/check-vendored.sh`; its last line must be `all <n> vendored artifacts match`: the
     IDL, the ABIs, the runtime code and the program builds this build carries are the
     ones their repositories have. A `MISMATCH` or `ABSENT` stops the deploy until it
     is explained.
   - **E4a3e:** apply `supabase/migrations/20261217120000_settlement_attempts.sql` in
     production BEFORE `git push origin main:production`. The build that carries it
     refuses to start without the migration. The build running before it (71e3cfb) keeps
     working on the migrated schema: the new columns are nullable, and the check and the
     kind trigger (`settlements_attempt_kind`, which reads `public.chains.kind`) bind only
     rows with signed bytes, which that build never writes.
   - **E4a3h:** apply `supabase/migrations/20261219120000_order_settlement_program.sql`
     after it, also BEFORE the push, while no order is open, partially filled or stale
     (it refuses otherwise and changes nothing; §8, "Before the window"). The build before
     it keeps working: a trigger stamps its inserts with the chain's current row.
   - **Rolling back past E4a3e** (to a build before `288eca7`, which was `28884d4` before the E4a3f history rewrite) once this build has run:
     clear the attempt metadata and remove the kind trigger and its function, in one
     transaction:

     ```sql
     begin;
     update public.settlements set signed_tx = null, last_valid_block_height = null, evm_nonce = null
      where signed_tx is not null;
     drop trigger settlements_attempt_kind on public.settlements;
     drop function public.settlements_attempt_kind();
     commit;
     ```

     Otherwise the older build's settlement writes can violate the check (a `tx_hash`
     cleared while signed bytes remain) or leave stale bytes behind. The columns and the
     shape check stay (all null, valid). Cleared rows are then handled by the legacy rules
     (`legacy_attempt`) when this build returns. **Before this build returns**, re-run the
     `create function public.settlements_attempt_kind`, `create trigger
     settlements_attempt_kind` and `revoke execute` statements of
     `20261217120000_settlement_attempts.sql`: the service checks for the trigger and
     refuses to start without it (`SchemaNotReadyError`).
2. **Create the Railway service** with the settings of section 1.
3. **Set the variables** of section 3:
   - Secrets sealed, keys pasted as in section 4.
   - `DATABASE_URL` without the local `sslrootcert` path.
   - The two Railway deployment variables.
4. **Deploy.** First check the build log for `Using detected Dockerfile!` and the
   deploy log's `tls_policy` line for `"node":"22.24.0"` and `"openssl":"3.5.10"`
   (section 1, step 2). Then watch for `serving` and `worker_starting`.
5. **Set up the custom domain** with its CNAME and TXT records (section 5), DNS only if on
   Cloudflare.
6. **Run the checks of section 6,** including the `X-Real-IP` spoofing check.
7. **Point the site at the API:** set `NEXT_PUBLIC_ENGINE_URL=https://api.niaraglobal.com`
   in the Vercel project.
8. **Fund the settlement operators.** Each settlement costs the operator gas. Top up the
   Solana operator with devnet SOL and the EVM operator with Base Sepolia ETH, from
   faucets.

## 8. The E4d window: Base Sepolia's deadline contract and the E4a3g build

E4a3g settles with an on-chain deadline on both chains (docs/settlement-idempotency.md §7).
On Base Sepolia that needs the NiaraSettlement of niara-contracts 477b109,
`0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE`, deployed by RedeploySettlement phase 1 in block
73630354, whose code is the one this build knows. The old one, `0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F`,
has no deadline. Every step below is yours to run; nothing here has been done from this
repository.

Why the order matters:
- **Phase 2 cannot be undone.** It revokes the operator's role and the distributor's
  roles on the old contract and renounces its admin: the old contract can never settle
  again (niara-contracts README, "Redeploying NiaraSettlement").
- **A build before E4a3g sends the old `settle` to the old address** (it reads it from
  `config/evm-testnets.json`). After phase 2 that reverts `AccessControlUnauthorizedAccount`,
  a precondition failure: the worker fails the match with fault `none` and both orders go
  stale. Step 0 keeps it from sending anything on Base Sepolia in the window.
- **This build reads the address from `public.chains.settlement_program` only**, at start.
  It refuses to start while the row is empty for a chain in `EVM_SETTLEMENT_CHAINS`, and
  `EvmSettlementAdapter.create` refuses (precondition, the service exits) while the
  operator lacks `SETTLEMENT_OPERATOR_ROLE` on the bound contract, which the new contract
  grants only in phase 2. A chain outside `EVM_SETTLEMENT_CHAINS` needs no row: this build
  starts with Base Sepolia frozen. So: phase 2, then this build with Base Sepolia frozen
  and out of `EVM_SETTLEMENT_CHAINS`, then the row, then `EVM_SETTLEMENT_CHAINS`.
- **Every order records the address it was admitted under** (E4a3h,
  `orders.settlement_program`, migration `20261219120000_order_settlement_program`). This
  build pairs only orders stamped with the row's current address. When the row names
  another address it cancels the resting orders of the old one by itself (cancel reason
  `settlement_changed`), and its worker refuses a match whose orders carry another stamp.
  Resting Base Sepolia orders signed for `0x14C6…0B6F` therefore need no manual
  cancellation: step 3 removes them.
- **The replay guard is per contract.** The new `settledMatches` starts empty, so no Base
  Sepolia match may be pending or settling across the switch.
- **Allowances name a spender.** Wallets approved the old address; they must approve
  `0xfDEF…c5c8dE` before their Base Sepolia orders are covered again. Admission and the
  sweep check the row's address (stale until then).

### Before the window: apply the migrations (the old build keeps running)

Apply `20261217120000_settlement_attempts.sql` (section 7, step 1) and then
`20261219120000_order_settlement_program.sql`, the old build still serving. It keeps
working on the migrated schema. Its inserts do not name the new column, so a trigger
stamps them with the chain's current row, which is the address its admission checked the
intent against.

`20261219120000` refuses while any order is live (open, partially filled or stale), and
then changes nothing: nothing records which address a live order was admitted under. Check
first; this must return no row:

```sql
select chain_id, status, count(*) from public.orders
 where status in ('open', 'partially_filled', 'stale') group by 1, 2;
```

If it is refused, wait for those orders to fill, be cancelled or expire, and apply it
again.

**Rollback:** none needed. The old build runs with the column. The new enum value
`settlement_changed` cannot be removed (Postgres) and nothing writes it before this build.

### Step 0: freeze and drain Base Sepolia (production still runs the old build)

1. Freeze the chain: `update public.chains set settlement_program = null where id = 'base-sepolia';`
   Within `MARKET_REFRESH_SECS` (60 s), new Base Sepolia orders and cancellations are
   refused (`chain_not_ready`), so no new match can form. Solana is unaffected. An order
   the old build admits from its cached catalog inside those 60 s is refused by the
   database (no row to stamp it with): that build treats the failed write as fatal and
   restarts once, then refuses Base Sepolia orders.
2. Wait until the old build has settled or failed every Base Sepolia match (it still
   settles through the old contract, before phase 2):

   ```sql
   select m.id, m.status, s.status as settlement from public.matches m
     left join public.settlements s on s.match_id = m.id
    where m.chain_id = 'base-sepolia' and m.status in ('pending', 'settling');
   ```

   Empty before going on.
3. On Railway, set `EVM_SETTLEMENT_CHAINS` empty and let the old build redeploy. It then
   holds no Base Sepolia adapter and sends nothing there for the rest of the window.

Resting Base Sepolia orders stay in the book, stamped `0x14C6…0B6F`. Nothing cancels them
by hand: step 3 does.

**Rollback:** set `EVM_SETTLEMENT_CHAINS=base-sepolia` again and
`update public.chains set settlement_program = '0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F' where id = 'base-sepolia';`
Possible only before step 1. The resting orders were never cancelled and trade again.

### Step 1: RedeploySettlement phase 2 on Base Sepolia (niara-contracts)

Run `executeRedeploy(84532)` after the timelock, then `verify(84532)`, as the
niara-contracts README describes ("Redeploying NiaraSettlement", "Steps"). Then check
read-only: `hasRole(SETTLEMENT_OPERATOR_ROLE, 0x59ff48062E4BfAb0F0DD94377b0C6f8203f078f3)`
is true on `0xfDEF…c5c8dE` and false on `0x14C6…0B6F`.

**Rollback: none on-chain**, by design. A phase 2 that stopped part-way is re-run: it
skips what is done. The engine side stays frozen (step 0) until steps 2 to 4 are done.
Solana keeps settling throughout.

### Step 2: deploy this build, Base Sepolia still frozen

1. The migrations are applied (before the window). The build refuses to start otherwise
   (`SchemaNotReadyError`).
2. Keep `EVM_SETTLEMENT_CHAINS` empty and the Base Sepolia row null.
3. `scripts/check-vendored.sh` matches every artifact (section 7, step 1).
4. `git push origin main:production`.

At start the service cancels nothing on Base Sepolia: a frozen chain (row null) admits,
pairs and cancels nothing. Solana serves and settles as before.

**Rollback:** push the previous production commit (`git push origin <commit>:production`;
it was `cc8baef` at the last fetch here, so check the Railway dashboard). With the row null
and `EVM_SETTLEMENT_CHAINS` empty, it sends nothing on Base Sepolia. Going back past E4a3e
also needs the SQL in section 7, step 1.

### Step 3: point the row at the new contract (you apply it)

```sql
update public.chains set settlement_program = '0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE' where id = 'base-sepolia';
```

Within `MARKET_REFRESH_SECS` (60 s), the market refresh cancels every open, partially filled
or stale Base Sepolia order stamped with another address (`settlement_changed`, no wallet
signature) and logs one line with the counts:

```
settlement_changed_orders_cancelled {"source":"refresh","chain":"base-sepolia","chainId":"eip155:84532",
  "settlementProgram":"0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE","cancelled":N,
  "admittedUnder":{"0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F":N},"orders":[...]}
```

No line means there was nothing to cancel. Then check that no live order of the old stamp
is left; this must return no row:

```sql
select settlement_program, status, count(*) from public.orders
 where chain_id = 'base-sepolia' and status in ('open', 'partially_filled', 'stale')
   and lower(settlement_program) <> lower('0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE')
 group by 1, 2;
```

From here Base Sepolia admits intents signed for the new address only. Matches stay
pending until step 4 (no adapter yet).

**Rollback:** `update public.chains set settlement_program = null where id = 'base-sepolia';`
(frozen again). The cancellations are final: those wallets sign new orders. Never back to
`0x14C6…`: that contract can no longer settle.

### Step 4: enable Base Sepolia settlement

On Railway, set `EVM_SETTLEMENT_CHAINS=base-sepolia`; the service restarts. At start it
reads the row, binds `0xfDEF…c5c8dE` into the Base Sepolia adapter, the allowance readers
and the settlement code guard, and checks the code before the worker starts. The pending
matches of step 3 then settle through the new contract.

**Rollback:** set `EVM_SETTLEMENT_CHAINS` empty again: Base Sepolia matches stay pending,
nothing is sent there. To stop new matches too, also freeze the row (step 3's rollback).

### Step 5: checks after the deployment

In the deploy log, in this order:
1. `tls_policy` with `"pq":true`, `"node":"22.24.0"`, `"openssl":"3.5.10"`.
2. One `tls_upstream` line each for `postgres`, `solana-rpc` and `evm-rpc:base-sepolia`.
3. `niara_wallet_program` with `"label":"w7j-2026-12-16"`.
4. `niara_exchange_program` with `"label":"2026-11-14-deadline-ignored"`. The program is
   not upgraded yet (step 6). This build sends the 48-byte `settle`, which that build
   accepts, ignoring the deadline. The engine's off-chain margins still hold.
5. `settlement_code` for `base-sepolia`: `"address":"0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE"`,
   `"label":"niara-contracts-477b109-redeploy-phase1"`,
   `"codeHash":"0x126ff65263fe3bc49dd8fdedd32aec712cc7dee110e59614724bf911bb48a241"`.
6. `worker_starting` for `solana-devnet` and `base-sepolia`, then `serving`.
7. No `settlement_paused`, `refused_to_start`, `startup_failed` or `solana_program_mismatch`,
   and no `settlement_changed_orders_cancelled` at this start (step 3 already cancelled the
   old stamp's orders).

Then `/health`:

```bash
curl -sS https://api.niaraglobal.com/health | jq '{status, commit, niaraExchangeProgram, settlementCode, settlementRpc}'
```

Expect `status` `ok`, the pushed commit, `niaraExchangeProgram.label`
`2026-11-14-deadline-ignored` with `enforcesDeadline: false` and `sendsPaused: false`,
`settlementCode["base-sepolia"]` `known` with `sendsPaused: false`, and `settlementRpc`
without pauses. `GET /v1/markets` shows Base Sepolia's `settlementProgram` as the new
address, with `settlementEnabled: true`. A first Base Sepolia trade (for example
`scripts/e2e-evm.ts`, which approves the address from `/v1/markets`) should show a
`settle` to `0xfDEF…c5c8dE` with selector `0x332ce398` on Basescan.

**If a check fails:** `settlement_code_unknown` means the row or the contract is not the one
above: fix the row (then restart) or stop and compare with the chain. An unknown
niara_exchange program pauses Solana only. Either way the paused chain sends nothing, so
there is time to look. Roll back (steps 4 and 2) only if the service does not serve.

### Step 6, later: the niara_exchange upgrade on devnet (niara-exchange-solana)

When the E4p program (`845946a`) is deployed (an `extend` of the program account, then the
upgrade), the next check (within `NIARA_EXCHANGE_PROGRAM_CHECK_SECS`, 300 s) must log
`niara_exchange_program` with `"label":"e4p-845946a-deadline-enforced"`, and `/health` must
show it with `enforcesDeadline: true`. After the extend alone, the old build is still
recognized: the area is longer and its tail is zeros. If a check falls on an intermediate
state that is neither build, Solana sends pause (`settlement_paused`, `unknown_program`)
and resume at the next check that finds a known build. No engine deployment is needed.

**Rollback:** redeploying the old program binary (`a2423edf…`) is again a known build. The
guard shows it and sends go on, with the deadline ignored on-chain. Any other binary pauses
Solana sends until it is vendored in `src/solana/niara-exchange-programs.json` after review.
