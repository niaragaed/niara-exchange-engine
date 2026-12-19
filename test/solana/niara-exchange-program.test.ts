import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { createStandbyApp } from "../../src/service/http.ts";
import { PROGRAM_ID } from "../../src/solana/idl.ts";
import {
  KNOWN_NIARA_EXCHANGE_PROGRAMS,
  NiaraExchangeProgramGuard,
  checkNiaraExchangeProgram,
  classifyExchangeProgram,
  type ExchangeProgramCheck,
  type KnownExchangeProgram,
} from "../../src/solana/niara-exchange-program.ts";
import { BPF_LOADER_UPGRADEABLE, PROGRAM_DATA_HEADER } from "../../src/solana/program-data.ts";
import { mockRpc, type MockRpc } from "./mock-rpc.ts";

/**
 * The niara_exchange program guard (E4a3g): the first `size` bytes of the deployed
 * program area, hashed, against the vendored builds, the rest all zeros. A mocked RPC;
 * the "ELF" bytes are test data, except in the sibling checks, which read the real
 * binaries (the dumped 2026-11-14 one in ~/niara-logs/e4p, the E4p build in
 * niara-exchange-solana) when they are on this machine. Nothing touches a network.
 */

const OLD_DUMP = join(homedir(), "niara-logs", "e4p", "deployed-2026-12-18.so");
const NEW_BUILD = join(homedir(), "niara-exchange-solana", "target", "deploy", "niara_exchange.so");

const u32le = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

/** The upgradeable loader's two accounts for `area` (deployed in `slot`), as devnet serves them. */
function deploy(rpc: MockRpc, area: Uint8Array, slot = 522155572n): void {
  const programData = Keypair.generate().publicKey;
  rpc.set(PROGRAM_ID, { owner: BPF_LOADER_UPGRADEABLE, lamports: 1, data: Uint8Array.from([...u32le(2), ...programData.toBytes()]) });
  const header = new Uint8Array(PROGRAM_DATA_HEADER);
  header.set(u32le(3), 0);
  new DataView(header.buffer).setBigUint64(4, slot, true);
  header[12] = 1;
  header.set(Keypair.generate().publicKey.toBytes(), 13);
  rpc.set(programData, { owner: BPF_LOADER_UPGRADEABLE, lamports: 1, data: Uint8Array.from([...header, ...area]) });
}

/** A test "ELF" ending in zero bytes, like the 2026-11-14 binary (whose last 15 bytes are 0). */
function testElf(seed: number, length = 4096, zeroTail = 15): Uint8Array {
  const b = Uint8Array.from({ length }, (_, i) => ((i * 31 + seed) % 251) + 1);
  b.fill(0, length - zeroTail);
  return b;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const registry = (elf: Uint8Array, enforcesDeadline: boolean, id = "TEST-BUILD"): KnownExchangeProgram => ({
  id,
  sha256: sha(elf),
  size: elf.length,
  enforcesDeadline,
  source: "TEST DATA",
});
const padded = (elf: Uint8Array, zeros: number) => Uint8Array.from([...elf, ...new Uint8Array(zeros)]);

describe("vendored niara_exchange builds", () => {
  it("lists both builds: 2026-11-14 (deadline ignored, a2423edf..., 759 704 bytes) and E4p 845946a (enforced, d97bbdf9..., 765 048 bytes)", () => {
    expect(KNOWN_NIARA_EXCHANGE_PROGRAMS.map((k) => [k.sha256, k.size, k.enforcesDeadline])).toEqual([
      ["a2423edf39b497afac616b87f223c568ef2048b10783600413f244577ad892b2", 759704, false],
      ["d97bbdf9f9b1a35fe70ddf636d53ba05c175df03034a3c9267a9ec96f58333a1", 765048, true],
    ]);
  });

  it.skipIf(!existsSync(OLD_DUMP))("the dumped devnet binary is the old build, as deployed (exactly its size) and after any zero padding", () => {
    const elf = new Uint8Array(readFileSync(OLD_DUMP));
    expect(elf.length).toBe(759704);
    // Its own last bytes are zeros: trimming trailing zeros would not find it.
    expect(elf.at(-1)).toBe(0);
    expect(classifyExchangeProgram(elf, 1n)).toMatchObject({ status: "known", label: "2026-11-14-deadline-ignored", enforcesDeadline: false });
    expect(classifyExchangeProgram(padded(elf, 10240), 1n)).toMatchObject({ status: "known", enforcesDeadline: false });
  });

  it.skipIf(!existsSync(NEW_BUILD))("the E4p build is the new build in the program area as the documented upgrade leaves it (769 944 bytes after the 10 240-byte extension)", () => {
    const elf = new Uint8Array(readFileSync(NEW_BUILD));
    expect(elf.length).toBe(765048);
    const area = padded(elf, 769944 - elf.length);
    expect(classifyExchangeProgram(area, 2n)).toMatchObject({ status: "known", label: "e4p-845946a-deadline-enforced", enforcesDeadline: true, slot: "2" });
    // One flipped byte in the code, or a non-zero byte in the padding: unknown.
    const flipped = Uint8Array.from(area);
    flipped[1000] = flipped[1000]! ^ 1;
    expect(classifyExchangeProgram(flipped, 2n).status).toBe("unknown");
    const tail = Uint8Array.from(area);
    tail[area.length - 1] = 1;
    expect(classifyExchangeProgram(tail, 2n).status).toBe("unknown");
  });
});

describe("classifyExchangeProgram", () => {
  const old = testElf(1);
  const neu = testElf(2, 5000);
  const known = [registry(old, false, "TEST-OLD"), registry(neu, true, "TEST-NEW")];

  it("knows a build from its first `size` bytes, followed by zeros only", () => {
    expect(classifyExchangeProgram(old, 7n, known)).toEqual({ status: "known", label: "TEST-OLD", enforcesDeadline: false, sha256: sha(old), size: 4096, slot: "7" });
    expect(classifyExchangeProgram(padded(neu, 300), 8n, known)).toMatchObject({ status: "known", label: "TEST-NEW", enforcesDeadline: true });
  });

  it("anything else is unknown: another binary, a known prefix followed by more code, a truncated build", () => {
    const other = testElf(3);
    expect(classifyExchangeProgram(other, 1n, known)).toEqual({ status: "unknown", areaBytes: 4096, sha256: sha(other), slot: "1" });
    expect(classifyExchangeProgram(Uint8Array.from([...old, 0, 0, 7]), 1n, known).status).toBe("unknown");
    expect(classifyExchangeProgram(old.subarray(0, 4095), 1n, known).status).toBe("unknown");
    expect(classifyExchangeProgram(old, 1n, []).status).toBe("unknown");
  });
});

describe("checkNiaraExchangeProgram (mocked RPC)", () => {
  it("reads the Program account, then its ProgramData, and classifies the area after the 45-byte header", async () => {
    const rpc = mockRpc();
    const elf = testElf(4);
    deploy(rpc, padded(elf, 64), 99n);
    expect(await checkNiaraExchangeProgram(rpc, { known: [registry(elf, true)] })).toMatchObject({ status: "known", label: "TEST-BUILD", slot: "99" });
  });

  it("is unreadable without the accounts, with a malformed one, or past the timeout; never throws", async () => {
    const rpc = mockRpc();
    expect(await checkNiaraExchangeProgram(rpc)).toEqual({ status: "unreadable", error: "the niara_exchange program account was not found" });
    rpc.set(PROGRAM_ID, { owner: PublicKey.default, lamports: 1, data: new Uint8Array(36) });
    expect(await checkNiaraExchangeProgram(rpc)).toMatchObject({ status: "unreadable", error: expect.stringMatching(/not an upgradeable loader Program/) });
    const slow = { getAccounts: () => new Promise<never>(() => undefined) };
    expect(await checkNiaraExchangeProgram(slow, { timeoutMs: 10 })).toEqual({ status: "unreadable", error: "no answer within 10 ms" });
    const failing = { getAccounts: () => Promise.reject(new Error("fetch failed https://rpc.example/TEST-KEY")) };
    const r = await checkNiaraExchangeProgram(failing);
    expect(r.status).toBe("unreadable");
    expect(JSON.stringify(r)).not.toContain("TEST-KEY");
  });
});

describe("NiaraExchangeProgramGuard", () => {
  const known = (label = "TEST-OLD", enforcesDeadline = false): ExchangeProgramCheck => ({
    status: "known",
    label,
    enforcesDeadline,
    sha256: "aa".repeat(32),
    size: 10,
    slot: "5",
  });

  it("pauses Solana sends before the first check and while unknown or unreadable, resumes on a known build, and logs each change once", async () => {
    const results: ExchangeProgramCheck[] = [
      { status: "unknown", areaBytes: 12, sha256: "bb".repeat(32), slot: "6" },
      { status: "unreadable", error: "no answer within 15000 ms" },
      known("TEST-NEW", true),
      known("TEST-NEW", true),
      { status: "unknown", areaBytes: 12, sha256: "cc".repeat(32), slot: "7" },
    ];
    const lines: { event: string; data?: Record<string, unknown> }[] = [];
    const guard = new NiaraExchangeProgramGuard({ check: async () => results.shift()!, log: (event, data) => lines.push({ event, ...(data && { data }) }), nowMs: () => Date.UTC(2026, 11, 19) });
    expect(guard.pausedReason()).toBe("unknown_program");
    expect(guard.health()).toBeNull();

    await guard.run();
    expect(guard.pausedReason()).toBe("unknown_program");
    expect(lines.map((l) => l.event)).toEqual(["niara_exchange_program_unknown", "settlement_paused"]);
    expect(lines[1]!.data).toMatchObject({ level: "error", reason: "unknown_program", chain: "solana-devnet" });
    expect(guard.health()).toEqual({ status: "unknown", label: null, enforcesDeadline: null, sha256: "bb".repeat(32), slot: "6", sendsPaused: true, checkedAt: "2026-12-19T00:00:00.000Z" });

    await guard.run(); // unreadable: still paused, no second settlement_paused
    expect(lines.map((l) => l.event).slice(2)).toEqual(["niara_exchange_program_unknown"]);

    await guard.run(); // known: resumes
    expect(guard.pausedReason()).toBeNull();
    expect(lines.map((l) => l.event).slice(3)).toEqual(["niara_exchange_program", "settlement_resumed"]);
    expect(lines[3]!.data).toMatchObject({ label: "TEST-NEW", enforcesDeadline: true });
    expect(guard.health()).toMatchObject({ status: "known", label: "TEST-NEW", enforcesDeadline: true, sendsPaused: false });

    await guard.run(); // known again: no resume line
    expect(lines.map((l) => l.event).slice(5)).toEqual(["niara_exchange_program"]);

    await guard.run(); // unknown again: paused again
    expect(guard.pausedReason()).toBe("unknown_program");
    expect(lines.map((l) => l.event).slice(6)).toEqual(["niara_exchange_program_unknown", "settlement_paused"]);
  });

  it("a first check that finds a known build logs no pause or resume; a throwing check is unreadable", async () => {
    const lines: string[] = [];
    const ok = new NiaraExchangeProgramGuard({ check: async () => known(), log: (e) => lines.push(e) });
    await ok.run();
    expect(lines).toEqual(["niara_exchange_program"]);
    const bad = new NiaraExchangeProgramGuard({ check: async () => Promise.reject(new Error("boom")) });
    expect(await bad.run()).toEqual({ status: "unreadable", error: "boom" });
    expect(bad.pausedReason()).toBe("unknown_program");
  });

  it("/health shows the live build once checked, also in standby, without changing status", async () => {
    const guard = new NiaraExchangeProgramGuard({ check: async () => known() });
    const app = () => createStandbyApp({ exchangeProgram: () => guard.health() });
    expect(await (await app().request("/health")).json()).not.toHaveProperty("niaraExchangeProgram");
    await guard.run();
    const body = await (await app().request("/health")).json();
    expect(body).toMatchObject({ status: "standby", niaraExchangeProgram: { status: "known", label: "TEST-OLD", enforcesDeadline: false, sendsPaused: false } });
  });
});
