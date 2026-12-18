import { CHAINS, type ChainId } from "../chains.ts";

/**
 * An RPC that answers a send with ANOTHER transaction id than the one computed from the
 * signed bytes (E4a3e). Our id (Solana: the first signature; EVM: keccak256 of the
 * signed bytes) is authoritative: it is the one recorded before the broadcast, and the
 * RPC's answer is never stored. The send is treated as possibly broadcast: no new
 * transaction is sent for it; the attempt is resolved on-chain by our id
 * (`attemptState`), like any send whose outcome is unknown.
 *
 * Each mismatch is logged `rpc_id_mismatch` (error) with the chain, the RPC's host only
 * (never its URL), the expected and the returned id, and counted per chain. After
 * RPC_ID_MISMATCH_LIMIT in one process, the chain's RPC is not trusted to broadcast:
 * nothing more is SENT on that chain (no settlement, no replacement, no rebroadcast)
 * until the service restarts (`settlement_paused`, reason `rpc_untrusted`, error).
 * Reads and order admission are unchanged. /health shows the counts (`settlementRpc`).
 */

/** Mismatches on one chain, in one process, after which sends on that chain stop until a restart. */
export const RPC_ID_MISMATCH_LIMIT = 3;

export interface RpcIdHealth {
  idMismatches: number;
  paused: boolean;
}

export interface RpcIdGuardOptions {
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Per chain, the RPC's host (never its URL: it may carry an API key). */
  rpcHosts?: Partial<Record<ChainId, string | null>>;
  limit?: number;
}

/** An id as the RPC returned it, made safe for a log line: its characters limited, its length bounded. */
function shown(id: unknown): string {
  return String(id)
    .replace(/[^0-9A-Za-z]/g, "?")
    .slice(0, 128);
}

export class RpcIdGuard {
  private readonly counts = new Map<ChainId, number>();
  private readonly pausedChains = new Set<ChainId>();
  private readonly limit: number;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly o: RpcIdGuardOptions;

  constructor(o: RpcIdGuardOptions = {}) {
    this.o = o;
    this.limit = o.limit ?? RPC_ID_MISMATCH_LIMIT;
    if (!Number.isSafeInteger(this.limit) || this.limit < 1) throw new RangeError(`limit must be a positive integer, got ${this.limit}`);
    this.log = o.log ?? (() => undefined);
  }

  /** A chain whose adapter reports here: listed on /health from the start, with 0 mismatches. */
  watch(chain: ChainId): void {
    if (!this.counts.has(chain)) this.counts.set(chain, 0);
  }

  /** The RPC of `chain` answered `returned` for the transaction whose id is `expected`. */
  record(chain: ChainId, expected: string, returned: unknown): void {
    const count = (this.counts.get(chain) ?? 0) + 1;
    this.counts.set(chain, count);
    const where = { chain, chainId: CHAINS[chain].caip2, rpcHost: this.o.rpcHosts?.[chain] ?? null };
    this.log("rpc_id_mismatch", {
      level: "error",
      ...where,
      expected,
      returned: shown(returned),
      count,
      limit: this.limit,
      notice:
        "the RPC answered another transaction id than the one computed from the signed bytes: ours is kept (the RPC's is never stored); the send is treated as possibly broadcast and resolved on-chain by our id, never sent again as a new transaction",
    });
    if (count >= this.limit && !this.pausedChains.has(chain)) {
      this.pausedChains.add(chain);
      this.log("settlement_paused", {
        level: "error",
        ...where,
        reason: "rpc_untrusted",
        idMismatches: count,
        notice: `the RPC answered a wrong transaction id ${count} times: no settlement transaction is sent on this chain until the service restarts; reads and order admission are unchanged`,
      });
    }
  }

  /** True once `chain`'s RPC is not trusted to broadcast: nothing is sent on it until a restart. */
  paused(chain: ChainId): boolean {
    return this.pausedChains.has(chain);
  }

  /** /health's `settlementRpc`: per watched chain, its mismatch count and whether sends are paused. */
  health(): Partial<Record<ChainId, RpcIdHealth>> {
    const out: Partial<Record<ChainId, RpcIdHealth>> = {};
    for (const chain of [...this.counts.keys()].sort()) out[chain] = { idMismatches: this.counts.get(chain)!, paused: this.pausedChains.has(chain) };
    return out;
  }
}
