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
import { aggregateShortfall, orderNeed, type CoverageChecker, type DelegationReader } from "../solana/coverage.ts";
import { buildCatalog, canonicalAddress, type Catalog } from "./catalog.ts";
import { persistEvents, persistPlacement, persistReversal } from "./persist.ts";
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

export class OrderService {
  private readonly mutex = new Mutex();
  private failed = false;
  private readonly deps: OrderServiceDeps;
  private readonly engine: MatchingEngine;
  private catalog: Catalog;

  // No parameter properties: Node runs this file with type stripping only.
  private constructor(deps: OrderServiceDeps, engine: MatchingEngine, catalog: Catalog) {
    this.deps = deps;
    this.engine = engine;
    this.catalog = catalog;
  }

  /**
   * Starts the service on `db`: checks the service role, takes the single-instance
   * advisory lock (refuses to start if another instance holds it), and rebuilds the
   * engine from the database.
   */
  static async start(deps: OrderServiceDeps): Promise<OrderService> {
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
    deps.log?.("service_started", { openOrders: engine.exportState().orders.length, markets: catalog.markets.length });
    return service;
  }

  /** The admission config of a chain, as last read from `chains`. */
  chainConfig(chain: ChainId) {
    return this.catalog.chains.get(chain);
  }

  /** Engine state, for tests and diagnostics. */
  state() {
    return this.engine.exportState();
  }

  /** Runs `fn` under the mutex and in one service_role transaction; any failure is fatal. */
  private async exclusive(fn: (tx: Queryable) => Promise<Reply>): Promise<Reply> {
    return this.mutex.run(() => this.inTransaction(fn));
  }

  /** One service_role transaction (caller holds the mutex); any failure is fatal. */
  private async inTransaction(fn: (tx: Queryable) => Promise<Reply>): Promise<Reply> {
    if (this.failed) return error(503, "unavailable", "the service stopped after a database failure");
    try {
      return await asServiceRole(this.deps.db, fn);
    } catch (e) {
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
   * still pull, together. Caller holds the mutex.
   */
  private async committed(tx: Queryable, chain: ChainId, wallet: string, mint: string, now: number): Promise<bigint> {
    const resting = this.engine
      .restingOrdersOf(chain, wallet, now)
      .map(orderNeed)
      .filter((n) => n.mint === mint)
      .reduce((sum, n) => sum + n.amount, 0n);
    return resting + (await unsettledPulls(tx, chain, wallet, mint, this.catalog.dbAsset(chain, mint) ?? mint));
  }

  /**
   * Aggregate coverage at admission (spec §3.5; W5, W7 for Niara wallets; E4a2 for every
   * scheme): the wallet's approval on the mint the order spends (a sell: the asset; a buy:
   * the payment asset) must cover, together, its live orders (engine), its unsettled
   * matches (database) and this order: `total <= min(delegated, balance)`; an expiring
   * approval (Niara wallets) must also outlast the order. The book and the database are
   * read before the chain: a settlement landing in between is then counted twice
   * (refused), never missed. Caller holds the mutex.
   */
  private async checkAggregate(order: OrderInput, now: number, reader: DelegationReader): Promise<Reply | null> {
    const own = orderNeed({ ...order, remaining: order.quantity });
    let committed: bigint;
    let read;
    try {
      committed = await asServiceRole(this.deps.db, (tx) => this.committed(tx, order.chain, order.wallet, own.mint, now));
      read = await reader.read(order.wallet, own.mint);
    } catch (e) {
      this.deps.log?.("aggregate_check_failed", { chain: order.chain, error: e instanceof Error ? e.message : String(e) });
      return error(503, "chain_unavailable", "could not read the wallet's on-chain approval; try again");
    }
    if (!read.ok) return error(422, "allowance_not_covered", read.reason);
    const short = aggregateShortfall(read, { now, validUntil: order.expiresAt, total: committed + own.amount });
    return short ? error(422, short.code, short.detail) : null;
  }

  /**
   * Spec §3.5, before matching: checks on-chain the resting orders `order` would trade
   * with, best first, until their covered quantity reaches the order's (in rounds of 50,
   * at most 5). Returns the ids of those whose delegation or balance no longer covers
   * them. Throws on RPC trouble. Caller holds the mutex.
   */
  private async uncoveredMakers(order: OrderInput, now: number, checker: CoverageChecker): Promise<string[]> {
    const checked = new Set<string>();
    const stale: string[] = [];
    let covered = 0n;
    for (let round = 0; round < 5 && covered < order.quantity; round++) {
      const candidates = this.engine.crossingOrders(order, now, 50, checked);
      if (candidates.length === 0) break;
      const results = await checker.check(candidates.map(orderNeed));
      candidates.forEach((c, i) => {
        checked.add(c.id);
        // An iceberg is counted for its visible slice only: its refreshed slices go behind
        // the orders resting after it, which this order may reach first.
        if (results[i] === null) covered += c.visibleQuantity ?? c.remaining;
        else {
          stale.push(c.id);
          this.deps.log?.("order_not_covered", { orderId: c.id, reason: results[i] });
        }
      });
    }
    return stale;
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

  /** The resting orders still matchable now, in every market (engine, under the mutex). */
  async restingOrders(): Promise<OrderView[]> {
    return this.mutex.run(async () => this.engine.restingOrders(this.deps.clock()));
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
    // orders and unsettled matches on the same mint, before it can enter the book (below,
    // under the mutex). A passkey-signed order is read through its Niara wallet's
    // allowance (W5, W7), any other through the chain's delegation reader.
    const checker = this.deps.coverage?.[order.chain];
    const aggregate = admitted.webauthn ? this.deps.niaraAllowances : this.deps.delegations?.[order.chain];

    return this.mutex.run(async () => {
      const now = this.deps.clock();
      // W6 first: orders of a removed passkey leave the book (and the W7 aggregate). Its
      // own transaction: the cancellation stands whether or not this order is admitted.
      if (devices) {
        const swept = await this.inTransaction(async (tx) => {
          await this.cancelRemovedPasskeyOrders(tx, order.chain, order.wallet, devices);
          return { status: 200, body: {} };
        });
        if (swept.status !== 200) return swept;
      }
      if (aggregate) {
        const refused = await this.checkAggregate(order, now, aggregate);
        if (refused) return refused;
      }
      let stale: string[] = [];
      if (checker) {
        try {
          stale = await this.uncoveredMakers(order, now, checker);
        } catch (e) {
          this.deps.log?.("coverage_check_failed", { error: e instanceof Error ? e.message : String(e) });
          return error(503, "chain_unavailable", "could not check the resting orders' on-chain delegations; try again");
        }
      }
      return this.inTransaction((tx) => this.placeChecked(tx, admitted, now, stale));
    });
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
    return this.mutex.run(async () => {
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
    });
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
      return { status: 200, body: { markets: catalog.markets.length } };
    });
  }

  private logSkipped(): void {
    for (const s of this.catalog.skipped) this.deps.log?.("listing_skipped", { ...s });
  }
}
