/**
 * TEST ONLY: every property test with 100 or more fast-check runs (fast-check's default is
 * 100), its run count, and its explicit vitest timeout (E4a3h, task C).
 *
 * Each timeout is MULTIPLE (3) times the test's worst duration, measured on the dev machine
 * under ~/niara-exchange-solana/scripts/mem-cap.sh on 2026-12-19: 20 runs of the test by
 * itself and 20 runs inside the full suite (its configuration: one fork worker, no file
 * parallelism, as two shards), with vitest's timeout lifted so that a slow run is measured
 * rather than cut. The durations are short (medians 6 ms to 1 s), but the machine stalls
 * for up to 10.3 s at moments unrelated to the test. 18 000 generated command sequences of
 * the engine properties each ran in under 27 ms, while a stall hit whichever test was running. So a
 * test's worst counts the longest stall seen in any measurement on top of its own median
 * when that is more than its own worst. The table, the method and the logs:
 * docs/decisions.md, "Property test timeouts"; scripts/measure-property-tests.ts
 * reproduces the table from ~/niara-logs/e4a3h-c. Run counts are unchanged.
 */

/** timeout = ceil(MULTIPLE x worst) s, worst = max(worst observed, slower median + longest stall). */
export const MULTIPLE = 3;

export interface PropertyTest {
  file: string;
  name: string;
  runs: number;
  timeoutMs: number;
}

const ENGINE = "test/engine/engine.property.test.ts";
const WALLET_IDL = "test/solana/niara-wallet-idl.test.ts";

export const PROPERTY_TESTS: readonly PropertyTest[] = [
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "no overfill: each order's fills sum to its filled quantity, and net matched never exceeds its quantity" },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "price within both limits, exact payment, USDT quote" },
  {
    file: ENGINE,
    runs: 300,
    timeoutMs: 33_000,
    name: "quantity conservation: quantity = filled + remaining for every order, and the book holds exactly the live remainders (icebergs: their visible slices)",
  },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "no self-match, and the book never crosses" },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "only approved equity markets match; every match id is a unique UUID v4; matches leave time to settle" },
  { file: ENGINE, runs: 300, timeoutMs: 34_000, name: "determinism: the same input sequence always gives the same matches and events" },
  { file: ENGINE, runs: 100, timeoutMs: 33_000, name: "determinism holds apart from the ids: other id seeds change only the match ids" },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "minimum notional: no match below the market's minimum, and no remainder below a fixed minimum rests" },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "reversals: every order's released + voided equals its reversed matches, and nothing is ever counted twice" },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "IOC: never rests in the book, after any command (placement, release by a failed match, restore of state)" },
  { file: ENGINE, runs: 300, timeoutMs: 33_000, name: "IOC: never fills beyond its signed limit price" },
  {
    file: ENGINE,
    runs: 300,
    timeoutMs: 33_000,
    name: "IOC: its unfilled remainder is always cancelled at placement, as ioc_unfilled unless self-trade or minimum rules cut it first",
  },
  {
    file: ENGINE,
    runs: 300,
    timeoutMs: 33_000,
    name: "iceberg: a resting slice is always a positive part of min(display, remaining), books stay in price-priority order, priorities are unique",
  },
  {
    file: ENGINE,
    runs: 300,
    timeoutMs: 34_000,
    name: "iceberg: never a match above its visible slice while it rests, GTC only, and no slice below a fixed minimum while hidden quantity remains",
  },
  { file: "test/engine/restore.test.ts", runs: 200, timeoutMs: 32_000, name: "the rebuilt state equals the state before the restart, and both engines then behave identically" },
  {
    file: "test/intents/market-order.test.ts",
    runs: 500,
    timeoutMs: 31_000,
    name: "rounds so the cap never exceeds the slippage, and never crosses below the best price on the wrong side",
  },
  { file: "test/intents/market-order.test.ts", runs: 100, timeoutMs: 31_000, name: "is exactly what the service checks at admission (orderNeed on the whole quantity)" },
  { file: WALLET_IDL, runs: 200, timeoutMs: 32_000, name: "window (806 bytes): every encodable wallet decodes to its id, passkeys, nonce and bump" },
  { file: WALLET_IDL, runs: 200, timeoutMs: 32_000, name: "day_counter (534 bytes): every encodable wallet decodes to its id, passkeys, nonce and bump" },
  { file: WALLET_IDL, runs: 200, timeoutMs: 32_000, name: "legacy (313 bytes): every encodable wallet decodes to its id, passkeys, nonce and bump" },
  { file: "test/units.test.ts", runs: 100, timeoutMs: 31_000, name: "round-trips" },
];

/** The explicit timeout of the property test named `name` in `file`; throws if it is not in the table. */
export function propertyTimeout(file: string, name: string): number {
  const t = PROPERTY_TESTS.find((p) => p.file === file && p.name === name);
  if (!t) throw new Error(`property test not in test/helpers/property-timeouts.ts: ${file}: ${name}`);
  return t.timeoutMs;
}
