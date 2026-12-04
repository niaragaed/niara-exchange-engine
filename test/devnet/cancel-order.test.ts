import { randomUUID } from "node:crypto";
import { signAsync } from "@noble/ed25519";
import { base58 } from "@scure/base";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { CancelOrderError, cancelFor, parseOrderId } from "../../src/devnet/cancel-order.ts";
import { isDemoWallet } from "../../src/devnet/demo-wallets.ts";
import { parseCancelIntent, solanaCancelMessage, verifySolanaCancel } from "../../src/intents/cancel.ts";

/** The devnet cancel-order script's pure part: which order, the checks, the signed cancellation. Keys generated per run. */

const owner = Keypair.generate();
const program = Keypair.generate().publicKey.toBase58();
const order = { id: randomUUID(), chain: "solana-devnet", wallet: owner.publicKey.toBase58(), nonce: "6e".repeat(16), status: "partially_filled" };

describe("cancel order (devnet script)", () => {
  it("builds the owner's cancellation by nonce; signed with the owner's key it verifies and the service's parser accepts it", async () => {
    const cancel = cancelFor(order, { signer: owner.publicKey.toBase58(), program });
    expect(cancel).toEqual({ version: 1, chain: "solana-devnet", settlement: program, wallet: order.wallet, nonce: order.nonce });
    const signature = base58.encode(await signAsync(solanaCancelMessage(cancel), owner.secretKey.subarray(0, 32)));
    expect(await verifySolanaCancel(cancel, signature)).toBe(true);
    expect(parseCancelIntent(JSON.parse(JSON.stringify(cancel)))).toEqual(cancel);
    // Another key's signature does not verify.
    const other = Keypair.generate();
    expect(await verifySolanaCancel(cancel, base58.encode(await signAsync(solanaCancelMessage(cancel), other.secretKey.subarray(0, 32))))).toBe(false);
  });

  it("cancels open, partially filled and stale orders only", () => {
    for (const status of ["open", "partially_filled", "stale"]) {
      expect(() => cancelFor({ ...order, status }, { signer: order.wallet, program })).not.toThrow();
    }
    for (const status of ["filled", "cancelled", "expired"]) {
      expect(() => cancelFor({ ...order, status }, { signer: order.wallet, program })).toThrow(/nothing to cancel/);
    }
  });

  it("refuses to sign for an order of another wallet or another chain", () => {
    expect(() => cancelFor(order, { signer: Keypair.generate().publicKey.toBase58(), program })).toThrow(/only its owner/);
    expect(() => cancelFor({ ...order, chain: "base-sepolia" }, { signer: order.wallet, program })).toThrow(CancelOrderError);
  });

  it("takes a UUID v4 order id, and a known demo wallet name", () => {
    const id = randomUUID();
    expect(parseOrderId(` ${id.toUpperCase()} `)).toBe(id);
    expect(() => parseOrderId(undefined)).toThrow(/required/);
    expect(() => parseOrderId("addc8518")).toThrow(/UUID/);
    expect(isDemoWallet("equity-seller")).toBe(true);
    expect(isDemoWallet("constructor")).toBe(false);
  });
});
