import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import { CHAINS } from "../chains.ts";
import { scrubUrls } from "../net/url-secrets.ts";
import { PROGRAM_ID } from "./idl.ts";
import { readProgramArea } from "./program-data.ts";
import type { SolanaRpc } from "./rpc.ts";

/**
 * Which niara_exchange program is deployed (E4a3g). TESTNET ONLY. The engine builds its
 * `settle` instructions from the vendored IDL; it sends them only to a program build it
 * knows, and it says which one is live.
 *
 * The comparison is the one niara-exchange-solana documents (docs/devnet-deploy.md,
 * "Provenance of the deployed binary" and step 7 of the upgrade): the sha256 of the FIRST
 * `size` bytes of the ProgramData's program area (after its 45-byte header), where `size`
 * is the build's byte length. Trimming trailing zeros does not work here: the 2026-11-14
 * ELF itself ends in 15 zero bytes. Every byte after `size` must also be zero (the padding
 * a smaller binary or an extension leaves), so nothing can hide behind a known prefix.
 *
 * Both builds are known (`niara-exchange-programs.json`): the deployed 2026-11-14 one,
 * which accepts the 48-byte settle and ignores its deadline, and the E4p one, which
 * enforces it (SettlementExpired, 6062). An unknown or unreadable program pauses Solana
 * settlement sends (`settlement_paused`, reason `unknown_program`): nothing is signed or
 * broadcast on Solana, rebroadcasts of stored attempts included, until a check finds a
 * known build again (`settlement_resumed`). Reads, expiry and order admission are unchanged.
 */

export interface KnownExchangeProgram {
  /** The build's label. */
  id: string;
  /** sha256 (hex) of the first `size` bytes of the program area. */
  sha256: string;
  /** The build's length in bytes, as `solana program dump` and the build output give it. */
  size: number;
  /** Whether `settle` checks its deadline (SettlementExpired) or ignores it. */
  enforcesDeadline: boolean;
  /** Where the hash comes from. */
  source: string;
}

export const KNOWN_NIARA_EXCHANGE_PROGRAMS: readonly KnownExchangeProgram[] = JSON.parse(
  readFileSync(new URL("./niara-exchange-programs.json", import.meta.url), "utf8"),
) as KnownExchangeProgram[];

/**
 * - `known`: the program area is a recorded build followed by zeros only;
 * - `unknown`: it was read, and it is not;
 * - `unreadable`: it could not be read.
 * `slot`: the slot the program was last deployed in (ProgramData header), when read.
 */
export type ExchangeProgramCheck =
  | { status: "known"; label: string; enforcesDeadline: boolean; sha256: string; size: number; slot: string }
  | { status: "unknown"; areaBytes: number; sha256: string; slot: string }
  | { status: "unreadable"; error: string };

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function zerosFrom(area: Uint8Array, at: number): boolean {
  for (let i = at; i < area.length; i++) if (area[i] !== 0) return false;
  return true;
}

/** `area` (the ProgramData after its header) against the known builds. */
export function classifyExchangeProgram(
  area: Uint8Array,
  slot: bigint,
  known: readonly KnownExchangeProgram[] = KNOWN_NIARA_EXCHANGE_PROGRAMS,
): ExchangeProgramCheck {
  for (const k of known) {
    if (area.length < k.size || !zerosFrom(area, k.size)) continue;
    if (sha256(area.subarray(0, k.size)) === k.sha256) {
      return { status: "known", label: k.id, enforcesDeadline: k.enforcesDeadline, sha256: k.sha256, size: k.size, slot: slot.toString() };
    }
  }
  return { status: "unknown", areaBytes: area.length, sha256: sha256(area), slot: slot.toString() };
}

/** Reads the deployed program (2 RPC calls, about 760 KB) and classifies it. Never rejects. */
export async function checkNiaraExchangeProgram(
  rpc: Pick<SolanaRpc, "getAccounts">,
  options: { programId?: PublicKey; known?: readonly KnownExchangeProgram[]; timeoutMs?: number } = {},
): Promise<ExchangeProgramCheck> {
  const read = await readProgramArea(rpc, options.programId ?? PROGRAM_ID, "niara_exchange", options.timeoutMs);
  return read.ok ? classifyExchangeProgram(read.area, read.slot, options.known) : { status: "unreadable", error: read.error };
}

/** What /health shows: the live build, always (once checked), and whether Solana sends are paused. */
export interface ExchangeProgramHealth {
  status: ExchangeProgramCheck["status"];
  label: string | null;
  enforcesDeadline: boolean | null;
  sha256: string | null;
  slot: string | null;
  sendsPaused: boolean;
  checkedAt: string;
}

/**
 * Runs the check before the worker starts and every `intervalMs` after. One log line per
 * check: `niara_exchange_program` (known: label, whether the deadline is enforced) or
 * `niara_exchange_program_unknown` (error: the hash and size, or the read error). On each
 * change between known and not, `settlement_paused` (reason `unknown_program`, error) or
 * `settlement_resumed`. Before the first check, sends are paused.
 */
export class NiaraExchangeProgramGuard {
  private readonly check: () => Promise<ExchangeProgramCheck>;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly nowMs: () => number;
  private readonly programId: string;
  private last: { result: ExchangeProgramCheck; atMs: number } | null = null;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(options: {
    check: () => Promise<ExchangeProgramCheck>;
    log?: (event: string, data?: Record<string, unknown>) => void;
    nowMs?: () => number;
    programId?: PublicKey;
  }) {
    this.check = options.check;
    this.log = options.log ?? (() => undefined);
    this.nowMs = options.nowMs ?? Date.now;
    this.programId = (options.programId ?? PROGRAM_ID).toBase58();
  }

  /** One check now (never rejects), logged. */
  async run(): Promise<ExchangeProgramCheck> {
    let result: ExchangeProgramCheck;
    try {
      result = await this.check();
    } catch (e) {
      result = { status: "unreadable", error: scrubUrls(e instanceof Error ? e.message : String(e)) };
    }
    const wasPaused = this.pausedReason() !== null;
    const first = this.last === null;
    this.last = { result, atMs: this.nowMs() };
    const where = { chain: "solana-devnet", chainId: CHAINS["solana-devnet"].caip2, programId: this.programId };
    if (result.status === "known") {
      this.log("niara_exchange_program", { ...where, label: result.label, enforcesDeadline: result.enforcesDeadline, sha256: result.sha256, size: result.size, slot: result.slot });
      if (wasPaused && !first) {
        this.log("settlement_resumed", { ...where, reason: "unknown_program", notice: `the niara_exchange program is a known build again (${result.label}): Solana settlement sends resume` });
      }
    } else {
      this.log("niara_exchange_program_unknown", {
        level: "error",
        ...where,
        status: result.status,
        ...(result.status === "unknown" ? { sha256: result.sha256, areaBytes: result.areaBytes, slot: result.slot } : { error: result.error }),
        notice: "the deployed niara_exchange program is not a build this engine knows: no Solana settlement is sent until it is",
      });
      if (!wasPaused || first) {
        this.log("settlement_paused", {
          level: "error",
          ...where,
          reason: "unknown_program",
          notice: "no settlement transaction is signed or broadcast on solana-devnet (rebroadcasts included) until a check finds a known niara_exchange build; reads, expiry and order admission are unchanged",
        });
      }
    }
    return result;
  }

  /** The last result (null before the first check). */
  get current(): ExchangeProgramCheck | null {
    return this.last?.result ?? null;
  }

  /** Why Solana settlement sends are paused (`unknown_program`), or null while the program is a known build. */
  pausedReason(): "unknown_program" | null {
    return this.last?.result.status === "known" ? null : "unknown_program";
  }

  /** The /health field: null before the first check. */
  health(): ExchangeProgramHealth | null {
    if (!this.last) return null;
    const r = this.last.result;
    return {
      status: r.status,
      label: r.status === "known" ? r.label : null,
      enforcesDeadline: r.status === "known" ? r.enforcesDeadline : null,
      sha256: r.status === "unreadable" ? null : r.sha256,
      slot: r.status === "unreadable" ? null : r.slot,
      sendsPaused: r.status !== "known",
      checkedAt: new Date(this.last.atMs).toISOString(),
    };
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
