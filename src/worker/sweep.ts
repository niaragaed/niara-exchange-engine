import type { ChainId } from "../chains.ts";
import type { PasskeySignedOrder } from "../db/repository.ts";
import type { OrderView } from "../engine/engine.ts";
import type { LedgerMark } from "../service/coverage-snapshot.ts";
import { NIARA_WALLET_CHAIN, type CoverageVerdict, type Reply } from "../service/order-service.ts";
import type { AllowanceReader } from "../solana/allowance.ts";
import { orderNeed, type DelegationRead, type DelegationReader } from "../solana/coverage.ts";
import { MAX_WALLETS_PER_READ, type NiaraWalletDirectory } from "../solana/niara-wallet.ts";
import { scrubUrls } from "./worker.ts";
import { InFlight } from "../service/in-flight.ts";

/**
 * The periodic sweep (E4a2): a backstop for the passkey re-check endpoint and for
 * coverage that drifts after admission. TESTNET ONLY. Runs in the order service process,
 * which owns the engine state, every SWEEP_SECS; one run at a time.
 *
 * 1. Passkeys (W6): the wallets with live passkey-signed orders are read on-chain in
 *    batches of at most 100 (one `getMultipleAccounts` each); each order whose signing
 *    passkey is no longer a device of its wallet is cancelled (`passkey_removed`).
 * 2. Coverage drift (spec §3.5): for each (chain, wallet, mint) with resting orders, the
 *    aggregate of the admission check is recomputed: the needs of the resting orders
 *    plus the unsettled match legs must fit min(delegated amount, balance), and an
 *    expiring allowance (Niara wallets) must not have expired. If it no longer fits
 *    (delegation revoked or expired, balance moved), orders become `stale`, from the
 *    NEWEST to the OLDEST, until the rest fits. Unsettled matches are not touched: the
 *    re-check before settlement handles them. E4a3: the chain is read outside every
 *    lock, tagged with its slot; the orders and unsettled legs are recomputed and checked
 *    against it under the (chain, wallet, mint) lock (`OrderService.staleUncovered`); a
 *    snapshot during which a settlement of that key was recorded, or too old, changes
 *    nothing this run (logged `sweep_snapshot_skipped`).
 *
 * Fail-safe: a chain read that fails changes nothing for those wallets (logged). The RPC
 * requests of one run are bounded (`maxRpcCalls`): at the cap the run stops reading and
 * logs it; the coverage groups are visited round-robin across runs, so a capped run does
 * not starve the same groups every time. One `sweep` log line per run. No URLs or keys
 * in the logs.
 */

/** The order service, as the sweep uses it. */
export interface SweepService {
  passkeySignedOrders(): Promise<PasskeySignedOrder[]>;
  restingOrders(): Promise<OrderView[]>;
  cancelOrphanedPasskeyOrders(
    orders: readonly PasskeySignedOrder[],
    devices: ReadonlyMap<string, readonly Uint8Array[] | null>,
    source: "sweep",
  ): Promise<Reply>;
  coverageMark(chain: ChainId): LedgerMark;
  staleUncovered(g: { chain: ChainId; wallet: string; mint: string }, snap: { read: DelegationRead; mark: LedgerMark; readAtMs: number }): Promise<CoverageVerdict>;
}

export interface SweepOptions {
  service: SweepService;
  /** Niara Wallet devices (passkey phase). Absent: no passkey phase. */
  niaraWallets?: NiaraWalletDirectory;
  /** Aggregate readers (coverage phase), as at admission; absent (DELEGATE_CHECK off): no coverage phase. */
  niaraAllowances?: AllowanceReader;
  delegations?: Partial<Record<ChainId, DelegationReader>>;
  /** RPC requests one run may make at most. */
  maxRpcCalls: number;
  /** Unix seconds. */
  clock: () => number;
  /** Milliseconds, for the duration. */
  nowMs: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export interface SweepSummary {
  wallets_checked: number;
  rpc_calls: number;
  orders_cancelled: number;
  orders_staled: number;
  duration_ms: number;
  errors: number;
  rpc_cap_reached: boolean;
}

export { ordersToStale } from "../service/coverage-snapshot.ts";

const errorText = (e: unknown) => scrubUrls(e instanceof Error ? e.message : String(e));

export class Sweeper {
  private readonly o: SweepOptions;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  /** Where the next run starts in the sorted coverage groups (round-robin under the cap). */
  private cursor = 0;
  /** `runOnce` while it runs; `close` waits for it (E4a3c). */
  private readonly work = new InFlight("sweep");

  constructor(options: SweepOptions) {
    if (!Number.isInteger(options.maxRpcCalls) || options.maxRpcCalls < 1) throw new RangeError("maxRpcCalls must be a positive integer");
    this.o = options;
  }

  /** Runs every `intervalMs`, the first run one interval after the start. */
  start(intervalMs: number): void {
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Stops the timer, refuses new runs (`ClosedError`), then waits at most `timeoutMs` for
   * the running one (`DrainTimeoutError` past it). Its writes go through the order
   * service, which refuses them once the service itself is closed.
   */
  async close(timeoutMs: number): Promise<void> {
    this.stop();
    await this.work.close(timeoutMs);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (e) {
      this.o.log?.("sweep_error", { error: errorText(e) });
    } finally {
      this.running = false;
    }
  }

  /** One run: passkeys, then coverage drift. Logs and returns its summary. */
  async runOnce(): Promise<SweepSummary> {
    return this.work.run("runOnce", () => this.run());
  }

  private async run(): Promise<SweepSummary> {
    const started = this.o.nowMs();
    const s: SweepSummary = { wallets_checked: 0, rpc_calls: 0, orders_cancelled: 0, orders_staled: 0, duration_ms: 0, errors: 0, rpc_cap_reached: false };
    const checked = new Set<string>();
    try {
      await this.passkeys(s, checked);
      await this.coverage(s, checked);
    } catch (e) {
      s.errors += 1;
      this.o.log?.("sweep_error", { error: errorText(e) });
    }
    s.wallets_checked = checked.size;
    s.duration_ms = this.o.nowMs() - started;
    this.o.log?.("sweep", { ...s });
    return s;
  }

  /** Whether `calls` more requests fit the run's budget; at the cap, logs once and says no. */
  private budget(s: SweepSummary, calls: number, phase: string, left: number): boolean {
    if (s.rpc_calls + calls <= this.o.maxRpcCalls) return true;
    if (!s.rpc_cap_reached) {
      s.rpc_cap_reached = true;
      this.o.log?.("sweep_rpc_cap_reached", { cap: this.o.maxRpcCalls, rpc_calls: s.rpc_calls, phase, skipped: left });
    }
    return false;
  }

  private async passkeys(s: SweepSummary, checked: Set<string>): Promise<void> {
    const directory = this.o.niaraWallets;
    if (!directory) return;
    // Read from the database BEFORE the chain (see OrderService.cancelOrphanedPasskeyOrders).
    const orders = await this.o.service.passkeySignedOrders();
    const wallets = [...new Set(orders.map((o) => o.wallet))].sort();
    const devices = new Map<string, Uint8Array[] | null>();
    for (let i = 0; i < wallets.length; i += MAX_WALLETS_PER_READ) {
      const batch = wallets.slice(i, i + MAX_WALLETS_PER_READ);
      if (!this.budget(s, 1, "passkeys", wallets.length - i)) break;
      s.rpc_calls += 1;
      try {
        const read = await directory.passkeysOfMany(batch);
        for (const [w, keys] of read) {
          devices.set(w, keys);
          checked.add(`${NIARA_WALLET_CHAIN}:${w}`);
        }
        // Wallet accounts in a layout this engine cannot read: left alone (fail-safe).
        const unreadable = batch.filter((w) => !read.has(w));
        if (unreadable.length > 0) {
          s.errors += 1;
          this.o.log?.("sweep_read_failed", { phase: "passkeys", wallets: unreadable.length, error: "unrecognized niara_wallet Wallet account layout", unreadable });
        }
      } catch (e) {
        s.errors += 1;
        this.o.log?.("sweep_read_failed", { phase: "passkeys", wallets: batch.length, error: errorText(e) });
      }
    }
    if (devices.size === 0) return;
    const r = await this.o.service.cancelOrphanedPasskeyOrders(orders, devices, "sweep");
    if (r.status !== 200) {
      s.errors += 1;
      return;
    }
    s.orders_cancelled += (r.body["cancelled"] as string[]).length;
  }

  private async coverage(s: SweepSummary, checked: Set<string>): Promise<void> {
    const { niaraAllowances, delegations } = this.o;
    if (!niaraAllowances && !delegations) return;
    const resting = await this.o.service.restingOrders();
    // After the snapshot: every resting order of it that is passkey-signed is listed here.
    const passkeyOrders = new Set((await this.o.service.passkeySignedOrders()).map((o) => o.id));
    // The groups to visit; their orders are recomputed under each group's lock.
    const groups = new Map<string, { chain: ChainId; wallet: string; mint: string; niara: boolean }>();
    for (const o of resting) {
      const need = orderNeed(o);
      const niara = passkeyOrders.has(o.id);
      const key = `${o.chain}|${o.wallet}|${need.mint}|${niara ? "niara" : "delegation"}`;
      if (!groups.has(key)) groups.set(key, { chain: o.chain, wallet: o.wallet, mint: need.mint, niara });
    }
    const keys = [...groups.keys()].sort();
    if (keys.length === 0) return;
    const start = this.cursor % keys.length;
    const ordered = [...keys.slice(start), ...keys.slice(0, start)];
    let visited = 0;
    for (const key of ordered) {
      const g = groups.get(key)!;
      const reader: DelegationReader | undefined = g.niara ? niaraAllowances : delegations?.[g.chain];
      if (!reader) {
        visited += 1;
        continue;
      }
      if (!this.budget(s, reader.rpcCallsPerRead, "coverage", ordered.length - visited)) break;
      visited += 1;
      s.rpc_calls += reader.rpcCallsPerRead;
      // Outside every lock: the ledger mark first, then the chain (coverage-snapshot.ts).
      const mark = this.o.service.coverageMark(g.chain);
      const readAtMs = this.o.nowMs();
      let read: DelegationRead;
      try {
        read = await reader.read(g.wallet, g.mint, mark.minSlot > 0n ? { minSlot: mark.minSlot } : {});
        checked.add(`${g.chain}:${g.wallet}`);
      } catch (e) {
        s.errors += 1;
        this.o.log?.("sweep_read_failed", { phase: "coverage", chain: g.chain, wallet: g.wallet, mint: g.mint, error: errorText(e) });
        continue;
      }
      let verdict: CoverageVerdict;
      try {
        verdict = await this.o.service.staleUncovered({ chain: g.chain, wallet: g.wallet, mint: g.mint }, { read, mark, readAtMs });
      } catch (e) {
        s.errors += 1;
        this.o.log?.("sweep_error", { phase: "coverage", chain: g.chain, wallet: g.wallet, mint: g.mint, error: errorText(e) });
        continue;
      }
      if (verdict.skipped) {
        this.o.log?.("sweep_snapshot_skipped", { chain: g.chain, wallet: g.wallet, mint: g.mint, why: verdict.skipped });
        continue;
      }
      if (verdict.staled.length > 0) {
        s.orders_staled += verdict.staled.length;
        this.o.log?.("coverage_drift", { chain: g.chain, wallet: g.wallet, mint: g.mint, orders: verdict.staled, why: scrubUrls(verdict.why) });
      }
    }
    this.cursor = start + visited;
  }
}
