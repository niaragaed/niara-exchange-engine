import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { createStandbyApp } from "../../src/service/http.ts";
import { NIARA_WALLET_PROGRAM_ID } from "../../src/solana/niara-wallet.ts";
import {
  BPF_LOADER_UPGRADEABLE,
  KNOWN_NIARA_WALLET_PROGRAMS,
  NiaraWalletProgramGuard,
  PROGRAM_DATA_HEADER,
  checkNiaraWalletProgram,
  classifyProgram,
  programDigest,
  type KnownProgram,
  type ProgramCheck,
} from "../../src/solana/niara-wallet-program.ts";
import { mockRpc, type MockRpc } from "./mock-rpc.ts";

/**
 * The niara_wallet program guard (E4a3b): the deployed ProgramData, hashed as the wallet's
 * scripts/record-program-binary.ts does, against the vendored builds. A mocked RPC; the
 * "ELF" bytes are test data, except in the sibling check, which reads the wallet repo's
 * own build (skipped when that repo is not on this machine). Nothing touches a network.
 */

const W7J: KnownProgram = {
  id: "w7j-2026-12-16",
  sha256: "e74be95ab834bcfe9422a38f624198b1bac13480ddd272e081e5c2d97e3345ee",
  size: 648249,
};
const WALLET_REPO = join(homedir(), "niara-wallet");
const WALLET_BUILD = join(WALLET_REPO, "target", "deploy", "niara_wallet.so");
const WALLET_REGISTRY = join(WALLET_REPO, "app", "src", "lib", "program-binaries.json");

const u32le = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

/** The upgradeable loader's two accounts for `elf`, as devnet serves them. */
function deploy(rpc: MockRpc, elf: Uint8Array, over: { programTag?: number; dataTag?: number; owner?: PublicKey } = {}): void {
  const programData = Keypair.generate().publicKey;
  const owner = over.owner ?? BPF_LOADER_UPGRADEABLE;
  rpc.set(NIARA_WALLET_PROGRAM_ID, { owner, lamports: 1, data: Uint8Array.from([...u32le(over.programTag ?? 2), ...programData.toBytes()]) });
  const header = new Uint8Array(PROGRAM_DATA_HEADER);
  header.set(u32le(over.dataTag ?? 3), 0); // tag, then the slot (u64) and the upgrade authority option
  header[12] = 1;
  header.set(Keypair.generate().publicKey.toBytes(), 13);
  rpc.set(programData, { owner, lamports: 1, data: Uint8Array.from([...header, ...elf]) });
}

/** A test "ELF": arbitrary bytes, not a program. */
const testElf = (seed: number, length = 4096) => Uint8Array.from({ length }, (_, i) => ((i * 31 + seed) % 251) + 1);

const registryOf = (elf: Uint8Array, id = "TEST-BUILD"): KnownProgram[] => [{ id, ...programDigest(elf) }];

describe("the method of record-program-binary.ts", () => {
  it("hashes the binary after the 45-byte header with its trailing zero padding trimmed", async () => {
    const elf = testElf(1);
    const rpc = mockRpc();
    deploy(rpc, Uint8Array.from([...elf, 0, 0, 0, 0, 0, 0, 0])); // a smaller build left padding behind
    const r = await checkNiaraWalletProgram(rpc, { known: registryOf(elf) });
    expect(r).toEqual({
      status: "known",
      label: "TEST-BUILD",
      sha256: createHash("sha256").update(elf).digest("hex"),
      size: elf.length,
    });
  });

  it("the vendored list holds the recorded devnet build", () => {
    expect(KNOWN_NIARA_WALLET_PROGRAMS).toEqual([W7J]);
  });

  it.skipIf(!existsSync(WALLET_BUILD))("the wallet repo's build, served as devnet ProgramData, is the recorded w7j-2026-12-16; one changed byte is unknown", async () => {
    const elf = new Uint8Array(readFileSync(WALLET_BUILD));
    const rpc = mockRpc();
    deploy(rpc, elf);
    expect(await checkNiaraWalletProgram(rpc)).toEqual({ status: "known", label: W7J.id, sha256: W7J.sha256, size: W7J.size });
    const altered = Uint8Array.from(elf);
    altered[1000] = altered[1000]! ^ 0xff;
    deploy(rpc, altered);
    const r = await checkNiaraWalletProgram(rpc);
    expect(r).toMatchObject({ status: "unknown", size: W7J.size });
    expect(r.status === "unknown" && r.sha256).not.toBe(W7J.sha256);
  });

  it.skipIf(!existsSync(WALLET_REGISTRY))("every vendored build is one the wallet recorded, with the same hash and size", () => {
    const wallet = JSON.parse(readFileSync(WALLET_REGISTRY, "utf8")) as KnownProgram[];
    for (const k of KNOWN_NIARA_WALLET_PROGRAMS) {
      expect(wallet.find((w) => w.id === k.id)).toMatchObject({ sha256: k.sha256, size: k.size });
    }
  });
});

describe("known only on a hash match", () => {
  it("the recorded hash is known; an altered hash or another size is not", () => {
    const elf = testElf(2);
    const d = programDigest(elf);
    expect(classifyProgram(elf, [{ id: "TEST-BUILD", ...d }])).toMatchObject({ status: "known", label: "TEST-BUILD" });
    const flipped = d.sha256.slice(0, -1) + (d.sha256.endsWith("0") ? "1" : "0");
    expect(classifyProgram(elf, [{ id: "TEST-BUILD", sha256: flipped, size: d.size }])).toEqual({ status: "unknown", ...d });
    expect(classifyProgram(elf, [{ id: "TEST-BUILD", sha256: d.sha256, size: d.size + 1 }])).toEqual({ status: "unknown", ...d });
    expect(classifyProgram(elf)).toEqual({ status: "unknown", ...d }); // not one of the vendored builds
  });

  const unreadable: [string, (rpc: MockRpc) => void, RegExp][] = [
    ["the RPC fails", (rpc) => (rpc.failNextRead = new Error("TEST: request to https://rpc.example.test/v2/TESTKEY0123456789 failed")), /TEST: request to <url> failed/],
    ["the program account is missing", () => undefined, /program account was not found/],
    ["the program is not owned by the upgradeable loader", (rpc) => deploy(rpc, testElf(3), { owner: Keypair.generate().publicKey }), /not an upgradeable loader Program/],
    ["the program account is not a Program", (rpc) => deploy(rpc, testElf(3), { programTag: 3 }), /not an upgradeable loader Program/],
    ["the ProgramData is not a ProgramData account", (rpc) => deploy(rpc, testElf(3), { dataTag: 1 }), /ProgramData account was not found or is not/],
  ];
  for (const [what, arrange, error] of unreadable) {
    it(`a failed read is unreadable, never known: ${what}`, async () => {
      const rpc = mockRpc();
      arrange(rpc);
      const r = await checkNiaraWalletProgram(rpc, { known: [W7J, ...registryOf(testElf(3))] });
      expect(r).toEqual({ status: "unreadable", error: expect.stringMatching(error) });
      expect(JSON.stringify(r)).not.toContain("TESTKEY");
    });
  }

  it("a read that does not answer in time is unreadable", async () => {
    const r = await checkNiaraWalletProgram({ getAccounts: () => new Promise(() => undefined) }, { timeoutMs: 20 });
    expect(r).toEqual({ status: "unreadable", error: "no answer within 20 ms" });
  });
});

describe("the guard: logs, /health, never a status change", () => {
  function guard(results: (ProgramCheck | Error)[]) {
    const logs: { event: string; data?: Record<string, unknown> }[] = [];
    const g = new NiaraWalletProgramGuard({
      check: async () => {
        const r = results.shift()!;
        if (r instanceof Error) throw r;
        return r;
      },
      log: (event, data) => logs.push({ event, ...(data && { data }) }),
      nowMs: () => Date.parse("2026-12-17T12:00:00Z"),
    });
    return { g, logs };
  }

  it("known: one niara_wallet_program line with the label; no /health field", async () => {
    const { g, logs } = guard([{ status: "known", label: W7J.id, sha256: W7J.sha256, size: W7J.size }]);
    await g.run();
    expect(logs).toEqual([
      { event: "niara_wallet_program", data: { programId: NIARA_WALLET_PROGRAM_ID.toBase58(), label: W7J.id, sha256: W7J.sha256, size: W7J.size } },
    ]);
    expect(g.health()).toBeNull();
    const body = await (await createStandbyApp({ programHealth: () => g.health() }).request("/health")).json();
    expect(body).not.toHaveProperty("niaraWalletProgram");
  });

  it("unknown: niara_wallet_program_unknown with hash and size, and a /health field; the status is unchanged", async () => {
    const { g, logs } = guard([{ status: "unknown", sha256: "ab".repeat(32), size: 123 }]);
    await g.run();
    expect(logs).toEqual([
      {
        event: "niara_wallet_program_unknown",
        data: expect.objectContaining({ level: "warn", status: "unknown", sha256: "ab".repeat(32), size: 123 }),
      },
    ]);
    const res = await createStandbyApp({ programHealth: () => g.health() }).request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "standby",
      niaraWalletProgram: { status: "unknown", sha256: "ab".repeat(32), size: 123, checkedAt: "2026-12-17T12:00:00.000Z" },
    });
  });

  it("unreadable (even a check that throws): reported as not known, and a later known check clears it", async () => {
    const { g, logs } = guard([new Error("TEST: boom at https://rpc.example.test/v2/TESTKEY0123456789"), { status: "known", label: W7J.id, sha256: W7J.sha256, size: W7J.size }]);
    await g.run();
    expect(g.current).toMatchObject({ status: "unreadable" });
    expect(logs[0]).toMatchObject({ event: "niara_wallet_program_unknown", data: { status: "unreadable", sha256: null, size: null } });
    expect(JSON.stringify(logs[0])).not.toContain("TESTKEY");
    expect(g.health()).toEqual({ status: "unreadable", sha256: null, size: null, checkedAt: "2026-12-17T12:00:00.000Z" });
    await g.run();
    expect(g.health()).toBeNull();
    expect(logs[1]!.event).toBe("niara_wallet_program");
  });
});
