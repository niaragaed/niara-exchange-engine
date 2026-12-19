import { readFileSync } from "node:fs";
import { getAddress, isAddress, isAddressEqual, keccak256, type Address, type Hex } from "viem";
import { CHAINS } from "../chains.ts";
import { scrubUrls } from "../net/url-secrets.ts";
import { EVM_CHAIN_IDS, isEvmChainId, type EvmChainId } from "./settings.ts";

/**
 * Which NiaraSettlement code is at each EVM chain's settlement address (E4a3g). TESTNET ONLY.
 *
 * The engine encodes `settle` with the vendored ABI (deadline version, selector 0x332ce398).
 * It sends only to a deployment it knows: at start and every SETTLEMENT_CODE_CHECK_SECS the
 * code at the chain's settlement address (`public.chains.settlement_program`, read again
 * each time from the service's catalog) is read with `eth_getCode` and its keccak256 (the
 * account's codeHash) compared with the chain's list in `settlement-code-hashes.json`. The
 * runtime code embeds the constructor's immutables, so each hash belongs to one deployment.
 *
 * Sends on a chain are paused (`settlement_paused`, nothing signed or broadcast,
 * rebroadcasts included) while:
 * - `unknown_settlement_code`: the code is not in the list, there is no code, or it could
 *   not be read; it resumes (`settlement_resumed`) once a check finds a known code;
 * - `settlement_address_changed`: the row now names another address than the one the
 *   adapter was bound to at start; only a restart binds the new one.
 * Reads, expiry and order admission are unchanged.
 */

export interface KnownSettlementCode {
  label: string;
  codeHash: Hex;
  source: string;
}

function loadKnown(): Readonly<Record<EvmChainId, readonly KnownSettlementCode[]>> {
  const json = JSON.parse(readFileSync(new URL("./settlement-code-hashes.json", import.meta.url), "utf8")) as { chains: Record<string, KnownSettlementCode[]> };
  const out = {} as Record<EvmChainId, KnownSettlementCode[]>;
  for (const k of Object.keys(json.chains)) if (!isEvmChainId(k)) throw new Error(`settlement-code-hashes.json: unknown chain ${k}`);
  for (const id of EVM_CHAIN_IDS) {
    const list = json.chains[id];
    if (!Array.isArray(list)) throw new Error(`settlement-code-hashes.json: ${id} is missing`);
    for (const e of list) if (!/^0x[0-9a-f]{64}$/.test(e.codeHash)) throw new Error(`settlement-code-hashes.json: ${id}: ${e.codeHash} is not a lowercase 32-byte hash`);
    out[id] = list;
  }
  return out;
}

export const KNOWN_SETTLEMENT_CODE = loadKnown();

export type SettlementCodeCheck =
  | { status: "known"; address: Address; label: string; codeHash: Hex }
  | { status: "unknown"; address: Address; codeHash: Hex | null }
  | { status: "unreadable"; address: Address | null; error: string }
  | { status: "address_changed"; address: Address | null; boundAddress: Address };

/** `code` (eth_getCode at `address`) against the chain's known deployments; "0x" (no code) is unknown. */
export function classifySettlementCode(
  chain: EvmChainId,
  address: Address,
  code: Hex | undefined,
  known: readonly KnownSettlementCode[] = KNOWN_SETTLEMENT_CODE[chain],
): SettlementCodeCheck {
  if (!code || code === "0x") return { status: "unknown", address, codeHash: null };
  const codeHash = keccak256(code);
  const match = known.find((k) => k.codeHash === codeHash);
  return match ? { status: "known", address, label: match.label, codeHash } : { status: "unknown", address, codeHash };
}

export interface SettlementCodeHealth {
  status: SettlementCodeCheck["status"];
  address: string | null;
  label: string | null;
  codeHash: string | null;
  sendsPaused: boolean;
  checkedAt: string;
}

export type SettlementCodePause = "unknown_settlement_code" | "settlement_address_changed";

interface ChainWatch {
  chain: EvmChainId;
  /** The address the adapter was bound to at start. */
  bound: Address;
  /** The row's current settlement_program (the service's catalog, refreshed from the database). */
  current: () => string | null;
  getCode: (address: Address) => Promise<Hex | undefined>;
  last: { result: SettlementCodeCheck; atMs: number } | null;
}

/**
 * One guard for every EVM chain the worker settles on. Each check costs one eth_getCode
 * per chain. One line per check and chain: `settlement_code` (known) or
 * `settlement_code_unknown` (error); `settlement_paused` and `settlement_resumed` on changes.
 */
export class SettlementCodeGuard {
  private readonly watches = new Map<EvmChainId, ChainWatch>();
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly nowMs: () => number;
  private readonly known: Readonly<Record<EvmChainId, readonly KnownSettlementCode[]>>;
  private readonly timeoutMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(options: {
    log?: (event: string, data?: Record<string, unknown>) => void;
    nowMs?: () => number;
    known?: Readonly<Record<EvmChainId, readonly KnownSettlementCode[]>>;
    timeoutMs?: number;
  } = {}) {
    this.log = options.log ?? (() => undefined);
    this.nowMs = options.nowMs ?? Date.now;
    this.known = options.known ?? KNOWN_SETTLEMENT_CODE;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** Watches `chain`: its adapter was bound to `bound`; `current` reads the row's address now. */
  watch(chain: EvmChainId, o: { bound: Address; current: () => string | null; getCode: (address: Address) => Promise<Hex | undefined> }): void {
    this.watches.set(chain, { chain, bound: getAddress(o.bound), current: o.current, getCode: o.getCode, last: null });
  }

  /** One check of every watched chain now (never rejects), logged. */
  async run(): Promise<void> {
    await Promise.all([...this.watches.values()].map((w) => this.checkOne(w)));
  }

  private async checkOne(w: ChainWatch): Promise<SettlementCodeCheck> {
    const result = await this.read(w);
    const wasPaused = this.pausedReason(w.chain);
    const first = w.last === null;
    w.last = { result, atMs: this.nowMs() };
    const where = { chain: w.chain, chainId: CHAINS[w.chain].caip2 };
    if (result.status === "known") {
      this.log("settlement_code", { ...where, address: result.address, label: result.label, codeHash: result.codeHash });
    } else {
      this.log("settlement_code_unknown", {
        level: "error",
        ...where,
        ...result,
        notice:
          result.status === "address_changed"
            ? "public.chains.settlement_program no longer names the address this process settles with: no settlement is sent on this chain until a restart binds the new one"
            : "the code at the settlement address is not a NiaraSettlement deployment this engine knows: no settlement is sent on this chain until it is",
      });
    }
    const now = this.pausedReason(w.chain);
    if (now !== null && (now !== wasPaused || first)) {
      this.log("settlement_paused", {
        level: "error",
        ...where,
        reason: now,
        notice: "no settlement transaction is signed or broadcast on this chain (rebroadcasts included); reads, expiry and order admission are unchanged",
      });
    } else if (now === null && wasPaused !== null && !first) {
      this.log("settlement_resumed", { ...where, reason: wasPaused, notice: "the settlement address holds a known NiaraSettlement deployment again: settlement sends resume" });
    }
    return result;
  }

  private async read(w: ChainWatch): Promise<SettlementCodeCheck> {
    const row = w.current();
    const address = row !== null && isAddress(row, { strict: false }) ? getAddress(row) : null;
    if (address === null || !isAddressEqual(address, w.bound)) return { status: "address_changed", address, boundAddress: w.bound };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${this.timeoutMs} ms`)), this.timeoutMs);
    });
    try {
      const code = await Promise.race([w.getCode(address), timeout]);
      return classifySettlementCode(w.chain, address, code, this.known[w.chain]);
    } catch (e) {
      return { status: "unreadable", address, error: scrubUrls(e instanceof Error ? e.message : String(e)) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Why `chain`'s sends are paused, or null. A watched chain is paused until its first check finds a known code. */
  pausedReason(chain: EvmChainId): SettlementCodePause | null {
    const w = this.watches.get(chain);
    if (!w) return null;
    const r = w.last?.result;
    if (r?.status === "known") return null;
    return r?.status === "address_changed" ? "settlement_address_changed" : "unknown_settlement_code";
  }

  /** /health's `settlementCode`: per watched chain once checked. */
  health(): Partial<Record<EvmChainId, SettlementCodeHealth>> {
    const out: Partial<Record<EvmChainId, SettlementCodeHealth>> = {};
    for (const w of [...this.watches.values()].sort((a, b) => a.chain.localeCompare(b.chain))) {
      if (!w.last) continue;
      const r = w.last.result;
      out[w.chain] = {
        status: r.status,
        address: r.address,
        label: r.status === "known" ? r.label : null,
        codeHash: r.status === "known" || r.status === "unknown" ? r.codeHash : null,
        sendsPaused: r.status !== "known",
        checkedAt: new Date(w.last.atMs).toISOString(),
      };
    }
    return out;
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.run().finally(() => {
        this.running = false;
      });
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
