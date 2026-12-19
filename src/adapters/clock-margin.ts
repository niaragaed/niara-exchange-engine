import type { ChainId } from "../chains.ts";

/**
 * The settle deadline's clock margin, per chain (E4a3g). TESTNET ONLY.
 *
 * Spec §2: a match never settles after its `expiresAt`, and the guarantee is in UTC
 * (decision E4p2). Each chain checks the deadline against its own clock (Solana's Clock
 * sysvar, EVM's `block.timestamp`), inclusively, and a chain's clock lags UTC: a
 * settlement the chain accepts at its deadline second exists, in UTC, up to the chain's
 * lag later. So the engine passes
 *
 *     deadline = expiresAt − margin
 *
 * with a margin at least the worst lag measured on that chain (rounded up to the next
 * whole second, the rule E4p2 used for Solana): a settlement then lands at most at
 * `expiresAt − margin + lag < expiresAt` by UTC. The margin is always at least 1 s, which
 * also turns the spec's exclusive `expiresAt` into the chains' inclusive deadline.
 *
 * `secs` is the default and the floor: SETTLE_CLOCK_MARGIN_SECS_<CHAIN> (e.g.
 * SETTLE_CLOCK_MARGIN_SECS_SOLANA_DEVNET) may raise a chain's margin, never lower it below
 * what was measured (src/config.ts). A chain without a measurement (`null`) has no
 * deadline yet and cannot be settled with one.
 */
export interface ClockMargin {
  /** Seconds subtracted from `expiresAt`: the default and the floor. */
  secs: number;
  /** The worst lag of the chain's clock behind UTC that was measured, seconds. */
  worstLagSecs: number;
  /** How many samples, and where they are recorded. */
  measured: string;
}

export const CLOCK_MARGINS: Readonly<Record<ChainId, ClockMargin | null>> = {
  "solana-devnet": {
    secs: 3,
    worstLagSecs: 2.06,
    measured:
      "E4p (2026-12-18): 117 reads of the devnet Clock sysvar at processed, confirmed and finalized against NTP-corrected UTC, " +
      "0 to 2.06 s behind, never ahead (niara-exchange-solana docs/devnet-deploy.md, 'Devnet clock vs UTC'; decision E4p2)",
  },
  "base-sepolia": null,
  "robinhood-testnet": null,
  "hyperevm-testnet": null,
  "tempo-testnet": null,
};

/** The highest margin the configuration accepts, seconds. */
export const MAX_CLOCK_MARGIN_SECS = 60;

/** SETTLE_CLOCK_MARGIN_SECS_<CHAIN>: the chain id upper-cased, dashes as underscores. */
export function clockMarginVar(chain: ChainId): string {
  return `SETTLE_CLOCK_MARGIN_SECS_${chain.toUpperCase().replaceAll("-", "_")}`;
}

/**
 * The on-chain deadline of a match that expires at `expiresAt` (unix seconds), as the
 * settle instruction or call takes it (Solana i64, EVM uint64). Refuses a margin below
 * 1 s and a deadline that is not positive (the chains refuse 0 as ZeroDeadline): either
 * would be an engine bug.
 */
export function settleDeadline(expiresAt: number, marginSecs: number): bigint {
  if (!Number.isSafeInteger(marginSecs) || marginSecs < 1) throw new RangeError(`clock margin must be a whole number of seconds >= 1, got ${marginSecs}`);
  if (!Number.isSafeInteger(expiresAt)) throw new RangeError(`expiresAt must be whole unix seconds, got ${expiresAt}`);
  const deadline = BigInt(expiresAt) - BigInt(marginSecs);
  if (deadline <= 0n) throw new RangeError(`settle deadline ${deadline} is not positive (expiresAt ${expiresAt}, margin ${marginSecs} s)`);
  return deadline;
}
