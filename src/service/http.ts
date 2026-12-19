import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { RpcIdHealth } from "../adapters/rpc-id-guard.ts";
import { isSolanaAddress } from "../intents/validate.ts";
import { WALLET_ORIGIN } from "../intents/webauthn.ts";
import type { ProgramHealth } from "../solana/niara-wallet-program.ts";
import type { ExchangeProgramHealth } from "../solana/niara-exchange-program.ts";
import type { SettlementCodeHealth } from "../evm/settlement-code.ts";
import { ClosedError } from "./in-flight.ts";
import type { OrderService, Reply } from "./order-service.ts";
import { NO_CLIENT_IP, RateLimiter } from "./rate-limit.ts";
import { deployedCommit } from "./version.ts";

/**
 * HTTP API of the order service. TESTNET ONLY. Amounts are decimal strings in JSON.
 *
 *   POST /v1/orders          { intent, signature }   submit a signed order intent
 *   POST /v1/orders/cancel   { cancel, signature }   cancel an order (signed, by nonce)
 *   GET  /v1/orders?chain=&wallet=[&limit=&before=]  a wallet's orders, newest first (unsigned: testnet only)
 *   GET  /v1/orders/:id                              one order's current state, with its matches
 *   GET  /v1/markets                                 chains (settlement enabled?) and their approved equity markets
 *   GET  /v1/books/:chain/:asset                     public book (price levels only)
 *   GET  /v1/matches?chain=&wallet=[&limit=&before=] a wallet's matches with settlement status and tx hash (unsigned: testnet only)
 *   GET  /v1/matches/:id                             a match's settlement status and tx hash
 *   GET  /v1/trades/:chain/:asset[?limit=&before=&since=]  settled trades of a market (no wallets)
 *   POST /v1/wallets/:wallet/passkeys/recheck        (no body, no auth) cancel the wallet's live orders signed by a
 *                                                    passkey no longer on it, read on-chain now; {cancelled: [ids]}
 *   GET  /health                                     {status: "ok", commit}; "standby" while waiting for the instance lock
 *                                                    (commit: the deployed git commit's short SHA, or "unknown";
 *                                                    niaraWalletProgram: present only while the deployed niara_wallet
 *                                                    program is not a known build; settlementRpc: while the worker
 *                                                    runs, per chain the RPC's wrong transaction ids and whether
 *                                                    sends are paused (E4a3e); niaraExchangeProgram: once
 *                                                    checked, the live niara_exchange build (label, whether it
 *                                                    enforces the settle deadline) and whether Solana sends are
 *                                                    paused (E4a3g); settlementCode: per EVM settlement
 *                                                    chain once checked, the NiaraSettlement deployment at
 *                                                    chains.settlement_program (known or not) and whether
 *                                                    its sends are paused (E4a3g); status unchanged)
 *
 * Bodies above `maxBodyBytes` are refused with 413 before they are parsed.
 *
 * Rate limits (`rateLimit`): per client IP (see rate-limit.ts), at most N requests in
 * any 60 s, on every path (unknown paths included) and before any body is read or
 * validated, so 4xx answers count too; preflights included; POST has its own, stricter
 * window. Over the limit: 429
 * `rate_limited` with Retry-After (and the CORS header for a listed origin, so the
 * site can read it).
 *
 * The passkey re-check route has its own limits besides: at most 6 per minute per wallet
 * and 30 per minute per client IP (the same key: Railway's X-Real-IP, never
 * X-Forwarded-For), 429 `rate_limited` with Retry-After.
 *
 * CORS: only the exact origins of `corsOrigins` (CORS_ORIGINS) get
 * `Access-Control-Allow-Origin`, never `*`; methods GET, POST, OPTIONS; request header
 * content-type; no credentials. Preflights (OPTIONS) are answered 204 for every path.
 * The Niara Wallet app's origin (https://wallet.niaraglobal.com) is allowed on the
 * passkey re-check route only (`RECHECK_PATH`), not added to the list.
 */
export interface EdgeOptions {
  corsOrigins?: readonly string[];
  rateLimit?: {
    readsPerMinute: number;
    writesPerMinute: number;
    /** The client's rate-limit key (its IP; see `clientKey`). */
    key: (c: Context) => string;
    /** Milliseconds; injected for tests. */
    now?: () => number;
  };
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** The deployed commit /health reports; default: `deployedCommit()` (RAILWAY_GIT_COMMIT_SHA). */
  commit?: string;
  /**
   * The niara_wallet program guard's /health field (src/solana/niara-wallet-program.ts):
   * shown as `niaraWalletProgram` while the deployed program is not a known build, never
   * changing `status`. Absent (or null): no field.
   */
  programHealth?: () => ProgramHealth | null;
  /**
   * The settlement RPCs' id check (src/adapters/rpc-id-guard.ts): shown as
   * `settlementRpc` (per chain `{ idMismatches, paused }`) once a chain is watched, never
   * changing `status`. Absent or empty: no field.
   */
  settlementRpc?: () => Partial<Record<string, RpcIdHealth>>;
  /**
   * The niara_exchange program guard (src/solana/niara-exchange-program.ts): shown as
   * `niaraExchangeProgram` once checked (which build is live, known or not), never
   * changing `status`. Absent (or null): no field.
   */
  exchangeProgram?: () => ExchangeProgramHealth | null;
  /**
   * The EVM settlement code guard (src/evm/settlement-code.ts): shown as `settlementCode`,
   * per chain once checked, never changing `status`. Absent or empty: no field.
   */
  settlementCode?: () => Partial<Record<string, SettlementCodeHealth>>;
  /**
   * Limits of `POST /v1/wallets/:wallet/passkeys/recheck` (defaults: 6 per minute per
   * wallet, 30 per minute per client IP). The IP key and clock default to `rateLimit`'s.
   */
  recheck?: { perWalletPerMinute?: number; perIpPerMinute?: number; key?: (c: Context) => string; now?: () => number };
}

/** The passkey re-check route, the only one the Niara Wallet app's origin may call. */
export const RECHECK_PATH = /^\/v1\/wallets\/[^/]+\/passkeys\/recheck$/;

/** Whether `origin` may read the response to a request for `path` (CORS). */
function allowedOrigin(origins: readonly string[], origin: string, path: string): boolean {
  return origins.includes(origin) || (origin === WALLET_ORIGIN && RECHECK_PATH.test(path));
}

function rateLimited(c: Context, retryAfterSecs: number, what: string) {
  c.header("Retry-After", String(retryAfterSecs));
  return c.json({ error: "rate_limited", detail: `too many ${what}; retry in ${retryAfterSecs} s`, retryAfterSecs }, 429);
}

const TESTNET_NOTICE = "TESTNET ONLY: no real assets, no real money. Solana devnet matches are settled on devnet by the settlement worker.";

export function createApp(service: OrderService, options: EdgeOptions & { maxBodyBytes: number }): Hono {
  const app = new Hono();
  const send = (c: Context, r: Reply) => c.json(r.body, r.status as ContentfulStatusCode);
  installEdge(app, options);

  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: options.maxBodyBytes,
      onError: (c) => c.json({ error: "body_too_large", detail: `at most ${options.maxBodyBytes} bytes` }, 413),
    }),
  );

  const readJson = async (req: { json: () => Promise<unknown> }): Promise<{ ok: true; body: unknown } | { ok: false }> => {
    try {
      return { ok: true, body: await req.json() };
    } catch {
      return { ok: false };
    }
  };

  app.post("/v1/orders", async (c) => {
    const parsed = await readJson(c.req);
    if (!parsed.ok) return c.json({ error: "malformed_json" }, 400);
    return send(c, await service.submitOrder(parsed.body));
  });

  app.post("/v1/orders/cancel", async (c) => {
    const parsed = await readJson(c.req);
    if (!parsed.ok) return c.json({ error: "malformed_json" }, 400);
    return send(c, await service.cancelOrder(parsed.body));
  });

  app.get("/v1/orders", async (c) => send(c, await service.walletOrders(c.req.query())));

  app.get("/v1/orders/:id", async (c) => send(c, await service.orderStatus(c.req.param("id"))));

  app.get("/v1/markets", (c) => send(c, service.markets()));

  app.get("/v1/books/:chain/:asset", async (c) => send(c, await service.book(c.req.param("chain"), c.req.param("asset"))));

  app.get("/v1/trades/:chain/:asset", async (c) =>
    send(c, await service.trades(c.req.param("chain"), c.req.param("asset"), c.req.query())),
  );

  app.get("/v1/matches", async (c) => send(c, await service.walletMatches(c.req.query())));

  app.get("/v1/matches/:id", async (c) => send(c, await service.settlementStatus(c.req.param("id"))));

  // W6 on request, from the Niara Wallet app after a passkey is removed. No body, no auth.
  const recheckNow = options.recheck?.now ?? options.rateLimit?.now ?? Date.now;
  const recheckKey = options.recheck?.key ?? options.rateLimit?.key ?? (() => NO_CLIENT_IP);
  const recheckByIp = new RateLimiter({ perMinute: options.recheck?.perIpPerMinute ?? 30, now: recheckNow });
  const recheckByWallet = new RateLimiter({ perMinute: options.recheck?.perWalletPerMinute ?? 6, now: recheckNow });
  app.post("/v1/wallets/:wallet/passkeys/recheck", async (c) => {
    const byIp = recheckByIp.take(recheckKey(c));
    if (!byIp.ok) return rateLimited(c, byIp.retryAfterSecs, "passkey re-checks from this address");
    const wallet = c.req.param("wallet");
    if (!isSolanaAddress(wallet)) return c.json({ error: "invalid_wallet", detail: "wallet must be a base58 Solana address" }, 400);
    const byWallet = recheckByWallet.take(wallet);
    if (!byWallet.ok) return rateLimited(c, byWallet.retryAfterSecs, "passkey re-checks of this wallet");
    return send(c, await service.recheckPasskeys(wallet));
  });

  app.get("/health", (c) =>
    c.json({
      status: "ok",
      testnet: true,
      commit: options.commit ?? deployedCommit(),
      notice: TESTNET_NOTICE,
      ...programField(options),
      ...settlementRpcField(options),
      ...exchangeProgramField(options),
      ...settlementCodeField(options),
    }),
  );

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  // Never leak internals in an error response.
  app.onError((err, c) => {
    // The service is shutting down (E4a3d): a request that reached it after the signal.
    if (err instanceof ClosedError) return c.json({ error: "stopping", detail: "the service is shutting down; try again shortly" }, 503);
    options.log?.("http_error", { error: err.message });
    return c.json({ error: "internal_error" }, 500);
  });
  return app;
}

/**
 * The front every response goes through, serving or standby: the per-IP rate limit
 * first (no request, preflights included, does any work over the limit), then CORS
 * (so preflights and error responses carry its headers).
 */
function installEdge(app: Hono, options: EdgeOptions): void {
  const origins = [...(options.corsOrigins ?? [])];
  if (origins.includes("*")) throw new Error("CORS origins must be listed one by one, never *");
  if (options.rateLimit) {
    const rl = options.rateLimit;
    const now = rl.now ?? Date.now;
    const reads = new RateLimiter({ perMinute: rl.readsPerMinute, now });
    const writes = new RateLimiter({ perMinute: rl.writesPerMinute, now });
    app.use("*", async (c, next) => {
      const method = c.req.method;
      const write = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
      const verdict = (write ? writes : reads).take(rl.key(c));
      if (verdict.ok) return next();
      const origin = c.req.header("origin");
      if (origin && allowedOrigin(origins, origin, c.req.path)) {
        c.header("Access-Control-Allow-Origin", origin);
        c.header("Vary", "Origin");
      }
      c.header("Retry-After", String(verdict.retryAfterSecs));
      return c.json(
        {
          error: "rate_limited",
          detail: `too many ${write ? "order submissions or cancellations" : "requests"} from this address; retry in ${verdict.retryAfterSecs} s`,
          retryAfterSecs: verdict.retryAfterSecs,
        },
        429,
      );
    });
  }
  app.use(
    "*",
    cors({
      origin: (origin, c) => (allowedOrigin(origins, origin, c.req.path) ? origin : null),
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["content-type"],
      credentials: false,
      maxAge: 600,
    }),
  );
}

/**
 * While the process waits for the single-instance lock (a redeploy: the previous
 * deployment still holds it; see startup.ts): /health answers 200 "standby", so the
 * platform can switch traffic and stop the previous deployment, and every other path
 * answers 503 `starting` with Retry-After. Nothing is read or written.
 */
/** `{ niaraWalletProgram }` while the guard reports the program unknown or unreadable, else nothing. */
function programField(options: EdgeOptions): { niaraWalletProgram?: ProgramHealth } {
  const field = options.programHealth?.() ?? null;
  return field === null ? {} : { niaraWalletProgram: field };
}

/** `{ niaraExchangeProgram }` once the guard has checked, else nothing. */
function exchangeProgramField(options: EdgeOptions): { niaraExchangeProgram?: ExchangeProgramHealth } {
  const field = options.exchangeProgram?.() ?? null;
  return field === null ? {} : { niaraExchangeProgram: field };
}

/** `{ settlementCode }` once the guard has checked a chain, else nothing. */
function settlementCodeField(options: EdgeOptions): { settlementCode?: Partial<Record<string, SettlementCodeHealth>> } {
  const field = options.settlementCode?.() ?? {};
  return Object.keys(field).length === 0 ? {} : { settlementCode: field };
}

/** `{ settlementRpc }` once the worker's adapters watch a chain, else nothing. */
function settlementRpcField(options: EdgeOptions): { settlementRpc?: Partial<Record<string, RpcIdHealth>> } {
  const field = options.settlementRpc?.() ?? {};
  return Object.keys(field).length === 0 ? {} : { settlementRpc: field };
}

export function createStandbyApp(options: EdgeOptions): Hono {
  const app = new Hono();
  installEdge(app, options);
  app.get("/health", (c) =>
    c.json({
      status: "standby",
      testnet: true,
      commit: options.commit ?? deployedCommit(),
      notice: TESTNET_NOTICE,
      detail: "waiting for the previous instance to stop and release the single-instance lock; not serving yet",
      ...programField(options),
      ...exchangeProgramField(options),
      ...settlementCodeField(options),
    }),
  );
  app.all("*", (c) => {
    c.header("Retry-After", "5");
    return c.json({ error: "starting", detail: "the service is starting (a deployment is switching over); retry in a few seconds" }, 503);
  });
  return app;
}
