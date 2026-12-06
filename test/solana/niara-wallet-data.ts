import { PublicKey } from "@solana/web3.js";
import { sha256 } from "../../src/intents/webauthn.ts";
import { LEGACY_WALLET_SIZE, NIARA_WALLET_PROGRAM_ID, WALLET_DISCRIMINATOR, WALLET_SIZE } from "../../src/solana/niara-wallet.ts";
import type { AccountData } from "../../src/solana/rpc.ts";
import type { MockRpc } from "./mock-rpc.ts";

/**
 * TEST ONLY: `niara_wallet` account data as the program writes it (state.rs at niara-wallet
 * 0045946), for the mocked RPC. Nothing here exists on any cluster.
 */

export interface TestWallet {
  address: PublicKey;
  id: Uint8Array;
  bump: number;
}

/** The wallet PDA of a first passkey: id = SHA-256(passkey), ["wallet", id]. */
export function testWallet(firstPasskey: Uint8Array): TestWallet {
  const id = sha256(firstPasskey);
  const [address, bump] = PublicKey.findProgramAddressSync([new TextEncoder().encode("wallet"), id], NIARA_WALLET_PROGRAM_ID);
  return { address, id, bump };
}

/** A `Wallet` account: current layout (534 bytes) or legacy (313 bytes, ends at bump). */
export function walletData(w: { id: Uint8Array; bump: number; passkeys: readonly Uint8Array[]; legacy?: boolean; nonce?: bigint }): Uint8Array {
  const d = new Uint8Array(w.legacy ? LEGACY_WALLET_SIZE : WALLET_SIZE);
  const dv = new DataView(d.buffer);
  d.set(WALLET_DISCRIMINATOR, 0);
  let at = 8;
  d.set(w.id, at);
  at += 32;
  dv.setUint32(at, w.passkeys.length, true);
  at += 4;
  for (const p of w.passkeys) {
    d.set(p, at);
    d.set(sha256(p), at + 33); // credential_id_hash: any 32 bytes (not used for authorization)
    at += 65;
  }
  dv.setBigUint64(at, w.nonce ?? 7n, true);
  at += 8;
  d[at] = w.bump;
  at += 1;
  if (!w.legacy) {
    d[at] = 1; // approval_threshold; day_index, allowances...: zero
  }
  return d;
}

export function walletAccount(data: Uint8Array, owner: PublicKey = NIARA_WALLET_PROGRAM_ID): AccountData {
  return { owner, lamports: 1_000_000, data };
}

/** Puts `wallet`'s account with these passkeys in the mocked RPC. */
export function setWallet(rpc: MockRpc, wallet: TestWallet, passkeys: readonly Uint8Array[], legacy = false): void {
  rpc.set(wallet.address, walletAccount(walletData({ id: wallet.id, bump: wallet.bump, passkeys, legacy })));
}
