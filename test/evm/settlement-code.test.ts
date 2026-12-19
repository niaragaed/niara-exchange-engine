import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import { KNOWN_SETTLEMENT_CODE, SettlementCodeGuard, classifySettlementCode, type KnownSettlementCode } from "../../src/evm/settlement-code.ts";
import { EVM_CHAIN_IDS, type EvmChainId } from "../../src/evm/settings.ts";
import { createStandbyApp } from "../../src/service/http.ts";

/**
 * The settlement code guard (E4a3g): the runtime code at each EVM chain's settlement
 * address (public.chains.settlement_program) against the vendored deployments. TESTNET
 * ONLY: nothing here touches a network; getCode is a stub.
 */

/** Base Sepolia's live NiaraSettlement (niara-contracts 477b109, RedeploySettlement phase 1). */
const BASE_SEPOLIA_SETTLEMENT = getAddress("0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE");
const BASE_SEPOLIA_HASH = "0x126ff65263fe3bc49dd8fdedd32aec712cc7dee110e59614724bf911bb48a241";
/**
 * Its runtime code: niara-contracts out/NiaraSettlement.sol/NiaraSettlement.json
 * deployedBytecode (commit 477b109) with its one immutable (listingRegistry
 * 0x883081A2f4D1860aa92f03Cb3FE0f0aDcEc0C58f) filled in at its five references.
 */
const fixture = new URL("./fixtures/niara-settlement-477b109-base-sepolia.hex", import.meta.url);
const BASE_SEPOLIA_CODE = readFileSync(fixture, "utf8").trim() as Hex;
const OTHER_CODE = "0x6080604052" as Hex;

type Line = { event: string; data: Record<string, unknown> };

function guardWith(options: { getCode: (a: Address) => Promise<Hex | undefined>; row?: () => string | null; known?: Record<EvmChainId, readonly KnownSettlementCode[]>; timeoutMs?: number }) {
  const lines: Line[] = [];
  let nowMs = Date.parse("2026-12-19T05:00:00Z");
  const guard = new SettlementCodeGuard({
    log: (event, data = {}) => lines.push({ event, data }),
    nowMs: () => nowMs,
    ...(options.known && { known: options.known }),
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  });
  guard.watch("base-sepolia", { bound: BASE_SEPOLIA_SETTLEMENT, current: options.row ?? (() => BASE_SEPOLIA_SETTLEMENT), getCode: options.getCode });
  return { guard, lines, tick: () => (nowMs += 300_000) };
}

describe("vendored settlement code hashes", () => {
  it("Base Sepolia lists the 477b109 deployment read from the chain; Robinhood, Tempo and HyperEVM list none yet", () => {
    expect(KNOWN_SETTLEMENT_CODE["base-sepolia"].map((k) => [k.label, k.codeHash])).toEqual([["niara-contracts-477b109-redeploy-phase1", BASE_SEPOLIA_HASH]]);
    for (const chain of ["robinhood-testnet", "tempo-testnet", "hyperevm-testnet"] as const) expect(KNOWN_SETTLEMENT_CODE[chain]).toEqual([]);
    expect(Object.keys(KNOWN_SETTLEMENT_CODE).sort()).toEqual([...EVM_CHAIN_IDS].sort());
  });

  it("the hash is keccak256 of the build's runtime code with its immutable filled in (7 685 bytes)", () => {
    expect((BASE_SEPOLIA_CODE.length - 2) / 2).toBe(7_685);
    expect(keccak256(BASE_SEPOLIA_CODE)).toBe(BASE_SEPOLIA_HASH);
  });

  it("the fixture is niara-contracts' build output at 477b109 with the registry immutable (when that repository is on this machine)", () => {
    const out = "/mnt/c/Users/henri/niara-contracts/out/NiaraSettlement.sol/NiaraSettlement.json";
    if (!existsSync(out)) return; // the build output is not part of this repository
    const built = JSON.parse(readFileSync(out, "utf8")) as { deployedBytecode: { object: string; immutableReferences: Record<string, { start: number; length: number }[]> } };
    let code = built.deployedBytecode.object.replace(/^0x/, "");
    const registry = "883081a2f4d1860aa92f03cb3fe0f0adcec0c58f".padStart(64, "0");
    const refs = Object.values(built.deployedBytecode.immutableReferences).flat();
    expect(refs).toHaveLength(5);
    for (const r of refs) code = code.slice(0, r.start * 2) + registry + code.slice((r.start + r.length) * 2);
    expect(`0x${code}`).toBe(BASE_SEPOLIA_CODE);
  });
});

describe("classifySettlementCode", () => {
  it("known by hash, unknown otherwise; no code is unknown", () => {
    expect(classifySettlementCode("base-sepolia", BASE_SEPOLIA_SETTLEMENT, BASE_SEPOLIA_CODE)).toEqual({
      status: "known",
      address: BASE_SEPOLIA_SETTLEMENT,
      label: "niara-contracts-477b109-redeploy-phase1",
      codeHash: BASE_SEPOLIA_HASH,
    });
    expect(classifySettlementCode("base-sepolia", BASE_SEPOLIA_SETTLEMENT, OTHER_CODE)).toEqual({ status: "unknown", address: BASE_SEPOLIA_SETTLEMENT, codeHash: keccak256(OTHER_CODE) });
    expect(classifySettlementCode("base-sepolia", BASE_SEPOLIA_SETTLEMENT, "0x")).toEqual({ status: "unknown", address: BASE_SEPOLIA_SETTLEMENT, codeHash: null });
    expect(classifySettlementCode("base-sepolia", BASE_SEPOLIA_SETTLEMENT, undefined)).toMatchObject({ status: "unknown", codeHash: null });
    // The same code on a chain whose list is empty: unknown (each hash belongs to one deployment).
    expect(classifySettlementCode("robinhood-testnet", BASE_SEPOLIA_SETTLEMENT, BASE_SEPOLIA_CODE)).toMatchObject({ status: "unknown" });
  });
});

describe("SettlementCodeGuard", () => {
  it("pauses a watched chain until its first check; a known code allows sends and is shown on /health", async () => {
    const reads: Address[] = [];
    const { guard, lines } = guardWith({ getCode: async (a) => (reads.push(a), BASE_SEPOLIA_CODE) });
    expect(guard.pausedReason("base-sepolia")).toBe("unknown_settlement_code");
    expect(guard.health()).toEqual({});
    await guard.run();
    expect(reads).toEqual([BASE_SEPOLIA_SETTLEMENT]);
    expect(guard.pausedReason("base-sepolia")).toBeNull();
    expect(guard.pausedReason("tempo-testnet")).toBeNull(); // not watched: the worker holds no adapter there
    expect(lines).toEqual([
      {
        event: "settlement_code",
        data: { chain: "base-sepolia", chainId: "eip155:84532", address: BASE_SEPOLIA_SETTLEMENT, label: "niara-contracts-477b109-redeploy-phase1", codeHash: BASE_SEPOLIA_HASH },
      },
    ]);
    expect(guard.health()).toEqual({
      "base-sepolia": {
        status: "known",
        address: BASE_SEPOLIA_SETTLEMENT,
        label: "niara-contracts-477b109-redeploy-phase1",
        codeHash: BASE_SEPOLIA_HASH,
        sendsPaused: false,
        checkedAt: "2026-12-19T05:00:00.000Z",
      },
    });
  });

  it("an unknown code pauses sends (settlement_code_unknown, settlement_paused unknown_settlement_code); a later known code resumes them", async () => {
    let code: Hex = OTHER_CODE;
    const { guard, lines, tick } = guardWith({ getCode: async () => code });
    await guard.run();
    expect(guard.pausedReason("base-sepolia")).toBe("unknown_settlement_code");
    expect(lines.map((l) => l.event)).toEqual(["settlement_code_unknown", "settlement_paused"]);
    expect(lines[0]!.data).toMatchObject({ level: "error", status: "unknown", codeHash: keccak256(OTHER_CODE) });
    expect(lines[1]!.data).toMatchObject({ level: "error", chain: "base-sepolia", reason: "unknown_settlement_code" });
    expect(guard.health()["base-sepolia"]).toMatchObject({ status: "unknown", label: null, sendsPaused: true });
    // Still unknown: no second settlement_paused line.
    tick();
    await guard.run();
    expect(lines.map((l) => l.event)).toEqual(["settlement_code_unknown", "settlement_paused", "settlement_code_unknown"]);
    code = BASE_SEPOLIA_CODE;
    tick();
    await guard.run();
    expect(guard.pausedReason("base-sepolia")).toBeNull();
    expect(lines.slice(3).map((l) => [l.event, l.data["reason"]])).toEqual([
      ["settlement_code", undefined],
      ["settlement_resumed", "unknown_settlement_code"],
    ]);
    expect(guard.health()["base-sepolia"]).toMatchObject({ status: "known", checkedAt: "2026-12-19T05:10:00.000Z" });
  });

  it("no code at the address, or a chain with an empty list, is unknown", async () => {
    const empty = guardWith({ getCode: async () => "0x" });
    await empty.guard.run();
    expect(empty.guard.pausedReason("base-sepolia")).toBe("unknown_settlement_code");
    const none = guardWith({ getCode: async () => BASE_SEPOLIA_CODE, known: { ...KNOWN_SETTLEMENT_CODE, "base-sepolia": [] } });
    await none.guard.run();
    expect(none.guard.pausedReason("base-sepolia")).toBe("unknown_settlement_code");
  });

  it("an unreadable code (RPC error or no answer) pauses sends; the RPC URL never reaches the log", async () => {
    const failing = guardWith({ getCode: async () => Promise.reject(new Error("fetch failed: https://rpc.example/v2/SECRET-KEY-123")) });
    await failing.guard.run();
    expect(failing.guard.pausedReason("base-sepolia")).toBe("unknown_settlement_code");
    expect(failing.lines[0]).toMatchObject({ event: "settlement_code_unknown", data: { status: "unreadable" } });
    expect(JSON.stringify(failing.lines)).not.toContain("SECRET-KEY-123");
    const hung = guardWith({ getCode: () => new Promise(() => undefined), timeoutMs: 20 });
    await hung.guard.run();
    expect(hung.lines[0]!.data).toMatchObject({ status: "unreadable", error: "no answer within 20 ms" });
    expect(hung.guard.health()["base-sepolia"]).toMatchObject({ status: "unreadable", codeHash: null, sendsPaused: true });
  });

  it("the row naming another address (or none) than the bound one pauses sends (settlement_address_changed) without reading the code; only a restart binds the new one", async () => {
    let row: string | null = BASE_SEPOLIA_SETTLEMENT.toLowerCase(); // any spelling of the bound address is the same
    const reads: Address[] = [];
    const { guard, lines } = guardWith({ getCode: async (a) => (reads.push(a), BASE_SEPOLIA_CODE), row: () => row });
    await guard.run();
    expect(guard.pausedReason("base-sepolia")).toBeNull();
    row = getAddress("0x14C6F9DeD6C97F67149B4305c57331F9d3820B6F"); // the pre-477b109 deployment
    await guard.run();
    expect(guard.pausedReason("base-sepolia")).toBe("settlement_address_changed");
    expect(reads).toHaveLength(1);
    expect(lines.slice(1).map((l) => [l.event, l.data["reason"] ?? l.data["status"]])).toEqual([
      ["settlement_code_unknown", "address_changed"],
      ["settlement_paused", "settlement_address_changed"],
    ]);
    expect(guard.health()["base-sepolia"]).toMatchObject({ status: "address_changed", address: row, sendsPaused: true });
    row = null;
    await guard.run();
    expect(guard.pausedReason("base-sepolia")).toBe("settlement_address_changed");
    row = BASE_SEPOLIA_SETTLEMENT;
    await guard.run();
    expect(guard.pausedReason("base-sepolia")).toBeNull();
    expect(lines.at(-1)).toMatchObject({ event: "settlement_resumed", data: { reason: "settlement_address_changed" } });
  });

  it("/health shows settlementCode per chain once checked, also in standby, without changing status", async () => {
    const { guard } = guardWith({ getCode: async () => OTHER_CODE });
    const app = () => createStandbyApp({ settlementCode: () => guard.health() });
    expect(await (await app().request("/health")).json()).not.toHaveProperty("settlementCode");
    await guard.run();
    const body = await (await app().request("/health")).json();
    expect(body).toMatchObject({
      status: "standby",
      settlementCode: { "base-sepolia": { status: "unknown", address: BASE_SEPOLIA_SETTLEMENT, label: null, codeHash: keccak256(OTHER_CODE), sendsPaused: true } },
    });
  });
});
