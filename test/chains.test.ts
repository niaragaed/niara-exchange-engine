import { describe, expect, it } from "vitest";
import { CHAIN_IDS, CHAINS, chainIdsOfKind, isChainId } from "../src/chains.ts";
import { EVM_CHAIN_IDS, isEvmChainId } from "../src/evm/settings.ts";
import { DEFAULT_SNAPSHOT_LIMITS } from "../src/service/coverage-snapshot.ts";

describe("chains", () => {
  it("lists exactly the five v1 chains of spec §2", () => {
    expect([...CHAIN_IDS]).toEqual([
      "solana-devnet",
      "base-sepolia",
      "robinhood-testnet",
      "hyperevm-testnet",
      "tempo-testnet",
    ]);
  });

  it("uses the chain ids of spec §4 and §9.9 as CAIP-2 ids", () => {
    expect(CHAINS["solana-devnet"].caip2).toBe("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
    expect(CHAINS["base-sepolia"].caip2).toBe("eip155:84532");
    expect(CHAINS["robinhood-testnet"].caip2).toBe("eip155:46630");
    expect(CHAINS["hyperevm-testnet"].caip2).toBe("eip155:998");
    expect(CHAINS["tempo-testnet"].caip2).toBe("eip155:42431");
  });

  it("does not accept Ethereum Sepolia (deferred from v1, §9.9) or a mainnet", () => {
    expect(isChainId("sepolia")).toBe(false);
    expect(isChainId("solana-mainnet")).toBe(false);
    expect(isChainId("base-sepolia")).toBe(true);
  });

  it("E4a3f: kinds come from CHAINS, never from a chain id: the EVM list and the snapshot lag follow kind", () => {
    expect(chainIdsOfKind("solana")).toEqual(["solana-devnet"]);
    expect([...EVM_CHAIN_IDS]).toEqual(CHAIN_IDS.filter((id) => CHAINS[id].kind === "evm"));
    expect([...EVM_CHAIN_IDS]).toEqual(["base-sepolia", "robinhood-testnet", "hyperevm-testnet", "tempo-testnet"]);
    for (const id of CHAIN_IDS) {
      expect(isEvmChainId(id), id).toBe(CHAINS[id].kind === "evm");
      expect(DEFAULT_SNAPSHOT_LIMITS.maxLagSlots(id), id).toBe(CHAINS[id].kind === "solana" ? 150 : 30);
    }
  });
});
