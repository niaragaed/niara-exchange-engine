import { describe, expect, it } from "vitest";
import { RPC_ID_MISMATCH_LIMIT, RpcIdGuard } from "../../src/adapters/rpc-id-guard.ts";

/** The settlement RPCs' transaction-id check (E4a3e). TESTNET ONLY: made-up ids and hosts. */

function guard() {
  const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
  const g = new RpcIdGuard({ log: (event, data) => void lines.push({ event, data }), rpcHosts: { "base-sepolia": "rpc.test.invalid", "solana-devnet": null } });
  return { g, lines };
}

describe("RpcIdGuard", () => {
  it("logs each mismatch at error level with the chain, the RPC host only, both ids and the count; pauses the chain's sends at the limit, once", () => {
    const { g, lines } = guard();
    g.watch("base-sepolia");
    g.watch("solana-devnet");
    expect(g.health()).toEqual({ "base-sepolia": { idMismatches: 0, paused: false }, "solana-devnet": { idMismatches: 0, paused: false } });
    expect(RPC_ID_MISMATCH_LIMIT).toBe(3);
    g.record("base-sepolia", "0xOURS1", "0xTHEIRS1");
    g.record("base-sepolia", "0xOURS2", "0xTHEIRS2");
    expect(g.paused("base-sepolia")).toBe(false);
    expect(lines.map((l) => l.event)).toEqual(["rpc_id_mismatch", "rpc_id_mismatch"]);
    expect(lines[0]!.data).toMatchObject({
      level: "error",
      chain: "base-sepolia",
      chainId: "eip155:84532",
      rpcHost: "rpc.test.invalid",
      expected: "0xOURS1",
      returned: "0xTHEIRS1",
      count: 1,
      limit: 3,
    });
    g.record("base-sepolia", "0xOURS3", "0xTHEIRS3");
    expect(g.paused("base-sepolia")).toBe(true);
    expect(g.paused("solana-devnet")).toBe(false); // per chain
    expect(lines.at(-1)).toEqual({
      event: "settlement_paused",
      data: expect.objectContaining({ level: "error", chain: "base-sepolia", rpcHost: "rpc.test.invalid", reason: "rpc_untrusted", idMismatches: 3 }),
    });
    g.record("base-sepolia", "0xOURS4", "0xTHEIRS4");
    expect(lines.filter((l) => l.event === "settlement_paused")).toHaveLength(1);
    expect(g.health()).toEqual({ "base-sepolia": { idMismatches: 4, paused: true }, "solana-devnet": { idMismatches: 0, paused: false } });
  });

  it("logs the RPC's answer bounded and reduced to letters and digits (it is untrusted input)", () => {
    const { g, lines } = guard();
    g.record("solana-devnet", "TESTSIG", `bad\nline https://key@rpc.invalid/${"x".repeat(500)}`);
    const returned = lines[0]!.data!["returned"] as string;
    expect(returned).toMatch(/^[0-9A-Za-z?]{128}$/);
    expect(returned).not.toContain("https://");
    expect(lines[0]!.data).toMatchObject({ rpcHost: null });
  });
});
