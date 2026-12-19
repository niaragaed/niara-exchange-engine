import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AccountMeta,
  type Keypair,
} from "@solana/web3.js";
import { CHAINS } from "../chains.ts";
import { isUuidV4, uuidToBytes } from "../engine/ids.ts";
import type { Match } from "../engine/types.ts";
import {
  SYSTEM_PROGRAM_ID,
  associatedTokenAddress,
  decodeConfig,
  decodeListing,
  isTokenProgram,
  pdas,
} from "../solana/accounts.ts";
import { concat, encodeFields } from "../solana/borsh.ts";
import { SettlementFailure, isTransientRpcError, mapTransactionError } from "../solana/errors.ts";
import { PROGRAM_ID, idlInstruction } from "../solana/idl.ts";
import { base58 } from "@scure/base";
import { assertDevnet, type SolanaRpc } from "../solana/rpc.ts";
import type { AttemptState, SentAttempt, SettleHooks, SettleOutcome, SettlementAdapter } from "./settlement-adapter.ts";
import type { RpcIdGuard } from "./rpc-id-guard.ts";
import { CLOCK_MARGINS, settleDeadline } from "./clock-margin.ts";

/**
 * Solana DEVNET settlement adapter: `niara_exchange::settle`, built from the IDL.
 * TESTNET ONLY.
 *
 * For each match:
 * 1. If the replay guard `["settled", match_id]` already exists, the match is settled:
 *    nothing is sent, and the transaction that created the record is returned.
 * 2. The settle transaction is built (instruction data and account order from the IDL:
 *    `match_id` = the 16 bytes of the match UUID, the two amounts, and `deadline =
 *    expiresAt − clockMarginSecs` as i64, E4a3g), signed by the settlement operator, and
 *    SIMULATED. A failed simulation is never sent. A program that enforces the deadline
 *    refuses a late one with SettlementExpired (6062): `expired_on_chain`, final; the
 *    2026-11-14 build ignores it (and the trailing 8 bytes), so the 48 bytes work with both.
 *    Nothing is signed or broadcast while `sendGate` names a reason (e.g. the deployed
 *    program is not a known build: `unknown_program`) or the RPC is untrusted.
 * 3. Its signature (the first signature: the transaction's id, fixed once signed), its
 *    serialized bytes and its blockhash's `lastValidBlockHeight` go to the worker BEFORE
 *    the send (`onSigned`, E4a3d/E4a3e), which stores them, so a kill during or after the
 *    send leaves them recorded. It is sent once (no RPC-side retries) and confirmed.
 * 4. Before any new send for the same match, the worker asks `attemptState` for the
 *    previous attempt. Block height alone decides, never the wall clock (E4a3e):
 *    - a status: landed (confirmed or finalized), or landed with an error (final);
 *    - no status: final (`failed`, expired) once the FINALIZED block height has passed
 *      its `lastValidBlockHeight` (its blockhash can no longer be processed: see
 *      `BLOCKHASH_VALIDITY_BLOCKS`). Until then it is `pending` and its stored bytes are
 *      sent again (same signature: idempotent); no new transaction is ever built while
 *      its blockhash may still be valid. A halted chain keeps it pending until blocks
 *      advance again;
 *    - a legacy row (written before E4a3e: no stored height): at its first sight in this
 *      process, H0 = the CONFIRMED block height. Its blockhash was fetched before the
 *      row existed, so its last valid height is at most H0 + 150; it is final once the
 *      finalized height has passed H0 + 150 (`legacy_attempt` logged).
 *    The program's `init` of the record stays the on-chain guarantee either way.
 *
 * Token accounts: the parties' associated token accounts for each mint's token program.
 */

export interface SolanaAdapterOptions {
  rpc: SolanaRpc;
  /** The settlement operator (Config.settlement_operator); pays fee and record rent. */
  operator: Keypair;
  programId?: PublicKey;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Counts the RPC's wrong signatures; once it pauses this chain, nothing is sent (E4a3e). */
  rpcIds?: RpcIdGuard;
  /** The settle deadline's clock margin, seconds (E4a3g; default: the measured one for solana-devnet). */
  clockMarginSecs?: number;
  /**
   * Why nothing may be sent on this chain right now, or null (E4a3g: the deployed program
   * is not a known build). Checked before signing and before any rebroadcast.
   */
  sendGate?: () => string | null;
}

const SETTLE = idlInstruction("settle");

/**
 * How many blocks a blockhash stays valid after the block it was taken from: Agave's
 * `MAX_PROCESSING_AGE` (150). `getLatestBlockhash` answers `lastValidBlockHeight =`
 * the bank's block height `+ 150 - age` (Agave `Bank::get_blockhash_last_valid_block_height`).
 * Solana's docs (solana-foundation/solana-com,
 * apps/docs/content/docs/en/core/transactions/confirmation.mdx): "If the transaction has
 * not landed in a block before that blockhash is more than 150 blocks old, about 30
 * seconds at 200ms slots, the network drops it and it can never be processed." The
 * cookbook (apps/docs/content/cookbook/transactions/confirmation.mdx) says to poll
 * `getBlockHeight` at `finalized` "until it returns a block height greater than the
 * previously returned last valid block height". Used only to bound a legacy attempt,
 * whose height was not stored.
 */
export const BLOCKHASH_VALIDITY_BLOCKS = 150;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class SolanaSettlementAdapter implements SettlementAdapter {
  readonly chain = "solana-devnet" as const;
  private readonly rpc: SolanaRpc;
  private readonly operator: Keypair;
  private readonly programId: PublicKey;
  private readonly pda: ReturnType<typeof pdas>;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly rpcIds: RpcIdGuard | null;
  private readonly clockMarginSecs: number;
  private readonly sendGate: () => string | null;
  /** Legacy attempts (no stored height): H0, the confirmed block height at their first sight in this process. */
  private readonly legacyH0 = new Map<string, number>();

  private constructor(options: SolanaAdapterOptions) {
    this.rpc = options.rpc;
    this.log = options.log ?? (() => undefined);
    this.operator = options.operator;
    this.programId = options.programId ?? PROGRAM_ID;
    this.pda = pdas(this.programId);
    this.rpcIds = options.rpcIds ?? null;
    this.rpcIds?.watch(this.chain);
    const margin = options.clockMarginSecs ?? CLOCK_MARGINS[this.chain]?.secs;
    if (margin === undefined || !Number.isSafeInteger(margin) || margin < 1) throw new RangeError(`clockMarginSecs must be a whole number >= 1, got ${margin}`);
    this.clockMarginSecs = margin;
    this.sendGate = options.sendGate ?? (() => null);
  }

  /** Why nothing may be sent now (untrusted RPC, unknown program), or null. */
  private pausedReason(): string | null {
    if (this.rpcIds?.paused(this.chain)) return "rpc_untrusted: the RPC answered wrong signatures, until the service restarts";
    return this.sendGate();
  }

  /** Checks the cluster is devnet and the operator is the program's settlement operator. */
  static async create(options: SolanaAdapterOptions): Promise<SolanaSettlementAdapter> {
    await assertDevnet(options.rpc);
    const adapter = new SolanaSettlementAdapter(options);
    const config = await adapter.readConfig();
    if (!config.settlementOperator.equals(options.operator.publicKey)) {
      throw new SettlementFailure(
        "precondition",
        `the operator key is not the program's settlement operator (${config.settlementOperator.toBase58()})`,
      );
    }
    return adapter;
  }

  get operatorPublicKey(): PublicKey {
    return this.operator.publicKey;
  }

  async isListed(asset: string): Promise<boolean> {
    const [account] = await this.rpc.getAccounts([this.pda.listing(new PublicKey(asset))]);
    if (!account || !account.owner.equals(this.programId)) return false;
    const listing = decodeListing(account.data);
    return listing.status === "Approved" && listing.assetClass === "Equity";
  }

  async findSettlement(match: Match): Promise<string | null> {
    if (!isUuidV4(match.id)) throw new SettlementFailure("precondition", `match id is not a UUID v4: ${match.id}`);
    const record = this.pda.settlementRecord(uuidToBytes(match.id));
    const [account] = await this.rpcCall(() => this.rpc.getAccounts([record]));
    return account ? this.settleTransactionOf(record) : null;
  }

  async attemptState(_match: Match, attempt: SentAttempt): Promise<AttemptState> {
    const signature = attempt.txHash;
    // The bound and the finalized height BEFORE the status: if the finalized height has
    // passed the bound, every block that could hold the transaction is finalized, so the
    // status read next sees it if it landed.
    const bound = await this.lastValidOf(attempt);
    const finalized = await this.rpcCall(() => this.rpc.getBlockHeight("finalized"));
    const status = await this.rpcCall(() => this.rpc.getSignatureStatus(signature));
    if (status) {
      if (status.err !== null) {
        this.legacyH0.delete(signature);
        const reason = `landed with an error: ${JSON.stringify(status.err)}`;
        // Its deadline had passed (6062) or it had none (6061): no new send can do better (E4a3g).
        const mapped = mapTransactionError(status.err, []);
        const final = mapped !== "already_settled" && (mapped.kind === "expired_on_chain" || mapped.kind === "engine_bug") ? mapped : undefined;
        return final ? { state: "failed", reason, final } : { state: "failed", reason };
      }
      if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
        this.legacyH0.delete(signature);
        return { state: "landed", txHash: signature };
      }
      return { state: "pending", reason: `seen at ${status.confirmationStatus ?? "processed"}, not confirmed yet` };
    }
    const what = bound.legacy ? `its bound H0 + ${BLOCKHASH_VALIDITY_BLOCKS} = ${bound.lastValid} (legacy row, H0 ${bound.lastValid - BLOCKHASH_VALIDITY_BLOCKS})` : `its last valid ${bound.lastValid}`;
    if (finalized > bound.lastValid) {
      this.legacyH0.delete(signature);
      return { state: "failed", reason: `expired: finalized block height ${finalized} passed ${what}, never landed` };
    }
    // Its blockhash may still be valid: the same bytes again (same signature), never a new transaction.
    if (attempt.signedTx) await this.rebroadcast(signature, attempt.signedTx);
    return { state: "pending", reason: `no status yet; finalized block height ${finalized}, not past ${what}` };
  }

  /** The attempt's last valid block height: stored, or bounded at first sight for a legacy row. */
  private async lastValidOf(attempt: SentAttempt): Promise<{ lastValid: number; legacy: boolean }> {
    if (attempt.lastValidBlockHeight !== null) return { lastValid: attempt.lastValidBlockHeight, legacy: false };
    let h0 = this.legacyH0.get(attempt.txHash);
    if (h0 === undefined) {
      h0 = await this.rpcCall(() => this.rpc.getBlockHeight("confirmed"));
      this.legacyH0.set(attempt.txHash, h0);
      this.log("legacy_attempt", {
        level: "warn",
        chain: this.chain,
        chainId: CHAINS[this.chain].caip2,
        txHash: attempt.txHash,
        h0,
        lastValidAtMost: h0 + BLOCKHASH_VALIDITY_BLOCKS,
        notice: `recorded before E4a3e without its last valid block height: final once the finalized block height passes H0 + ${BLOCKHASH_VALIDITY_BLOCKS}`,
      });
    }
    return { lastValid: h0 + BLOCKHASH_VALIDITY_BLOCKS, legacy: true };
  }

  /**
   * Sends the stored bytes again (not while sends are paused); an error is not an answer
   * (the next read decides). An answer with another signature is counted.
   */
  private async rebroadcast(signature: string, signed: Uint8Array): Promise<void> {
    if (this.pausedReason() !== null) return;
    const answer = await this.rpc.sendRaw(signed).catch(() => null);
    if (answer !== null && answer !== signature) this.rpcIds?.record(this.chain, signature, answer);
  }

  async settle(match: Match, hooks: SettleHooks = {}): Promise<SettleOutcome> {
    if (match.chain !== this.chain) throw new SettlementFailure("precondition", `match is on ${match.chain}, not solana-devnet`);
    if (!isUuidV4(match.id)) throw new SettlementFailure("precondition", `match id is not a UUID v4: ${match.id}`);
    const matchId = uuidToBytes(match.id);
    const record = this.pda.settlementRecord(matchId);

    // 1. Replay guard first: an existing record means settled; send nothing.
    if (await this.rpcCall(async () => (await this.rpc.getAccounts([record]))[0] !== null)) {
      return { txHash: await this.settleTransactionOf(record), alreadySettled: true };
    }

    // 2. Build, sign, simulate. Nothing is signed while this chain's sends are paused.
    const paused = this.pausedReason();
    if (paused !== null) throw new SettlementFailure("transient", `${this.chain}: settlement sends are paused (${paused})`);
    const tx = await this.buildSettle(match, matchId, record);
    const sim = await this.rpcCall(() => this.rpc.simulate(tx.transaction));
    if (sim.err) {
      const failure = mapTransactionError(sim.err, sim.logs);
      if (failure === "already_settled") return { txHash: await this.settleTransactionOf(record), alreadySettled: true };
      throw failure;
    }

    // 3. Record the signature, send once, confirm. The signature is the transaction's id:
    // known before the send, so it is recorded before it (E4a3d).
    const signature = base58.encode(tx.transaction.signatures[0]!);
    await hooks.onSigned?.({ txHash: signature, signedTx: tx.transaction.serialize(), lastValidBlockHeight: tx.lastValidBlockHeight, evmNonce: null });
    const accepted = await this.rpcCall(() => this.rpc.send(tx.transaction));
    if (accepted !== signature) {
      // Ours is authoritative (recorded already); the RPC's is never stored. Possibly broadcast:
      // no new send, the attempt is resolved on-chain by our signature (E4a3e).
      this.rpcIds?.record(this.chain, signature, accepted);
      throw new SettlementFailure("transient", `the RPC answered another signature for transaction ${signature} (rpc_id_mismatch): resolved on-chain by ours`);
    }
    await hooks.onSent?.(signature);
    const confirmation = await this.rpcCall(() => this.rpc.confirm(signature, tx.blockhash, tx.lastValidBlockHeight));
    if (confirmation.err) {
      // Landed and failed. If the record exists, another send for this match created it
      // first (the system program's "already in use": confirm returns no logs to show it).
      const recorded = await this.rpcCall(async () => (await this.rpc.getAccounts([record]))[0] !== null);
      if (recorded) return { txHash: await this.settleTransactionOf(record), alreadySettled: true };
      const failure = mapTransactionError(confirmation.err, []);
      if (failure === "already_settled") return { txHash: await this.settleTransactionOf(record), alreadySettled: true };
      throw failure;
    }
    return { txHash: signature, alreadySettled: false };
  }

  private async readConfig() {
    const [account] = await this.rpcCall(() => this.rpc.getAccounts([this.pda.config()]));
    if (!account || !account.owner.equals(this.programId)) {
      throw new SettlementFailure("precondition", "the program has no Config account");
    }
    return decodeConfig(account.data);
  }

  /** The transaction that created a settlement record: its oldest successful signature. */
  private async settleTransactionOf(record: PublicKey): Promise<string> {
    const signatures = await this.rpcCall(() => this.rpc.getSignaturesForAddress(record, 1000));
    const ok = signatures.filter((s) => s.err === null);
    const oldest = ok[ok.length - 1];
    if (!oldest) {
      throw new SettlementFailure("transient", "the settlement record exists but its transaction is not indexed yet");
    }
    return oldest.signature;
  }

  private async buildSettle(match: Match, matchId: Uint8Array, record: PublicKey) {
    const config = await this.readConfig();
    if (config.paused) throw new SettlementFailure("transient", "the protocol is paused (Config.paused)");
    if (!config.settlementOperator.equals(this.operator.publicKey)) {
      throw new SettlementFailure("precondition", "the operator key is no longer the program's settlement operator");
    }
    const assetMint = new PublicKey(match.asset);
    const paymentMint = new PublicKey(match.paymentAsset);
    if (!config.feeMint.equals(paymentMint)) {
      throw new SettlementFailure("precondition", `payment asset ${match.paymentAsset} is not the fee mint (USDT)`);
    }
    const [assetMintAccount, paymentMintAccount] = await this.rpcCall(() => this.rpc.getAccounts([assetMint, paymentMint]));
    if (!assetMintAccount || !isTokenProgram(assetMintAccount.owner)) {
      throw new SettlementFailure("precondition", `asset mint ${match.asset} not found`);
    }
    if (!paymentMintAccount || !isTokenProgram(paymentMintAccount.owner)) {
      throw new SettlementFailure("precondition", `payment mint ${match.paymentAsset} not found`);
    }
    const assetTokenProgram = assetMintAccount.owner;
    const paymentTokenProgram = paymentMintAccount.owner;
    const seller = new PublicKey(match.seller);
    const buyer = new PublicKey(match.buyer);
    const assetListing = this.pda.listing(assetMint);

    const accounts: Record<string, PublicKey> = {
      settlement_operator: this.operator.publicKey,
      config: this.pda.config(),
      asset_listing: assetListing,
      payment_listing: this.pda.listing(paymentMint),
      asset_mint: assetMint,
      payment_mint: paymentMint,
      seller,
      buyer,
      seller_asset_account: associatedTokenAddress(assetMint, seller, assetTokenProgram),
      buyer_asset_account: associatedTokenAddress(assetMint, buyer, assetTokenProgram),
      buyer_payment_account: associatedTokenAddress(paymentMint, buyer, paymentTokenProgram),
      seller_payment_account: associatedTokenAddress(paymentMint, seller, paymentTokenProgram),
      vault_authority: this.pda.vaultAuthority(),
      fee_ledger: this.pda.feeLedger(paymentMint),
      fee_vault: this.pda.feeVault(paymentMint),
      cashback_ledger: this.pda.cashbackLedger(assetListing, paymentMint),
      settlement_record: record,
      asset_token_program: assetTokenProgram,
      payment_token_program: paymentTokenProgram,
      system_program: SYSTEM_PROGRAM_ID,
      event_authority: this.pda.eventAuthority(),
      program: this.programId,
    };
    const keys: AccountMeta[] = SETTLE.accounts.map((a) => {
      const pubkey = accounts[a.name];
      if (!pubkey) throw new Error(`settle: no value for IDL account ${a.name}`);
      if (a.address && a.address !== pubkey.toBase58()) throw new Error(`settle: ${a.name} must be ${a.address}`);
      return { pubkey, isSigner: a.signer === true, isWritable: a.writable === true };
    });
    let deadline: bigint;
    try {
      deadline = settleDeadline(match.expiresAt, this.clockMarginSecs);
    } catch (e) {
      // Never sent: the program would refuse it (ZeroDeadline), and it means a bad match or margin.
      throw new SettlementFailure("engine_bug", `engine_bug: no valid settle deadline: ${errorText(e)}`);
    }
    let data: Uint8Array;
    try {
      data = concat([
        Uint8Array.from(SETTLE.discriminator),
        encodeFields(SETTLE.args, { match_id: matchId, asset_amount: match.quantity, payment_amount: match.paymentAmount, deadline }),
      ]);
    } catch (e) {
      throw new SettlementFailure("precondition", `settle arguments out of range: ${errorText(e)}`);
    }
    const instruction = new TransactionInstruction({ programId: this.programId, keys, data: Buffer.from(data) });
    const { blockhash, lastValidBlockHeight } = await this.rpcCall(() => this.rpc.getLatestBlockhash());
    const message = new TransactionMessage({
      payerKey: this.operator.publicKey,
      recentBlockhash: blockhash,
      instructions: [instruction],
    }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    transaction.sign([this.operator]);
    return { transaction, blockhash, lastValidBlockHeight };
  }

  /**
   * RPC exceptions become transient SettlementFailures: the worker retries them with a
   * bounded backoff (known rate limits and timeouts, and unknown RPC errors alike).
   * Only the chain's own refusals and setup problems are permanent.
   */
  private async rpcCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof SettlementFailure) throw e;
      const label = isTransientRpcError(e) ? "RPC" : "RPC (unclassified)";
      throw new SettlementFailure("transient", `${label}: ${errorText(e)}`);
    }
  }
}
