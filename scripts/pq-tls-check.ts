/**
 * Post-quantum TLS check of the engine's upstreams (docs/crypto-policy.md), without
 * starting the service: applies the same TLS policy as src/service/main.ts, then makes
 * ONE TLS handshake to each configured host and prints its `tls_upstream` record.
 *
 *   node scripts/pq-tls-check.ts                 # the public RPCs and no database
 *   node --env-file=.env scripts/pq-tls-check.ts # the configured ones
 *
 * Read only: no HTTP request, no JSON-RPC call, no Postgres login (an SSLRequest, then
 * the handshake). Prints hosts only: never a path, query, user, password or key.
 */
import { readFileSync } from "node:fs";
import { SUPABASE_CA_PATH } from "../src/config.ts";
import { rpcUrlFor } from "../src/evm/client.ts";
import { EVM_CHAIN_IDS } from "../src/evm/settings.ts";
import { DEFAULT_DEVNET_RPC } from "../src/solana/rpc.ts";
import { applyTlsPolicy, probeTls, probeUpstream, upstreamTls, type UpstreamTls } from "../src/net/tls-policy.ts";

const policy = applyTlsPolicy();
console.log(JSON.stringify({ event: "tls_policy", ...policy }));
if (!policy.pq) process.exit(1);

const jobs: Promise<UpstreamTls>[] = [
  probeUpstream("solana-rpc", process.env["SOLANA_RPC_URL"] || DEFAULT_DEVNET_RPC),
  ...EVM_CHAIN_IDS.map((id) => probeUpstream(`evm-rpc:${id}`, rpcUrlFor(id))),
];
const db = process.env["DATABASE_URL"];
if (db) {
  const u = new URL(db);
  // Verified like the service verifies it: against the sslrootcert (default: the committed Supabase CA).
  const ca = readFileSync(u.searchParams.get("sslrootcert") || SUPABASE_CA_PATH, "utf8");
  jobs.push(
    probeTls({ host: u.hostname, port: u.port === "" ? 5432 : Number(u.port), postgres: true, ca }).then((r) =>
      upstreamTls("postgres", db, "probe", r),
    ),
  );
}
for (const r of await Promise.all(jobs)) console.log(JSON.stringify({ event: "tls_upstream", ...r }));
