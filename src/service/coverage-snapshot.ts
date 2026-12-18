import { CHAINS, type ChainId } from "../chains.ts";
import { canonicalAddress } from "./catalog.ts";

/**
 * Chain reads out of the global matching lock (E4a3). TESTNET ONLY.
 *
 * Admission and the coverage sweep read a wallet's on-chain approval on a mint
 * (delegation or allowance, balance) WITHOUT holding the service's global mutex: the read
 * is tagged with the slot (Solana) or block (EVM) it reflects. The aggregate is then
 * recomputed and checked against that snapshot under a per-(chain, wallet, mint) lock
 * (`KeyedMutex`), and the global mutex is held only for the book mutation and its
 * database write.
 *
 * Why the snapshot cannot miss a pull (no time-of-check/time-of-use gap). What the
 * wallet's live orders and unsettled matches on the mint may pull ("exposure") changes in
 * three ways while the snapshot is in flight:
 *
 * - New orders of the same (wallet, mint): serialized by the key lock; any admitted
 *   before ours is in the recomputed exposure.
 * - Fills (another wallet's order matches one of ours): need moves from a resting order
 *   to an unsettled match leg (never up: a buy pays at most its limit price). Counted.
 * - Settlements: the pull lands on-chain, then the worker records the match settled, and
 *   it leaves the exposure. If it landed after the snapshot's slot, the snapshot still
 *   holds the tokens and the exposure no longer counts them: a miss. So the worker calls
 *   `SettlementLedger.record` with the transaction's landing slot BEFORE it writes the
 *   database, and admission (1) reads the chain at a slot at least the ledger's
 *   `settledSlot` (every settlement recorded before the read is then in the snapshot),
 *   and (2) under the key lock, re-reads if a settlement touching the key was recorded
 *   since (`changedSince`).
 *
 *   The landing slot must be the real one (E4a3b). When it cannot be read (the RPC
 *   answers null or fails), nothing stands in for it: no slot seen so far is known to be
 *   at or after the landing, and a lower stand-in would let a lagging node's snapshot,
 *   taken between the stand-in and the landing, still hold the settled tokens while the
 *   database no longer counted the leg. The worker then leaves the match unsettled in the
 *   database (still in the exposure) and reads the slot again on its next poll
 *   (`LandingRecord`, src/worker/worker.ts).
 *
 * A snapshot older than `maxLagSlots` behind the newest slot seen on the chain, or older
 * than `maxAgeMs`, is read again too. After a bounded number of reads the order is
 * refused (503 chain_unavailable); nothing is ever admitted on a snapshot that failed
 * these checks.
 *
 * Atomicity of the exposure read (E4a3b). The exposure has two halves: the wallet's
 * resting orders (the engine, in memory) and its unsettled match legs (the database).
 * `OrderService.committed` reads the engine synchronously and the database with an
 * awaited query, WITHOUT the global mutex, so a placement can run while it reads. A fill
 * moves a need from one half to the other: the engine changes first (`engine.place`),
 * the match row is written after. Read between the two, the need would be in neither
 * half: an under-count. Two properties together rule that out:
 *
 * 1. The database is serialized (`Database.serialized`, required by the OrderService
 *    constructor): one connection, and a query or transaction called while another
 *    transaction is open waits until that one has committed or rolled back
 *    (src/db/pg.ts queues every call; PGlite in the tests locks the same way).
 * 2. Every engine mutation runs inside a transaction callback (`exclusive` or
 *    `inTransaction` in order-service.ts), together with the writes of its outcome; and
 *    the exposure is read inside a transaction callback too (`committed` runs in
 *    `asServiceRole`; so does the sweep's read in `staleUncovered`).
 *
 * So the exposure read and a mutation each hold the connection from start to end, and
 * one runs wholly before the other. A mutation either committed before the read began
 * (the engine and the rows both show it) or starts after the read ended (neither does).
 * Either way each need is counted once. An engine read outside a transaction, a
 * database that runs queries concurrently (a pool, or the transaction pooler), or an
 * engine call made before `inTransaction` would break this.
 *
 * The mutations, all inside `exclusive` / `inTransaction`: placement (`placeChecked`:
 * stale makers out, `place`), cancellation (`cancelOrder`), `markStale` (the sweep's
 * coverage verdicts), expiry (`sweepExpired`), the W6 cancellations
 * (`cancelRemovedPasskeyOrders` at admission, `cancelOrphanedPasskeyOrders` for the
 * re-check endpoint and the sweep, the passkey cancels in `failMatch`), match reversal
 * (`failMatch`), and market updates (`refreshMarkets`). The rebuild (`rebuildEngine`)
 * reads the database in one transaction and fills a new engine before any `OrderService`
 * exists, so nothing can read the exposure while it runs. docs/decisions.md has the
 * same list.
 */

/** Serializes async work per key; different keys never wait on each other. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    // The last one out removes the key: the map holds only keys with work queued.
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Keys with work running or queued (tests, diagnostics). */
  get size(): number {
    return this.tails.size;
  }
}

/** The key of a wallet's exposure on one mint: canonical spellings, so the worker's and the engine's agree. */
export function exposureKey(chain: ChainId, wallet: string, mint: string): string {
  return `${chain}|${canonicalAddress(chain, wallet) ?? wallet}|${canonicalAddress(chain, mint) ?? mint}`;
}

/** A point in the ledger, taken before a snapshot is read. */
export interface LedgerMark {
  /** Settlements recorded on the chain so far. */
  epoch: number;
  /** The chain must be read at this slot or later. */
  minSlot: bigint;
}

interface ChainLedger {
  epoch: number;
  /** Highest landing slot of a recorded settlement. */
  settledSlot: bigint;
  /** Highest slot or block any snapshot or settlement has reported (the lag reference). */
  headSlot: bigint;
  /** Per exposure key: the epoch of its last settlement, and when (ms) it was recorded. */
  lastSettled: Map<string, { epoch: number; atMs: number }>;
}

/**
 * Settlements as the snapshot check needs them, per chain. In memory: the worker runs in
 * the order service process (one instance, advisory lock), and a restart has no admission
 * in flight. On start, `observe` with the chain's current slot (main.ts): every
 * settlement recorded before the restart landed at or before it.
 */
export class SettlementLedger {
  private readonly chains = new Map<ChainId, ChainLedger>();
  private readonly retainMs: number;
  private readonly nowMs: () => number;

  /** `retainMs`: how long a key's last settlement is kept; longer than any snapshot may live. */
  constructor(options: { retainMs: number; nowMs: () => number }) {
    this.retainMs = options.retainMs;
    this.nowMs = options.nowMs;
  }

  private of(chain: ChainId): ChainLedger {
    let c = this.chains.get(chain);
    if (!c) this.chains.set(chain, (c = { epoch: 0, settledSlot: 0n, headSlot: 0n, lastSettled: new Map() }));
    return c;
  }

  mark(chain: ChainId): LedgerMark {
    const c = this.of(chain);
    return { epoch: c.epoch, minSlot: c.settledSlot };
  }

  /**
   * At start: the chain's current slot. Every settlement recorded before a restart landed
   * at or before it, so snapshots are read at that slot or later.
   */
  started(chain: ChainId, slot: bigint): void {
    const c = this.of(chain);
    if (slot > c.settledSlot) c.settledSlot = slot;
    if (slot > c.headSlot) c.headSlot = slot;
  }

  /** A slot or block the chain reported (snapshots, the start-up read). */
  observe(chain: ChainId, slot: bigint): void {
    const c = this.of(chain);
    if (slot > c.headSlot) c.headSlot = slot;
  }

  headSlot(chain: ChainId): bigint {
    return this.of(chain).headSlot;
  }

  /**
   * The worker found a match settled on-chain, landed at `slot`: its real landing slot,
   * never a stand-in (an unknown slot is not recorded at all; see above). Call BEFORE the
   * database records it settled.
   */
  record(chain: ChainId, slot: bigint, legs: readonly { wallet: string; mint: string }[]): void {
    const c = this.of(chain);
    if (slot > c.settledSlot) c.settledSlot = slot;
    if (slot > c.headSlot) c.headSlot = slot;
    c.epoch += 1;
    const now = this.nowMs();
    for (const l of legs) {
      const key = exposureKey(chain, l.wallet, l.mint);
      c.lastSettled.delete(key); // re-inserted: Map order = oldest first
      c.lastSettled.set(key, { epoch: c.epoch, atMs: now });
    }
    // Entries older than any live snapshot can be: a snapshot is refused past maxAgeMs.
    for (const [key, v] of c.lastSettled) {
      if (now - v.atMs <= this.retainMs) break;
      c.lastSettled.delete(key);
    }
  }

  /** True if a settlement touching (wallet, mint) was recorded after `mark` was taken. */
  changedSince(chain: ChainId, wallet: string, mint: string, mark: LedgerMark): boolean {
    const last = this.of(chain).lastSettled.get(exposureKey(chain, wallet, mint));
    return last !== undefined && last.epoch > mark.epoch;
  }
}

/**
 * What `OrderService.recordSettled` reports to the worker: the settlement is in the ledger
 * at its landing slot, and the database may now record it settled; or its landing slot is
 * unknown, nothing was recorded, and the match must stay unsettled in the database.
 */
export type LandingRecord = { recorded: true; slot: bigint } | { recorded: false; why: string };

/** How old a snapshot may be when it is checked. */
export interface SnapshotLimits {
  /** Slots (Solana) or blocks (EVM) behind the newest one seen on its chain. */
  maxLagSlots: (chain: ChainId) => number;
  /** Wall-clock age. */
  maxAgeMs: number;
  /** Chain reads per check at most, the first included. */
  maxReads: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = {
  // Solana: 150 slots, about 60 s at 400 ms. EVM: 30 blocks.
  maxLagSlots: (chain) => (CHAINS[chain].kind === "solana" ? 150 : 30),
  maxAgeMs: 30_000,
  maxReads: 3,
};

/** Why a snapshot must be read again, or null when it may be used. */
export function snapshotStale(
  s: { chain: ChainId; slot: bigint | undefined; readAtMs: number },
  now: { ms: number; headSlot: bigint },
  limits: SnapshotLimits,
): string | null {
  if (now.ms - s.readAtMs > limits.maxAgeMs) return `read ${now.ms - s.readAtMs} ms ago (at most ${limits.maxAgeMs})`;
  if (s.slot !== undefined && now.headSlot - s.slot > BigInt(limits.maxLagSlots(s.chain))) {
    return `${now.headSlot - s.slot} slots behind the newest seen (at most ${limits.maxLagSlots(s.chain)})`;
  }
  return null;
}

/**
 * The orders to take out so that the rest fits `available` (what the approval still
 * covers once the unsettled legs are counted): newest (highest seq) first, until the
 * remaining needs sum to at most `available`. Every order when `available` < 0.
 */
export function ordersToStale(orders: readonly { id: string; seq: number; need: bigint }[], available: bigint): string[] {
  const newestFirst = [...orders].sort((a, b) => b.seq - a.seq);
  let total = newestFirst.reduce((sum, o) => sum + o.need, 0n);
  const out: string[] = [];
  for (const o of newestFirst) {
    if (total <= available) break;
    out.push(o.id);
    total -= o.need;
  }
  return out;
}
