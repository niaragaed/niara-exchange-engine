import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import { scrubUrls } from "../net/url-secrets.ts";
import { NIARA_WALLET_PROGRAM_ID } from "./niara-wallet.ts";
import { readProgramArea } from "./program-data.ts";
import type { SolanaRpc } from "./rpc.ts";

export { BPF_LOADER_UPGRADEABLE, PROGRAM_DATA_HEADER } from "./program-data.ts";

/**
 * Which niara_wallet program is deployed (E4a3b). TESTNET ONLY. Mirrors Niara Wallet's
 * guard (`GET /api/program`; its app/src/lib/program-version.ts): the engine decodes the
 * program's Wallet and DelegationRecord accounts (niara-wallet.ts, allowance.ts), so it
 * should know when the program on devnet is a build it has not been checked against.
 *
 * The method is the one of the wallet's scripts/record-program-binary.ts, which wrote
 * the recorded hashes: the upgradeable program's ProgramData account holds the ELF after
 * a 45-byte header (state tag, slot, upgrade authority option), followed by zero padding
 * when a smaller binary replaced a bigger one; the trailing zeros are trimmed, and the
 * sha256 (hex) and size of what is left are compared with the known builds in
 * niara-wallet-programs.json (vendored from the wallet's app/src/lib/program-binaries.json).
 *
 * The guard only reports: an unknown or unreadable program is logged and shown on
 * /health, and the service keeps serving, because the account decoders already refuse
 * a layout they do not know (503, never a guess). Nothing here is ever "known" without a
 * hash match.
 */

export interface KnownProgram {
  /** The build's label, as the wallet records it (e.g. w7j-2026-12-16). */
  id: string;
  /** sha256 (hex) of the binary, trailing zero padding trimmed. */
  sha256: string;
  /** Bytes, trailing zero padding trimmed. */
  size: number;
}

export const KNOWN_NIARA_WALLET_PROGRAMS: readonly KnownProgram[] = JSON.parse(
  readFileSync(new URL("./niara-wallet-programs.json", import.meta.url), "utf8"),
) as KnownProgram[];

/**
 * - `known`: the deployed binary is a recorded build;
 * - `unknown`: it was read, and it is not one of them;
 * - `unreadable`: it could not be read (RPC error, timeout, missing or malformed account).
 */
export type ProgramCheck =
  | { status: "known"; label: string; sha256: string; size: number }
  | { status: "unknown"; sha256: string; size: number }
  | { status: "unreadable"; error: string };

/** The binary without the zero padding an upgrade to a smaller binary leaves in ProgramData. */
export function trimPadding(elf: Uint8Array): Uint8Array {
  let end = elf.length;
  while (end > 0 && elf[end - 1] === 0) end--;
  return elf.subarray(0, end);
}

/** sha256 (hex) and size of `elf` with its trailing zeros trimmed. */
export function programDigest(elf: Uint8Array): { sha256: string; size: number } {
  const trimmed = trimPadding(elf);
  return { sha256: createHash("sha256").update(trimmed).digest("hex"), size: trimmed.length };
}

/** `elf` (the binary, after the ProgramData header) against the known builds. */
export function classifyProgram(elf: Uint8Array, known: readonly KnownProgram[] = KNOWN_NIARA_WALLET_PROGRAMS): ProgramCheck {
  const d = programDigest(elf);
  const match = known.find((k) => k.sha256 === d.sha256 && k.size === d.size);
  return match ? { status: "known", label: match.id, ...d } : { status: "unknown", ...d };
}

/**
 * Reads the deployed program (2 RPC calls; the ProgramData is about 650 KB) and classifies
 * it. Never rejects: any failure, including a timeout after `timeoutMs`, is `unreadable`.
 */
export async function checkNiaraWalletProgram(
  rpc: Pick<SolanaRpc, "getAccounts">,
  options: { programId?: PublicKey; known?: readonly KnownProgram[]; timeoutMs?: number } = {},
): Promise<ProgramCheck> {
  const read = await readProgramArea(rpc, options.programId ?? NIARA_WALLET_PROGRAM_ID, "niara_wallet", options.timeoutMs);
  return read.ok ? classifyProgram(read.area, options.known) : { status: "unreadable", error: read.error };
}

/** What /health shows while the program is not a known build (null when it is). */
export interface ProgramHealth {
  status: "unknown" | "unreadable";
  sha256: string | null;
  size: number | null;
  checkedAt: string;
}

/**
 * Runs the check at start (before the service listens) and every `intervalMs` after:
 * one log line per check, `niara_wallet_program` (known, with its label) or
 * `niara_wallet_program_unknown` (`level: warn`, with the hash and size when it was
 * read). Each check costs 2 RPC calls, outside the sweep's budget
 * (NIARA_WALLET_PROGRAM_CHECK_SECS).
 */
export class NiaraWalletProgramGuard {
  private readonly check: () => Promise<ProgramCheck>;
  private readonly log: ((event: string, data?: Record<string, unknown>) => void) | undefined;
  private readonly nowMs: () => number;
  private readonly programId: string;
  private last: { result: ProgramCheck; atMs: number } | null = null;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(options: {
    check: () => Promise<ProgramCheck>;
    log?: (event: string, data?: Record<string, unknown>) => void;
    nowMs?: () => number;
    programId?: PublicKey;
  }) {
    this.check = options.check;
    this.log = options.log;
    this.nowMs = options.nowMs ?? Date.now;
    this.programId = (options.programId ?? NIARA_WALLET_PROGRAM_ID).toBase58();
  }

  /** One check now (never rejects), logged. */
  async run(): Promise<ProgramCheck> {
    let result: ProgramCheck;
    try {
      result = await this.check();
    } catch (e) {
      result = { status: "unreadable", error: scrubUrls(e instanceof Error ? e.message : String(e)) };
    }
    this.last = { result, atMs: this.nowMs() };
    if (result.status === "known") {
      this.log?.("niara_wallet_program", { programId: this.programId, label: result.label, sha256: result.sha256, size: result.size });
    } else {
      this.log?.("niara_wallet_program_unknown", {
        level: "warn",
        programId: this.programId,
        status: result.status,
        sha256: result.status === "unknown" ? result.sha256 : null,
        size: result.status === "unknown" ? result.size : null,
        ...(result.status === "unreadable" && { error: result.error }),
        notice: "the deployed niara_wallet program is not a build this engine knows; passkey orders still work only while its accounts decode (unknown layouts are refused with 503)",
      });
    }
    return result;
  }

  /** The last result (null before the first check). */
  get current(): ProgramCheck | null {
    return this.last?.result ?? null;
  }

  /** The /health field: null while the program is a known build (or not checked yet). */
  health(): ProgramHealth | null {
    if (!this.last || this.last.result.status === "known") return null;
    const r = this.last.result;
    return {
      status: r.status,
      sha256: r.status === "unknown" ? r.sha256 : null,
      size: r.status === "unknown" ? r.size : null,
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
