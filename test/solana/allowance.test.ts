import { createHash } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { allowanceShortfall, niaraAllowanceReader, type AllowanceRead } from "../../src/solana/allowance.ts";
import { PROGRAM_ID } from "../../src/solana/idl.ts";
import {
  DELEGATION_DISCRIMINATOR,
  NIARA_WALLET_PROGRAM_ID,
  decodeDelegationRecord,
  delegationRecordAddress,
} from "../../src/solana/niara-wallet.ts";
import { delegationData, setAllowance, walletAccount } from "./niara-wallet-data.ts";
import { world } from "./world.ts";

/** Niara wallets' trading allowances (W5, W7), read from a mocked RPC. TESTNET ONLY. */

const T = 1_800_000_000;

describe("Delegation record layout", () => {
  it("pins the discriminator: sha256('account:Delegation')[0..8]", () => {
    const d = createHash("sha256").update("account:Delegation").digest().subarray(0, 8);
    expect(Buffer.from(DELEGATION_DISCRIMINATOR).equals(d)).toBe(true);
  });

  it("decodes what approve_delegation writes, and refuses another size or discriminator", () => {
    const [wallet, tokenAccount, mint, delegate] = [0, 1, 2, 3].map(() => Keypair.generate().publicKey) as [PublicKey, PublicKey, PublicKey, PublicKey];
    const data = delegationData({ wallet, tokenAccount, mint, delegate, amount: 123n, expiresAt: T, approvedAt: T - 100, bump: 250 });
    expect(decodeDelegationRecord(data)).toEqual({ version: 1, wallet, tokenAccount, mint, delegate, amount: 123n, expiresAt: T, approvedAt: T - 100, bump: 250 });
    expect(() => decodeDelegationRecord(data.subarray(0, 193))).toThrow(RangeError);
    const other = Uint8Array.from(data);
    other[0] = other[0]! ^ 1;
    expect(() => decodeDelegationRecord(other)).toThrow(RangeError);
  });
});

describe("niaraAllowanceReader", () => {
  function setup() {
    const w = world();
    const wallet = Keypair.generate().publicKey;
    const reader = niaraAllowanceReader(w.rpc, { exchangeProgramId: PROGRAM_ID });
    const set = (over: Partial<Parameters<typeof setAllowance>[1]> = {}) =>
      setAllowance(w.rpc, { wallet, mint: w.asset, delegate: w.vault, balance: 900n, delegated: 50n, expiresAt: T, ...over });
    return { w, wallet, reader, set, read: () => reader.read(wallet.toBase58(), w.asset.toBase58()) };
  }

  it("reads the delegated amount, the balance and the record's expiry", async () => {
    const { w, set, read } = setup();
    const ata = set();
    expect(await read()).toEqual({ ok: true, tokenAccount: ata, delegatedAmount: 50n, balance: 900n, expiresAt: T, slot: BigInt(w.rpc.slot) });
  });

  it("refuses a missing token account, a revoked or foreign delegate, and a missing record", async () => {
    const { w, set, read } = setup();
    expect(await read()).toEqual({ ok: false, reason: "the wallet has no token account for this mint", slot: BigInt(w.rpc.slot) });
    set({ delegated: 0n });
    expect(await read()).toMatchObject({ ok: false, reason: "the token account does not delegate to the vault" });
    set({ delegate: Keypair.generate().publicKey });
    expect(await read()).toMatchObject({ ok: false, reason: "the token account does not delegate to the vault" });
    set({ record: false });
    expect(await read()).toMatchObject({ ok: false, reason: "no trading allowance (delegation record) for this mint" });
    expect(await setup().reader.read(Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58())).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^mint .* not found$/),
    });
  });

  it("refuses a record owned by another program, or naming another wallet, mint, delegate or token account", async () => {
    const { w, wallet, set, read } = setup();
    const ata = set();
    const at = delegationRecordAddress(wallet, w.asset, w.vault);
    const base = { wallet, tokenAccount: ata, mint: w.asset, delegate: w.vault, amount: 50n, expiresAt: T };
    w.rpc.set(at, walletAccount(delegationData(base), Keypair.generate().publicKey));
    expect(await read()).toMatchObject({ ok: false, reason: "no trading allowance (delegation record) for this mint" });
    for (const k of ["wallet", "tokenAccount", "mint", "delegate"] as const) {
      w.rpc.set(at, walletAccount(delegationData({ ...base, [k]: Keypair.generate().publicKey })));
      expect(await read()).toMatchObject({ ok: false, reason: expect.stringMatching(/names another/) });
    }
    w.rpc.set(at, walletAccount(new Uint8Array(194)));
    expect(await read()).toMatchObject({ ok: false, reason: "the delegation record cannot be read" });
  });

  it("looks the record up under niara_wallet (62hYjo...) at [delegation, wallet, mint, vault]", () => {
    const { w, wallet } = setup();
    const [expected] = PublicKey.findProgramAddressSync(
      [Buffer.from("delegation"), wallet.toBuffer(), w.asset.toBuffer(), w.vault.toBuffer()],
      NIARA_WALLET_PROGRAM_ID,
    );
    expect(delegationRecordAddress(wallet, w.asset, w.vault).equals(expected)).toBe(true);
  });

  it("propagates RPC errors (the caller answers 503 or retries)", async () => {
    const { w, set, read } = setup();
    set();
    w.rpc.failNextRead = new Error("RPC: 503");
    await expect(read()).rejects.toThrow("RPC: 503");
  });
});

describe("allowanceShortfall (W5, W7)", () => {
  const a: Extract<AllowanceRead, { ok: true }> = {
    ok: true,
    tokenAccount: Keypair.generate().publicKey,
    delegatedAmount: 100n,
    balance: 80n,
    expiresAt: T,
  };
  const need = { now: T - 1000, validUntil: T - 10, total: 100n, own: 80n };

  it("null when the allowance outlasts the order and covers the total and the balance the order", () => {
    expect(allowanceShortfall(a, need)).toBeNull();
    expect(allowanceShortfall(a, { ...need, validUntil: T })).toBeNull(); // expiring exactly then is enough
  });

  it("expired, expiring before the order, exceeded, short balance: in that order", () => {
    expect(allowanceShortfall(a, { ...need, now: T })?.code).toBe("allowance_expired");
    expect(allowanceShortfall(a, { ...need, validUntil: T + 1 })?.code).toBe("allowance_expires_first");
    expect(allowanceShortfall(a, { ...need, total: 101n })).toEqual({
      code: "allowance_exceeded",
      detail: "open orders and unsettled matches need 101 base units of this mint in all; the allowance has 100 left",
    });
    expect(allowanceShortfall(a, { ...need, own: 81n })?.code).toBe("balance_too_low");
    expect(allowanceShortfall(a, { now: T, validUntil: T + 1, total: 101n, own: 81n })?.code).toBe("allowance_expired");
  });
});
