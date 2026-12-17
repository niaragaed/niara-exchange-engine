/**
 * The in-flight work of a long-lived component (the order service, the settlement worker,
 * the sweep), so that whoever stops it can wait for that work, with a bound, before the
 * database goes away or is reset (E4a3c).
 *
 * `run` counts an operation until it settles. `close(timeoutMs)` refuses new operations
 * (`closed`), then waits for the running ones, which carry on normally, writes included:
 * a graceful shutdown lets them finish (E4a3d). Past the bound it throws
 * `DrainTimeoutError`, naming what is still running, and the component is `abandoned`: a
 * component checks that before every database write, so an operation that resumes after
 * a timed-out drain writes nothing.
 */

export class ClosedError extends Error {
  constructor(component: string, operation: string) {
    super(`${component} is closed: ${operation} refused`);
    this.name = "ClosedError";
  }
}

export class DrainTimeoutError extends Error {
  readonly component: string;
  readonly pending: readonly string[];
  constructor(component: string, timeoutMs: number, pending: readonly string[]) {
    super(`${component}: ${pending.length} operation(s) still running ${timeoutMs} ms after close: ${pending.join(", ")}`);
    this.name = "DrainTimeoutError";
    this.component = component;
    this.pending = pending;
  }
}

export class InFlight {
  private readonly component: string;
  private readonly running = new Map<Promise<unknown>, string>();
  private isClosed = false;
  private isAbandoned = false;

  constructor(component: string) {
    this.component = component;
  }

  /** No new operation is accepted (`close` was called). */
  get closed(): boolean {
    return this.isClosed;
  }

  /** The drain timed out: what still runs must not write any more. */
  get abandoned(): boolean {
    return this.isAbandoned;
  }

  /** Throws `ClosedError` once closed: the guard before a component starts new work. */
  assertOpen(operation: string): void {
    if (this.isClosed) throw new ClosedError(this.component, operation);
  }

  run<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    if (this.isClosed) return Promise.reject(new ClosedError(this.component, operation));
    const p = fn();
    const tracked = p.then(
      () => undefined,
      () => undefined,
    );
    this.running.set(tracked, operation);
    void tracked.then(() => this.running.delete(tracked));
    return p;
  }

  /** Refuses new operations, then waits for the running ones, at most `timeoutMs`. */
  async close(timeoutMs: number): Promise<void> {
    this.isClosed = true;
    if (this.running.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const all = Promise.all([...this.running.keys()]).then(() => "drained" as const);
    const outcome = await Promise.race([all, timedOut]);
    clearTimeout(timer);
    if (outcome === "timeout") {
      this.isAbandoned = true;
      throw new DrainTimeoutError(this.component, timeoutMs, [...this.running.values()]);
    }
  }
}
