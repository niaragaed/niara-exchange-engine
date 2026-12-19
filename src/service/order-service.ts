import { CHAIN_IDS, CHAINS, isChainId, type ChainId } from "../chains.ts";
import type { Database, Queryable } from "../db/database.ts";
import {
  acquireInstanceLock,
  asServiceRole,
  checkServiceRole,
  countOpenOrders,
  findOrderByNonce,
  insertWebAuthnAssertion,
  livePasskeyOrders,
  livePasskeySignedOrders,
  type PasskeySignedOrder,
  ordersOfRemovedPasskeys,
  missingMigrations,
  loadChains,
  loadListings,
} from "../db/repository.ts";
import type { CancelReason, EngineEvent, MatchFault, MatchingEngine, OrderView } from "../engine/engine.ts";
import type { Match, OrderInput } from "../engine/types.ts";
import { admitCancelIntent, parseCancelIntent } from "../intents/cancel.ts";
import { IntentError } from "../intents/types.ts";
import { isSolanaAddress, parseOrderIntent } from "../intents/validate.ts";
import { admitOrderIntent } from "../intents/verify.ts";
import { PRODUCTION_WEBAUTHN_ORIGINS, parseWebAuthnSignature, type WebAuthnAssertion, type WebAuthnOrigin } from "../intents/webauthn.ts";
import { hasPasskey, type NiaraWalletDirectory } from "../solana/niara-wallet.ts";
import { loadSettlement, unsettledPulls } from "../db/settlements.ts";
import type { AllowanceReader } from "../solana/allowance.ts";
import {
  listOrderMatches,
  listWalletMatches,
  listTrades,
  listWalletOrders,
  loadStoredOrder,
  type MatchHistoryRow,
  type Page,
  type StoredOrder,
} from "../db/history.ts";
import { isUuidV4 } from "../engine/ids.ts";
import { aggregateShortfall, matchNeeds, orderNeed, type CoverageChecker, type DelegationRead, type DelegationReader } from "../solana/coverage.ts";
import { buildCatalog, canonicalAddress, type Catalog } from "./catalog.ts";
import {
  DEFAULT_SNAPSHOT_LIMITS,
  KeyedMutex,
  SettlementLedger,
  exposureKey,
  ordersToStale,
  snapshotStale,
  type LandingRecord,
  type LedgerMark,
  type SnapshotLimits,
} from "./coverage-snapshot.ts";
import { persistEvents, persistPlacement, persistReversal } from "./persist.ts";
import { InFlight } from "./in-flight.ts";
import { rebuildEngine } from "./rebuild.ts";

/**
 * The order service (single process, single instance). TESTNET ONLY.
 *
 * Every state change runs under one in-process mutex and in one database transaction
 * as `service_role`: the checks that read the database (nonce, open orders), the
 * engine call, and the writes of its outcome (the order, its matches, the other orders
 * it changed) commit together or not at all. The engine is in memory, so a failed
 * write leaves it ahead of the database: the service then refuses everything
 * (`fatal`) and the process must restart, which rebuilds the engine from the database.
 *
 * No chain read ever runs under that mutex (E4a3): a slow RPC call must not stall
 * matching. The on-chain checks of an order (its wallet's aggregate coverage, the resting
 * orders it would trade with) read the chain first, tagged with the slot they reflect,
 * and are validated under a per-(chain, wallet, mint) lock (src/service/coverage-snapshot.ts);
 * the mutex is taken only for the book mutation and its write. Reads of the book
 * (`book`, `restingOrders`) are synchronous engine calls and take no lock.
 *
 * Nothing here settles anything: matches are stored `pending` for the settlement
 * worker, which is still a stub.
 */

export interface Json {
  [key: string]: unknown;
}

export interface Reply {
  status: number;
  body: Json;
}

export interface OrderServiceDeps {
  db: Database;
  /** Unix seconds. */
  clock: () => number;
  newOrderId: () => string;
  newMatchId: () => string;
  settlementMarginSecs: number;
  maxOpenOrdersPerWallet: number;
  /**
   * Per-order on-chain delegate checks per chain (spec §3.5), of the resting orders an
   * incoming order would trade with, before matching. A chain without one is not checked.
   */
  coverage?: Partial<Record<ChainId, CoverageChecker>>;
  /**
   * Aggregate coverage at admission (spec §3.5, E4a2) for orders not signed by a passkey:
   * per chain, the reader of a wallet's approval on a mint (Solana: SPL delegation to the
   * vault authority; EVM: ERC-20 allowance to NiaraSettlement). Present for the order's
   * chain: the needs of the wallet's live orders on the order's mint, its unsettled match
   * legs on it, and this order's need must fit min(delegated amount, balance) together.
   * Absent: no admission check for that chain.
   */
  delegations?: Partial<Record<ChainId, DelegationReader>>;
  /**
   * Niara Wallet devices, read on-chain (Solana): a passkey-signed order or cancellation
   * is admitted only if its key is one of the wallet's current passkeys. Absent: passkey
   * signatures are refused (`webauthn_not_enabled`).
   */
  niaraWallets?: NiaraWalletDirectory;
  /**
   * Trading allowances of Niara wallets (decisions W5, W7), read on-chain: the aggregate
   * reader for passkey-signed orders (as `delegations`, and the wallet's delegation record
   * must not expire before the order). Absent: no admission check for those orders.
   */
  niaraAllowances?: AllowanceReader;
  /**
   * Settlements recorded by the worker before it writes them (E4a3), shared with it
   * through `recordSettled`; a new one when absent.
   */
  settlementLedger?: SettlementLedger;
  /**
   * The slot (Solana) or block (EVM) a settlement transaction landed in, per chain, for
   * the ledger (`recordSettled`); null when the RPC does not know it. Absent for a chain,
   * or unknown for a transaction: the settlement is not recorded (nothing stands in for
   * the slot), so the worker leaves the match unsettled (E4a3b).
   */
  landingSlot?: Partial<Record<ChainId, (txHash: string) => Promise<bigint | null>>>;
  /** How old an on-chain snapshot may be when it is checked (defaults: DEFAULT_SNAPSHOT_LIMITS). */
  snapshotLimits?: SnapshotLimits;
  /** Milliseconds, for snapshot ages (default Date.now). */
  nowMs?: () => number;
  /** Accepted WebAuthn origins (docs/webauthn-intent-spec.md §4); production ones by default. */
  webauthnOrigins?: readonly WebAuthnOrigin[];
  /**
   * Chains the settlement worker settles on (it holds an adapter for them), for
   * `GET /v1/markets`. Read on each request; none when absent.
   */
  settlementChains?: () => readonly ChainId[];
  /** Called once when the engine and the database may have diverged: stop the process. */
  onFatal: (err: unknown) => void;
  log?: (event: string, data?: Json) => void;
}

/** A match the settlement worker gives up on (OrderService.failMatch). */
export interface FailedMatch {
  match: Match;
  fault: MatchFault;
  reason: string;
  attempts: number;
  /**
   * Decision W6: passkeys found removed from their wallets before settlement. Every
   * order they signed that is still open, partially filled or stale is cancelled
   * (`passkey_removed`) in the same transaction, this match's included.
   */
  passkeysRemoved?: readonly { wallet: string; publicKey: Uint8Array }[];
}

/** The chain Niara wallets (and so passkey-signed orders) live on. */
export const NIARA_WALLET_CHAIN: ChainId = "solana-devnet";

export class NotSingleInstanceError extends Error {
  constructor() {
    super("another order service instance holds the advisory lock: refusing to start");
    this.name = "NotSingleInstanceError";
  }
}

export class SchemaNotReadyError extends Error {
  readonly missing: readonly string[];
  constructor(missing: readonly string[]) {
    super(`migration${missing.length > 1 ? "s" : ""} ${missing.join(", ")} not applied: refusing to start`);
    this.name = "SchemaNotReadyError";
    this.missing = missing;
  }
}

export class ServiceRoleError extends Error {
  constructor() {
    super("the database login role is not a member of service_role: refusing to start");
    this.name = "ServiceRoleError";
  }
}

export class UnserializedDatabaseError extends Error {
  constructor() {
    super(
      "the Database does not declare serialized: true (every query and transaction one at a time, on one connection); " +
        "the exposure check is atomic only on such a database: see src/service/coverage-snapshot.ts. Refusing to start",
    );
    this.name = "UnserializedDatabaseError";
  }
}

/** Throws unless `db` declares that it serializes every query and transaction (coverage-snapshot.ts). */
function requireSerialized(db: Database): void {
  if ((db as { serialized?: unknown }).serialized !== true) throw new UnserializedDatabaseError();
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

const error = (status: number, code: string, detail?: string): Reply => ({
  status,
  body: detail === undefined ? { error: code } : { error: code, detail },
});

/** Rounds of maker checks before matching (spec §3.5), of at most MAKERS_PER_ROUND makers each. */
const MAKER_ROUNDS = 5;
const MAKERS_PER_ROUND = 50;

/** An on-chain read of a wallet's approval on a mint, taken outside every lock (E4a3). */
interface Snapshot {
  /** null: the read failed (`error`). */
  read: DelegationRead | null;
  error?: unknown;
  /** The ledger before the read. */
  mark: LedgerMark;
  /** When the read started (ms). */
  readAtMs: number;
}

/** What the sweep hands back for one (chain, wallet, mint) (`OrderService.staleUncovered`). */
export interface CoverageVerdict {
  /** Orders made stale. */
  staled: string[];
  /** Why the approval no longer covers them (for the log). */
  why: string;
  /** The snapshot could not be used (a settlement during the read, or too old): nothing changed. */
  skipped?: string;
}

function cancelReasonOf(events: readonly EngineEvent[], orderId: string): CancelReason | undefined {
  for (const e of events) if (e.type === "order_cancelled" && e.orderId === orderId) return e.reason;
  return undefined;
}

/**
 * An order for its own wallet: only in the answers to the wallet's signed requests (the
 * placement and the cancellation), so an iceberg's total and remaining are shown, with
 * its display quantity and current visible slice.
 */
export function orderJson(o: OrderView, cancelReason?: CancelReason): Json {
  return {
    id: o.id,
    seq: o.seq,
    chain: o.chain,
    asset: o.asset,
    wallet: o.wallet,
    side: o.side,
    quantity: o.quantity.toString(),
    lotSize: o.lotSize.toString(),
    limitPrice: o.limitPrice.toString(),
    paymentAsset: o.paymentAsset,
    expiresAt: o.expiresAt,
    timeInForce: o.timeInForce ?? "GTC",
    displayQuantity: o.displayQuantity?.toString() ?? null,
    visibleQuantity: o.visibleQuantity?.toString() ?? null,
    filledQuantity: o.filledQuantity.toString(),
    remaining: o.remaining.toString(),
    status: o.status,
    ...(cancelReason ? { cancelReason } : {}),
  };
}

export function matchJson(m: Match): Json {
  return {
    id: m.id,
    sequence: m.sequence,
    chain: m.chain,
    asset: m.asset,
    paymentAsset: m.paymentAsset,
    buyOrderId: m.buyOrderId,
    sellOrderId: m.sellOrderId,
    makerOrderId: m.makerOrderId,
    takerSide: m.takerSide,
    quantity: m.quantity.toString(),
    lotSize: m.lotSize.toString(),
    price: m.price.toString(),
    paymentAmount: m.paymentAmount.toString(),
    expiresAt: m.expiresAt,
    // Matched off-chain only. Settlement is the worker's (a stub in this build).
    status: "pending",
  };
}

/** Remaining quantity of a stored order, as the engine counts it: quantity - (filled - released - voided). */
function storedRemaining(o: StoredOrder): bigint {
  return o.quantity - (o.filledQuantity - (o.releasedQuantity ?? 0n) - (o.voidedQuantity ?? 0n));
}

/** An iceberg's visible slice as the book shows it: its slice while it rests, else 0. */
function visibleOfStored(o: StoredOrder): bigint {
  return o.status === "open" || o.status === "partially_filled" ? (o.visibleQuantity ?? 0n) : 0n;
}

/**
 * A stored order (any status), as the unsigned read endpoints show it: the fields of
 * `orderJson`, plus the nonce (what a signed cancellation names), the failed-match
 * counters, why it left the book, and when it was placed. Never the intent or
 * cancellation signature.
 *
 * Iceberg privacy: these endpoints are public (anyone can ask for any wallet's orders,
 * and order ids reach the counterparty through matches), so an iceberg's `quantity` and
 * `remaining` are null: they would show the hidden quantity. Its display quantity, its
 * current visible slice and its fills (public on-chain once settled) are shown. Its
 * wallet knows the total from the intent it signed.
 */
export function storedOrderJson(o: StoredOrder): Json {
  const iceberg = o.displayQuantity != null;
  return {
    id: o.id,
    seq: o.seq,
    chain: o.chain,
    asset: canonicalAddress(o.chain, o.asset) ?? o.asset,
    wallet: o.wallet,
    side: o.side,
    quantity: iceberg ? null : o.quantity.toString(),
    lotSize: o.lotSize.toString(),
    limitPrice: o.limitPrice.toString(),
    paymentAsset: canonicalAddress(o.chain, o.paymentAsset) ?? o.paymentAsset,
    nonce: o.nonce,
    expiresAt: o.expiresAt,
    timeInForce: o.timeInForce ?? "GTC",
    displayQuantity: o.displayQuantity?.toString() ?? null,
    visibleQuantity: iceberg ? visibleOfStored(o).toString() : null,
    filledQuantity: o.filledQuantity.toString(),
    settledQuantity: (o.settledQuantity ?? 0n).toString(),
    releasedQuantity: (o.releasedQuantity ?? 0n).toString(),
    voidedQuantity: (o.voidedQuantity ?? 0n).toString(),
    remaining: iceberg ? null : storedRemaining(o).toString(),
    status: o.status,
    cancelReason: o.cancelReason ?? null,
    createdAt: o.createdAt,
  };
}

/**
 * A stored match without wallets: its terms, its status, and its settlement (status,
 * attempts, tx hash, error; `settledAt` once confirmed).
 */
export function matchHistoryJson(m: MatchHistoryRow): Json {
  const confirmed = m.settlement?.status === "confirmed";
  return {
    id: m.id,
    sequence: m.seq,
    chain: m.chain,
    asset: canonicalAddress(m.chain, m.asset) ?? m.asset,
    paymentAsset: canonicalAddress(m.chain, m.paymentAsset) ?? m.paymentAsset,
    buyOrderId: m.buyOrderId,
    sellOrderId: m.sellOrderId,
    makerOrderId: m.makerOrderId,
    takerSide: m.makerOrderId === m.buyOrderId ? "sell" : "buy",
    quantity: m.quantity.toString(),
    lotSize: m.lotSize.toString(),
    price: m.price.toString(),
    paymentAmount: m.paymentAmount.toString(),
    expiresAt: m.expiresAt,
    matchedAt: m.matchedAt,
    status: m.status,
    settlement:
      m.settlement === null
        ? null
        : {
            status: m.settlement.status,
            attempts: m.settlement.attempts,
            txHash: m.settlement.txHash,
            error: m.settlement.error,
            settledAt: confirmed ? m.settlement.updatedAt : null,
          },
  };
}

const PAGE_MAX = 100;

/** `limit` (1..max, default 50) and `before` (a positive seq) from query parameters. */
export function parsePage(query: Readonly<Record<string, string | undefined>>, max = PAGE_MAX): Page | Reply {
  const limitRaw = query["limit"];
  const beforeRaw = query["before"];
  let limit = Math.min(50, max);
  if (limitRaw !== undefined) {
    if (!/^[1-9][0-9]{0,3}$/.test(limitRaw) || Number(limitRaw) > max) return error(400, "invalid_limit", `limit must be 1 to ${max}`);
    limit = Number(limitRaw);
  }
  let before: number | null = null;
  if (beforeRaw !== undefined) {
    if (!/^[1-9][0-9]{0,15}$/.test(beforeRaw)) return error(400, "invalid_cursor", "before must be a positive integer (a seq)");
    before = Number(beforeRaw);
  }
  return { limit, before };
}

/** The `next` cursor of a page: its last seq when the page is full, else null. */
function nextCursor(rows: readonly { seq: number }[], page: Page): number | null {
  return rows.length === page.limit ? rows[rows.length - 1]!.seq : null;
}

/** `chain` and `wallet` query parameters: a known chain and an address of its kind, canonical spelling. */
function chainAndWallet(query: Readonly<Record<string, string | undefined>>): { chain: ChainId; wallet: string } | Reply {
  const chain = query["chain"];
  const wallet = query["wallet"];
  if (!isChainId(chain)) return error(400, "invalid_chain", "chain must be one of the v1 chains");
  const canonical = wallet === undefined ? null : canonicalAddress(chain, wallet);
  if (canonical === null || (CHAINS[chain].kind === "solana" && !isSolanaAddress(canonical))) {
    return error(400, "invalid_wallet", `wallet must be an address on ${chain}`);
  }
  return { chain, wallet: canonical };
}

/**
 * `{ <intentField>, signature }`: the signature is a wallet's (a string: base58 ed25519,
 * 0x EIP-712) or a Niara Wallet passkey's assertion (an object with `scheme: "webauthn"`,
 * docs/webauthn-intent-spec.md §3).
 */
function bodyFields(body: unknown, intentField: string): { payload: unknown; signature: string | WebAuthnAssertion } | Reply {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return error(400, "malformed", "body must be a JSON object");
  }
  const o = body as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (key !== intentField && key !== "signature") return error(400, "malformed", `unexpected field: ${key}`);
  }
  const signature = o["signature"];
  if (typeof signature === "object" && signature !== null && !Array.isArray(signature)) {
    try {
      return { payload: o[intentField], signature: parseWebAuthnSignature(signature) };
    } catch (e) {
      if (e instanceof IntentError) return error(400, e.code, e.message);
      throw e;
    }
  }
  if (typeof signature !== "string" || signature.length === 0 || signature.length > 200) {
    return error(400, "malformed", "signature must be a non-empty string or a webauthn object");
  }
  return { payload: o[intentField], signature };
}

/** 401 for a signature that does not verify (any scheme), 422 for the other refusals. */
function admissionStatus(reason: string): number {
  return reason === "bad_signature" || reason === "webauthn_rejected" ? 401 : 422;
}

/** Thrown inside a transaction that started after a timed-out drain: rolled back, not fatal. */
const STOPPING = Symbol("stopping");

/**
 * The public async operations, counted in flight so that `close` can wait for them
 * (E4a3c). A new public async method belongs here.
 */
const TRACKED = [
  "recheckPasskeys",
  "cancelOrphanedPasskeyOrders",
  "passkeySignedOrders",
  "restingOrders",
  "staleUncovered",
  "recordSettled",
  "unsettledOf",
  "markStale",
  "submitOrder",
  "cancelOrder",
  "book",
  "failMatch",
  "settlementStatus",
  "walletOrders",
  "orderStatus",
  "walletMatches",
  "trades",
  "sweepExpired",
  "refreshMarkets",
] as const satisfies readonly (keyof OrderService)[];

export class OrderService {
  /** Every public async operation while it runs; `close` waits for them (E4a3c). */
  private readonly inFlight = new InFlight("order service");
  /** The global lock: book mutations and their writes only (never a chain read). */
  private readonly mutex = new Mutex();
  /** Per (chain, wallet, mint): the aggregate check of an order or of the sweep. */
  private readonly keyLocks = new KeyedMutex();
  private readonly ledger: SettlementLedger;
  private readonly limits: SnapshotLimits;
  private readonly nowMs: () => number;
  private failed = false;
  private readonly deps: OrderServiceDeps;
  private readonly engine: MatchingEngine;
  private catalog: Catalog;

  // No parameter properties: Node runs this file with type stripping only.
  private constructor(deps: OrderServiceDeps, engine: MatchingEngine, catalog: Catalog) {
    requireSerialized(deps.db);
    this.deps = deps;
    this.engine = engine;
    this.catalog = catalog;
    this.limits = deps.snapshotLimits ?? DEFAULT_SNAPSHOT_LIMITS;
    this.nowMs = deps.nowMs ?? Date.now;
    this.ledger = deps.settlementLedger ?? new SettlementLedger({ retainMs: 10 * this.limits.maxAgeMs, nowMs: this.nowMs });
    for (const name of TRACKED) {
      const original = this[name] as unknown as (...args: unknown[]) => Promise<unknown>;
      Object.defineProperty(this, name, {
        value: (...args: unknown[]) => this.inFlight.run(name, () => original.apply(this, args)),
      });
    }
  }

  /**
   * Stops the service: refuses new operations (`ClosedError`), then waits at most
   * `timeoutMs` for the running ones, which finish normally, their writes included (a
   * graceful shutdown, E4a3d). Past the bound it throws `DrainTimeoutError` (naming them),
   * and from then on no transaction starts: an operation that reaches its write later gets
   * 503 `stopping` and writes nothing, so the database can be closed or reset under it.
   * Does not release the instance lock: that goes with the database session.
   */
  close(timeoutMs: number): Promise<void> {
    return this.inFlight.close(timeoutMs);
  }

  /**
   * Starts the service on `db`: checks the service role, takes the single-instance
   * advisory lock (refuses to start if another instance holds it), and rebuilds the
   * engine from the database.
   */
  static async start(deps: OrderServiceDeps): Promise<OrderService> {
    // Before the lock and the rebuild: the constructor would refuse it anyway.
    requireSerialized(deps.db);
    if (!(await checkServiceRole(deps.db))) throw new ServiceRoleError();
    const missing = await missingMigrations(deps.db);
    if (missing.length > 0) throw new SchemaNotReadyError(missing);
    if (!(await acquireInstanceLock(deps.db))) throw new NotSingleInstanceError();
    const { engine, catalog } = await rebuildEngine(deps.db, {
      newMatchId: deps.newMatchId,
      settlementMarginSecs: deps.settlementMarginSecs,
    });
    const service = new OrderService(deps, engine, catalog);
    service.logSkipped();
    // E4a3h: the orders admitted under a settlement program the rows no longer name leave
    // the book before anything else runs.
    const cancelled = await service.exclusive(async (tx) => {
      await service.cancelSettlementChanged(tx, "startup");
      return { status: 200, body: {} };
    });
    if (cancelled.status !== 200) throw new Error(`could not cancel the orders of a changed settlement program (status ${cancelled.status})`);
    deps.log?.("service_started", { openOrders: engine.exportState().orders.length, markets: catalog.markets.length });
    return service;
  }

  /**
   * E4a3h: cancels (`settlement_changed`) every open, partially filled or stale order
   * admitted under another settlement program/contract than its chain's current one
   * (`MatchingEngine.cancelSettlementChanged`), in the caller's transaction (caller holds
   * the mutex). One `settlement_changed_orders_cancelled` line per chain: the current
   * address, the count, the count per address the orders were admitted under, and their ids.
   */
  private async cancelSettlementChanged(tx: Queryable, source: "startup" | "refresh" | "failed_match"): Promise<void> {
    const events = this.engine.cancelSettlementChanged();
    if (events.length === 0) return;
    await persistEvents(tx, this.engine, events);
    const byChain = new Map<ChainId, OrderView[]>();
    for (const e of events) {
      const o = this.engine.getOrder(e.orderId)!;
      byChain.set(o.chain, [...(byChain.get(o.chain) ?? []), o]);
    }
    for (const [chain, orders] of byChain) {
      const admittedUnder: Record<string, number> = {};
      for (const o of orders) admittedUnder[o.settlement] = (admittedUnder[o.settlement] ?? 0) + 1;
      this.deps.log?.("settlement_changed_orders_cancelled", {
        source,
        chain,
        chainId: CHAINS[chain].caip2,
        settlementProgram: this.catalog.chains.get(chain)?.settlementProgram ?? null,
        cancelled: orders.length,
        admittedUnder,
        orders: orders.map((o) => o.id),
      });
    }
  }

  /** The admission config of a chain, as last read from `chains`. */
  chainConfig(chain: ChainId) {
    return this.catalog.chains.get(chain);
  }

  /** Engine state, for tests and diagnostics. */
  state() {
    return this.engine.exportState();
  }

  /**
   * Runs `fn` under the mutex and in one service_role transaction; any failure is fatal.
   * Every engine mutation runs inside `fn` here or in `inTransaction`, never outside one:
   * the exposure read depends on it (coverage-snapshot.ts, "Atomicity").
   */
  private async exclusive(fn: (tx: Queryable) => Promise<Reply>): Promise<Reply> {
    return this.mutex.run(() => this.inTransaction(fn));
  }

  /** One service_role transaction (caller holds the mutex); any failure is fatal. Engine mutations go inside `fn`. */
  private async inTransaction(fn: (tx: Queryable) => Promise<Reply>): Promise<Reply> {
    if (this.failed) return error(503, "unavailable", "the service stopped after a database failure");
    const stopping = error(503, "stopping", "the service is stopping; nothing was written");
    if (this.inFlight.abandoned) return stopping;
    try {
      return await asServiceRole(this.deps.db, async (tx) => {
        // Checked again once the transaction holds the connection: the drain may have
        // timed out while this waited for it. Thrown, so the transaction rolls back.
        if (this.inFlight.abandoned) throw STOPPING;
        return fn(tx);
      });
    } catch (e) {
      if (e === STOPPING) return stopping;
      this.failed = true;
      this.deps.log?.("fatal", { error: e instanceof Error ? e.message : String(e) });
      this.deps.onFatal(e);
      return error(503, "unavailable", "database write failed; the service is restarting");
    }
  }

  /**
   * Decision W6, at admission: the passkey that signed must be one of the wallet's current
   * devices, read on-chain (a cache younger than its TTL may answer here; the settlement
   * worker always reads the chain). The wallet's current passkeys when it is; else the
   * reply.
   */
  private async checkPasskey(wallet: string, key: Uint8Array): Promise<{ refused: Reply } | { passkeys: Uint8Array[] }> {
    const directory = this.deps.niaraWallets;
    if (!directory) return { refused: error(422, "webauthn_not_enabled", "this service does not accept passkey signatures") };
    let passkeys: Uint8Array[] | null;
    try {
      passkeys = await directory.passkeys(wallet, { fresh: false });
    } catch (e) {
      this.deps.log?.("niara_wallet_read_failed", { error: e instanceof Error ? e.message : String(e) });
      return { refused: error(503, "chain_unavailable", "could not read the Niara wallet on-chain; try again") };
    }
    if (passkeys === null) {
      return { refused: error(422, "not_a_niara_wallet", "a passkey signs only for a Niara wallet, and this wallet is not one") };
    }
    if (!hasPasskey(passkeys, key)) {
      return { refused: error(401, "unknown_passkey", "the signing passkey is not one of the wallet's current devices") };
    }
    return { passkeys };
  }

  /**
   * W6 at admission: cancels the wallet's live orders signed by a passkey that is not
   * among `passkeys`, its current devices as just read (the directory's answers only move
   * forward in time, so a key missing from them was removed after it signed). In the
   * caller's transaction, under the mutex.
   */
  private async cancelRemovedPasskeyOrders(tx: Queryable, chain: ChainId, wallet: string, passkeys: readonly Uint8Array[]): Promise<void> {
    const events = (await ordersOfRemovedPasskeys(tx, chain, wallet, passkeys)).flatMap((id) =>
      this.engine.cancelUnsigned(id, "passkey_removed"),
    );
    await persistEvents(tx, this.engine, events);
    if (events.length > 0) this.deps.log?.("passkey_removed_orders_cancelled", { wallet, orders: events.map((e) => e.orderId) });
  }

  /**
   * What a wallet's live orders (engine: open and partially filled, still matchable at
   * `now`) and unsettled match legs (database: `pending`, `settling`) on (chain, mint) may
   * still pull, together. Caller holds the (chain, wallet, mint) lock, and `tx` must be a
   * transaction of the serialized database, so the engine read below and the database
   * read are one atomic view against every placement (coverage-snapshot.ts, "Atomicity").
   */
  private async committed(tx: Queryable, chain: ChainId, wallet: string, mint: string, now: number): Promise<bigint> {
    const { orders, unsettled } = await this.exposure(tx, chain, wallet, mint, now);
    return orders.reduce((sum, o) => sum + o.need, 0n) + unsettled;
  }

  /**
   * The exposure's two parts, read atomically inside `tx` (coverage-snapshot.ts,
   * "Atomicity"): the wallet's resting orders on the mint with their needs (engine, a
   * synchronous read made while `tx` holds the database), and its unsettled legs.
   */
  private async exposure(
    tx: Queryable,
    chain: ChainId,
    wallet: string,
    mint: string,
    now: number,
  ): Promise<{ orders: { id: string; seq: number; need: bigint }[]; unsettled: bigint }> {
    const orders = this.engine
      .restingOrdersOf(chain, wallet, now)
      .map((o) => ({ id: o.id, seq: o.seq, need: orderNeed(o) }))
      .filter((o) => o.need.mint === mint)
      .map((o) => ({ id: o.id, seq: o.seq, need: o.need.amount }));
    const unsettled = await unsettledPulls(tx, chain, wallet, mint, this.catalog.dbAsset(chain, mint) ?? mint);
    return { orders, unsettled };
  }

  /**
   * Reads a wallet's approval on a mint on-chain, outside every lock (E4a3): at a slot no
   * older than the ledger's last recorded settlement, with the ledger mark taken first.
   * Never rejects: a failed read is a snapshot without `read`.
   */
  private async readSnapshot(chain: ChainId, wallet: string, mint: string, reader: DelegationReader): Promise<Snapshot> {
    const mark = this.ledger.mark(chain);
    const readAtMs = this.nowMs();
    try {
      const read = await reader.read(wallet, mint, mark.minSlot > 0n ? { minSlot: mark.minSlot } : {});
      if (read.slot !== undefined) this.ledger.observe(chain, read.slot);
      return { read, mark, readAtMs };
    } catch (e) {
      return { read: null, error: e, mark, readAtMs };
    }
  }

  /** Why `snap` may not be used for (chain, wallet, mint) now, or null. */
  private snapshotUnusable(chain: ChainId, wallet: string, mint: string, snap: Snapshot & { read: DelegationRead }): string | null {
    if (this.ledger.changedSince(chain, wallet, mint, snap.mark)) return "a settlement of this wallet on this mint was recorded during the read";
    return snapshotStale({ chain, slot: snap.read.slot, readAtMs: snap.readAtMs }, { ms: this.nowMs(), headSlot: this.ledger.headSlot(chain) }, this.limits);
  }

  /**
   * Aggregate coverage at admission (spec §3.5; W5, W7 for Niara wallets; E4a2 for every
   * scheme): the wallet's approval on the mint the order spends (a sell: the asset; a buy:
   * the payment asset) must cover, together, its live orders (engine), its unsettled
   * matches (database) and this order: `total <= min(delegated, balance)`; an expiring
   * approval (Niara wallets) must also outlast the order.
   *
   * E4a3: `first` was read on-chain outside every lock. Caller holds the (chain, wallet,
   * mint) lock: the exposure is recomputed here from the engine and the database and
   * checked against the snapshot; a snapshot during which a settlement of this wallet and
   * mint was recorded, or too old, is read again (under this key's lock only), at most
   * `maxReads` reads in all, then the order is refused (503 chain_unavailable).
   */
  private async checkAggregate(order: OrderInput, reader: DelegationReader, first: Promise<Snapshot>): Promise<Reply | null> {
    const own = orderNeed({ ...order, remaining: order.quantity });
    let snap = await first;
    for (let reads = 1; ; reads++) {
      if (snap.read === null) {
        const e = snap.error;
        this.deps.log?.("aggregate_check_failed", { chain: order.chain, error: e instanceof Error ? e.message : String(e) });
        return error(503, "chain_unavailable", "could not read the wallet's on-chain approval; try again");
      }
      const now = this.deps.clock();
      let committed: bigint;
      try {
        committed = await asServiceRole(this.deps.db, (tx) => this.committed(tx, order.chain, order.wallet, own.mint, now));
      } catch (e) {
        this.deps.log?.("aggregate_check_failed", { chain: order.chain, error: e instanceof Error ? e.message : String(e) });
        return error(503, "chain_unavailable", "could not read the wallet's on-chain approval; try again");
      }
      // After the exposure: a settlement the database already counts as settled was
      // recorded in the ledger before (coverage-snapshot.ts), so it is seen here.
      const why = this.snapshotUnusable(order.chain, order.wallet, own.mint, { ...snap, read: snap.read });
      if (why === null) {
        const read = snap.read;
        if (!read.ok) return error(422, "allowance_not_covered", read.reason);
        const short = aggregateShortfall(read, { now, validUntil: order.expiresAt, total: committed + own.amount });
        return short ? error(422, short.code, short.detail) : null;
      }
      this.deps.log?.("snapshot_reread", { chain: order.chain, wallet: order.wallet, mint: own.mint, reads, why });
      if (reads >= this.limits.maxReads) {
        return error(503, "chain_unavailable", "the wallet's on-chain approval changed while it was read; try again");
      }
      snap = await this.readSnapshot(order.chain, order.wallet, own.mint, reader);
    }
  }

  /**
   * The resting orders `order` would trade with, best first, that this admission has not
   * checked yet, until the checked-and-covered ones and these reach its quantity (at most
   * MAKERS_PER_ROUND). Makers found uncovered are skipped: they leave the book before
   * matching. An iceberg counts for its visible slice only: its refreshed slices go behind
   * the orders resting after it, which this order may reach first. A synchronous engine
   * read: no lock needed for a consistent view.
   */
  private uncheckedMakers(order: OrderInput, now: number, covered: ReadonlySet<string>, stale: ReadonlySet<string>): OrderView[] {
    const out: OrderView[] = [];
    let reach = 0n;
    for (const c of this.engine.crossingOrders(order, now, MAKER_ROUNDS * MAKERS_PER_ROUND + covered.size + stale.size)) {
      if (reach >= order.quantity || out.length >= MAKERS_PER_ROUND) break;
      if (stale.has(c.id)) continue;
      if (!covered.has(c.id)) out.push(c);
      reach += c.visibleQuantity ?? c.remaining;
    }
    return out;
  }

  /** Spec §3.5: checks `makers` on-chain (outside the global lock); null, or the reply if the chain cannot be read. */
  private async checkMakers(makers: readonly OrderView[], checker: CoverageChecker, covered: Set<string>, stale: Set<string>): Promise<Reply | null> {
    let results: (string | null)[];
    try {
      results = await checker.check(makers.map(orderNeed));
    } catch (e) {
      this.deps.log?.("coverage_check_failed", { error: e instanceof Error ? e.message : String(e) });
      return error(503, "chain_unavailable", "could not check the resting orders' on-chain delegations; try again");
    }
    makers.forEach((c, i) => {
      if (results[i] === null) covered.add(c.id);
      else {
        stale.add(c.id);
        this.deps.log?.("order_not_covered", { orderId: c.id, reason: results[i] });
      }
    });
    return null;
  }

  /**
   * Spec §3.5 before matching, then the match: the resting orders the order would trade
   * with are checked on-chain, best first, in rounds (at most MAKER_ROUNDS), outside the
   * global lock. Under the lock, the book is looked at again: if the order would now reach
   * a maker this admission has not checked (the book moved meanwhile), the lock is let go
   * and that maker is checked first, within the same round budget. Then, still under the
   * lock and in one transaction: the uncovered makers leave the book, and the order is
   * matched and stored.
   */
  private async matchAndPlace(admitted: Extract<Awaited<ReturnType<typeof admitOrderIntent>>, { ok: true }>, checker: CoverageChecker | undefined): Promise<Reply> {
    const { order } = admitted;
    const covered = new Set<string>();
    const stale = new Set<string>();
    let rounds = 0;
    if (checker) {
      for (let next = this.uncheckedMakers(order, this.deps.clock(), covered, stale); next.length > 0 && rounds < MAKER_ROUNDS; ) {
        const refused = await this.checkMakers(next, checker, covered, stale);
        if (refused) return refused;
        rounds += 1;
        next = this.uncheckedMakers(order, this.deps.clock(), covered, stale);
      }
    }
    for (;;) {
      const step = await this.mutex.run(async (): Promise<{ reply: Reply } | { makers: OrderView[] }> => {
        const now = this.deps.clock();
        const makers = checker && rounds < MAKER_ROUNDS ? this.uncheckedMakers(order, now, covered, stale) : [];
        if (makers.length > 0) return { makers };
        return { reply: await this.inTransaction((tx) => this.placeChecked(tx, admitted, now, [...stale])) };
      });
      if ("reply" in step) return step.reply;
      const refused = await this.checkMakers(step.makers, checker!, covered, stale);
      if (refused) return refused;
      rounds += 1;
    }
  }

  /**
   * W6 on request (`POST /v1/wallets/:wallet/passkeys/recheck`, no auth: the engine trusts
   * only the chain). A wallet without live passkey-signed orders is answered at once,
   * without reading the chain (no RPC amplification). Otherwise its devices are read
   * on-chain now (`confirmed`; the admission cache is bypassed, then dropped for the
   * wallet), and every live order whose signing passkey is no longer one of them is
   * cancelled (`passkey_removed`). 503 `chain_unavailable` if the read fails: nothing is
   * cancelled.
   */
  async recheckPasskeys(wallet: string): Promise<Reply> {
    if (!isSolanaAddress(wallet)) return error(400, "invalid_wallet", "wallet must be a base58 Solana address");
    const orders = await asServiceRole(this.deps.db, (tx) => livePasskeySignedOrders(tx, NIARA_WALLET_CHAIN, wallet));
    if (orders.length === 0) return { status: 200, body: { cancelled: [] } };
    const directory = this.deps.niaraWallets;
    if (!directory) return error(422, "webauthn_not_enabled", "this service does not accept passkey signatures");
    let devices: Uint8Array[] | null;
    try {
      devices = await directory.passkeys(wallet, { fresh: true });
    } catch (e) {
      this.deps.log?.("niara_wallet_read_failed", { wallet, error: e instanceof Error ? e.message : String(e) });
      return error(503, "chain_unavailable", "could not read the Niara wallet on-chain; nothing was cancelled; try again");
    } finally {
      directory.invalidate(wallet);
    }
    return this.cancelOrphanedPasskeyOrders(orders, new Map([[wallet, devices]]), "recheck");
  }

  /**
   * W6: cancels (`passkey_removed`) each order of `orders` whose signing passkey is not
   * among its wallet's current devices in `devices` (null: the wallet is no longer a
   * Niara wallet, so none of its passkeys count). Wallets missing from `devices` (their
   * read failed) are left alone. `orders` must have been read from the database BEFORE
   * the devices were read on-chain: an order signed by a passkey added after that read is
   * then not in `orders`, so it is never cancelled by mistake. One transaction, under the
   * mutex; an order no longer live by then is skipped. `{ cancelled: [order ids] }`.
   */
  async cancelOrphanedPasskeyOrders(
    orders: readonly PasskeySignedOrder[],
    devices: ReadonlyMap<string, readonly Uint8Array[] | null>,
    source: "recheck" | "sweep",
  ): Promise<Reply> {
    const orphans = orders.filter((o) => {
      if (!devices.has(o.wallet)) return false;
      const keys = devices.get(o.wallet);
      return !keys || !hasPasskey(keys, o.signer);
    });
    if (orphans.length === 0) return { status: 200, body: { cancelled: [] } };
    return this.exclusive(async (tx) => {
      const events = orphans.flatMap((o) => this.engine.cancelUnsigned(o.id, "passkey_removed"));
      await persistEvents(tx, this.engine, events);
      const cancelled = events.map((e) => e.orderId);
      if (cancelled.length > 0) {
        const wallets = [...new Set(orphans.filter((o) => cancelled.includes(o.id)).map((o) => o.wallet))];
        this.deps.log?.("passkey_removed_orders_cancelled", { source, wallets, orders: cancelled });
      }
      return { status: 200, body: { cancelled } };
    });
  }

  // --- The periodic sweep's view (src/worker/sweep.ts) ---

  /** Passkey-signed orders still open, partially filled or stale, with their signers (database). */
  async passkeySignedOrders(): Promise<PasskeySignedOrder[]> {
    return asServiceRole(this.deps.db, (tx) => livePasskeySignedOrders(tx, NIARA_WALLET_CHAIN));
  }

  /** The resting orders still matchable now, in every market (a synchronous engine read: no lock). */
  async restingOrders(): Promise<OrderView[]> {
    return this.engine.restingOrders(this.deps.clock());
  }

  /** The ledger mark to take before reading a (chain, wallet, mint) on-chain for `staleUncovered`. */
  coverageMark(chain: ChainId): LedgerMark {
    return this.ledger.mark(chain);
  }

  /**
   * The sweep's coverage check of one (chain, wallet, mint) (spec §3.5, E4a2), against a
   * snapshot read outside every lock (E4a3). Under the key's lock, the exposure is read
   * as admission reads it: the resting orders on the mint (engine, now) and the unsettled
   * match legs (database) atomically, in one transaction (coverage-snapshot.ts,
   * "Atomicity"); then, as at admission, if a settlement of the key was recorded since the
   * snapshot's mark or the snapshot is too old, nothing changes (`skipped`; the next run
   * reads again). Otherwise the exposure must fit min(delegated, balance), and an
   * expiring approval must not have expired; if not, orders become `stale` from the
   * NEWEST to the OLDEST until the rest fits (global lock, one transaction).
   */
  async staleUncovered(
    g: { chain: ChainId; wallet: string; mint: string },
    snap: { read: DelegationRead; mark: LedgerMark; readAtMs: number },
  ): Promise<CoverageVerdict> {
    return this.keyLocks.run(exposureKey(g.chain, g.wallet, g.mint), async () => {
      if (snap.read.slot !== undefined) this.ledger.observe(g.chain, snap.read.slot);
      const now = this.deps.clock();
      const { orders, unsettled } = await asServiceRole(this.deps.db, (tx) => this.exposure(tx, g.chain, g.wallet, g.mint, now));
      // After the exposure, as at admission: a settlement the database no longer counts
      // was recorded in the ledger before it was written, so it is seen here.
      const skipped = this.snapshotUnusable(g.chain, g.wallet, g.mint, snap);
      if (skipped !== null) return { staled: [], why: "", skipped };
      const read = snap.read;
      let available: bigint;
      let why: string;
      if (!read.ok) {
        available = -1n;
        why = read.reason;
      } else if (read.expiresAt !== null && read.expiresAt <= now) {
        available = -1n;
        why = `the trading allowance expired at ${read.expiresAt}`;
      } else {
        const cap = read.delegatedAmount < read.balance ? read.delegatedAmount : read.balance;
        available = cap - unsettled;
        why = `delegated ${read.delegatedAmount}, balance ${read.balance}, unsettled ${unsettled}`;
      }
      const ids = ordersToStale(orders, available);
      if (ids.length === 0) return { staled: [], why };
      const r = await this.markStale(ids);
      if (r.status !== 200) throw new Error(`could not mark orders stale (status ${r.status})`);
      return { staled: ids, why };
    });
  }

  /**
   * The settlement worker found `match` settled on-chain by `txHash`: recorded in the
   * ledger, at the transaction's real landing slot, BEFORE the worker writes it to the
   * database (coverage-snapshot.ts). If that slot cannot be read (null, an error, or no
   * reader for the chain), nothing is recorded and `{ recorded: false }` tells the worker
   * to leave the match unsettled, so the exposure keeps counting it (E4a3b): no other
   * slot may stand in. Never throws; the worker logs the outcome.
   */
  async recordSettled(match: Match, txHash: string): Promise<LandingRecord> {
    const landing = this.deps.landingSlot?.[match.chain];
    if (!landing) return { recorded: false, why: `no landing slot reader for ${match.chain}` };
    let slot: bigint | null;
    try {
      slot = await landing(txHash);
    } catch (e) {
      return { recorded: false, why: e instanceof Error ? e.message : String(e) };
    }
    if (slot === null) return { recorded: false, why: "the RPC does not report the transaction's slot" };
    const { seller, buyer } = matchNeeds(match);
    this.ledger.record(match.chain, slot, [seller, buyer]);
    return { recorded: true, slot };
  }

  /** What a wallet's unsettled matches on (chain, mint) will still pull (database). */
  async unsettledOf(chain: ChainId, wallet: string, mint: string): Promise<bigint> {
    return asServiceRole(this.deps.db, (tx) => unsettledPulls(tx, chain, wallet, mint, this.catalog.dbAsset(chain, mint) ?? mint));
  }

  /**
   * Spec §3.5: takes orders out of the book because their on-chain delegation or balance
   * no longer covers them, and stores them `stale` (the settlement worker calls this
   * before settling). Terminal orders are left as they are.
   */
  async markStale(orderIds: readonly string[]): Promise<Reply> {
    return this.exclusive(async (tx) => {
      const events = orderIds.flatMap((id) => this.engine.markStale(id));
      await persistEvents(tx, this.engine, events);
      return { status: 200, body: { stale: events.length } };
    });
  }

  async submitOrder(body: unknown): Promise<Reply> {
    const fields = bodyFields(body, "intent");
    if ("status" in fields) return fields;
    let intent;
    try {
      intent = parseOrderIntent(fields.payload);
    } catch (e) {
      if (e instanceof IntentError) return error(400, e.code, e.message);
      throw e;
    }
    const chain = this.catalog.chains.get(intent.chain);
    if (!chain) return error(422, "chain_not_ready", `${intent.chain} is not configured`);
    // Signature checks are CPU work: done before taking the mutex.
    const admitted = await admitOrderIntent({
      intent,
      signature: fields.signature,
      orderId: this.deps.newOrderId(),
      now: this.deps.clock(),
      chain,
      webauthnOrigins: this.deps.webauthnOrigins ?? PRODUCTION_WEBAUTHN_ORIGINS,
    });
    if (!admitted.ok) return error(admissionStatus(admitted.reason), admitted.reason, admitted.detail);
    const { order } = admitted;
    let devices: Uint8Array[] | undefined;
    if (admitted.webauthn) {
      const checked = await this.checkPasskey(order.wallet, admitted.webauthn.publicKey);
      if ("refused" in checked) return checked.refused;
      devices = checked.passkeys;
    }

    // Spec §3.5: the new order must be covered on-chain, together with its wallet's other
    // orders and unsettled matches on the same mint, before it can enter the book. A
    // passkey-signed order is read through its Niara wallet's allowance (W5, W7), any
    // other through the chain's delegation reader. E4a3: the read starts now, outside
    // every lock; it is checked under the (chain, wallet, mint) lock, and the global
    // mutex is taken only for the book mutation.
    const checker = this.deps.coverage?.[order.chain];
    const aggregate = admitted.webauthn ? this.deps.niaraAllowances : this.deps.delegations?.[order.chain];
    const own = orderNeed({ ...order, remaining: order.quantity });
    const snapshot = aggregate ? this.readSnapshot(order.chain, order.wallet, own.mint, aggregate) : undefined;

    const admit = async (): Promise<Reply> => {
      // W6 first: orders of a removed passkey leave the book (and the W7 aggregate). Its
      // own transaction: the cancellation stands whether or not this order is admitted.
      if (devices) {
        const swept = await this.exclusive(async (tx) => {
          await this.cancelRemovedPasskeyOrders(tx, order.chain, order.wallet, devices);
          return { status: 200, body: {} };
        });
        if (swept.status !== 200) return swept;
      }
      if (aggregate) {
        const refused = await this.checkAggregate(order, aggregate, snapshot!);
        if (refused) return refused;
      }
      return this.matchAndPlace(admitted, checker);
    };
    return aggregate ? this.keyLocks.run(exposureKey(order.chain, order.wallet, own.mint), admit) : admit();
  }

  /** The database part of a submission, in one transaction: stale makers out, checks, match, write. */
  private async placeChecked(
    tx: Queryable,
    admitted: Extract<Awaited<ReturnType<typeof admitOrderIntent>>, { ok: true }>,
    now: number,
    stale: readonly string[],
  ): Promise<Reply> {
    const { order } = admitted;
    const staleEvents = stale.flatMap((id) => this.engine.markStale(id));
    await persistEvents(tx, this.engine, staleEvents);
    if (await findOrderByNonce(tx, order.chain, order.wallet, admitted.intent.nonce)) {
      return error(409, "duplicate_nonce", "this wallet already used this nonce on this chain");
    }
    const open = await countOpenOrders(tx, order.chain, order.wallet, now);
    if (open >= this.deps.maxOpenOrdersPerWallet) {
      return error(429, "too_many_open_orders", `at most ${this.deps.maxOpenOrdersPerWallet} open orders per wallet`);
    }
    const result = this.engine.place(order, now);
    if (!result.accepted) return error(422, result.reason);
    await persistPlacement(tx, this.engine, this.catalog, result, {
      nonce: admitted.intent.nonce,
      intentVersion: admitted.intent.version,
      intentSignature: admitted.signature,
      signatureScheme: admitted.scheme,
      ...(admitted.webauthn && { webauthn: admitted.webauthn }),
    });
    return {
      status: 201,
      body: {
        order: orderJson(result.order, cancelReasonOf(result.events, result.order.id)),
        matches: result.matches.map(matchJson),
      },
    };
  }

  async cancelOrder(body: unknown): Promise<Reply> {
    const fields = bodyFields(body, "cancel");
    if ("status" in fields) return fields;
    let cancel;
    try {
      cancel = parseCancelIntent(fields.payload);
    } catch (e) {
      if (e instanceof IntentError) return error(400, e.code, e.message);
      throw e;
    }
    const chain = this.catalog.chains.get(cancel.chain);
    if (!chain) return error(422, "chain_not_ready", `${cancel.chain} is not configured`);
    const admitted = await admitCancelIntent({
      cancel,
      signature: fields.signature,
      chain,
      webauthnOrigins: this.deps.webauthnOrigins ?? PRODUCTION_WEBAUTHN_ORIGINS,
    });
    if (!admitted.ok) return error(admissionStatus(admitted.reason), admitted.reason, admitted.detail);
    const c = admitted.cancel;
    const assertion = admitted.webauthn;
    // Any current device of the wallet may cancel its orders.
    if (assertion) {
      const checked = await this.checkPasskey(c.wallet, assertion.publicKey);
      if ("refused" in checked) return checked.refused;
    }

    return this.exclusive(async (tx) => {
      const found = await findOrderByNonce(tx, c.chain, c.wallet, c.nonce);
      if (!found) return error(404, "unknown_order", "no order of this wallet with this nonce on this chain");
      // A wallet signs with one scheme: a Niara wallet's orders and cancellations are all passkey-signed.
      if ((found.signatureScheme === "webauthn") !== (assertion !== undefined)) {
        return error(422, "wrong_signature_scheme", `the order was signed with ${found.signatureScheme}; its cancellation must be too`);
      }
      const result = this.engine.cancel(found.id, c.wallet);
      if (!result.cancelled) {
        // An order that was terminal before a restart is unknown to the engine.
        if (result.reason === "not_live" || result.reason === "unknown_order") {
          return error(409, "not_live", `the order is ${found.status}`);
        }
        return error(403, result.reason);
      }
      await persistEvents(tx, this.engine, result.events, new Set(), new Map([[found.id, admitted.signature]]));
      if (assertion) await insertWebAuthnAssertion(tx, found.id, "cancel", assertion);
      return { status: 200, body: { order: orderJson(result.order, "by_wallet") } };
    });
  }

  /** Public book: price levels only (no wallets, ids or nonces), matchable orders only. */
  async book(chainParam: string, assetParam: string): Promise<Reply> {
    if (!isChainId(chainParam)) return error(404, "unknown_chain");
    const chain: ChainId = chainParam;
    const asset = canonicalAddress(chain, assetParam);
    const market = asset === null ? undefined : this.catalog.markets.find((m) => m.chain === chain && m.asset === asset);
    if (!market || asset === null) return error(404, "unknown_market");
    // A synchronous engine read: a consistent view without the mutex.
    const b = this.engine.book(chain, asset, this.deps.clock());
    const level = (l: { price: bigint; quantity: bigint; orders: number }) => ({
      price: l.price.toString(),
      quantity: l.quantity.toString(),
      orders: l.orders,
    });
    return {
      status: 200,
      body: {
        chain,
        asset,
        assetClass: market.assetClass,
        status: market.status,
        lotSize: market.lotSize.toString(),
        quoteAsset: market.quoteAsset,
        minOrderNotional: market.minOrderNotional.toString(),
        bids: b.bids.map(level),
        asks: b.asks.map(level),
      },
    };
  }

  /**
   * The settlement worker gives up on a match (spec §5 gap: failed after both orders
   * were filled). In one transaction: the match and its settlement become `failed`, the
   * at-fault side's quantity is voided (order stale), the other side's released and
   * returned to the book (`MatchingEngine.reverse`), with one audit row per order.
   */
  async failMatch(failed: FailedMatch): Promise<Reply> {
    return this.mutex.run(async () => {
      const { match } = failed;
      if (!this.engine.getOrder(match.buyOrderId) || !this.engine.getOrder(match.sellOrderId)) {
        // Not fatal: nothing changed. The worker leaves the match for a later run.
        this.deps.log?.("fail_match_unknown_orders", { matchId: match.id });
        return error(409, "unknown_orders", "the engine does not hold both orders of this match");
      }
      return this.inTransaction(async (tx) => {
        const removed = failed.passkeysRemoved ?? [];
        // W6: the removed passkeys' live orders leave the book first, so the reversal's
        // innocent side cannot match one of them again.
        const cancelled: Extract<EngineEvent, { type: "order_cancelled" }>[] = [];
        for (const r of removed) {
          for (const id of await livePasskeyOrders(tx, match.chain, r.wallet, r.publicKey)) {
            cancelled.push(...this.engine.cancelUnsigned(id, "passkey_removed"));
          }
        }
        await persistEvents(tx, this.engine, cancelled);
        const result = this.engine.reverse(match, failed.fault, this.deps.clock());
        await persistReversal(tx, this.engine, this.catalog, failed, result);
        // An order of this match that the reversal left stale (it was filled): cancelled too.
        const after = removed.flatMap((r) =>
          [match.buyOrderId, match.sellOrderId]
            .filter((id) => this.engine.getOrder(id)?.wallet === r.wallet)
            .flatMap((id) => this.engine.cancelUnsigned(id, "passkey_removed")),
        );
        await persistEvents(tx, this.engine, after);
        // E4a3h: a match refused for a changed settlement program left its orders stale (fault
        // none): they can never settle where they were signed to, so they are cancelled now.
        await this.cancelSettlementChanged(tx, "failed_match");
        this.deps.log?.("match_failed", {
          matchId: match.id,
          fault: failed.fault,
          reversals: result.reversals.map((r) => ({ orderId: r.orderId, kind: r.kind, quantity: r.quantity.toString() })),
          rematched: result.matches.map((m) => m.id),
          ...(removed.length > 0 && { passkeyRemovedCancelled: [...cancelled, ...after].map((e) => e.orderId) }),
        });
        return {
          status: 200,
          body: {
            reversals: result.reversals.map((r) => ({ ...r, quantity: r.quantity.toString() })),
            matches: result.matches.map(matchJson),
            ...(removed.length > 0 && { cancelled: [...cancelled, ...after].map((e) => e.orderId) }),
          },
        };
      });
    });
  }

  /**
   * A match's settlement state: public fields only (no wallets). Match ids are random
   * UUID v4s, handed to the two parties in the order responses.
   */
  async settlementStatus(matchId: string): Promise<Reply> {
    if (!isUuidV4(matchId)) return error(404, "unknown_match");
    const row = await asServiceRole(this.deps.db, (tx) => loadSettlement(tx, matchId));
    if (!row) return error(404, "unknown_match");
    return {
      status: 200,
      body: {
        matchId: row.matchId,
        status: row.matchStatus,
        settlement: row.status === null ? null : { status: row.status, attempts: row.attempts, txHash: row.txHash, error: row.error },
      },
    };
  }

  /**
   * A wallet's orders on one chain, every status, newest first (`?chain=&wallet=&limit=&before=`).
   * TESTNET: public by wallet address, no sign-in (see docs/decisions.md: a mainnet
   * deployment must require the wallet's sign-in, because a wallet's open orders and
   * nonces help front-running).
   */
  async walletOrders(query: Readonly<Record<string, string | undefined>>): Promise<Reply> {
    const who = chainAndWallet(query);
    if ("status" in who) return who;
    const page = parsePage(query);
    if ("status" in page) return page;
    const rows = await asServiceRole(this.deps.db, (tx) => listWalletOrders(tx, who.chain, who.wallet, page));
    return { status: 200, body: { chain: who.chain, wallet: who.wallet, orders: rows.map(storedOrderJson), next: nextCursor(rows, page) } };
  }

  /**
   * One order's current state from the database (any status, also orders the engine no
   * longer holds after a restart), with its matches and their settlements, oldest first.
   * Order ids are random UUID v4s, handed to the wallet in the placement response.
   */
  async orderStatus(orderId: string): Promise<Reply> {
    if (!isUuidV4(orderId)) return error(404, "unknown_order");
    const found = await asServiceRole(this.deps.db, async (tx) => {
      const order = await loadStoredOrder(tx, orderId);
      return order === null ? null : { order, matches: await listOrderMatches(tx, orderId) };
    });
    if (!found) return error(404, "unknown_order");
    return {
      status: 200,
      body: {
        order: storedOrderJson(found.order),
        matchIds: found.matches.map((m) => m.id),
        matches: found.matches.map(matchHistoryJson),
      },
    };
  }

  /**
   * A wallet's matches on one chain, newest first (`?chain=&wallet=&limit=&before=`), each
   * with the wallet's side, role and order, and the settlement as `GET /v1/matches/:id`
   * reports it (status, attempts, tx hash, error). No counterparty wallet. TESTNET:
   * unsigned, like `walletOrders`.
   */
  async walletMatches(query: Readonly<Record<string, string | undefined>>): Promise<Reply> {
    const who = chainAndWallet(query);
    if ("status" in who) return who;
    const page = parsePage(query);
    if ("status" in page) return page;
    const rows = await asServiceRole(this.deps.db, (tx) => listWalletMatches(tx, who.chain, who.wallet, page));
    const matches = rows.map((m) => {
      const side = m.buyer === who.wallet ? "buy" : "sell";
      const orderId = side === "buy" ? m.buyOrderId : m.sellOrderId;
      return { matchId: m.id, side, role: orderId === m.makerOrderId ? "maker" : "taker", orderId, ...matchHistoryJson(m) };
    });
    return { status: 200, body: { chain: who.chain, wallet: who.wallet, matches, next: nextCursor(rows, page) } };
  }

  /**
   * Settled trades of one market, newest first (`?limit=&before=&since=`), for the trade
   * history and candles: time, price, quantity, taker side, tx hash. Only matches
   * confirmed on-chain; no wallets, no order ids. Pages of up to 500; `since` (unix
   * seconds) keeps trades matched at or after it.
   */
  async trades(chainParam: string, assetParam: string, query: Readonly<Record<string, string | undefined>>): Promise<Reply> {
    if (!isChainId(chainParam)) return error(404, "unknown_chain");
    const chain: ChainId = chainParam;
    const asset = canonicalAddress(chain, assetParam);
    const stored = asset === null ? undefined : this.catalog.dbAsset(chain, asset);
    if (asset === null || stored === undefined) return error(404, "unknown_market");
    const page = parsePage(query, 500);
    if ("status" in page) return page;
    const sinceRaw = query["since"];
    if (sinceRaw !== undefined && !/^[0-9]{1,12}$/.test(sinceRaw)) return error(400, "invalid_since", "since must be unix seconds");
    const since = sinceRaw === undefined ? null : Number(sinceRaw);
    const rows = await asServiceRole(this.deps.db, (tx) => listTrades(tx, chain, stored, page, since));
    return {
      status: 200,
      body: {
        chain,
        asset,
        trades: rows.map((t) => ({
          matchId: t.id,
          sequence: t.seq,
          price: t.price.toString(),
          quantity: t.quantity.toString(),
          lotSize: t.lotSize.toString(),
          paymentAmount: t.paymentAmount.toString(),
          takerSide: t.takerSide,
          matchedAt: t.matchedAt,
          settledAt: t.settledAt,
          txHash: t.txHash,
        })),
        next: rows.length === page.limit ? rows[rows.length - 1]!.seq : null,
      },
    };
  }

  /**
   * The chains and their tradable markets, from the service's catalog (as last read from
   * `chains` and `listings`): per chain its CAIP-2 id, settlement program, quote asset
   * (with its decimals and on-chain metadata when listed), minimum notional, intent
   * validity, whether orders are accepted (program and quote asset configured) and
   * whether matches are settled (`settlementEnabled`: the worker runs with an adapter for
   * the chain); per market (approved equity listings) its asset, decimals, lot size and
   * on-chain symbol and name. No database read.
   */
  markets(): Reply {
    const settling = new Set(this.deps.settlementChains?.() ?? []);
    const chains = CHAIN_IDS.map((id) => {
      const info = CHAINS[id];
      const config = this.catalog.chains.get(id);
      const listings = this.catalog.listings.filter((l) => l.chain === id);
      const quote = config?.quoteAsset ? listings.find((l) => l.asset === config.quoteAsset) : undefined;
      return {
        id,
        kind: info.kind,
        caip2: info.caip2,
        evmChainId: info.evmChainId,
        settlementProgram: config?.settlementProgram ?? null,
        quoteAsset:
          config?.quoteAsset == null
            ? null
            : {
                asset: config.quoteAsset,
                assetDecimals: quote?.assetDecimals ?? null,
                symbol: quote?.symbol ?? null,
                name: quote?.name ?? null,
              },
        minOrderNotional: (config?.minOrderNotional ?? 0n).toString(),
        maxIntentValiditySecs: config?.maxIntentValiditySecs ?? null,
        ordersAccepted: config !== undefined && config.settlementProgram !== null && config.quoteAsset !== null,
        settlementEnabled: settling.has(id),
        markets: listings
          .filter((l) => l.assetClass === "equity" && l.status === "approved")
          .map((l) => ({
            asset: l.asset,
            symbol: l.symbol,
            name: l.name,
            assetDecimals: l.assetDecimals,
            lotSize: l.lotSize.toString(),
            status: l.status,
          })),
      };
    });
    return { status: 200, body: { testnet: true, chains } };
  }

  /** Takes every order that is no longer matchable out of the books and stores it expired. */
  async sweepExpired(): Promise<Reply> {
    return this.exclusive(async (tx) => {
      const events = this.engine.expire(this.deps.clock());
      await persistEvents(tx, this.engine, events);
      return { status: 200, body: { expired: events.length } };
    });
  }

  /** Re-reads chains and listings (status, minimum notional, USDT, program). */
  async refreshMarkets(): Promise<Reply> {
    return this.exclusive(async (tx) => {
      const catalog = buildCatalog(await loadChains(tx), await loadListings(tx));
      for (const m of catalog.markets) {
        try {
          this.engine.upsertMarket(m);
        } catch (e) {
          // A lot size change while orders rest is refused: the old market stays.
          this.deps.log?.("market_not_updated", { chain: m.chain, asset: m.asset, error: (e as Error).message });
        }
      }
      this.catalog = catalog;
      this.logSkipped();
      // E4a3h: a row that names a new settlement program cancels the orders of the old one.
      await this.cancelSettlementChanged(tx, "refresh");
      return { status: 200, body: { markets: catalog.markets.length } };
    });
  }

  private logSkipped(): void {
    for (const s of this.catalog.skipped) this.deps.log?.("listing_skipped", { ...s });
  }
}
