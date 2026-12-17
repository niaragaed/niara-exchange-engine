import type { ChainId } from "../chains.ts";
import type { Match } from "../engine/types.ts";

/**
 * The single off-chain settlement interface (spec §2). One implementation per chain:
 * Solana devnet in `solana-adapter.ts`, EVM testnets in `evm-adapter.ts`.
 *
 * `settle` submits `match` to the chain's settlement program/contract with
 * `match_id = match.id` (16 bytes, spec §3.4), `asset_amount = match.quantity` and
 * `payment_amount = match.paymentAmount`. The chain rejects a second settlement of the
 * same id (`SettlementRecord` on Solana, `settledMatches` on EVM).
 *
 * Extension of the spec's `{ txHash }`: `alreadySettled` is true when the chain already
 * held the match's replay guard, so nothing was sent; `txHash` is then the transaction
 * that created it. Failures throw `SettlementFailure` (`src/solana/errors.ts`), which says
 * whether a retry can help.
 */
export interface SettleOutcome {
  txHash: string;
  alreadySettled: boolean;
}

/** A settlement transaction handed to the chain, as the worker records it. */
export interface SentAttempt {
  /** Solana signature or EVM transaction hash. */
  txHash: string;
  /** Unix seconds, when the worker recorded the send (a lower bound of its age). */
  sentAt: number;
}

/**
 * Where a sent attempt stands on-chain:
 * - `landed`: it succeeded (the match is settled by it);
 * - `failed`: it can NEVER land any more (it landed with an error, its blockhash expired
 *   on Solana, or its nonce was used by another transaction on EVM);
 * - `pending`: it may still land. The worker must not send another transaction for the
 *   match, nor fail it, while an attempt is `pending`.
 * An RPC error while finding out is thrown (transient): unknown, treated as pending.
 */
export type AttemptState =
  | { state: "landed"; txHash: string }
  | { state: "failed"; reason: string }
  | { state: "pending"; reason: string };

export interface SettleHooks {
  /**
   * Called with the transaction's id (Solana signature, EVM hash) once it is signed and
   * BEFORE it is broadcast (E4a3d). The worker records it here, so a process killed
   * during or right after the broadcast leaves the id in the database for the next start
   * to resolve on-chain. If this throws, nothing is broadcast. An id recorded but never
   * broadcast (killed in between) resolves as `failed` once it can no longer land:
   * `attemptState` on each chain.
   */
  onSigned?: (txHash: string) => Promise<void>;
  /** Called once the transaction is handed to the chain, before waiting for it. */
  onSent?: (txHash: string) => Promise<void>;
}

export interface SettlementAdapter {
  chain: ChainId;
  settle(match: Match, hooks?: SettleHooks): Promise<SettleOutcome>;
  /** Reads, sends nothing: the state of an attempt sent earlier for `match` (see AttemptState). */
  attemptState(match: Match, attempt: SentAttempt): Promise<AttemptState>;
  /** The transaction that settled `match` on-chain, or null if it is not settled. Sends nothing. */
  findSettlement(match: Match): Promise<string | null>;
  isListed(asset: string): Promise<boolean>;
}

export type { Match };
