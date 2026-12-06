import { createHash } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  NIARA_WALLET_PROGRAM_ID,
  WALLET_DISCRIMINATOR,
  decodeNiaraWallet,
  hasPasskey,
  niaraWalletAddress,
  niaraWalletDirectory,
} from "../../src/solana/niara-wallet.ts";
import { testPasskey } from "../intents/passkey.ts";
import { mockRpc } from "./mock-rpc.ts";
import { setWallet, testWallet, walletAccount, walletData } from "./niara-wallet-data.ts";

/** Niara Wallet accounts read on-chain (mocked RPC; per-run keys). TESTNET ONLY. */

const a = testPasskey().publicKey;
const b = testPasskey().publicKey;
const c = testPasskey().publicKey;

describe("Wallet account layout", () => {
  it("pins the IDL discriminator: sha256('account:Wallet')[0..8]", () => {
    const d = createHash("sha256").update("account:Wallet").digest().subarray(0, 8);
    expect(Buffer.from(WALLET_DISCRIMINATOR).equals(d)).toBe(true);
  });

  it("decodes the current and the legacy layout", () => {
    const w = testWallet(a);
    for (const legacy of [false, true]) {
      const decoded = decodeNiaraWallet(walletData({ id: w.id, bump: w.bump, passkeys: [a, b], legacy }));
      expect(decoded.passkeys.map((p) => p.pubkey)).toEqual([a, b]);
      expect(decoded.id).toEqual(w.id);
      expect(decoded.bump).toBe(w.bump);
      expect(decoded.legacy).toBe(legacy);
      expect(niaraWalletAddress(decoded.id, decoded.bump)!.equals(w.address)).toBe(true);
    }
  });

  it("refuses another size, another discriminator and more than 4 passkeys", () => {
    const w = testWallet(a);
    const good = walletData({ id: w.id, bump: w.bump, passkeys: [a] });
    expect(() => decodeNiaraWallet(good.subarray(0, 400))).toThrow(RangeError);
    const disc = Uint8Array.from(good);
    disc[0] = disc[0]! ^ 1;
    expect(() => decodeNiaraWallet(disc)).toThrow(RangeError);
    const many = Uint8Array.from(good);
    new DataView(many.buffer).setUint32(40, 5, true);
    expect(() => decodeNiaraWallet(many)).toThrow(RangeError);
  });
});

describe("niaraWalletDirectory", () => {
  function setup(ttlMs = 10_000) {
    const rpc = mockRpc();
    let now = 1_000_000;
    const dir = niaraWalletDirectory(rpc, { ttlMs, nowMs: () => now });
    return { rpc, dir, advance: (ms: number) => (now += ms) };
  }

  it("returns the wallet's current passkeys", async () => {
    const { rpc, dir } = setup();
    const w = testWallet(a);
    setWallet(rpc, w, [a, b]);
    const keys = await dir.passkeys(w.address.toBase58(), { fresh: false });
    expect(keys).toEqual([a, b]);
    expect(hasPasskey(keys!, b)).toBe(true);
    expect(hasPasskey(keys!, c)).toBe(false);
  });

  it("a legacy wallet is a wallet too", async () => {
    const { rpc, dir } = setup();
    const w = testWallet(a);
    setWallet(rpc, w, [a], true);
    expect(await dir.passkeys(w.address.toBase58(), { fresh: false })).toEqual([a]);
  });

  it("null for anything that is not a Niara wallet at its own PDA", async () => {
    const { rpc, dir } = setup();
    const w = testWallet(a);
    // No account.
    expect(await dir.passkeys(w.address.toBase58(), { fresh: false })).toBeNull();
    // Another owner.
    rpc.set(w.address, walletAccount(walletData({ id: w.id, bump: w.bump, passkeys: [a] }), Keypair.generate().publicKey));
    expect(await dir.passkeys(w.address.toBase58(), { fresh: true })).toBeNull();
    // A wallet account copied to another address (not its PDA).
    const elsewhere = Keypair.generate().publicKey;
    rpc.set(elsewhere, walletAccount(walletData({ id: w.id, bump: w.bump, passkeys: [a] })));
    expect(await dir.passkeys(elsewhere.toBase58(), { fresh: true })).toBeNull();
    // Garbage data owned by the program.
    rpc.set(w.address, walletAccount(new Uint8Array(534)));
    expect(await dir.passkeys(w.address.toBase58(), { fresh: true })).toBeNull();
  });

  it("answers admission from a cache younger than the TTL; settlement (fresh) always reads the chain", async () => {
    const { rpc, dir, advance } = setup(10_000);
    const w = testWallet(a);
    const key = w.address.toBase58();
    setWallet(rpc, w, [a, b]);
    expect(await dir.passkeys(key, { fresh: false })).toEqual([a, b]);
    setWallet(rpc, w, [a]); // b removed on-chain
    const reads = () => rpc.calls.filter((x) => x === "getAccounts").length;
    const before = reads();
    expect(await dir.passkeys(key, { fresh: false })).toEqual([a, b]); // cached
    expect(reads()).toBe(before);
    expect(await dir.passkeys(key, { fresh: true })).toEqual([a]); // never trusts the cache
    expect(reads()).toBe(before + 1);
    setWallet(rpc, w, [a, c]);
    advance(10_000);
    expect(await dir.passkeys(key, { fresh: false })).toEqual([a, c]); // expired: read again
  });

  it("propagates RPC errors (the caller answers 503 or retries)", async () => {
    const { rpc, dir } = setup();
    rpc.failNextRead = new Error("RPC: 503");
    await expect(dir.passkeys(new PublicKey(new Uint8Array(32).fill(9)).toBase58(), { fresh: true })).rejects.toThrow("RPC: 503");
  });

  it("uses the program id 62hYjo... (niara_wallet on devnet)", () => {
    expect(NIARA_WALLET_PROGRAM_ID.toBase58()).toBe("62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA");
  });
});
