/**
 * TEST ONLY: an in-memory SolanaRpc (no network) and encoders for the accounts the
 * code reads. Keys are generated per run; addresses are not devnet accounts.
 */
import { base58 } from "@scure/base";
import { Keypair, PublicKey, VersionedTransaction, type TransactionError } from "@solana/web3.js";
import { SOLANA_DEVNET_GENESIS } from "../../src/chains.ts";
import { concat, encodeFields, type BorshValue } from "../../src/solana/borsh.ts";
import { idlTypeDef, accountDiscriminator, eventDiscriminator } from "../../src/solana/idl.ts";
import type { AccountData, SimulationResult, SolanaRpc, TransactionDetails } from "../../src/solana/rpc.ts";
import { TOKEN_2022_PROGRAM_ID } from "../../src/solana/accounts.ts";

export interface MockRpc extends SolanaRpc {
  accounts: Map<string, AccountData>;
  genesis: string;
  /** Next results; each call consumes one (the last one repeats). Errors are thrown. */
  simulateResults: (SimulationResult | Error)[];
  sendResults: (string | Error)[];
  confirmResults: ({ err: TransactionError | null } | Error)[];
  /** Applied when a send succeeds (e.g. create the settlement record). */
  onSend?: (tx: VersionedTransaction) => void;
  /**
   * The process "dies" in the send (E4a3d): `before`, the node never gets the transaction;
   * `after`, the node has it (in `sent`, `onSend` applied). Either way the call never returns.
   */
  freezeOnSend?: "before" | "after";
  /** Throws this on the next getAccounts (once). */
  failNextRead?: Error;
  /** The slot reads report (getAccountsAt, getSlot); a read asking a higher minContextSlot fails. */
  slot: number;
  /** Awaited before every getAccountsAt answers (e.g. a slow RPC for one wallet). */
  beforeRead?: (keys: readonly PublicKey[]) => Promise<void>;
  transactions: Map<string, TransactionDetails>;
  /** getSignatureStatus results by signature (absent: null, never seen). */
  statuses: Map<string, { err: TransactionError | null; confirmationStatus: string | null; slot?: number }>;
  /** getBlockHeight("finalized") (getLatestBlockhash hands out lastValidBlockHeight 1000). */
  finalizedHeight: number;
  /** getBlockHeight("confirmed"). */
  confirmedHeight: number;
  /** Bytes sent again with sendRaw (E4a3e rebroadcasts), in order. */
  resent: Uint8Array[];
  /** Next sendRaw answers (each call consumes one; empty: the bytes' own signature). Errors are thrown. */
  resendResults: (string | Error)[];
  /** Applied when sendRaw succeeds (e.g. the rebroadcast lands). */
  onResend?: (tx: VersionedTransaction) => void;
  signaturesFor: Map<string, string[]>;
  calls: string[];
  sent: VersionedTransaction[];
  simulated: VersionedTransaction[];
  set(key: PublicKey, account: AccountData): void;
}

function next<T>(queue: T[]): T {
  if (queue.length === 0) throw new Error("mock: no scripted result");
  return queue.length > 1 ? queue.shift()! : queue[0]!;
}

export function mockRpc(): MockRpc {
  const rpc: MockRpc = {
    accounts: new Map(),
    genesis: SOLANA_DEVNET_GENESIS,
    simulateResults: [{ err: null, logs: ["Program log: Instruction: Settle"] }],
    sendResults: [],
    confirmResults: [{ err: null }],
    transactions: new Map(),
    statuses: new Map(),
    finalizedHeight: 900,
    confirmedHeight: 900,
    resent: [],
    resendResults: [],
    slot: 1000,
    signaturesFor: new Map(),
    calls: [],
    sent: [],
    simulated: [],
    set(key, account) {
      rpc.accounts.set(key.toBase58(), account);
    },
    getGenesisHash: async () => {
      rpc.calls.push("getGenesisHash");
      return rpc.genesis;
    },
    getAccounts: async (keys) => {
      rpc.calls.push("getAccounts");
      if (rpc.failNextRead) {
        const e = rpc.failNextRead;
        delete rpc.failNextRead;
        throw e;
      }
      return keys.map((k) => rpc.accounts.get(k.toBase58()) ?? null);
    },
    getAccountsAt: async (keys, options = {}) => {
      rpc.calls.push("getAccounts");
      if (rpc.failNextRead) {
        const e = rpc.failNextRead;
        delete rpc.failNextRead;
        throw e;
      }
      if (options.minContextSlot !== undefined && rpc.slot < options.minContextSlot) {
        throw new Error(`TEST: Minimum context slot has not been reached (${rpc.slot} < ${options.minContextSlot})`);
      }
      // The node answers with the state at its slot now; the answer may then take a while to
      // arrive (`beforeRead`), while the chain moves on.
      const answer = { slot: rpc.slot, accounts: keys.map((k) => rpc.accounts.get(k.toBase58()) ?? null) };
      await rpc.beforeRead?.(keys);
      return answer;
    },
    getSlot: async () => {
      rpc.calls.push("getSlot");
      return rpc.slot;
    },
    getProgramAccounts: async (programId, prefix) => {
      rpc.calls.push("getProgramAccounts");
      return [...rpc.accounts.entries()]
        .filter(([, a]) => a.owner.equals(programId) && prefix.every((b, i) => a.data[i] === b))
        .map(([k, a]) => ({ pubkey: new PublicKey(k), account: a }));
    },
    getLatestBlockhash: async () => {
      rpc.calls.push("getLatestBlockhash");
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1000 };
    },
    simulate: async (tx) => {
      rpc.calls.push("simulate");
      rpc.simulated.push(tx);
      const r = next(rpc.simulateResults);
      if (r instanceof Error) throw r;
      return r;
    },
    send: async (tx) => {
      rpc.calls.push("send");
      if (rpc.freezeOnSend === "before") return new Promise<string>(() => undefined);
      // A node answers with the transaction's own id: its first signature, base58.
      const r = rpc.sendResults.length ? next(rpc.sendResults) : base58.encode(tx.signatures[0]!);
      if (r instanceof Error) throw r;
      rpc.sent.push(tx);
      rpc.onSend?.(tx);
      if (rpc.freezeOnSend === "after") return new Promise<string>(() => undefined);
      return r;
    },
    confirm: async () => {
      rpc.calls.push("confirm");
      const r = next(rpc.confirmResults);
      if (r instanceof Error) throw r;
      return r;
    },
    getSignaturesForAddress: async (address) => {
      rpc.calls.push("getSignaturesForAddress");
      return (rpc.signaturesFor.get(address.toBase58()) ?? []).map((signature) => ({ signature, err: null }));
    },
    getSignatureStatus: async (signature) => {
      rpc.calls.push("getSignatureStatus");
      if (rpc.failNextRead) {
        const e = rpc.failNextRead;
        delete rpc.failNextRead;
        throw e;
      }
      return rpc.statuses.get(signature) ?? null;
    },
    sendRaw: async (signed) => {
      rpc.calls.push("sendRaw");
      const tx = VersionedTransaction.deserialize(signed);
      const r = rpc.resendResults.length ? rpc.resendResults.shift()! : base58.encode(tx.signatures[0]!);
      if (r instanceof Error) throw r;
      rpc.resent.push(Uint8Array.from(signed));
      rpc.onResend?.(tx);
      return r;
    },
    getBlockHeight: async (commitment) => {
      rpc.calls.push(`getBlockHeight:${commitment}`);
      return commitment === "finalized" ? rpc.finalizedHeight : rpc.confirmedHeight;
    },
    getTransaction: async (signature) => {
      rpc.calls.push("getTransaction");
      return rpc.transactions.get(signature) ?? null;
    },
  };
  return rpc;
}

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------

function anchorAccount(name: string, values: Record<string, BorshValue>): Uint8Array {
  const def = idlTypeDef(name);
  if (def.type.kind !== "struct") throw new Error("struct expected");
  return concat([accountDiscriminator(name), encodeFields(def.type.fields, values)]);
}

export function configData(v: {
  settlementOperator: PublicKey;
  feeMint: PublicKey;
  feeBps?: number;
  cashbackBps?: number;
  paused?: boolean;
}): Uint8Array {
  const k = Keypair.generate().publicKey;
  return anchorAccount("Config", {
    admin: k,
    listing_authority: k,
    settlement_operator: v.settlementOperator,
    treasury: k,
    fee_mint: v.feeMint,
    fee_bps: v.feeBps ?? 50,
    cashback_bps: v.cashbackBps ?? 2000,
    paused: v.paused ?? false,
    timelock_secs: 60n,
    bump: 255,
  });
}

export function listingData(v: {
  mint: PublicKey;
  issuer?: PublicKey;
  assetClass: "Equity" | "FixedIncome" | "Credit" | "Currency";
  status: "Pending" | "Approved" | "Suspended" | "Delisted" | "Quoted";
  cashbackEligible?: boolean;
  docHash?: Uint8Array;
}): Uint8Array {
  const currency = v.assetClass === "Currency";
  return anchorAccount("Listing", {
    asset_mint: v.mint,
    issuer: v.issuer ?? (currency ? PublicKey.default : Keypair.generate().publicKey),
    asset_class: v.assetClass,
    status: v.status,
    cashback_eligible: v.cashbackEligible ?? !currency,
    doc_hash: v.docHash ?? (currency ? new Uint8Array(32) : new Uint8Array(32).fill(0xab)),
    approved_at: 1n,
    next_batch_no: 1n,
    issued: 0n,
    burned: 0n,
    cashback_frozen: false,
    valuation: 0n,
    listing_fee_bps: 0,
    listing_fee: 0n,
    listing_fee_mint: PublicKey.default,
    quote_expires_at: 0n,
    listing_fee_paid: 0n,
    bump: 254,
  });
}

export function mintData(decimals: number): Uint8Array {
  const d = new Uint8Array(82);
  d[44] = decimals;
  d[45] = 1;
  return d;
}

/**
 * TEST ONLY: a Token-2022 mint with a MetadataPointer extension (type 18, pointing at
 * itself) followed by its TokenMetadata extension (type 19), as spl-token-2022 lays them
 * out: 82-byte base mint, padding to 165, account type 1 (mint), then TLV entries.
 */
export function token2022MintData(
  decimals: number,
  mint: PublicKey,
  meta: { name: string; symbol: string; uri?: string; metadataMint?: PublicKey },
): Uint8Array {
  const base = new Uint8Array(166);
  base[44] = decimals;
  base[45] = 1;
  base[165] = 1; // AccountType::Mint
  const tlv = (type: number, value: Uint8Array) => {
    const head = new Uint8Array(4);
    new DataView(head.buffer).setUint16(0, type, true);
    new DataView(head.buffer).setUint16(2, value.length, true);
    return concat([head, value]);
  };
  const str = (v: string) => {
    const bytes = new TextEncoder().encode(v);
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, bytes.length, true);
    return concat([len, bytes]);
  };
  const pointer = tlv(18, concat([new Uint8Array(32), mint.toBytes()]));
  const metadata = tlv(
    19,
    concat([
      new Uint8Array(32), // update authority: none
      (meta.metadataMint ?? mint).toBytes(),
      str(meta.name),
      str(meta.symbol),
      str(meta.uri ?? ""),
      new Uint8Array(4), // additional_metadata: empty vec
    ]),
  );
  return concat([base, pointer, metadata]);
}

export function tokenAccountData(v: {
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
  delegate?: PublicKey | null;
  delegatedAmount?: bigint;
}): Uint8Array {
  const d = new Uint8Array(165);
  const dv = new DataView(d.buffer);
  d.set(v.mint.toBytes(), 0);
  d.set(v.owner.toBytes(), 32);
  dv.setBigUint64(64, v.amount, true);
  if (v.delegate) {
    dv.setUint32(72, 1, true);
    d.set(v.delegate.toBytes(), 76);
  }
  d[108] = 1;
  dv.setBigUint64(121, v.delegatedAmount ?? 0n, true);
  return d;
}

export const tokenAccount = (data: Uint8Array): AccountData => ({ owner: TOKEN_2022_PROGRAM_ID, lamports: 2_039_280, data });

/** The inner-instruction data Anchor's emit_cpi! writes for a Settled event. */
export function settledEventData(values: Record<string, BorshValue>): Uint8Array {
  const def = idlTypeDef("Settled");
  if (def.type.kind !== "struct") throw new Error("struct expected");
  const EVENT_IX_TAG = Uint8Array.from([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);
  return concat([EVENT_IX_TAG, eventDiscriminator("Settled"), encodeFields(def.type.fields, values)]);
}
