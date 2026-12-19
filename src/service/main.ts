import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { ConfigError, describeConfig, loadConfig, redactSecrets } from "../config.ts";
import { connectPg } from "../db/pg.ts";
import { applyTlsPolicy, hostOf, probeUpstream, upstreamTls, PQ_GROUP, type UpstreamTls } from "../net/tls-policy.ts";
import { asServiceRole, loadChains, missingMigrations } from "../db/repository.ts";
import { randomMatchId } from "../engine/random-id.ts";
import { solanaCoverageChecker, splDelegationReader, type DelegationReader } from "../solana/coverage.ts";
import { niaraAllowanceReader, type AllowanceReader } from "../solana/allowance.ts";
import { niaraWalletDirectory } from "../solana/niara-wallet.ts";
import { NiaraWalletProgramGuard, checkNiaraWalletProgram } from "../solana/niara-wallet-program.ts";
import { NiaraExchangeProgramGuard, checkNiaraExchangeProgram } from "../solana/niara-exchange-program.ts";
import { webauthnOrigins } from "../intents/webauthn.ts";
import { PROGRAM_ID } from "../solana/idl.ts";
import { connectDevnet } from "../solana/rpc.ts";
import { SolanaSettlementAdapter } from "../adapters/solana-adapter.ts";
import { EvmSettlementAdapter } from "../adapters/evm-adapter.ts";
import type { SettlementAdapter } from "../adapters/settlement-adapter.ts";
import { RpcIdGuard } from "../adapters/rpc-id-guard.ts";
import { CHAINS, type ChainId } from "../chains.ts";
import { connectEvm, httpTransport, latestBlockNumber, rpcUrlFor, type EvmClient } from "../evm/client.ts";
import { evmCoverageChecker, evmDelegationReader } from "../evm/coverage.ts";
import { loadKeystoreSource } from "../evm/keystore.ts";
import { bindSettlement, deployedChain, loadEvmSettings, type SettlementEvmChain } from "../evm/settings.ts";
import { SettlementCodeGuard } from "../evm/settlement-code.ts";
import type { CoverageChecker } from "../solana/coverage.ts";
import { loadKeypairSource } from "../solana/keypair.ts";
import { SettlementWorker } from "../worker/worker.ts";
import { Sweeper } from "../worker/sweep.ts";
import type { Context, Hono } from "hono";
import { createApp, createStandbyApp } from "./http.ts";
import { createShutdown } from "./shutdown.ts";
import { startWhenLockFree } from "./startup.ts";
import { clientKey } from "./rate-limit.ts";
import { NotSingleInstanceError, OrderService, SchemaNotReadyError, ServiceRoleError } from "./order-service.ts";
import { SettlementLedger, type SnapshotLimits } from "./coverage-snapshot.ts";

/**
 * Order service entry point: `npm start` (node --env-file=.env src/service/main.ts)
 * locally; on Railway `node src/service/main.ts` (Dockerfile), with variables from the
 * service settings.
 * TESTNET ONLY. Run exactly ONE instance: the Postgres advisory lock lets only one
 * serve. A starting instance that finds the lock taken waits in standby for up to
 * INSTANCE_LOCK_WAIT_SECS (a redeploy: the previous deployment holds it until the
 * platform stops it; 0 locally = exit at once), then exits. If the database connection
 * drops, the lock is gone with it, so the process exits and must be restarted (by the
 * supervisor); it rebuilds its books from the database on start.
 */

/**
 * Lines that name an RPC by its host (`rpcHost`): the host stays, as in the TLS lines;
 * every path, query, userinfo and key of a configured URL is still removed.
 */
const HOST_EVENTS: ReadonlySet<string> = new Set(["landing_slot_unknown", "landing_slot_unresolved"]);

/** Every log line goes through redactSecrets: driver errors can quote the database URL. */
function log(event: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...data });
  console.log(redactSecrets(line, process.env, { keepHosts: HOST_EVENTS.has(event) }));
}

/**
 * One line per upstream with the TLS group it negotiated. The host is kept (it names
 * the provider); every other part of a configured URL is still removed.
 */
function logTls(record: UpstreamTls): void {
  console.log(redactSecrets(JSON.stringify({ at: new Date().toISOString(), event: "tls_upstream", ...record }), process.env, { keepHosts: true }));
}

async function main(): Promise<void> {
  // Before the first connection: every TLS client of the process offers the hybrid
  // post-quantum group first (docs/crypto-policy.md).
  const tlsPolicy = applyTlsPolicy();
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      log("config_error", { error: e.message });
      process.exit(2);
    }
    throw e;
  }
  const settledOn = ["solana-devnet", ...config.evmSettlementChains].join(", ");
  log("starting", { notice: `TESTNET ONLY: no real assets, no real money; settlement on ${settledOn}`, ...describeConfig(config) });
  log("tls_policy", { ...tlsPolicy });
  if (!tlsPolicy.pq) {
    log("refused_to_start", { error: `this Node.js (OpenSSL ${tlsPolicy.openssl}) cannot offer ${PQ_GROUP}; the post-quantum TLS policy needs OpenSSL 3.5 or later` });
    process.exit(2);
  }

  let stopping = false;
  const die = (event: string, err: unknown): never => {
    log(event, { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  };
  const db = await connectPg(config.databaseUrl, (err) => {
    if (!stopping) die("database_connection_lost", err);
  });
  logTls(upstreamTls("postgres", config.databaseUrl, "connection", db.tls));
  // Before listening: a deployment that lands before its migrations exits without ever
  // answering /health, so the platform keeps the previous deployment serving.
  const missing = await missingMigrations(db);
  if (missing.length > 0) die("refused_to_start", new SchemaNotReadyError(missing));

  // Solana devnet (genesis-checked): on-chain delegate checks (spec §3.5).
  const solana = await connectDevnet(config.solanaRpcUrl);
  // EVM testnets (chain id checked; the config file must mark each one reviewed). The
  // NiaraSettlement address has one source, public.chains.settlement_program (E4a3g): read
  // here once, bound into the adapter, the coverage spender and the code guard; the guard
  // pauses a chain's sends if the row later names another address.
  const evmSettings = loadEvmSettings();
  const startupRows = new Map((await asServiceRole(db, loadChains)).map((c) => [c.id, c]));
  const evm: { chain: SettlementEvmChain; client: EvmClient }[] = [];
  for (const id of config.evmSettlementChains) {
    let chain: SettlementEvmChain | undefined;
    try {
      chain = bindSettlement(deployedChain(evmSettings, id, { requireReviewed: true }), startupRows.get(id)?.settlementProgram ?? null);
    } catch (e) {
      die("refused_to_start", e);
    }
    if (!chain) return;
    evm.push({ chain, client: await connectEvm(id, httpTransport(rpcUrlFor(id))) });
  }
  // The RPC clients keep their sockets inside their HTTP agents: one extra handshake per
  // host, with the same settings, tells what they negotiate. In the background: a slow
  // host delays only its own line.
  void Promise.all([
    probeUpstream("solana-rpc", config.solanaRpcUrl),
    ...config.evmSettlementChains.map((id) => probeUpstream(`evm-rpc:${id}`, rpcUrlFor(id))),
  ]).then((records) => records.forEach(logTls));

  // The deployed niara_wallet program against the builds this engine knows (E4a3b): once
  // now, before listening, then every NIARA_WALLET_PROGRAM_CHECK_SECS. Report only: an
  // unknown or unreadable program is logged and shown on /health, and the service serves
  // on (the account decoders refuse layouts they do not know).
  const programGuard = new NiaraWalletProgramGuard({ check: () => checkNiaraWalletProgram(solana), log });
  await programGuard.run();
  programGuard.start(config.niaraWalletProgramCheckSecs * 1000);
  // The deployed niara_exchange program against its known builds (E4a3g): once now, then
  // every NIARA_EXCHANGE_PROGRAM_CHECK_SECS. While it is unknown or unreadable, nothing is
  // signed or broadcast on Solana (settlement_paused, unknown_program); /health always
  // shows which build is live (the 2026-11-14 one ignores the settle deadline, E4p's enforces it).
  const exchangeGuard = new NiaraExchangeProgramGuard({ check: () => checkNiaraExchangeProgram(solana), log });
  await exchangeGuard.run();
  exchangeGuard.start(config.niaraExchangeProgramCheckSecs * 1000);
  // The code at each EVM settlement address against the vendored deployments (E4a3g):
  // once now, then every SETTLEMENT_CODE_CHECK_SECS. While unknown (or the row names
  // another address than the bound one), that chain's sends pause; admission is unchanged.
  // The row is the startup read until the service's catalog exists, then the catalog's.
  let rowAddress = (chain: ChainId): string | null => startupRows.get(chain)?.settlementProgram ?? null;
  const codeGuard = new SettlementCodeGuard({ log });
  for (const e of evm) {
    codeGuard.watch(e.chain.chain, {
      bound: e.chain.settlement,
      current: () => rowAddress(e.chain.chain),
      getCode: (address) => e.client.getCode({ address }),
    });
  }
  await codeGuard.run();
  codeGuard.start(config.settlementCodeCheckSecs * 1000);
  // Per chain, why nothing may be sent there now (null: sends allowed), besides an untrusted RPC.
  const sendGates: Partial<Record<ChainId, () => string | null>> = { "solana-devnet": () => exchangeGuard.pausedReason() };
  for (const e of evm) sendGates[e.chain.chain] = () => codeGuard.pausedReason(e.chain.chain);

  // Niara Wallet devices, for passkey-signed orders (docs/webauthn-intent-spec.md).
  const niaraWallets = niaraWalletDirectory(solana, { ttlMs: config.niaraWalletCacheSecs * 1000, nowMs: Date.now });
  const origins = webauthnOrigins({ allowLocalhost: config.webauthnAllowLocalhost });
  if (config.webauthnAllowLocalhost) log("webauthn_localhost_allowed", { notice: "passkey assertions from http://localhost:3000 are accepted (development only)" });

  const coverage: Partial<Record<ChainId, CoverageChecker>> = {};
  // Aggregate coverage at admission (spec §3.5): Niara wallets' trading allowances (W5,
  // W7) for passkey orders, the SPL delegation to the vault (ed25519) or the ERC-20
  // allowance to NiaraSettlement (EIP-712) for the others.
  const delegations: Partial<Record<ChainId, DelegationReader>> = {};
  let niaraAllowances: AllowanceReader | undefined;
  if (config.delegateCheck) {
    coverage["solana-devnet"] = solanaCoverageChecker(solana, PROGRAM_ID);
    delegations["solana-devnet"] = splDelegationReader(solana, PROGRAM_ID);
    niaraAllowances = niaraAllowanceReader(solana, { exchangeProgramId: PROGRAM_ID });
    for (const e of evm) {
      // The spender: the row's NiaraSettlement address, as bound above.
      coverage[e.chain.chain] = evmCoverageChecker(e.client, e.chain.settlement);
      delegations[e.chain.chain] = evmDelegationReader(e.client, e.chain.settlement);
    }
  } else {
    log("delegate_check_disabled", { notice: "orders are matched without on-chain delegate checks" });
  }

  // E4a3: chain reads out of the global lock. The worker records each settlement here
  // (with its landing slot) before writing it; admission checks its snapshots against it.
  const snapshotLimits: SnapshotLimits = {
    maxLagSlots: (chain) => (CHAINS[chain].kind === "solana" ? config.snapshotMaxLagSlots : config.snapshotMaxLagBlocks),
    maxAgeMs: config.snapshotMaxAgeSecs * 1000,
    maxReads: 3,
  };
  const ledger = new SettlementLedger({ retainMs: 10 * snapshotLimits.maxAgeMs, nowMs: Date.now });
  ledger.started("solana-devnet", BigInt(await solana.getSlot()));
  for (const e of evm) ledger.started(e.chain.chain, await latestBlockNumber(e.client));
  const landingSlot: Partial<Record<ChainId, (txHash: string) => Promise<bigint | null>>> = {
    "solana-devnet": async (signature) => {
      const st = await solana.getSignatureStatus(signature);
      return st?.slot === undefined ? null : BigInt(st.slot);
    },
  };
  for (const e of evm) {
    landingSlot[e.chain.chain] = async (hash) => (await e.client.getTransactionReceipt({ hash: hash as `0x${string}` })).blockNumber;
  }

  // Operator keys: loaded (and checked) before the service answers anything, so a bad
  // key fails the deployment instead of a running service. Never logged.
  const solanaOperator =
    config.workerEnabled && config.solanaOperatorKeypair ? loadKeypairSource(config.solanaOperatorKeypair, "settlement operator") : null;
  const evmOperator =
    solanaOperator && evm.length > 0
      ? loadKeystoreSource(config.evmOperatorKeystore!, config.evmOperatorKeystorePassword!, "EVM settlement operator")
      : null;

  // Per chain, the RPC's host only (never its URL: it may carry an API key), for log lines.
  const rpcHosts: Partial<Record<ChainId, string | null>> = Object.fromEntries([
    ["solana-devnet", hostOf(config.solanaRpcUrl)],
    ...evm.map((e) => [e.chain.chain, hostOf(rpcUrlFor(e.chain.chain))]),
  ]);
  // The settlement RPCs' transaction ids (E4a3e): wrong ones counted; 3 on a chain pause its sends until a restart.
  const rpcIds = new RpcIdGuard({ log, rpcHosts });
  const edge = {
    corsOrigins: config.corsOrigins,
    rateLimit: {
      readsPerMinute: config.rateLimitReadsPerMin,
      writesPerMinute: config.rateLimitWritesPerMin,
      // Railway: only its edge's X-Real-IP (no header: one shared bucket); locally: the TCP peer. Never X-Forwarded-For.
      key: (c: Context) => clientKey(config.trustProxy, c.req.header("x-real-ip"), getConnInfo(c).remote.address),
    },
    log,
    programHealth: () => programGuard.health(),
    settlementRpc: () => rpcIds.health(),
    exchangeProgram: () => exchangeGuard.health(),
    settlementCode: () => codeGuard.health(),
  };
  // Listen at once, in standby (health "standby", API 503) until the service has the
  // single-instance lock and has rebuilt its books; then the real API takes over.
  let current: Hono = createStandbyApp(edge);
  const server = serve({ fetch: (req, env) => current.fetch(req, env), hostname: config.host, port: config.port }, (info) =>
    log("listening", { host: info.address, port: info.port, mode: "standby until the instance lock is held" }),
  );
  let timers: NodeJS.Timeout[] = [];
  let live: OrderService | undefined;
  let worker: SettlementWorker | undefined;
  let sweeper: Sweeper | undefined;
  // E4a3d: stop accepting HTTP, drain the service, the worker and the sweep under one
  // bound (SHUTDOWN_DRAIN_SECS), then close the database (releasing the advisory lock)
  // and exit: 0 if everything drained, 1 if not (src/service/shutdown.ts).
  const { shutdown } = createShutdown({
    server,
    components: () => [live, worker, sweeper].filter((c) => c !== undefined),
    stopTimers: () => {
      for (const t of timers) clearInterval(t);
      programGuard.stop();
      exchangeGuard.stop();
      codeGuard.stop();
    },
    db,
    boundMs: config.shutdownDrainSecs * 1000,
    nowMs: Date.now,
    log,
    exit: (code) => process.exit(code),
  });
  const onSignal = (signal: string) => {
    // The database closing under the drain is expected: not a lost connection.
    stopping = true;
    void shutdown(signal);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  // The chains the worker holds an adapter for, set once the worker is built (GET /v1/markets).
  let settlementChains: ChainId[] = [];
  let started: OrderService | null;
  try {
    started = await startWhenLockFree({
      attempt: () =>
        OrderService.start({
          settlementChains: () => settlementChains,
          db,
          clock: () => Math.floor(Date.now() / 1000),
          newOrderId: randomUUID,
          newMatchId: randomMatchId,
          settlementMarginSecs: config.settlementMarginSecs,
          maxOpenOrdersPerWallet: config.maxOpenOrdersPerWallet,
          coverage,
          delegations,
          ...(niaraAllowances && { niaraAllowances }),
          niaraWallets,
          settlementLedger: ledger,
          landingSlot,
          snapshotLimits,
          webauthnOrigins: origins,
          onFatal: (err) => {
            // Engine and database may differ: exit; the restart rebuilds from the database.
            setImmediate(() => die("fatal_persist_failure", err));
          },
          log,
        }),
      lockBusy: (e) => e instanceof NotSingleInstanceError,
      waitMs: config.instanceLockWaitSecs * 1000,
      retryMs: 2_000,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      onWaiting: (waitedMs) =>
        log("waiting_for_instance_lock", {
          notice: "another instance holds the single-instance lock (the previous deployment, until it stops); standing by",
          waitedSecs: Math.round(waitedMs / 1000),
          maxWaitSecs: config.instanceLockWaitSecs,
        }),
      stopped: () => stopping,
    });
  } catch (e) {
    if (e instanceof NotSingleInstanceError || e instanceof ServiceRoleError || e instanceof SchemaNotReadyError) {
      die("refused_to_start", e);
    }
    throw e;
  }
  if (!started) return; // stopping while in standby
  const service = started;
  live = service;
  rowAddress = (chain) => service.chainConfig(chain)?.settlementProgram ?? null;

  const program = service.chainConfig("solana-devnet")?.settlementProgram;
  if (program !== PROGRAM_ID.toBase58()) {
    log("solana_program_mismatch", {
      notice: "chains.settlement_program for solana-devnet is not the IDL's program; run the listing sync",
      configured: program ?? null,
      idl: PROGRAM_ID.toBase58(),
    });
  }

  current = createApp(service, { ...edge, maxBodyBytes: config.maxBodyBytes });
  log("serving", { host: config.host, port: config.port });

  // Settlement worker: in this process, so the advisory lock makes it the only one.
  if (solanaOperator) {
    const adapters: Partial<Record<ChainId, SettlementAdapter>> = {
      "solana-devnet": await SolanaSettlementAdapter.create({
        rpc: solana,
        operator: solanaOperator,
        log,
        rpcIds,
        clockMarginSecs: config.clockMarginSecs["solana-devnet"],
        sendGate: () => exchangeGuard.pausedReason(),
      }),
    };
    log("worker_starting", { chain: "solana-devnet", operator: solanaOperator.publicKey.toBase58() });
    if (evmOperator) {
      // The EVM operator: decrypted once, in memory only; its key and password are never logged.
      for (const e of evm) {
        adapters[e.chain.chain] = await EvmSettlementAdapter.create({
          client: e.client,
          settings: e.chain,
          operator: evmOperator,
          replaceAfterBlocks: config.evmReplaceAfterBlocks,
          log,
          rpcIds,
          clockMarginSecs: config.clockMarginSecs[e.chain.chain],
          sendGate: () => codeGuard.pausedReason(e.chain.chain),
        });
        log("worker_starting", { chain: e.chain.chain, operator: evmOperator.address });
      }
    }
    if (stopping) return;
    settlementChains = Object.keys(adapters) as ChainId[];
    worker = new SettlementWorker({
      db,
      adapters,
      coverage,
      ...(niaraAllowances && { niaraAllowances }),
      niaraWallets,
      // E4a3h: a match settles only if both orders were admitted under the row's current address.
      settlementProgram: (chain) => service.chainConfig(chain)?.settlementProgram ?? null,
      failMatch: (failed) => service.failMatch(failed),
      onSettled: (match, txHash) => service.recordSettled(match, txHash),
      rpcHosts,
      sendsPaused: (chain) => rpcIds.paused(chain) || (sendGates[chain]?.() ?? null) !== null,
      clock: () => Math.floor(Date.now() / 1000),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      maxAttempts: config.workerMaxAttempts,
      backoffBaseMs: 2_000,
      backoffMaxMs: 60_000,
      deadlineMarginSecs: config.settleDeadlineMarginSecs,
      log,
    });
    worker.start(config.workerPollSecs * 1000);
  } else {
    log("worker_disabled", { notice: "matches stay pending: WORKER_ENABLED is off" });
  }

  if (stopping) return;
  timers = [
    setInterval(() => void service.sweepExpired(), config.expirySweepSecs * 1000),
    setInterval(() => void service.refreshMarkets(), config.marketRefreshSecs * 1000),
  ];
  // The sweep (removed passkeys; coverage drift with DELEGATE_CHECK): in this process,
  // which owns the engine state, whether or not the settlement worker runs. First run one
  // interval after the start.
  sweeper = new Sweeper({
    service,
    niaraWallets,
    ...(niaraAllowances && { niaraAllowances }),
    ...(config.delegateCheck && { delegations }),
    maxRpcCalls: config.sweepMaxRpcCalls,
    clock: () => Math.floor(Date.now() / 1000),
    nowMs: Date.now,
    log,
  });
  sweeper.start(config.sweepSecs * 1000);
}

main().catch((e: unknown) => {
  log("startup_failed", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
