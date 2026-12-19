import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_EVM_CONFIG, EvmSettingsError, bindSettlement, deployedChain, explorerTx, loadEvmSettings, parseEvmSettings } from "../../src/evm/settings.ts";

/** config/evm-testnets.json: the per-chain settings taken from niara-contracts. */

const raw = () => JSON.parse(readFileSync(DEFAULT_EVM_CONFIG, "utf8"));

describe("EVM chain settings", () => {
  it("reads the repository's config file: the v1 deployments and each chain's gas rules", () => {
    const s = loadEvmSettings();
    for (const chain of ["base-sepolia", "robinhood-testnet", "tempo-testnet"] as const) {
      // Same deployer nonces on all three chains, so the same addresses (niara-contracts README).
      expect(s[chain]).toMatchObject({
        deployed: true,
        contracts: {
          listingRegistry: "0x883081A2f4D1860aa92f03Cb3FE0f0aDcEc0C58f",
          cashbackDistributor: "0x4b10fF1a44Aca4118F75b1f326cC2EE46b73ADD4",
        },
        quoteAsset: "0x4ED579b02B53d050624c0F04Fb1F4D9b1d347457",
        operator: "0x59ff48062E4BfAb0F0DD94377b0C6f8203f078f3",
      });
      expect(s[chain].lotSizes["0x0f1c771c8943cD7EC2b4c654CEea49B41336bDD7"]).toEqual({ symbol: "tEQTY", lotSize: 10n ** 18n });
    }
    expect(s["base-sepolia"].gas).toEqual({ pricing: "eip1559", multiplierPct: 130, maxGasPerTx: null, feeToken: null });
    expect(s["robinhood-testnet"].gas).toMatchObject({ pricing: "eip1559", multiplierPct: 200 });
    expect(s["tempo-testnet"].gas).toEqual({
      pricing: "tempo",
      multiplierPct: 200,
      maxGasPerTx: 30_000_000n,
      feeToken: "0x20C0000000000000000000000000000000000000", // pathUSD, checksummed
    });
    expect(s["hyperevm-testnet"]).toMatchObject({ deployed: false, contracts: null, gas: { pricing: "legacy", maxGasPerTx: 3_000_000n } });
    // The settlement address is not in the file (E4a3g): public.chains.settlement_program only.
    for (const chain of ["base-sepolia", "robinhood-testnet", "tempo-testnet"] as const) expect(s[chain].contracts).not.toHaveProperty("settlement");
    expect(JSON.stringify(raw().chains)).not.toMatch(/"settlement"/);
    expect(s["base-sepolia"].fromBlock).toBe(59_342_255n);
    expect(explorerTx(s["base-sepolia"], "0xabc")).toBe("https://sepolia.basescan.org/tx/0xabc");
  });

  it("refuses an undeployed chain, and an unreviewed one where review is required", () => {
    const s = loadEvmSettings();
    expect(() => deployedChain(s, "hyperevm-testnet", { requireReviewed: false })).toThrow(/no deployment/);
    const unreviewed = { ...s, "base-sepolia": { ...s["base-sepolia"], reviewed: false } };
    expect(() => deployedChain(unreviewed, "base-sepolia", { requireReviewed: true })).toThrow(/not marked reviewed/);
    expect(deployedChain(unreviewed, "base-sepolia", { requireReviewed: false }).chain).toBe("base-sepolia");
  });

  it("validates the file: chain ids, addresses, gas rules, lot sizes", () => {
    const bad = (edit: (j: any) => void) => {
      const j = raw();
      edit(j);
      return () => parseEvmSettings(j);
    };
    expect(bad((j) => (j.chains["base-sepolia"].evmChainId = 8453))).toThrow(/must be 84532/);
    expect(bad((j) => (j.chains["tempo-testnet"].gas.feeToken = null))).toThrow(/feeToken is required with tempo/);
    expect(bad((j) => (j.chains["base-sepolia"].gas.feeToken = "0x20c0000000000000000000000000000000000000"))).toThrow(/only then/);
    expect(bad((j) => (j.chains["base-sepolia"].gas.multiplierPct = 50))).toThrow(/multiplierPct/);
    expect(bad((j) => (j.chains["base-sepolia"].contracts.listingRegistry = "0x123"))).toThrow(/must be an address/);
    // A file that still names the settlement address is refused: the row is the one source.
    expect(bad((j) => (j.chains["base-sepolia"].contracts.settlement = "0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE"))).toThrow(
      /contracts\.settlement is not read from the config file: the settlement address is public\.chains\.settlement_program/,
    );
    expect(bad((j) => (j.chains["base-sepolia"].lotSizes["0x0f1c771c8943cD7EC2b4c654CEea49B41336bDD7"].lotSize = "1.5"))).toThrow(/positive integer/);
    expect(bad((j) => (j.chains["base-sepolia"].operator = null))).toThrow(/deployed but/);
    expect(bad((j) => (j.chains["ethereum"] = {}))).toThrow(/unknown chain ethereum/);
    expect(bad((j) => delete j.chains["tempo-testnet"])).toThrow(/tempo-testnet is missing/);
    expect(() => parseEvmSettings({})).toThrow(EvmSettingsError);
  });

  it("binds the settlement address from public.chains.settlement_program, checksummed; none or an invalid one is refused (E4a3g)", () => {
    const deployed = deployedChain(loadEvmSettings(), "base-sepolia", { requireReviewed: true });
    const bound = bindSettlement(deployed, "0xfdef67ed2b3b0b30e16db4834a7ff74eb0c5c8de");
    expect(bound.settlement).toBe("0xfDEF67ED2B3b0B30e16dB4834a7Ff74eB0C5c8dE");
    expect(bound.contracts).toEqual(deployed.contracts);
    expect(() => bindSettlement(deployed, null)).toThrow(EvmSettingsError);
    expect(() => bindSettlement(deployed, null)).toThrow(/settlement_program/);
    expect(() => bindSettlement(deployed, "0x123")).toThrow(/must be an address/);
  });

  it("the settlement address has one source (E4a3g): no address constant, no config key and no env variable in src/, scripts/ or config/", () => {
    const root = join(import.meta.dirname, "../..");
    const files = ["src", "scripts", "config"].flatMap((dir) =>
      (readdirSync(join(root, dir), { recursive: true }) as string[]).filter((f) => /\.(ts|json)$/.test(f)).map((f) => join(dir, f)),
    );
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(root, f), "utf8");
      // Either NiaraSettlement deployment, any spelling.
      if (/0x(fdef67ed2b3b0b30e16db4834a7ff74eb0c5c8de|14c6f9ded6c97f67149b4305c57331f9d3820b6f)/i.test(text)) offenders.push(`${f}: address literal`);
      // contracts.settlement only in the refusal of a config file that still has it.
      for (const line of text.split("\n")) {
        if (/contracts\.settlement\b/.test(line) && !/not read from the config file|still names `contracts\.settlement`/.test(line)) offenders.push(`${f}: ${line.trim()}`);
      }
      if (/process\.env\[?["'.]?\w*SETTLEMENT_(ADDRESS|CONTRACT|PROGRAM)/.test(text)) offenders.push(`${f}: env variable`);
    }
    expect(offenders).toEqual([]);
    // The service binds the row's address into the adapter, both allowance readers and the guard.
    const main = readFileSync(join(root, "src/service/main.ts"), "utf8");
    expect(main).toMatch(/bindSettlement\(deployedChain\(evmSettings, id, \{ requireReviewed: true \}\), startupRows\.get\(id\)\?\.settlementProgram \?\? null\)/);
    expect(main).toMatch(/evmCoverageChecker\(e\.client, e\.chain\.settlement\)/);
    expect(main).toMatch(/evmDelegationReader\(e\.client, e\.chain\.settlement\)/);
    expect(main).toMatch(/bound: e\.chain\.settlement/);
  });
});
