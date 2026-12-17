import { DrainTimeoutError } from "./in-flight.ts";

/**
 * Graceful shutdown on SIGTERM/SIGINT (E4a3d). Railway sends SIGTERM to the previous
 * deployment and kills it RAILWAY_DEPLOYMENT_DRAINING_SECONDS later; this runs inside
 * that window:
 *
 * 1. Stop accepting HTTP: `server.close()` (no new connection) and
 *    `closeIdleConnections()` (an idle keep-alive socket would otherwise hold the server
 *    open). A request still arriving on a busy connection reaches a closed service:
 *    503 `stopping`.
 * 2. Close the order service, the settlement worker and the sweep at once
 *    (`close(timeoutMs)`, src/service/in-flight.ts): each refuses new work and waits for
 *    its in-flight work. One total bound for all of them: SHUTDOWN_DRAIN_SECS.
 * 3. Close the database, which ends the session and releases the single-instance
 *    advisory lock, whether or not the drain finished in time.
 * 4. Exit 0 when everything drained (`shutdown_drained`, with the elapsed time), 1 when
 *    the bound was hit (`shutdown_drain_timeout`, naming what was still running) or a
 *    step failed.
 *
 * A second signal while this runs is logged (`shutdown_signal_ignored`) and changes
 * nothing: the first shutdown keeps draining.
 */

export interface Drainable {
  close(timeoutMs: number): Promise<void>;
}

export interface ShutdownDeps {
  server: { close(callback?: (err?: Error) => void): unknown; closeIdleConnections?(): void; closeAllConnections?(): void };
  /** Read when the signal comes: what exists by then (none while still in standby). */
  components: () => readonly Drainable[];
  /** Synchronous stops before the drain: timers, the program guard. */
  stopTimers: () => void;
  db: { close(): Promise<void> };
  boundMs: number;
  nowMs: () => number;
  log: (event: string, data?: Record<string, unknown>) => void;
  exit: (code: number) => void;
}

export function createShutdown(d: ShutdownDeps): { shutdown: (signal: string) => Promise<void>; readonly stopping: boolean } {
  let running: Promise<void> | null = null;

  async function run(signal: string): Promise<void> {
    const started = d.nowMs();
    d.log("stopping", { signal, drainBoundSecs: d.boundMs / 1000 });
    d.stopTimers();
    // 1. No new connection; idle keep-alive sockets closed now.
    d.server.close();
    d.server.closeIdleConnections?.();

    // 2. Every component at once, under the one bound.
    const results = await Promise.allSettled(d.components().map((c) => c.close(d.boundMs)));
    const stillRunning: string[] = [];
    const errors: string[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") continue;
      const e = r.reason;
      if (e instanceof DrainTimeoutError) stillRunning.push(...e.pending.map((op) => `${e.component}: ${op}`));
      else errors.push(e instanceof Error ? e.message : String(e));
    }
    const elapsedMs = d.nowMs() - started;
    let code = 0;
    if (stillRunning.length > 0 || errors.length > 0) {
      code = 1;
      d.log("shutdown_drain_timeout", {
        level: "error",
        boundSecs: d.boundMs / 1000,
        elapsedMs,
        stillRunning,
        ...(errors.length > 0 && { errors }),
        notice: "closing the database anyway: what was still running did not finish; the next start resumes from the database",
      });
    } else {
      d.log("shutdown_drained", { elapsedMs });
    }
    // What is left on a busy connection gets cut; nothing more can reach the service.
    d.server.closeAllConnections?.();

    // 3. The database (and with it the advisory lock), drained or not.
    try {
      await d.db.close();
    } catch (e) {
      code = 1;
      d.log("shutdown_db_close_failed", { level: "error", error: e instanceof Error ? e.message : String(e) });
    }
    // 4.
    d.exit(code);
  }

  return {
    shutdown(signal: string): Promise<void> {
      if (running) {
        d.log("shutdown_signal_ignored", { signal, notice: "already shutting down; still draining" });
        return running;
      }
      running = run(signal);
      return running;
    },
    get stopping() {
      return running !== null;
    },
  };
}
