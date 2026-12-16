import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { aggregateShortfall, matchNeeds, orderNeed, solanaCoverageChecker, splDelegationReader } from "../../src/solana/coverage.ts";
import { pdas } from "../../src/solana/accounts.ts";
import { PROGRAM_ID } from "../../src/solana/idl.ts";
import { world } from "./world.ts";

describe("on-chain delegate check (spec §3.5)", () => {
  it("covers a sell order with the asset delegation and a buy order with the USDT delegation", async () => {
    const w = world();
    const check = solanaCoverageChecker(w.rpc, PROGRAM_ID);
    const sell = orderNeed({
      side: "sell",
      wallet: w.seller.publicKey.toBase58(),
      asset: w.asset.toBase58(),
      paymentAsset: w.usdt.toBase58(),
      remaining: 10n,
      lotSize: 1n,
      limitPrice: 25_000_000n,
    });
    const buy = orderNeed({
      side: "buy",
      wallet: w.buyer.publicKey.toBase58(),
      asset: w.asset.toBase58(),
      paymentAsset: w.usdt.toBase58(),
      remaining: 10n,
      lotSize: 1n,
      limitPrice: 25_000_000n,
    });
    expect(sell).toEqual({ wallet: w.seller.publicKey.toBase58(), mint: w.asset.toBase58(), amount: 10n });
    expect(buy.amount).toBe(250_000_000n);
    expect(await check.check([sell, buy])).toEqual([null, null]);
    // One more share or one more USDT base unit than delegated is not covered.
    expect(await check.check([{ ...sell, amount: 11n }, { ...buy, amount: 250_000_001n }])).toEqual([
      "delegated 10 < needed 11",
      "delegated 250000000 < needed 250000001",
    ]);
  });

  it("refuses a revoked delegation, another delegate, a short balance and a missing account", async () => {
    const w = world();
    const check = solanaCoverageChecker(w.rpc, PROGRAM_ID);
    const need = { wallet: w.seller.publicKey.toBase58(), mint: w.asset.toBase58(), amount: 10n };
    w.setTokens(w.asset, w.seller.publicKey, 900n, 0n);
    expect(await check.check([need])).toEqual(["the token account does not delegate to the vault"]);
    w.setTokens(w.asset, w.seller.publicKey, 900n, 10n, Keypair.generate().publicKey);
    expect(await check.check([need])).toEqual(["the token account does not delegate to the vault"]);
    w.setTokens(w.asset, w.seller.publicKey, 5n, 10n);
    expect(await check.check([need])).toEqual(["balance 5 < needed 10"]);
    expect(await check.check([{ ...need, wallet: Keypair.generate().publicKey.toBase58() }])).toEqual([
      "the wallet has no token account for this mint",
    ]);
    expect((await check.check([{ ...need, mint: Keypair.generate().publicKey.toBase58() }]))[0]).toMatch(/not found/);
  });

  it("derives a match's two needs: the seller's asset quantity and the buyer's payment", () => {
    const w = world();
    const m = w.match();
    expect(matchNeeds(m)).toEqual({
      seller: { wallet: m.seller, mint: m.asset, amount: 10n },
      buyer: { wallet: m.buyer, mint: m.paymentAsset, amount: 250_000_000n },
    });
  });

  it("propagates RPC failures (the caller decides: refuse the order, or retry the settlement)", async () => {
    const w = world();
    w.rpc.failNextRead = new Error("429 Too Many Requests");
    await expect(
      solanaCoverageChecker(w.rpc, PROGRAM_ID).check([{ wallet: w.seller.publicKey.toBase58(), mint: w.asset.toBase58(), amount: 1n }]),
    ).rejects.toThrow(/429/);
  });
});

describe("aggregate coverage at admission (spec §3.5, E4a2)", () => {
  it("the devnet program's vault authority is 84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U", () => {
    expect(pdas(PROGRAM_ID).vaultAuthority().toBase58()).toBe("84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U");
  });

  it("reads an SPL delegation to the vault authority: delegated amount and balance, no expiry", async () => {
    const w = world();
    const reader = splDelegationReader(w.rpc, PROGRAM_ID);
    expect(reader.rpcCallsPerRead).toBe(2);
    w.setTokens(w.asset, w.seller.publicKey, 30n, 20n);
    w.rpc.calls.length = 0;
    expect(await reader.read(w.seller.publicKey.toBase58(), w.asset.toBase58())).toEqual({
      ok: true,
      delegatedAmount: 20n,
      balance: 30n,
      expiresAt: null,
      label: "delegation to the vault",
      slot: BigInt(w.rpc.slot), // E4a3: the slot the token account was read at
    });
    expect(w.rpc.calls.filter((c) => c === "getAccounts")).toHaveLength(2);
  });

  it("reads at the snapshot's minimum slot or later: a node behind it fails the read (E4a3)", async () => {
    const w = world();
    const reader = splDelegationReader(w.rpc, PROGRAM_ID);
    w.setTokens(w.asset, w.seller.publicKey, 30n, 20n);
    w.rpc.slot = 500;
    await expect(reader.read(w.seller.publicKey.toBase58(), w.asset.toBase58(), { minSlot: 501n })).rejects.toThrow(/Minimum context slot/);
    expect(await reader.read(w.seller.publicKey.toBase58(), w.asset.toBase58(), { minSlot: 500n })).toMatchObject({ ok: true, slot: 500n });
  });

  it("refuses another delegate, a revoked one, a missing token account and an unknown mint", async () => {
    const w = world();
    const reader = splDelegationReader(w.rpc, PROGRAM_ID);
    const seller = w.seller.publicKey.toBase58();
    w.setTokens(w.asset, w.seller.publicKey, 30n, 20n, Keypair.generate().publicKey);
    expect(await reader.read(seller, w.asset.toBase58())).toEqual({
      ok: false,
      reason: `the token account does not delegate to the vault authority ${w.vault.toBase58()}`,
      slot: BigInt(w.rpc.slot),
    });
    w.setTokens(w.asset, w.seller.publicKey, 30n, 0n, null);
    expect((await reader.read(seller, w.asset.toBase58())).ok).toBe(false);
    expect(await reader.read(Keypair.generate().publicKey.toBase58(), w.asset.toBase58())).toEqual({
      ok: false,
      reason: "the wallet has no token account for this mint",
      slot: BigInt(w.rpc.slot),
    });
    const unknown = Keypair.generate().publicKey.toBase58();
    expect(await reader.read(seller, unknown)).toEqual({ ok: false, reason: `mint ${unknown} not found`, slot: BigInt(w.rpc.slot) });
  });

  it("total <= min(delegated, balance); expiry only for expiring approvals; the order of refusals", () => {
    const a = { ok: true as const, delegatedAmount: 10n, balance: 8n, expiresAt: null };
    const need = (total: bigint) => ({ now: 100, validUntil: 200, total });
    expect(aggregateShortfall(a, need(8n))).toBeNull();
    expect(aggregateShortfall(a, need(9n))?.code).toBe("balance_too_low");
    expect(aggregateShortfall(a, need(11n))?.code).toBe("allowance_exceeded");
    expect(aggregateShortfall({ ...a, balance: 10n }, need(10n))).toBeNull();
    expect(aggregateShortfall({ ...a, expiresAt: 100 }, need(1n))?.code).toBe("allowance_expired");
    expect(aggregateShortfall({ ...a, expiresAt: 199 }, need(1n))?.code).toBe("allowance_expires_first");
    expect(aggregateShortfall({ ...a, expiresAt: 200 }, need(1n))).toBeNull();
  });
});
