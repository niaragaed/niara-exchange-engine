import type { ChainId } from "../chains.ts";
import type { Match } from "../engine/types.ts";
import type { SettlementFailure } from "./failure.ts";

/**
 * The single off-chain settlement interface (spec §2). One implementation per chain:
 * Solana devnet in `solana-adapter.ts`, EVM testnets in `evm-adapter.ts`.
 *
 * `settle` submits `match` to the chain's settlement program/contract with
 * `match_id = match.id` (16 bytes, spec §3.4), `asset_amount = match.quantity`,
 * `payment_amount = match.paymentAmount` and, on a chain with a measured clock margin,
 * `deadline = match.expiresAt − margin` (E4a3g, `clock-margin.ts`: the guarantee is in UTC). The chain rejects a second settlement of the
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

/**
 * A settlement transaction handed to the chain, as the worker records it
 * (`settlements` row, E4a3e): its id and what decides whether it is final. The three
 * metadata fields are null on a row written before migration 20261217120000 (a legacy
 * attempt: each adapter then bounds it from what it reads on-chain at first sight).
 */
export interface SentAttempt {
  /** Solana signature or EVM transaction hash: computed from the signed bytes, never the RPC's answer. */
  txHash: string;
  /** The exact signed bytes, rebroadcast as they are (same id, never a second transaction). */
  signedTx: Uint8Array | null;
  /** Solana: the last block height at which the transaction's blockhash is valid. */
  lastValidBlockHeight: number | null;
  /** EVM: the transaction's nonce. */
  evmNonce: number | null;
}

/** A transaction just signed, before its broadcast: its bytes and its chain's field are known. */
export type SignedAttempt = SentAttempt & { signedTx: Uint8Array };

/**
 * Where a sent attempt stands on-chain, decided from chain data only (block heights,
 * nonces, receipts), never from the wall clock (E4a3e):
 * - `landed`: the match is settled by it (or, on EVM, by a transaction with the same nonce);
 * - `failed`: it can NEVER land any more (it landed with an error, its blockhash expired
 *   on Solana, or its nonce was used without settling the match on EVM);
 * - `pending`: it may still land. The worker must not send another transaction for the
 *   match with another id, nor fail it, while an attempt is `pending`. `stuck` (EVM): it
 *   is the operator's next nonce to be mined and has not been mined for the configured
 *   number of blocks; the worker may `replace` it (same nonce, higher fees).
 * An RPC error while finding out is thrown (transient): unknown, treated as pending.
 */
export type AttemptState =
  | { state: "landed"; txHash: string }
  /**
   * `final` (E4a3g): it landed and the chain refused it for a reason no new send can fix
   * (`expired_on_chain`: its deadline had passed; `engine_bug`: it carried no deadline).
   * The worker fails the match with it instead of trying again.
   */
  | { state: "failed"; reason: string; final?: SettlementFailure }
  | { state: "pending"; reason: string; stuck?: true };

/** What `replace` signed and broadcast: the new attempt's id and whether it is a cancellation. */
export interface ReplaceOutcome {
  txHash: string;
  cancel: boolean;
}

export interface SettleHooks {
  /**
   * Called once the transaction is signed and BEFORE it is broadcast (E4a3d), with its id
   * (Solana signature, EVM hash), its signed bytes and its chain's field (Solana
   * lastValidBlockHeight, EVM nonce; E4a3e). The worker records all of it in one
   * statement, so a process killed during or right after the broadcast leaves in the
   * database everything the next start needs to resolve it on-chain. If this throws,
   * nothing is broadcast, then or later. An attempt recorded but never broadcast (killed
   * in between) is broadcast again from its stored bytes by `attemptState` (same id)
   * while it can still land, and is `failed` once it can no longer land.
   */
  onSigned?: (attempt: SignedAttempt) => Promise<void>;
  /** Called once the transaction is handed to the chain, before waiting for it. */
  onSent?: (txHash: string) => Promise<void>;
}

export interface SettlementAdapter {
  chain: ChainId;
  settle(match: Match, hooks?: SettleHooks): Promise<SettleOutcome>;
  /** Reads, sends nothing new: the state of an attempt sent earlier for `match` (see AttemptState). It may rebroadcast the attempt's own stored bytes. */
  attemptState(match: Match, attempt: SentAttempt): Promise<AttemptState>;
  /**
   * EVM only: replaces a `stuck` attempt with a transaction that has the SAME nonce and
   * higher fees (each fee at least the node's minimum bump over the stuck one's), so at
   * most one of them can ever be mined. `cancel`: a 0-value transfer to the operator
   * instead of `settle` (the match can no longer land before its expiry), which frees the
   * nonce without settling. The new attempt goes through `hooks.onSigned` before its
   * broadcast, like a send. Never a fresh nonce.
   */
  replace?(match: Match, stuck: SentAttempt, o: { cancel: boolean }, hooks?: SettleHooks): Promise<ReplaceOutcome>;
  /** The transaction that settled `match` on-chain, or null if it is not settled. Sends nothing. */
  findSettlement(match: Match): Promise<string | null>;
  isListed(asset: string): Promise<boolean>;
}

export type { Match };
