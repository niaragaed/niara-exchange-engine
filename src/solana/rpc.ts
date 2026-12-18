import {
  Connection,
  PublicKey,
  type VersionedTransaction,
  type TransactionError,
} from "@solana/web3.js";
import { base58 } from "@scure/base";
import { SOLANA_DEVNET_GENESIS } from "../chains.ts";
import { redactingMethods } from "../net/url-secrets.ts";

/**
 * The narrow Solana RPC surface the adapter, the delegate check, the listing sync and
 * the worker use. Production: `connectionRpc` over @solana/web3.js; tests: a mock.
 * DEVNET ONLY: `connectDevnet` refuses any cluster whose genesis hash is not devnet's.
 */

export interface AccountData {
  owner: PublicKey;
  lamports: number;
  data: Uint8Array;
}

export interface SimulationResult {
  err: TransactionError | null;
  logs: string[];
}

export interface InnerInstruction {
  programId: PublicKey;
  data: Uint8Array;
}

export interface TransactionDetails {
  err: TransactionError | null;
  slot: number;
  blockTime: number | null;
  logs: string[];
  innerInstructions: InnerInstruction[];
}

export interface SolanaRpc {
  getGenesisHash(): Promise<string>;
  getAccounts(keys: readonly PublicKey[]): Promise<(AccountData | null)[]>;
  /**
   * The same read, with the slot it reflects (`confirmed`). `minContextSlot`: the node
   * must have reached that slot, else the call fails (a lagging node is never used).
   */
  getAccountsAt(keys: readonly PublicKey[], options?: { minContextSlot?: number | undefined }): Promise<{ slot: number; accounts: (AccountData | null)[] }>;
  /** The current slot at `confirmed` commitment. */
  getSlot(): Promise<number>;
  /** Accounts of `programId` whose data starts with `prefix` (an Anchor discriminator). */
  getProgramAccounts(programId: PublicKey, prefix: Uint8Array): Promise<{ pubkey: PublicKey; account: AccountData }[]>;
  getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  simulate(tx: VersionedTransaction): Promise<SimulationResult>;
  /** Sends an already simulated transaction; returns its signature. */
  send(tx: VersionedTransaction): Promise<string>;
  /**
   * Sends already signed bytes again, as they are (E4a3e: the same transaction, so the
   * same signature: a rebroadcast can never become a second transaction); returns the
   * signature the RPC answers. No preflight, no RPC-side retries.
   */
  sendRaw(signed: Uint8Array): Promise<string>;
  /** Waits for `confirmed`; throws a transient error if the blockhash expired first. */
  confirm(signature: string, blockhash: string, lastValidBlockHeight: number): Promise<{ err: TransactionError | null }>;
  /** Newest first. */
  getSignaturesForAddress(address: PublicKey, limit: number): Promise<{ signature: string; err: TransactionError | null }[]>;
  getTransaction(signature: string): Promise<TransactionDetails | null>;
  /**
   * A signature's status, searching the transaction history; null if the cluster has
   * never seen it land. `confirmationStatus`: processed, confirmed or finalized.
   */
  getSignatureStatus(signature: string): Promise<{ err: TransactionError | null; confirmationStatus: string | null; slot?: number } | null>;
  /** The current block height at that commitment. */
  getBlockHeight(commitment: "confirmed" | "finalized"): Promise<number>;
}

export class NotDevnetError extends Error {
  constructor(genesis: string) {
    super(`the Solana RPC is not devnet (genesis ${genesis}): refusing to continue`);
    this.name = "NotDevnetError";
  }
}

export async function assertDevnet(rpc: SolanaRpc): Promise<void> {
  const genesis = await rpc.getGenesisHash();
  if (genesis !== SOLANA_DEVNET_GENESIS) throw new NotDevnetError(genesis);
}

export const DEFAULT_DEVNET_RPC = "https://api.devnet.solana.com";

/** Connects and checks the cluster is devnet. The URL may hold an API key: never log it. */
export async function connectDevnet(url: string = DEFAULT_DEVNET_RPC): Promise<SolanaRpc> {
  const rpc = connectionRpc(new Connection(url, "confirmed"));
  await assertDevnet(rpc);
  return rpc;
}

const toData = (a: { owner: PublicKey; lamports: number; data: Buffer | Uint8Array }): AccountData => ({
  owner: a.owner,
  lamports: a.lamports,
  data: Uint8Array.from(a.data),
});

/**
 * Every method's errors leave without the RPC URL's credentials (path, query, userinfo):
 * web3.js and node-fetch quote the endpoint in their messages, and those messages reach
 * logs and the settlements table (`net/url-secrets.ts`).
 */
export function connectionRpc(connection: Connection): SolanaRpc {
  return redactingMethods(rawConnectionRpc(connection), connection.rpcEndpoint);
}

function rawConnectionRpc(connection: Connection): SolanaRpc {
  return {
    getGenesisHash: () => connection.getGenesisHash(),
    getAccounts: async (keys) => {
      const out: (AccountData | null)[] = [];
      // getMultipleAccounts takes at most 100 keys.
      for (let i = 0; i < keys.length; i += 100) {
        const chunk = await connection.getMultipleAccountsInfo([...keys.slice(i, i + 100)], "confirmed");
        out.push(...chunk.map((a) => (a ? toData(a) : null)));
      }
      return out;
    },
    getAccountsAt: async (keys, options = {}) => {
      const chunks: PublicKey[][] = [];
      for (let i = 0; i < keys.length; i += 100) chunks.push(keys.slice(i, i + 100));
      if (chunks.length === 0) chunks.push([]);
      const accounts: (AccountData | null)[] = [];
      let slot = Number.MAX_SAFE_INTEGER;
      let min = options.minContextSlot;
      for (const chunk of chunks) {
        const r = await connection.getMultipleAccountsInfoAndContext(chunk, {
          commitment: "confirmed",
          ...(min !== undefined && { minContextSlot: min }),
        });
        accounts.push(...r.value.map((a) => (a ? toData(a) : null)));
        // Later chunks are never older than an earlier one; the answer's slot is the oldest chunk's.
        slot = Math.min(slot, r.context.slot);
        min = Math.max(min ?? 0, r.context.slot);
      }
      return { slot, accounts };
    },
    getSlot: () => connection.getSlot("confirmed"),
    getProgramAccounts: async (programId, prefix) => {
      const r = await connection.getProgramAccounts(programId, {
        commitment: "confirmed",
        filters: [{ memcmp: { offset: 0, bytes: base58.encode(prefix) } }],
      });
      return r.map((x) => ({ pubkey: x.pubkey, account: toData(x.account) }));
    },
    getLatestBlockhash: () => connection.getLatestBlockhash("confirmed"),
    simulate: async (tx) => {
      const r = await connection.simulateTransaction(tx, { sigVerify: true, commitment: "confirmed" });
      return { err: r.value.err, logs: r.value.logs ?? [] };
    },
    send: (tx) => connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 }),
    sendRaw: (signed) => connection.sendRawTransaction(signed, { skipPreflight: true, maxRetries: 0 }),
    confirm: async (signature, blockhash, lastValidBlockHeight) => {
      const r = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      return { err: r.value.err };
    },
    getSignaturesForAddress: async (address, limit) =>
      (await connection.getSignaturesForAddress(address, { limit }, "confirmed")).map((s) => ({
        signature: s.signature,
        err: s.err,
      })),
    getSignatureStatus: async (signature) => {
      const r = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const st = r.value[0];
      return st ? { err: st.err, confirmationStatus: st.confirmationStatus ?? null, slot: st.slot } : null;
    },
    getBlockHeight: (commitment) => connection.getBlockHeight(commitment),
    getTransaction: async (signature) => {
      const t = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!t) return null;
      const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta?.loadedAddresses ?? null });
      const inner: InnerInstruction[] = [];
      for (const group of t.meta?.innerInstructions ?? []) {
        for (const ix of group.instructions) {
          const programId = keys.get(ix.programIdIndex);
          if (programId) inner.push({ programId, data: base58.decode(ix.data) });
        }
      }
      return {
        err: t.meta?.err ?? null,
        slot: t.slot,
        blockTime: t.blockTime ?? null,
        logs: t.meta?.logMessages ?? [],
        innerInstructions: inner,
      };
    },
  };
}
