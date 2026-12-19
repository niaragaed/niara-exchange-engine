import {
  bytesToHex,
  decodeEventLog,
  encodeFunctionData,
  getAddress,
  hexToBytes,
  isAddressEqual,
  keccak256,
  parseTransaction,
  toEventSelector,
  type Address,
  type Hex,
  type LocalAccount,
  type Log,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import { Transaction as TempoTransaction } from "viem/tempo";
import { CHAINS } from "../chains.ts";
import { isUuidV4 } from "../engine/ids.ts";
import type { Match } from "../engine/types.ts";
import { LISTING_REGISTRY_ABI } from "../evm/abi/ListingRegistry.ts";
import { NATIVE_ASSET_TOKEN_ABI } from "../evm/abi/NativeAssetToken.ts";
import { NIARA_SETTLEMENT_ABI } from "../evm/abi/NiaraSettlement.ts";
import { latestBlockNumber, type EvmClient } from "../evm/client.ts";
import { SETTLE_ABI, mapEvmError } from "../evm/errors.ts";
import { findLogBackward } from "../evm/logs.ts";
import type { SettlementEvmChain } from "../evm/settings.ts";
import { CLOCK_MARGINS, settleDeadline } from "./clock-margin.ts";
import { SettlementFailure } from "./failure.ts";
import type { RpcIdGuard } from "./rpc-id-guard.ts";
import type {
  AttemptState,
  ReplaceOutcome,
  SentAttempt,
  SettleHooks,
  SettleOutcome,
  SettlementAdapter,
  SignedAttempt,
} from "./settlement-adapter.ts";

/**
 * EVM TESTNET settlement adapter: `NiaraSettlement.settle` on Base Sepolia, Robinhood
 * Chain testnet and Tempo testnet (HyperEVM once deployed). TESTNET ONLY.
 *
 * For each match:
 * 1. Replay guard first: if `settledMatches(matchId)` is true the match is settled;
 *    nothing is sent, and the transaction that emitted its `Settled` event is returned.
 *    A transaction sent earlier for the match (kept here, and recorded by the worker so
 *    it survives a restart) is resolved first with `attemptState`: while it may still be
 *    mined, nothing is sent again.
 *    The NiaraSettlement address is `public.chains.settlement_program`, bound at start
 *    (`settings.settlement`, E4a3g); it is checked on-chain (links, role) and its runtime
 *    code by the settlement code guard, which `sendGate` reflects.
 * 2. `settle(matchId, asset, payment, buyer, seller, assetAmount, paymentAmount, deadline)`
 *    (selector 0x332ce398; `deadline = expiresAt − clockMarginSecs`, uint64, inclusive
 *    on-chain, E4a3g) is SIMULATED (`eth_call` from the operator). A failed simulation is
 *    never sent; its custom error is decoded (contract or token): SettlementExpired is
 *    `expired_on_chain` and ZeroDeadline `engine_bug`, both final. A settle mined reverted
 *    is simulated again at its block to name the error.
 * 3. Gas: the node's estimate x the chain's multiplier, refused above the chain's
 *    per-transaction cap; fees per the chain's pricing (EIP-1559, Tempo with its fee
 *    token, or legacy); the operator must be able to pay gas limit x max fee.
 * 4. The transaction is signed locally (the operator's key never leaves the process).
 *    Its hash (keccak256 of the signed bytes, fixed once signed), the signed bytes and the
 *    nonce go to the worker BEFORE the broadcast (`onSigned`, E4a3d/E4a3e), which stores
 *    them in one statement; if that write fails nothing is broadcast. It is sent once and
 *    its receipt awaited. A timeout is transient; the next try starts at 1.
 *
 * Whether an attempt without a receipt is final is decided by its NONCE only, never by
 * the wall clock (E4a3e, `attemptState`):
 * - a receipt decides: success with the match's `Settled` event is landed; reverted, or
 *   success without it (a cancellation used the nonce), is failed;
 * - no receipt: the stored signed bytes are broadcast again (same hash, same nonce:
 *   never a second transaction); any refusal ("already known", "nonce too low") only
 *   leads to the nonce check;
 * - failed only once the operator's MINED nonce ("latest") has passed the attempt's
 *   nonce and the match is not settled (a same-nonce sibling that settled it is landed);
 * - pending otherwise. Once it is the operator's next nonce to be mined and has stayed
 *   unmined for `replaceAfterBlocks` blocks (counted from its first observation by this
 *   process), it is `stuck`: the worker may `replace` it with the SAME nonce and fees
 *   raised by REPLACEMENT_BUMP_PCT (geth and reth refuse less than 10%). A fresh nonce is
 *   never used while the attempt's nonce is unmined.
 * - a row written before E4a3e has no nonce: at first observation, if the node still
 *   has the transaction its own nonce is used; otherwise P0 = the operator's pending
 *   nonce count, an upper bound of the old nonce (it was taken from the pending count
 *   before). Logged `legacy_attempt`. The replacement then uses nonce P0: if the old
 *   nonce was lower, both could be mined and NiaraSettlement's replay guard
 *   (`settledMatches`) is what refuses the second settlement.
 *
 * `matchId` is the match UUID's 16 bytes (`bytes16`, as NiaraSettlement declares it).
 */

export interface EvmAdapterOptions {
  client: EvmClient;
  /** The chain's settings, bound to its row's settlement address (`bindSettlement`). */
  settings: SettlementEvmChain;
  /** The settlement operator (SETTLEMENT_OPERATOR_ROLE), decrypted from its keystore. */
  operator: LocalAccount;
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
  /** Blocks per eth_getLogs query when looking for a Settled event. */
  logChunk?: bigint;
  /**
   * Blocks an attempt may stay unmined as the operator's next nonce before it is `stuck`
   * and may be replaced (EVM_REPLACE_AFTER_BLOCKS; default DEFAULT_EVM_REPLACE_AFTER_BLOCKS).
   */
  replaceAfterBlocks?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Counts the RPC's wrong transaction ids; once it pauses this chain, nothing is sent (E4a3e). */
  rpcIds?: RpcIdGuard;
  /** The settle deadline's clock margin, seconds (E4a3g; default: the chain's measured one). */
  clockMarginSecs?: number;
  /**
   * Why nothing may be sent on this chain right now, or null (E4a3g: the code at the
   * settlement address is not a known deployment, or the row changed). Checked before
   * signing and before any rebroadcast.
   */
  sendGate?: () => string | null;
}

/** Default EVM_REPLACE_AFTER_BLOCKS: 50 blocks, about 100 s on Base Sepolia (2 s blocks). */
export const DEFAULT_EVM_REPLACE_AFTER_BLOCKS = 50;

/**
 * The smallest fee rise a node accepts for a same-nonce replacement: geth
 * `--txpool.pricebump` ("Price bump percentage to replace an already existing
 * transaction", default 10) and reth `--txpool.pricebump` (default 10). geth's
 * legacypool requires BOTH the fee cap and the tip to rise by it.
 */
export const MIN_REPLACEMENT_BUMP_PCT = 10n;
/** What a replacement raises each fee by over the stuck attempt's: above the minimum, so rounding never lands under it. */
export const REPLACEMENT_BUMP_PCT = 15n;

/** A signed transaction's fees: `cap` is maxFeePerGas (gasPrice for a legacy one), `tip` maxPriorityFeePerGas (gasPrice for a legacy one). */
interface Fees {
  cap: bigint;
  tip: bigint;
}

/** What a row without a nonce is bounded by at first observation (E4a3e). */
interface LegacyBound {
  nonce: number;
  fees: Fees | null;
  source: "node" | "pending_count";
}

const bumped = (fee: bigint) => (fee * (100n + REPLACEMENT_BUMP_PCT) + 99n) / 100n;
const maxOf = (a: bigint, b: bigint) => (a > b ? a : b);

/** The fees of a transaction signed here (standard types, or Tempo's 0x76). */
export function feesOfSigned(raw: Hex): Fees {
  const t = (raw.startsWith("0x76") ? TempoTransaction.deserialize(raw as never) : parseTransaction(raw)) as unknown as {
    gasPrice?: bigint;
    maxFeePerGas?: bigint;
    maxPriorityFeePerGas?: bigint;
  };
  if (t.maxFeePerGas !== undefined) return { cap: t.maxFeePerGas, tip: t.maxPriorityFeePerGas ?? 0n };
  if (t.gasPrice !== undefined) return { cap: t.gasPrice, tip: t.gasPrice };
  throw new SettlementFailure("precondition", "the stored transaction has no fees");
}

/** Tempo prices gas in attodollars (1e-18 USD); its fee tokens have 6 decimals. */
const ATTODOLLARS_PER_FEE_UNIT = 10n ** 12n;

const LISTING_APPROVED = 2;
const EQUITY = 0;

const SETTLED_TOPIC = toEventSelector(
  "Settled(bytes16,address,address,address,address,uint256,uint256,uint256)",
);

export function matchIdBytes16(id: string): Hex {
  if (!isUuidV4(id)) throw new SettlementFailure("precondition", `match id is not a UUID v4: ${id}`);
  return `0x${id.replaceAll("-", "").toLowerCase()}`;
}

/** What `prepare` builds: a settle or a cancellation, with its gas estimate. */
interface TxRequest {
  what: "settle" | "cancel";
  to: Address;
  data: Hex;
  estimate: () => Promise<bigint>;
}

const pad32 = (a: Address): Hex => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

export class EvmSettlementAdapter implements SettlementAdapter {
  readonly chain: SettlementEvmChain["chain"];
  private readonly client: EvmClient;
  private readonly s: SettlementEvmChain;
  private readonly operator: LocalAccount;
  private readonly receiptTimeoutMs: number;
  private readonly receiptPollMs: number;
  private readonly logChunk: bigint;
  private readonly replaceAfterBlocks: bigint;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly rpcIds: RpcIdGuard | null;
  private readonly clockMarginSecs: number;
  private readonly sendGate: () => string | null;
  /** Per match, the attempt this process sent whose outcome is not known yet (recorded by the worker first). */
  private readonly inflight = new Map<string, SignedAttempt>();
  /** Per attempt hash, the block number at its first observation without a receipt (blocks, never seconds). */
  private readonly firstSeen = new Map<string, bigint>();
  /** Per legacy attempt hash (no stored nonce), its bound at first observation. */
  private readonly legacy = new Map<string, LegacyBound>();

  private constructor(o: EvmAdapterOptions) {
    this.client = o.client;
    this.s = o.settings;
    this.chain = o.settings.chain;
    this.operator = o.operator;
    this.receiptTimeoutMs = o.receiptTimeoutMs ?? 120_000;
    this.receiptPollMs = o.receiptPollMs ?? 2_000;
    this.logChunk = o.logChunk ?? 10_000n;
    const blocks = o.replaceAfterBlocks ?? DEFAULT_EVM_REPLACE_AFTER_BLOCKS;
    if (!Number.isSafeInteger(blocks) || blocks < 1) throw new RangeError(`replaceAfterBlocks must be a positive integer, got ${blocks}`);
    this.replaceAfterBlocks = BigInt(blocks);
    this.log = o.log ?? (() => undefined);
    this.rpcIds = o.rpcIds ?? null;
    this.rpcIds?.watch(this.chain);
    const margin = o.clockMarginSecs ?? CLOCK_MARGINS[this.chain].secs;
    if (margin === undefined || !Number.isSafeInteger(margin) || margin < 1) throw new RangeError(`clockMarginSecs must be a whole number >= 1, got ${margin}`);
    this.clockMarginSecs = margin;
    this.sendGate = o.sendGate ?? (() => null);
  }

  /** Why nothing may be sent now (untrusted RPC, unknown settlement code), or null. */
  private pausedReason(): string | null {
    if (this.rpcIds?.paused(this.chain)) return "rpc_untrusted: the RPC answered wrong transaction ids, until the service restarts";
    return this.sendGate();
  }

  /**
   * Checks, read-only, that the configured contracts are the deployed ones and the key
   * is the operator: NiaraSettlement's fee token, registry and distributor equal the
   * config, and the key holds SETTLEMENT_OPERATOR_ROLE and is the configured operator.
   */
  static async create(o: EvmAdapterOptions): Promise<EvmSettlementAdapter> {
    const a = new EvmSettlementAdapter(o);
    const s = o.settings;
    if (!isAddressEqual(o.operator.address, s.operator)) {
      throw new SettlementFailure("precondition", `the operator key is ${o.operator.address}, not the configured operator ${s.operator}`);
    }
    const settlement = s.settlement;
    const read = <F extends "feeToken" | "listingRegistry" | "cashbackDistributor" | "SETTLEMENT_OPERATOR_ROLE">(functionName: F) =>
      a.call(() => o.client.readContract({ address: settlement, abi: NIARA_SETTLEMENT_ABI, functionName }));
    const [feeToken, registry, distributor, role] = await Promise.all([
      read("feeToken"),
      read("listingRegistry"),
      read("cashbackDistributor"),
      read("SETTLEMENT_OPERATOR_ROLE"),
    ]);
    const mismatch = (what: string, onChain: string, configured: string) =>
      new SettlementFailure("precondition", `${s.chain}: NiaraSettlement.${what} is ${onChain}, the config says ${configured}`);
    if (!isAddressEqual(feeToken as Address, s.quoteAsset)) throw mismatch("feeToken", feeToken as string, s.quoteAsset);
    if (!isAddressEqual(registry as Address, s.contracts.listingRegistry)) throw mismatch("listingRegistry", registry as string, s.contracts.listingRegistry);
    if (!isAddressEqual(distributor as Address, s.contracts.cashbackDistributor)) {
      throw mismatch("cashbackDistributor", distributor as string, s.contracts.cashbackDistributor);
    }
    const hasRole = await a.call(() =>
      o.client.readContract({ address: settlement, abi: NIARA_SETTLEMENT_ABI, functionName: "hasRole", args: [role as Hex, o.operator.address] }),
    );
    if (!hasRole) throw new SettlementFailure("precondition", `${o.operator.address} does not hold SETTLEMENT_OPERATOR_ROLE on ${s.chain}`);
    return a;
  }

  get operatorAddress(): Address {
    return this.operator.address;
  }

  async isListed(asset: string): Promise<boolean> {
    const l = await this.call(() =>
      this.client.readContract({
        address: this.s.contracts.listingRegistry,
        abi: LISTING_REGISTRY_ABI,
        functionName: "getListing",
        args: [getAddress(asset)],
      }),
    );
    return l.status === LISTING_APPROVED && l.assetClass === EQUITY;
  }

  async findSettlement(match: Match): Promise<string | null> {
    const id = matchIdBytes16(match.id);
    return (await this.isSettled(id)) ? this.settleTransactionOf(match, id) : null;
  }

  async attemptState(match: Match, attempt: SentAttempt): Promise<AttemptState> {
    const hash = attempt.txHash as Hex;
    const id = matchIdBytes16(match.id);
    const receipt = await this.receiptOf(hash);
    if (receipt) return await this.fromReceipt(match, id, hash, receipt);
    const nonce = attempt.evmNonce ?? (await this.legacyBound(match, hash)).nonce;
    // No receipt: the same signed bytes again (same hash, same nonce). Whatever the node
    // answers ("already known", "nonce too low", ...), the nonce check below decides.
    if (attempt.signedTx) await this.rebroadcast(hash, attempt.signedTx);
    const mined = await this.call(() => this.client.getTransactionCount({ address: this.operator.address, blockTag: "latest" }));
    if (mined > nonce) {
      // The nonce is used. By this transaction (its receipt was not indexed a moment ago)?
      const late = await this.receiptOf(hash);
      if (late) return await this.fromReceipt(match, id, hash, late);
      // By a same-nonce sibling that settled the match (the attempt it replaced, or the other way round)?
      if (await this.isSettled(id)) {
        const by = await this.settleTransactionOf(match, id);
        this.forget(match.id, hash);
        return { state: "landed", txHash: by };
      }
      this.forget(match.id, hash);
      return { state: "failed", reason: `never mined: nonce ${nonce} was used by another transaction (operator's mined nonce ${mined}) and the match is not settled` };
    }
    // Fresh (viem caches the block number for its polling interval by default).
    const block = await this.call(() => latestBlockNumber(this.client));
    const first = this.firstSeen.get(hash) ?? block;
    this.firstSeen.set(hash, first);
    const waited = block - first;
    if (mined < nonce) return { state: "pending", reason: `not mined yet: nonce ${nonce} waits for the operator's nonce ${mined} to be mined` };
    if (waited >= this.replaceAfterBlocks) {
      return { state: "pending", stuck: true, reason: `not mined for ${waited} blocks as the operator's next nonce ${nonce} (replace after ${this.replaceAfterBlocks})` };
    }
    return { state: "pending", reason: `not mined yet: nonce ${nonce} is the operator's next, unmined for ${waited} of ${this.replaceAfterBlocks} blocks` };
  }

  /** "Not found" is an answer; any other error is unknown and thrown (transient), never taken as "absent". */
  private receiptOf(hash: Hex) {
    return this.call(() =>
      this.client.getTransactionReceipt({ hash }).catch((e: unknown) => (e instanceof TransactionReceiptNotFoundError ? null : Promise.reject(e))),
    );
  }

  /**
   * A mined attempt: landed only with the match's Settled event (a cancellation is mined
   * without it). Reverted: failed, with a final failure when the revert is the deadline's
   * (E4a3g: named by simulating the settle again at its block).
   */
  private async fromReceipt(
    match: Match,
    id: Hex,
    hash: Hex,
    r: { status: string; blockNumber?: bigint; logs: readonly Pick<Log, "address" | "data" | "topics">[] },
  ): Promise<AttemptState> {
    this.forget(match.id, hash);
    if (r.status !== "success") {
      const final = r.blockNumber === undefined ? null : await this.finalRevert(match, id, r.blockNumber);
      return final ? { state: "failed", reason: `reverted on-chain: ${final.message}`, final } : { state: "failed", reason: "reverted on-chain" };
    }
    const settles = r.logs.some((l) => isAddressEqual(l.address, this.s.settlement) && decodeSettled(l)?.matchId.toLowerCase() === id);
    return settles ? { state: "landed", txHash: hash } : { state: "failed", reason: "mined without settling the match (a cancellation used its nonce)" };
  }

  /**
   * Why a settle mined reverted in `block`, if it is final: the same settle simulated
   * again at that block (its timestamp, its state) and decoded. `expired_on_chain` or
   * `engine_bug`, else null (another reason, or the simulation cannot tell: RPC trouble,
   * a node without that block's state).
   */
  private async finalRevert(match: Match, id: Hex, block: bigint): Promise<SettlementFailure | null> {
    try {
      await this.client.simulateContract({ ...this.settleCall(match, id), blockNumber: block } as never);
      return null;
    } catch (e) {
      const f = e instanceof SettlementFailure ? e : mapEvmError(e);
      return f !== "already_settled" && (f.kind === "expired_on_chain" || f.kind === "engine_bug") ? f : null;
    }
  }

  /**
   * Broadcasts stored signed bytes as they are (not while sends are paused). Refusals are
   * not errors here: the caller checks the nonce. An answer with another hash is counted.
   */
  private async rebroadcast(hash: Hex, signed: Uint8Array): Promise<void> {
    if (this.pausedReason() !== null) return;
    const answer = await this.client.sendRawTransaction({ serializedTransaction: bytesToHex(signed) }).catch(() => null);
    if (answer !== null && answer.toLowerCase() !== hash.toLowerCase()) this.rpcIds?.record(this.chain, hash, answer);
  }

  /** Refuses to sign anything while this chain's sends are paused (rpc_untrusted, unknown settlement code). */
  private assertSending(): void {
    const paused = this.pausedReason();
    if (paused !== null) throw new SettlementFailure("transient", `${this.chain}: settlement sends are paused (${paused})`);
  }

  /**
   * A row written before E4a3e (no nonce), bounded at its first observation by this
   * process: its own nonce if the node still has it, else P0 = the operator's pending
   * nonce count (the old nonce was taken from that count, so it is at most P0).
   */
  private async legacyBound(match: Match, hash: Hex): Promise<LegacyBound> {
    const seen = this.legacy.get(hash);
    if (seen) return seen;
    const known = await this.call(() =>
      this.client.getTransaction({ hash }).catch((e: unknown) => (e instanceof TransactionNotFoundError ? null : Promise.reject(e))),
    );
    const p0 = await this.call(() => this.client.getTransactionCount({ address: this.operator.address, blockTag: "pending" }));
    const bound: LegacyBound = known
      ? {
          nonce: Number(known.nonce),
          fees: known.maxFeePerGas !== undefined && known.maxFeePerGas !== null
            ? { cap: known.maxFeePerGas, tip: known.maxPriorityFeePerGas ?? 0n }
            : { cap: known.gasPrice ?? 0n, tip: known.gasPrice ?? 0n },
          source: "node",
        }
      : { nonce: p0, fees: null, source: "pending_count" };
    this.legacy.set(hash, bound);
    this.log("legacy_attempt", {
      level: "warn",
      chain: this.chain,
      chainId: CHAINS[this.chain].caip2,
      matchId: match.id,
      txHash: hash,
      p0,
      nonce: bound.nonce,
      source: bound.source,
      notice:
        bound.source === "node"
          ? "attempt recorded without its nonce (before E4a3e): the node still has it, its own nonce decides"
          : "attempt recorded without its nonce (before E4a3e) and unknown to the node: bounded by P0, the operator's pending nonce count; final once the mined nonce passes P0, a replacement uses nonce P0 (if the old nonce was lower, NiaraSettlement's replay guard refuses a second settlement)",
    });
    return bound;
  }

  private forget(matchId: string, hash: Hex): void {
    if (this.inflight.get(matchId)?.txHash === hash) this.inflight.delete(matchId);
    this.firstSeen.delete(hash);
    this.legacy.delete(hash);
  }

  async replace(match: Match, stuck: SentAttempt, o: { cancel: boolean }, hooks: SettleHooks = {}): Promise<ReplaceOutcome> {
    if (match.chain !== this.chain) throw new SettlementFailure("precondition", `match is on ${match.chain}, not ${this.chain}`);
    const id = matchIdBytes16(match.id);
    const old = stuck.txHash as Hex;
    const bound =
      stuck.evmNonce !== null
        ? { nonce: stuck.evmNonce, fees: stuck.signedTx ? feesOfSigned(bytesToHex(stuck.signedTx)) : null }
        : this.legacy.get(old);
    if (!bound) throw new SettlementFailure("transient", `attempt ${old} has no known nonce yet: not replaced before attemptState observes it`);
    let cancel = o.cancel;
    let tx: Record<string, unknown> | null = null;
    if (!cancel) {
      const call = this.settleCall(match, id);
      try {
        await this.client.simulateContract(call);
        tx = await this.prepare(this.settleRequest(call), { nonce: bound.nonce, floor: bound.fees });
      } catch (e) {
        const f = e instanceof SettlementFailure ? e : mapEvmError(e);
        if (f === "already_settled") throw new SettlementFailure("transient", `match ${match.id} is already settled on-chain: attempt ${old} not replaced`);
        if (f.transient || f.kind === "operator_funds") throw f;
        // The settle would revert now: the replacement frees the nonce instead.
        cancel = true;
      }
    }
    tx ??= await this.prepare(this.cancelRequest(), { nonce: bound.nonce, floor: bound.fees });
    const attempt = await this.signAndSend(match, tx, hooks); // in flight from its record on
    this.forget(match.id, old);
    return { txHash: attempt.txHash, cancel };
  }

  async settle(match: Match, hooks: SettleHooks = {}): Promise<SettleOutcome> {
    if (match.chain !== this.chain) throw new SettlementFailure("precondition", `match is on ${match.chain}, not ${this.chain}`);
    const id = matchIdBytes16(match.id);
    if (!isAddressEqual(getAddress(match.paymentAsset), this.s.quoteAsset)) {
      throw new SettlementFailure("precondition", `payment asset ${match.paymentAsset} is not NiaraSettlement.feeToken (mock USDT)`);
    }

    // 1. A transaction already sent for this match: its outcome first.
    const pending = await this.resolveInflight(match);
    if (pending) return pending;
    if (await this.isSettled(id)) return { txHash: await this.settleTransactionOf(match, id), alreadySettled: true };

    // 2. Simulate.
    const call = this.settleCall(match, id);
    try {
      await this.client.simulateContract(call);
    } catch (e) {
      const f = mapEvmError(e);
      if (f === "already_settled") return { txHash: await this.settleTransactionOf(match, id), alreadySettled: true };
      throw f;
    }

    // 3. Gas, fees, funds; the operator's pending nonce.
    const tx = await this.prepare(this.settleRequest(call));

    // 4. Sign, record, send once, await the receipt.
    const attempt = await this.signAndSend(match, tx, hooks);
    return this.outcome(match, id, attempt.txHash as Hex);
  }

  /** `settle(...)` for `match`, with its on-chain deadline (E4a3g); a match without a valid one is an engine bug. */
  private settleCall(match: Match, id: Hex) {
    let deadline: bigint;
    try {
      deadline = settleDeadline(match.expiresAt, this.clockMarginSecs);
    } catch (e) {
      throw new SettlementFailure("engine_bug", `engine_bug: no valid settle deadline: ${e instanceof Error ? e.message : String(e)}`);
    }
    const args = [
      id,
      getAddress(match.asset),
      this.s.quoteAsset,
      getAddress(match.buyer),
      getAddress(match.seller),
      match.quantity,
      match.paymentAmount,
      deadline,
    ] as const;
    return { address: this.s.settlement, abi: SETTLE_ABI, functionName: "settle", args, account: this.operator.address } as const;
  }

  private settleRequest(call: ReturnType<EvmSettlementAdapter["settleCall"]>): TxRequest {
    return {
      what: "settle",
      to: this.s.settlement,
      data: encodeFunctionData({ abi: SETTLE_ABI, functionName: "settle", args: call.args }),
      estimate: () => this.client.estimateContractGas(call as never),
    };
  }

  /** A cancellation: 0 value to the operator itself, no data. Mined, it uses the nonce without settling. */
  private cancelRequest(): TxRequest {
    const me = this.operator.address;
    return { what: "cancel", to: me, data: "0x", estimate: () => this.client.estimateGas({ account: me, to: me, value: 0n, data: "0x" }) };
  }

  /**
   * Signs `tx` locally, hands the attempt to `onSigned` BEFORE the broadcast (the worker
   * stores id, bytes and nonce in one statement; if that throws, nothing is broadcast),
   * then broadcasts it once. Our hash (keccak256 of the signed bytes) is the attempt's id.
   */
  private async signAndSend(match: Match, tx: Record<string, unknown>, hooks: SettleHooks): Promise<SignedAttempt> {
    this.assertSending();
    const serializer = this.client.chain.serializers?.transaction;
    const raw = await this.operator.signTransaction(tx as never, serializer ? { serializer: serializer as never } : undefined);
    const hash = keccak256(raw);
    const attempt: SignedAttempt = { txHash: hash, signedTx: hexToBytes(raw), lastValidBlockHeight: null, evmNonce: Number(tx["nonce"]) };
    await hooks.onSigned?.(attempt);
    // Recorded: from here on an unknown outcome is resolved from the stored attempt.
    this.inflight.set(match.id, attempt);
    const accepted = await this.call(() => this.client.sendRawTransaction({ serializedTransaction: raw }));
    if (accepted.toLowerCase() !== hash) {
      // Ours is authoritative (recorded already); the RPC's is never stored. Possibly broadcast:
      // no new send, the attempt is resolved on-chain by our hash (E4a3e).
      this.rpcIds?.record(this.chain, hash, accepted);
      throw new SettlementFailure("transient", `the RPC answered another hash for transaction ${hash} (rpc_id_mismatch): resolved on-chain by ours`);
    }
    await hooks.onSent?.(hash);
    return attempt;
  }

  /**
   * The gas limit, fees and nonce of a transaction; refuses what the operator cannot pay.
   * A replacement passes the stuck attempt's `nonce` and fees (`floor`): each fee is then
   * the larger of the node's current one and the stuck one raised by REPLACEMENT_BUMP_PCT.
   */
  private async prepare(r: TxRequest, o: { nonce?: number; floor?: Fees | null } = {}): Promise<Record<string, unknown>> {
    const g = this.s.gas;
    const estimate = await this.call(r.estimate);
    const gas = (estimate * BigInt(g.multiplierPct) + 99n) / 100n;
    if (g.maxGasPerTx !== null && gas > g.maxGasPerTx) {
      throw new SettlementFailure("precondition", `${r.what} needs ${gas} gas, above ${this.chain}'s per-transaction cap ${g.maxGasPerTx}`);
    }
    const nonce = o.nonce ?? (await this.call(() => this.client.getTransactionCount({ address: this.operator.address, blockTag: "pending" })));
    const floor = o.floor ?? null;
    const base = { chainId: this.s.evmChainId, to: r.to, data: r.data, gas, nonce, value: 0n };

    let maxFee: bigint;
    let tx: Record<string, unknown>;
    if (g.pricing === "legacy") {
      const current = await this.call(() => this.client.getGasPrice());
      const gasPrice = floor ? maxOf(current, bumped(floor.cap)) : current;
      maxFee = gasPrice;
      tx = { ...base, type: "legacy", gasPrice };
    } else {
      const fees = await this.call(() => this.client.estimateFeesPerGas());
      const maxFeePerGas = floor ? maxOf(fees.maxFeePerGas, bumped(floor.cap)) : fees.maxFeePerGas;
      const maxPriorityFeePerGas = floor ? maxOf(fees.maxPriorityFeePerGas, bumped(floor.tip)) : fees.maxPriorityFeePerGas;
      maxFee = maxFeePerGas;
      tx = { ...base, maxFeePerGas, maxPriorityFeePerGas };
      tx = g.pricing === "tempo" ? { ...tx, feeToken: g.feeToken } : { ...tx, type: "eip1559" };
    }

    const cost = gas * maxFee;
    if (g.pricing === "tempo") {
      const balance = await this.call(() =>
        this.client.readContract({ address: g.feeToken!, abi: NATIVE_ASSET_TOKEN_ABI, functionName: "balanceOf", args: [this.operator.address] }),
      );
      const needed = (cost + ATTODOLLARS_PER_FEE_UNIT - 1n) / ATTODOLLARS_PER_FEE_UNIT;
      if (balance < needed) {
        throw new SettlementFailure("operator_funds", `the operator holds ${balance} of fee token ${g.feeToken} base units; ${r.what} may cost up to ${needed}`);
      }
    } else {
      const balance = await this.call(() => this.client.getBalance({ address: this.operator.address }));
      if (balance < cost) {
        throw new SettlementFailure("operator_funds", `the operator holds ${balance} wei; ${r.what} may cost up to ${cost} (gas ${gas} x max fee ${maxFee})`);
      }
    }
    return tx;
  }

  /** Waits for a sent transaction. Unknown after the timeout: transient (it stays in flight). */
  private async outcome(match: Match, id: Hex, hash: Hex): Promise<SettleOutcome> {
    let receipt;
    try {
      receipt = await this.client.waitForTransactionReceipt({ hash, timeout: this.receiptTimeoutMs, pollingInterval: this.receiptPollMs, retryCount: 0 });
    } catch (e) {
      throw new SettlementFailure("transient", `settle transaction ${hash} not confirmed yet (${e instanceof Error ? e.name : "error"})`);
    }
    this.forget(match.id, hash);
    if (receipt.status === "success") return { txHash: hash, alreadySettled: false };
    // Reverted on-chain after a passing simulation: another settlement may have landed first.
    if (await this.isSettled(id)) return { txHash: await this.settleTransactionOf(match, id), alreadySettled: true };
    // Mined after its deadline (E4a3g)? Final, never retried.
    const final = await this.finalRevert(match, id, receipt.blockNumber);
    if (final) throw final;
    throw new SettlementFailure("program", `settle transaction ${hash} reverted on-chain`);
  }

  /** A transaction sent earlier for `match` by this process: its outcome if known; throws transient while it may still be mined. */
  private async resolveInflight(match: Match): Promise<SettleOutcome | null> {
    const attempt = this.inflight.get(match.id);
    if (!attempt) return null;
    const st = await this.attemptState(match, attempt);
    if (st.state === "landed") return { txHash: st.txHash, alreadySettled: false };
    if (st.state === "pending") throw new SettlementFailure("transient", `settle transaction ${attempt.txHash} is still pending (${st.reason})`);
    return null; // failed for good: decide again from the replay guard and a fresh simulation
  }

  private async isSettled(id: Hex): Promise<boolean> {
    return this.call(() =>
      this.client.readContract({ address: this.s.settlement, abi: NIARA_SETTLEMENT_ABI, functionName: "settledMatches", args: [id] }),
    );
  }

  /** The transaction that emitted the match's `Settled` event (matchId is not indexed: filtered by asset, payment and buyer). */
  private async settleTransactionOf(match: Match, id: Hex): Promise<string> {
    const latest = await this.call(() => latestBlockNumber(this.client));
    const log = await this.call(() =>
      findLogBackward(
        this.client,
        {
          address: this.s.settlement,
          topics: [SETTLED_TOPIC],
          indexed: [pad32(getAddress(match.asset)), pad32(this.s.quoteAsset), pad32(getAddress(match.buyer))],
          fromBlock: this.s.fromBlock,
          toBlock: latest,
          chunk: this.logChunk,
        },
        (l: Log) => decodeSettled(l)?.matchId.toLowerCase() === id,
      ),
    );
    if (!log?.transactionHash) {
      throw new SettlementFailure("transient", "settledMatches is true but the Settled event is not found yet");
    }
    return log.transactionHash;
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const f = mapEvmError(e);
      if (f === "already_settled") throw new SettlementFailure("transient", "unexpected MatchAlreadySettled outside settle");
      throw f;
    }
  }
}

export interface SettledEvent {
  matchId: Hex;
  assetToken: Address;
  paymentToken: Address;
  buyer: Address;
  seller: Address;
  assetAmount: bigint;
  paymentAmount: bigint;
  feeCharged: bigint;
}

export function decodeSettled(log: Pick<Log, "data" | "topics">): SettledEvent | null {
  try {
    const d = decodeEventLog({ abi: NIARA_SETTLEMENT_ABI, eventName: "Settled", data: log.data, topics: log.topics as never });
    return d.args as unknown as SettledEvent;
  } catch {
    return null;
  }
}
