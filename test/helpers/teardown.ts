/**
 * TEST ONLY: what a test started (order services, settlement workers, sweeps) is closed
 * after it, before the next test resets the database (E4a3c). A test that timed out may
 * leave an operation running: `closeStarted` refuses new operations and waits for the
 * running ones, at most DRAIN_TIMEOUT_MS each; past that it fails the teardown, loudly,
 * naming what still runs. A component whose drain timed out writes nothing more, so even
 * a stall longer than the bound cannot write into the next test's data.
 *
 * Usage, in every test file that starts one:
 *   afterEach(closeStarted);
 *   service = closeAfterTest(await OrderService.start(deps));
 */

/** Longer than any honest operation of a slow run (the E4a3b baseline saw an 11.4 s placement). */
export const DRAIN_TIMEOUT_MS = 30_000;

export interface Closable {
  close(timeoutMs: number): Promise<void>;
}

const started = new Set<Closable>();

export function closeAfterTest<T extends Closable>(component: T): T {
  started.add(component);
  return component;
}

export async function closeStarted(): Promise<void> {
  const all = [...started];
  started.clear();
  const results = await Promise.allSettled(all.map((c) => c.close(DRAIN_TIMEOUT_MS)));
  const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  if (failed.length > 0) {
    throw new AggregateError(failed, `teardown: ${failed.length} component(s) did not stop: ${failed.map(String).join("; ")}`);
  }
}
