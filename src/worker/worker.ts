import { scrubUrls } from "../net/url-secrets.ts";
import type { AttemptState, SentAttempt, SettlementAdapter } from "../adapters/settlement-adapter.ts";
import { CHAINS, type ChainId, type ChainKind } from "../chains.ts";
import type { Database } from "../db/database.ts";
import { addSettledQuantity, asServiceRole } from "../db/repository.ts";
import { loadStoredIntents, nextMatchToSettle, recordSignedAttempt, setMatchStatus, writeSettlement, type MatchToSettle } from "../db/settlements.ts";
import { signedFor } from "../intents/reverify.ts";
import { getAddress } from "viem";
import { allowanceShortfall, type AllowanceReader } from "../solana/allowance.ts";
import { hasPasskey, type NiaraWalletDirectory } from "../solana/niara-wallet.ts";
import type { MatchFault } from "../engine/engine.ts";
import type { Match } from "../engine/types.ts";
import { matchNeeds, type CoverageChecker, type CoverageNeed } from "../solana/coverage.ts";
import { SettlementFailure } from "../adapters/failure.ts";
import { EVM_COVERAGE_ERRORS } from "../evm/errors.ts";
import type { LandingRecord } from "../service/coverage-snapshot.ts";
import { InFlight } from "../service/in-flight.ts";

/** Re-exported: the sweep and the tests import it from here. */
export { scrubUrls };

/**
 * Settlement worker. TESTNET ONLY.
 *
 * Runs inside the order service process, so the service's single-instance advisory
 * lock makes it the only worker. Each chain drains on its own (E4a3f): its own poll, its
 * own loop, so one chain's halt, RPC failure, backoff or pause never delays another.
 * On a chain it takes the oldest match still to settle (`pending`, or `settling` after a
 * crash), in `seq` order, one at a time, and for it:
 *
 * 1. asks the chain whether the match is already settled (replay guard): if so, records
 *    it confirmed with that transaction and sends nothing;
 * 1b. if an earlier attempt was handed to the chain and its outcome is unknown (this run,
 *    or the stored `submitted` row with its tx hash after a restart), asks the adapter for
 *    its state, decided from chain data only (block height, nonce, receipt; never the
 *    clock): landed (confirm it), may still land (`pending`: no new send, no expiry, no
 *    failure, no row write; an EVM attempt stuck at the operator's next nonce is replaced
 *    with the same nonce, see `replaceStuck`), or final (carry on). A transaction that
 *    may still land is never duplicated by the engine; the chain's replay guard stays the
 *    last guarantee. A `pending` match is skipped for the rest of the drain and read
 *    again first on the next poll (it keeps its place); the matches that depend on it
 *    wait behind it (`waiting`, `dependsOn`), the others carry on;
 * 2. fails it if `expires_at` has passed, or is too close to land a transaction before
 *    it (spec §2: a match never settles after `expiresAt`);
 * 3. checks both legs' on-chain delegations (Solana) or allowances (EVM) and balances
 *    (spec §3.5), and for a passkey-signed order its wallet's trading allowance (W5, W7:
 *    the delegation record must not expire before the transaction can land): if one does
 *    not cover the match, the match fails with that side at fault;
 * 4. sets `settling`, records the attempt, and calls the chain adapter, which reports the
 *    tx hash as soon as it is sent (stored at once with the `submitted` row);
 * 5. records the outcome: `settled` + `confirmed` with the tx hash (and the match's
 *    quantity settled on both orders), or a failure. Transient RPC errors are retried
 *    with an exponential, bounded backoff (`maxAttempts`), each retry starting again
 *    at step 1.
 *
 * Before `settled` is written, the settlement goes into the admission ledger with its
 * real landing slot (`onSettled`, E4a3). If that slot cannot be read, the match is NOT
 * recorded settled: its rows stay as they are (still unsettled, so still counted in the
 * wallets' exposure), the result is `deferred`, the rest of this poll's drain skips it,
 * and the next poll finds it settled on-chain again (step 1) and re-reads the slot. A
 * transaction that landed is never failed for this. Each poll logs `landing_slot_unknown`
 * (warn); past `maxAttempts` polls, `landing_slot_unresolved` (error), every poll, until
 * the slot is read (E4a3b; docs/decisions.md).
 *
 * Settlement program (E4a3h), before any send: both orders must have been admitted under
 * the chain's current `public.chains.settlement_program` (`settlementProgram`), by their
 * stamp (`orders.settlement_program`) and by their signature, verified again against it
 * (the address is part of what each wallet signed). Otherwise the match fails for good:
 * `settlement_changed`, fault `none` (no side defaulted); the service then cancels both
 * orders (`settlement_changed`). Never retried. While the chain has no settlement program
 * (the row is null: frozen), nothing is sent and nothing is written (`paused`).
 *
 * A chain refusal of the settle deadline is final (E4a3g): `expired_on_chain` (the match
 * expired on-chain: fault `expired`) or `engine_bug` (no valid deadline: fault `none`,
 * logged `settlement_engine_bug`), whether the simulation refused it or an attempt landed
 * with it; it is never retried.
 *
 * A failure goes to `failMatch` (OrderService.failMatch) with a fault: `expired`; the
 * side(s) whose delegation or balance does not cover the match (`seller`, `buyer`,
 * `both`; for a chain refusal about delegation or funds, both legs are re-checked to
 * find which); otherwise `none`. The innocent side's quantity returns to the book.
 *
 * Never twice: one worker (advisory lock), the record check before every send, the
 * adapter's own check, the program's `init` of `["settled", match_id]`, and the unique
 * `settlements.match_id`.
 */

export interface WorkerOptions {
  db: Database;
  adapters: Partial<Record<ChainId, SettlementAdapter>>;
  coverage?: Partial<Record<ChainId, CoverageChecker>>;
  /**
   * Niara wallets' trading allowances (Solana), re-read before every settlement of a
   * passkey-signed order's leg: the delegation record must still be valid
   * `deadlineMarginSecs` from now, and the delegated amount and balance must cover the leg.
   */
  niaraAllowances?: AllowanceReader;
  /** Niara Wallet devices: read fresh before each settlement of a passkey-signed order (W6). */
  niaraWallets: NiaraWalletDirectory;
  /**
   * The chain's current `public.chains.settlement_program` (the service's catalog, as last
   * read; null while the chain has none), E4a3h: a match settles only if both its orders
   * were admitted under it.
   */
  settlementProgram: (chain: ChainId) => string | null;
  /**
   * OrderService.failMatch: fails the match and returns the innocent side's quantity;
   * with `passkeysRemoved`, also cancels the live orders those passkeys signed (W6).
   */
  failMatch: (failed: {
    match: Match;
    fault: MatchFault;
    reason: string;
    attempts: number;
    passkeysRemoved?: readonly { wallet: string; publicKey: Uint8Array }[];
  }) => Promise<{ status: number }>;
  /**
   * Called with a match found settled on-chain and its transaction BEFORE the database
   * records it settled (OrderService.recordSettled, E4a3: the admission snapshot check).
   * `{ recorded: false }`: the landing slot is unknown; the match must stay unsettled.
   */
  onSettled?: (match: Match, txHash: string) => Promise<LandingRecord>;
  /** Per chain, the RPC's host (never its URL), for the landing slot log lines. */
  rpcHosts?: Partial<Record<ChainId, string | null>>;
  /**
   * True while nothing may be sent on `chain` (RpcIdGuard.paused: its RPC answered wrong
   * transaction ids, E4a3e). A match of such a chain is still read, expired and checked,
   * but never sent nor replaced: `paused`, left as it is.
   */
  sendsPaused?: (chain: ChainId) => boolean;
  /** Unix seconds. */
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** A settlement is not sent unless it can land this long before expires_at. */
  deadlineMarginSecs: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * `deferred`: settled on-chain, but its landing slot is unknown, so it stays unsettled in
 * the database until a later poll reads the slot. `paused`: it would be sent now, but its
 * chain's sends are paused (rpc_untrusted, until a restart); nothing is written.
 * `pending` (E4a3f): an attempt of it may still land, or its chain could not be read to
 * find out; left as it is until the next poll. `waiting` (E4a3f): not looked at, because
 * it depends on a `pending` match of its chain (`dependsOn`); nothing is read or written.
 */
export type WorkerResult = "idle" | "settled" | "already_settled" | "failed" | "deferred" | "paused" | "pending" | "waiting";

/**
 * E4a3f: whether `later` must wait while `earlier` (a match of the same chain whose attempt
 * may still land, or one already waiting behind such a match) is unresolved. Evidence in
 * docs/settlement-idempotency.md §6:
 * - EVM: always. A new settle takes the operator's pending nonce count (evm-adapter.ts,
 *   `prepare`): behind an unmined nonce it cannot be mined first, and if the node dropped
 *   the unmined transaction it would take that very nonce and compete with the attempt's
 *   rebroadcast. Nothing new is sent on that chain until the attempt resolves (mined,
 *   replaced or cancelled with the same nonce, or its nonce used).
 * - Solana: when they share a wallet (either side) or the asset mint. A transaction has no
 *   sequence number and holds its write locks only while it executes, so an unrelated
 *   match does not depend on an unlanded one. A shared wallet does: the later match's
 *   delegation and balance checks would read accounts the earlier one may still debit
 *   (the same token accounts), and the two could land in either order. A shared asset
 *   mint shares the writable cashback ledger of that listing. The payment mint (USDT, the
 *   chain's only payment asset) is shared by every match: its side is covered by the
 *   wallets, both of which hold a USDT account written by the settle.
 * - Another chain: never.
 */
export function dependsOn(kind: ChainKind, later: Match, earlier: Match): boolean {
  if (later.chain !== earlier.chain) return false;
  if (kind === "evm") return true;
  const wallets = new Set([earlier.buyer, earlier.seller]);
  return wallets.has(later.buyer) || wallets.has(later.seller) || later.asset === earlier.asset;
}

/**
 * Outcome of one step of a settlement attempt, in the `settlement_attempt` log line:
 * - `sent`: handed to the chain (tx hash known);
 * - `confirmed` / `already_settled`: the match is settled (by this attempt / by an earlier one);
 * - `in_flight`: an earlier attempt may still land; nothing sent;
 * - `replaced` / `replace_failed`: an EVM attempt stuck at the operator's next nonce was
 *   replaced (same nonce, higher fees; `cancel` when the match can no longer land before
 *   expiry) / could not be (it stays in flight);
 * - `not_landed`: an earlier attempt is final without landing (expired, nonce reused, failed);
 * - `retry`: a transient error, retried after a backoff;
 * - `failed`: the match failed (no more attempts);
 * - `unresolved`: rounds exhausted while the chain could not be read or an attempt may
 *   still land; left to the next poll (result `pending`).
 */
export type AttemptOutcome =
  | "sent"
  | "confirmed"
  | "already_settled"
  | "in_flight"
  | "replaced"
  | "replace_failed"
  | "not_landed"
  | "retry"
  | "failed"
  | "unresolved";

/** The error classes of the log: a SettlementFailure's kind, or the worker's own reasons. */
export type ErrorClass =
  | "transient"
  | "program"
  | "account"
  | "operator_funds"
  | "precondition"
  | "expired_on_chain"
  | "engine_bug"
  | "expired"
  | "coverage"
  | "passkey_removed"
  | "settlement_changed"
  | "unclassified";


function errorClassOf(e: unknown): ErrorClass {
  return e instanceof SettlementFailure ? e.kind : "unclassified";
}

export class SettlementWorker {
  private readonly o: WorkerOptions;
  /** The chains whose drain is running (each chain polls on its own, E4a3f). */
  private readonly runningChains = new Set<ChainId>();
  private timer: NodeJS.Timeout | undefined;
  /** Per match: consecutive polls that found it settled on-chain with its landing slot unknown. */
  private readonly landingUnknown = new Map<string, number>();
  /** `runOnce` and `drain` while they run; `close` waits for them (E4a3c). */
  private readonly work = new InFlight("settlement worker");

  constructor(options: WorkerOptions) {
    if (options.maxAttempts < 1) throw new RangeError("maxAttempts must be at least 1");
    this.o = options;
  }

  private get chains(): ChainId[] {
    return Object.keys(this.o.adapters) as ChainId[];
  }

  /** Processes the next match to settle (the oldest of every chain), to its end (retries included). */
  async runOnce(): Promise<WorkerResult> {
    return this.work.run("runOnce", async () => {
      this.work.assertOpen("picking the next match");
      const next = await asServiceRole(this.o.db, (tx) => nextMatchToSettle(tx, this.chains, []));
      return next ? this.processed(next) : "idle";
    });
  }

  /**
   * Drains every chain at once, each on its own (`drainChain`), and resolves once all are
   * done: per chain, its results in the order it processed them. A failing chain does not
   * stop the others; its error is thrown once every chain has finished.
   */
  async drain(): Promise<WorkerResult[]> {
    return this.work.run("drain", async () => {
      const done = await Promise.allSettled(this.chains.map((chain) => this.drainChain(chain)));
      const failed = done.find((d): d is PromiseRejectedResult => d.status === "rejected");
      if (failed) throw failed.reason;
      return done.flatMap((d) => (d.status === "fulfilled" ? d.value : []));
    });
  }

  /**
   * Processes `chain`'s matches until none is left (E4a3f). A `deferred` match (landing
   * slot unknown), a `paused` one (the chain's sends are paused) and a `pending` one (an
   * attempt may still land, or the chain could not be read) are skipped for the rest of
   * the drain: each is read once per poll, first in `seq` order, so it keeps its place. A
   * later match that depends on a `pending` one (`dependsOn`) is `waiting`: skipped
   * unread, and it holds back the matches that depend on it in turn, so a wallet's
   * matches still settle in `seq` order. Every other match carries on.
   */
  private async drainChain(chain: ChainId): Promise<WorkerResult[]> {
    const kind = CHAINS[chain].kind;
    const out: WorkerResult[] = [];
    const skip = new Set<string>();
    const unresolved: Match[] = [];
    for (;;) {
      this.work.assertOpen("picking the next match");
      const next = await asServiceRole(this.o.db, (tx) => nextMatchToSettle(tx, [chain], [...skip]));
      if (!next) return out;
      const { match } = next;
      const blocker = unresolved.find((u) => dependsOn(kind, match, u));
      if (blocker) {
        skip.add(match.id);
        unresolved.push(match);
        out.push("waiting");
        this.o.log?.("settlement_waiting", { matchId: match.id, chain, chainId: CHAINS[chain].caip2, behind: blocker.id });
        continue;
      }
      const result = await this.processed(next);
      out.push(result);
      if (result === "deferred" || result === "paused" || result === "pending") skip.add(match.id);
      if (result === "pending") unresolved.push(match);
    }
  }

  private async processed(next: MatchToSettle): Promise<WorkerResult> {
    const result = await this.process(next);
    if (result !== "deferred") this.landingUnknown.delete(next.match.id);
    return result;
  }

  /** Each chain polls on its own: a chain whose drain is still running skips the tick (E4a3f). */
  start(pollMs: number): void {
    const tick = () => {
      for (const chain of this.chains) void this.tickChain(chain);
    };
    this.timer = setInterval(tick, pollMs);
    tick();
  }

  private async tickChain(chain: ChainId): Promise<void> {
    if (this.runningChains.has(chain)) return;
    this.runningChains.add(chain);
    try {
      await this.work.run(`drain ${chain}`, () => this.drainChain(chain));
    } catch (e) {
      this.o.log?.("worker_error", { chain, error: scrubUrls(e instanceof Error ? e.message : String(e)) });
    } finally {
      this.runningChains.delete(chain);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Stops the poll, refuses new runs (`ClosedError`), then waits at most `timeoutMs` for
   * the running one (`DrainTimeoutError` past it). After `close`, no new match is picked
   * and no new attempt starts: a run in its retry loop stops before its next attempt,
   * leaving the match for the next start (step 1 resolves it on-chain first). What an
   * attempt already handed to the chain is still recorded.
   */
  async close(timeoutMs: number): Promise<void> {
    this.stop();
    await this.work.close(timeoutMs);
  }

  private async process(next: MatchToSettle): Promise<WorkerResult> {
    const { match } = next;
    const adapter = this.o.adapters[match.chain];
    if (!adapter) throw new Error(`no adapter for ${match.chain}`);
    // `attempts`: sends handed to the chain (stored); `tries`: rounds of this run,
    // including those that failed before sending. Both bound the retries.
    let attempts = next.attempts;
    let tries = 0;
    let lastError = "";
    // The last transaction handed to the chain whose outcome is not known: it may still
    // land, so it is resolved on-chain before anything else is decided for the match.
    let previous: SentAttempt | null = next.lastAttempt;

    for (;;) {
      // Outside the try: a closed worker leaves the match as it is, with no write.
      this.work.assertOpen(`attempt on match ${match.id}`);
      tries += 1;
      try {
        // 1. Already settled on-chain? (Also after a crash in the middle of a send.)
        const existing = await adapter.findSettlement(match);
        if (existing) return this.confirm(match, attempts, existing, true);

        // 2. The previous attempt: landed, may still land, or final.
        if (previous) {
          const st = await this.previousState(adapter, match, previous);
          if (st.state === "landed") return this.confirm(match, attempts, st.txHash, false);
          if (st.state === "pending") {
            // May still land (E4a3f): left as it is (row, tx hash and metadata untouched)
            // and read again on the next poll; the drain moves on to the matches that do
            // not depend on it.
            if (st.stuck && adapter.replace && !this.o.sendsPaused?.(match.chain)) {
              await this.replaceStuck(adapter, match, attempts, previous);
            } else {
              this.trace(match, attempts, "in_flight", { txHash: previous.txHash, reason: scrubUrls(st.reason) });
            }
            return "pending";
          }
          if (st.final) {
            // Landed and refused for good (E4a3g): its deadline had passed, or it had none.
            const failedHash = previous.txHash;
            previous = null;
            return this.failFinal(match, attempts, st.final, failedHash);
          }
          this.trace(match, attempts, "not_landed", { txHash: previous.txHash, reason: scrubUrls(st.reason) });
          previous = null;
        }

        // 3. Expiry.
        const now = this.o.clock();
        if (now >= match.expiresAt) {
          return this.fail(match, attempts, "expired before settlement (expires_at has passed)", "expired", "expired");
        }
        if (match.expiresAt - now < this.o.deadlineMarginSecs) {
          return this.fail(
            match,
            attempts,
            `too close to expires_at to settle in time (< ${this.o.deadlineMarginSecs} s left)`,
            "expired",
            "expired",
          );
        }

        // 3a. E4a3h: both orders admitted under the chain's current settlement program.
        const program = await this.settlementRefusal(next);
        if (program === "frozen") return "paused";
        if (program !== null) return this.fail(match, attempts, program, "none", "settlement_changed");

        // 3b. W6: the passkeys that signed are still devices of their wallets.
        const removed = await this.removedPasskeys(next);
        if (removed.length > 0) {
          const sides = removed.map((r) => r.side);
          return this.fail(
            match,
            attempts,
            `the passkey that signed the ${sides.join(" and the ")} order is no longer a device of its wallet (passkey_removed)`,
            sides.length === 2 ? "both" : sides[0]!,
            "passkey_removed",
            null,
            removed.map(({ wallet, publicKey }) => ({ wallet, publicKey })),
          );
        }

        // 4. Both legs still delegated and funded (spec §3.5).
        const uncovered = await this.uncovered(next);
        if (uncovered) {
          return this.fail(match, attempts, `delegation no longer covers the match (${uncovered.why})`, uncovered.fault, "coverage");
        }

        // 5. Send: not while this chain's sends are paused (left as it is, no write).
        if (this.o.sendsPaused?.(match.chain)) return "paused";
        attempts += 1;
        await asServiceRole(this.o.db, async (tx) => {
          await setMatchStatus(tx, match.id, "settling");
          await writeSettlement(tx, { matchId: match.id, chain: match.chain, status: "submitted", attempts, txHash: null, error: null });
        });
        const sentAttempts = attempts;
        const outcome = await adapter.settle(match, {
          // Before the broadcast (E4a3d, E4a3e): the id, the signed bytes and the chain's
          // field in one statement. A process killed during or after the broadcast leaves
          // them here, and the next start resolves the attempt on-chain before any new send.
          // If the write throws, the adapter broadcasts nothing.
          onSigned: async (attempt) => {
            await asServiceRole(this.o.db, (tx) => recordSignedAttempt(tx, { matchId: match.id, chain: match.chain, attempts: sentAttempts, attempt }));
            previous = attempt;
          },
          onSent: async (txHash) => {
            this.trace(match, sentAttempts, "sent", { txHash });
          },
        });
        previous = null;
        return this.confirm(match, attempts, outcome.txHash, outcome.alreadySettled);
      } catch (e) {
        const failure = e instanceof SettlementFailure ? e : null;
        lastError = e instanceof Error ? e.message : String(e);
        // Unknown exceptions are treated as transient: bounded retries, then a final check.
        if (failure && !failure.transient) {
          // A send that landed and failed may have lost to another send of the same match:
          // the record decides. Unknown (RPC down): retry rather than fail a settled match.
          const settledBy = await adapter.findSettlement(match).catch(() => undefined);
          if (settledBy) return this.confirm(match, attempts, settledBy, true);
          if (settledBy === null && (failure.kind === "expired_on_chain" || failure.kind === "engine_bug")) {
            const failedHash = previous?.txHash ?? null;
            previous = null;
            return this.failFinal(match, attempts, failure, failedHash);
          }
          if (settledBy === null) {
            // A refusal about delegation, allowance or funds: find the side at fault on-chain.
            // Solana: DelegateNotSet (6025), InsufficientDelegation (6026), or a token transfer
            // short of funds. EVM: the token's ERC20InsufficientAllowance/Balance, or
            // SafeERC20FailedOperation.
            const aboutCoverage =
              failure.code === 6025 ||
              failure.code === 6026 ||
              failure.errorName === "DelegateNotSet" ||
              failure.errorName === "InsufficientDelegation" ||
              (failure.errorName !== undefined && EVM_COVERAGE_ERRORS.has(failure.errorName)) ||
              /insufficient funds/i.test(lastError);
            const uncovered = aboutCoverage ? await this.uncovered(next).catch(() => null) : null;
            const failedHash = previous?.txHash ?? null;
            previous = null; // it landed and failed, or was never sent: final
            return this.fail(match, attempts, lastError, uncovered?.fault ?? "none", failure.kind, failedHash);
          }
        }
        if (tries >= this.o.maxAttempts || attempts >= this.o.maxAttempts) {
          return this.giveUp(adapter, match, attempts, lastError, previous);
        }
        // The row keeps the attempt's tx hash, and with the same hash its stored metadata
        // (signed bytes, nonce or last valid block height): writeSettlement.
        await asServiceRole(this.o.db, (tx) =>
          writeSettlement(tx, {
            matchId: match.id,
            chain: match.chain,
            status: previous ? "submitted" : "pending",
            attempts,
            txHash: previous?.txHash ?? null,
            error: lastError,
          }),
        );
        const delay = Math.min(this.o.backoffMaxMs, this.o.backoffBaseMs * 2 ** (tries - 1));
        this.trace(match, attempts, "retry", { txHash: previous?.txHash ?? null, errorClass: errorClassOf(e), error: lastError, tries, delayMs: delay });
        await this.o.sleep(delay);
      }
    }
  }

  /**
   * One structured line per settlement attempt step (`settlement_attempt`): match id,
   * chain and its CAIP-2 id, attempt number, tx hash (Solana signature / EVM hash),
   * outcome and error class. Never keys or RPC URLs: errors are URL-scrubbed here and the
   * service's log function redacts the configured secrets.
   */
  private trace(
    match: Match,
    attempt: number,
    outcome: AttemptOutcome,
    f: { txHash?: string | null; errorClass?: ErrorClass | null; error?: string; [k: string]: unknown } = {},
  ): void {
    const { txHash = null, errorClass = null, error, ...more } = f;
    this.o.log?.("settlement_attempt", {
      matchId: match.id,
      chain: match.chain,
      chainId: CHAINS[match.chain].caip2,
      attempt,
      txHash,
      outcome,
      errorClass,
      ...(error !== undefined && { error: scrubUrls(error) }),
      ...more,
    });
  }

  /**
   * EVM: `stuck` (the operator's next nonce, unmined for EVM_REPLACE_AFTER_BLOCKS blocks)
   * is replaced with the SAME nonce and higher fees, so at most one of them is mined. Once
   * the match can no longer land before expires_at (deadline margin, spec §2) the
   * replacement is a cancellation (0 value to the operator), which frees the nonce. The
   * new attempt is recorded before its broadcast like any send; it does not count as a
   * new attempt; the next poll reads it back from the row. A failure here is logged and
   * the match stays in flight.
   */
  private async replaceStuck(adapter: SettlementAdapter, match: Match, attempts: number, stuck: SentAttempt): Promise<void> {
    const cancel = match.expiresAt - this.o.clock() < this.o.deadlineMarginSecs;
    try {
      const r = await adapter.replace!(match, stuck, { cancel }, {
        onSigned: async (attempt) => {
          await asServiceRole(this.o.db, (tx) => recordSignedAttempt(tx, { matchId: match.id, chain: match.chain, attempts, attempt }));
        },
      });
      this.trace(match, attempts, "replaced", { txHash: r.txHash, replaces: stuck.txHash, cancel: r.cancel });
    } catch (e) {
      this.trace(match, attempts, "replace_failed", {
        txHash: stuck.txHash,
        errorClass: errorClassOf(e),
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** The previous attempt's state; an RPC error while finding out counts as `pending`. */
  private async previousState(adapter: SettlementAdapter, match: Match, previous: SentAttempt): Promise<AttemptState> {
    try {
      return await adapter.attemptState(match, previous);
    } catch (e) {
      return { state: "pending", reason: `state unknown (${e instanceof Error ? e.message : String(e)})` };
    }
  }

  /**
   * After the last round: settled anyway (an ambiguous send that landed)? Else failed,
   * but never while the last attempt may still land or the chain cannot be read: the
   * match is then `pending`, left to the next poll (E4a3f: no longer thrown, so the drain
   * goes on with the matches that do not depend on it).
   */
  private async giveUp(
    adapter: SettlementAdapter,
    match: Match,
    attempts: number,
    lastError: string,
    previous: SentAttempt | null,
  ): Promise<WorkerResult> {
    let unresolved: string | null = null;
    try {
      const existing = await adapter.findSettlement(match);
      if (existing) return this.confirm(match, attempts, existing, true);
      if (previous) {
        const st = await adapter.attemptState(match, previous);
        if (st.state === "landed") return this.confirm(match, attempts, st.txHash, false);
        if (st.state === "pending") unresolved = `attempt ${attempts} (${previous.txHash}) may still land: ${st.reason}`;
        if (st.state === "failed" && st.final) return this.failFinal(match, attempts, st.final, previous.txHash);
      }
    } catch (e) {
      unresolved = `chain unreachable (${e instanceof Error ? e.message : String(e)})`;
    }
    if (unresolved !== null) {
      // Unknown: leave the match `settling` (the tx hash kept) for the next run rather than fail it blindly.
      this.trace(match, attempts, "unresolved", { txHash: previous?.txHash ?? null, errorClass: "transient", error: lastError, why: scrubUrls(unresolved) });
      await asServiceRole(this.o.db, (tx) =>
        writeSettlement(tx, {
          matchId: match.id,
          chain: match.chain,
          status: previous ? "submitted" : "pending",
          attempts,
          txHash: previous?.txHash ?? null,
          error: lastError,
        }),
      );
      return "pending";
    }
    return this.fail(match, attempts, `gave up after ${attempts} attempts: ${lastError}`, "none", "transient");
  }

  /**
   * E4a3h: why `next` must not settle under the chain's current settlement program (the
   * `settlement_changed` reason), `frozen` while the chain has none, or null when both
   * orders were admitted under it: first by their stamp, then by their stored signature
   * verified again with it (`signedFor`). A stamp that matches with a signature that does
   * not is an inconsistency of the stored order: refused too, and logged at error level.
   */
  private async settlementRefusal({ match, settlementPrograms }: MatchToSettle): Promise<string | "frozen" | null> {
    const current = this.o.settlementProgram(match.chain);
    if (current === null) return "frozen";
    const evm = CHAINS[match.chain].kind === "evm";
    const same = (a: string) => (evm ? getAddress(a) === getAddress(current) : a === current);
    const stale = (["buyer", "seller"] as const).filter((side) => !same(settlementPrograms[side]));
    if (stale.length > 0) {
      const under = [...new Set(stale.map((side) => settlementPrograms[side]))].join(", ");
      return `settlement_changed: the ${stale.join(" and the ")} order${stale.length === 2 ? "s were" : " was"} admitted under ${under}; public.chains.settlement_program of ${match.chain} is now ${current}`;
    }
    const stored = await asServiceRole(this.o.db, (tx) => loadStoredIntents(tx, [match.buyOrderId, match.sellOrderId]));
    const unsigned: ("buyer" | "seller")[] = [];
    for (const [side, id] of [["buyer", match.buyOrderId], ["seller", match.sellOrderId]] as const) {
      const s = stored.get(id);
      if (!s || !(await signedFor(s, current))) unsigned.push(side);
    }
    if (unsigned.length === 0) return null;
    this.o.log?.("settlement_signature_mismatch", {
      level: "error",
      matchId: match.id,
      chain: match.chain,
      chainId: CHAINS[match.chain].caip2,
      sides: unsigned,
      settlementProgram: current,
      notice: "the order's stamp names the current settlement program but its stored signature does not verify for it: the match is refused",
    });
    return `settlement_changed: the stored intent signature of the ${unsigned.join(" and the ")} order does not verify for ${current}, the current settlement program of ${match.chain}`;
  }

  /**
   * W6: the passkey-signed sides whose signing passkey is no longer one of their wallet's
   * devices (or whose wallet is no longer a Niara wallet), read on-chain now; never a
   * cached answer. Throws on RPC trouble (retried; nothing is cancelled meanwhile).
   */
  private async removedPasskeys({ match, signers }: MatchToSettle): Promise<{ side: "seller" | "buyer"; wallet: string; publicKey: Uint8Array }[]> {
    const removed: { side: "seller" | "buyer"; wallet: string; publicKey: Uint8Array }[] = [];
    for (const side of ["seller", "buyer"] as const) {
      const { scheme, publicKey } = signers[side];
      if (scheme !== "webauthn") continue;
      if (!publicKey) throw new Error(`match ${match.id}: the ${side} order is passkey-signed but has no signer key`);
      const wallet = side === "seller" ? match.seller : match.buyer;
      const passkeys = await this.o.niaraWallets.passkeys(wallet, { fresh: true });
      if (!passkeys || !hasPasskey(passkeys, publicKey)) removed.push({ side, wallet, publicKey });
    }
    return removed;
  }

  /**
   * The side(s) whose on-chain delegation, trading allowance (passkey-signed orders) or
   * balance does not cover the match, if any. Throws on RPC trouble (retried).
   */
  private async uncovered({ match, signers }: MatchToSettle): Promise<{ fault: "seller" | "buyer" | "both"; why: string } | null> {
    const checker = this.o.coverage?.[match.chain];
    const needs = matchNeeds(match);
    let [seller, buyer] = checker ? await checker.check([needs.seller, needs.buyer]) : [null, null];
    // W5/W7 at settlement: the leg is what this transaction pulls; the allowance must stay
    // valid until it lands. (The other open orders' aggregate is not this match's concern:
    // it was checked when each order was admitted.)
    const allowances = this.o.niaraAllowances;
    if (allowances) {
      const now = this.o.clock();
      const check = async (n: CoverageNeed): Promise<string | null> => {
        const a = await allowances.read(n.wallet, n.mint);
        if (!a.ok) return a.reason;
        const short = allowanceShortfall(a, { now, validUntil: now + this.o.deadlineMarginSecs, total: n.amount, own: n.amount });
        return short && `${short.code}: ${short.detail}`;
      };
      if (!seller && signers.seller.scheme === "webauthn") seller = await check(needs.seller);
      if (!buyer && signers.buyer.scheme === "webauthn") buyer = await check(needs.buyer);
    }
    if (!seller && !buyer) return null;
    const why = [seller && `seller: ${seller}`, buyer && `buyer: ${buyer}`].filter(Boolean).join("; ");
    return { fault: seller && buyer ? "both" : seller ? "seller" : "buyer", why };
  }

  private async confirm(match: Match, attempts: number, txHash: string, already: boolean): Promise<WorkerResult> {
    // First the ledger, then the database (src/service/coverage-snapshot.ts). An unknown
    // landing slot leaves every row as it is: the match stays unsettled, so still counted.
    const landed = (await this.o.onSettled?.(match, txHash)) ?? { recorded: true };
    if (!landed.recorded) return this.deferLanding(match, txHash, landed.why);
    await asServiceRole(this.o.db, async (tx) => {
      await writeSettlement(tx, { matchId: match.id, chain: match.chain, status: "confirmed", attempts, txHash, error: null });
      await setMatchStatus(tx, match.id, "settled");
      await addSettledQuantity(tx, [match.buyOrderId, match.sellOrderId], match.quantity);
    });
    this.trace(match, attempts, already ? "already_settled" : "confirmed", { txHash });
    return already ? "already_settled" : "settled";
  }

  /**
   * The match is settled on-chain by `txHash`, but its landing slot is unknown: nothing is
   * written (E4a3b). One line per poll: `landing_slot_unknown` (warn) for the first
   * `maxAttempts` polls, then `landing_slot_unresolved` (error). The RPC is named by its
   * host only; the error text has every URL masked.
   */
  private deferLanding(match: Match, txHash: string, why: string): WorkerResult {
    const polls = (this.landingUnknown.get(match.id) ?? 0) + 1;
    this.landingUnknown.set(match.id, polls);
    const unresolved = polls > this.o.maxAttempts;
    this.o.log?.(unresolved ? "landing_slot_unresolved" : "landing_slot_unknown", {
      level: unresolved ? "error" : "warn",
      matchId: match.id,
      chain: match.chain,
      chainId: CHAINS[match.chain].caip2,
      txHash,
      polls,
      maxAttempts: this.o.maxAttempts,
      rpcHost: this.o.rpcHosts?.[match.chain] ?? null,
      error: scrubUrls(why),
      notice: unresolved
        ? "settled on-chain, but its landing slot is still unknown: the match stays unsettled (counted in the exposure) and is read again every poll"
        : "settled on-chain, landing slot unknown: the match stays unsettled and is read again on the next poll",
    });
    return "deferred";
  }

  /**
   * E4a3g: the chain refused the match's settlement for good. `expired_on_chain` (its
   * on-chain deadline had passed): fault `expired`, as for an expiry seen off-chain.
   * `engine_bug` (no valid deadline was sent): fault `none`, and one error line
   * (`settlement_engine_bug`) so it is investigated. Neither is retried.
   */
  private async failFinal(match: Match, attempts: number, failure: SettlementFailure, txHash: string | null): Promise<WorkerResult> {
    if (failure.kind === "engine_bug") {
      this.o.log?.("settlement_engine_bug", {
        level: "error",
        matchId: match.id,
        chain: match.chain,
        chainId: CHAINS[match.chain].caip2,
        txHash,
        error: scrubUrls(failure.message),
        notice: "the chain refused a settlement the engine must never build (no valid deadline): the match fails, nothing is retried",
      });
    }
    return this.fail(match, attempts, failure.message, failure.kind === "expired_on_chain" ? "expired" : "none", failure.kind, txHash);
  }

  private async fail(
    match: Match,
    attempts: number,
    error: string,
    fault: MatchFault,
    errorClass: ErrorClass,
    txHash: string | null = null,
    passkeysRemoved: readonly { wallet: string; publicKey: Uint8Array }[] = [],
  ): Promise<WorkerResult> {
    const r = await this.o.failMatch({ match, fault, reason: error, attempts, ...(passkeysRemoved.length > 0 && { passkeysRemoved }) });
    if (r.status !== 200) throw new Error(`match ${match.id}: could not record the failure (status ${r.status}); will retry`);
    this.trace(match, attempts, "failed", { txHash, errorClass, error, fault });
    return "failed";
  }
}
