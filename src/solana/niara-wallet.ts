import { PublicKey } from "@solana/web3.js";
import type { SolanaRpc } from "./rpc.ts";

/**
 * Read-only view of Niara Wallet accounts (program `niara_wallet`), for passkey-signed
 * orders (docs/webauthn-intent-spec.md). TESTNET ONLY. Nothing here writes to a chain.
 *
 * Layouts from niara-wallet at 0045946 (read only from here): `Wallet` in
 * `programs/niara_wallet/src/state.rs` and its decoder `app/src/lib/accounts.ts`
 * (discriminators and sizes pinned there). The wallet's IDL
 * (`client/idl/niara_wallet.json`) has the `Wallet` account; its discriminator below is
 * the IDL's.
 *
 *   Wallet PDA ["wallet", id], id = SHA-256(first passkey); 8-byte discriminator, then
 *   id [32], passkeys Vec<{ pubkey [33] (compressed P-256), credential_id_hash [32] }>
 *   (at most 4), nonce u64, bump u8, then (current layout, 534 bytes) the approval
 *   policy. Wallets created before the policy are 313 bytes and end at `bump`; bytes after
 *   it may be leftovers of a removed passkey and are never read.
 */

export const NIARA_WALLET_PROGRAM_ID = new PublicKey("62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA");

/** sha256("account:Wallet")[0..8]. */
export const WALLET_DISCRIMINATOR = Uint8Array.from([0x18, 0x59, 0x3b, 0x8b, 0x51, 0x9a, 0xe8, 0x5f]);
export const WALLET_SIZE = 534;
export const LEGACY_WALLET_SIZE = 313;
export const MAX_PASSKEYS = 4;

export interface WalletPasskey {
  /** Compressed SEC1 P-256 (33 bytes). */
  pubkey: Uint8Array;
  credentialIdHash: Uint8Array;
}

export interface NiaraWalletAccount {
  id: Uint8Array;
  passkeys: WalletPasskey[];
  bump: number;
  legacy: boolean;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Decodes a `Wallet` account's data (either layout). Throws RangeError on anything else. */
export function decodeNiaraWallet(data: Uint8Array): NiaraWalletAccount {
  if (data.length !== WALLET_SIZE && data.length !== LEGACY_WALLET_SIZE) throw new RangeError("not a Wallet account: size");
  if (!equalBytes(data.subarray(0, 8), WALLET_DISCRIMINATOR)) throw new RangeError("not a Wallet account: discriminator");
  const dv = new DataView(data.buffer, data.byteOffset, data.length);
  let at = 8;
  const id = Uint8Array.from(data.subarray(at, at + 32));
  at += 32;
  const count = dv.getUint32(at, true);
  at += 4;
  if (count > MAX_PASSKEYS) throw new RangeError("not a Wallet account: too many passkeys");
  const passkeys: WalletPasskey[] = [];
  for (let i = 0; i < count; i++) {
    passkeys.push({ pubkey: Uint8Array.from(data.subarray(at, at + 33)), credentialIdHash: Uint8Array.from(data.subarray(at + 33, at + 65)) });
    at += 65;
  }
  at += 8; // nonce
  const bump = data[at]!;
  return { id, passkeys, bump, legacy: data.length === LEGACY_WALLET_SIZE };
}

/** The wallet PDA of `id` with `bump`, or null if they do not make a program address. */
export function niaraWalletAddress(id: Uint8Array, bump: number, programId: PublicKey = NIARA_WALLET_PROGRAM_ID): PublicKey | null {
  try {
    return PublicKey.createProgramAddressSync([new TextEncoder().encode("wallet"), id, Uint8Array.of(bump)], programId);
  } catch {
    return null;
  }
}

/**
 * The current passkeys of a Niara wallet, read on-chain; null when `wallet` is not one
 * (no account, another owner, another layout, or not at the PDA of its own id and bump:
 * the checks of `Wallet::load`).
 */
export interface NiaraWalletDirectory {
  /**
   * `fresh: false` may answer from a cache younger than the TTL (admission);
   * `fresh: true` always reads the chain (settlement: a cached "active" is never
   * trusted there). Throws on RPC trouble.
   */
  passkeys(wallet: string, options: { fresh: boolean }): Promise<Uint8Array[] | null>;
}

export function niaraWalletDirectory(
  rpc: SolanaRpc,
  options: { ttlMs: number; nowMs: () => number; programId?: PublicKey },
): NiaraWalletDirectory {
  const programId = options.programId ?? NIARA_WALLET_PROGRAM_ID;
  const cache = new Map<string, { at: number; passkeys: Uint8Array[] | null }>();
  const read = async (wallet: string): Promise<Uint8Array[] | null> => {
    const address = new PublicKey(wallet);
    const [account] = await rpc.getAccounts([address]);
    if (!account || !account.owner.equals(programId)) return null;
    let w: NiaraWalletAccount;
    try {
      w = decodeNiaraWallet(account.data);
    } catch {
      return null;
    }
    const expected = niaraWalletAddress(w.id, w.bump, programId);
    if (!expected || !expected.equals(address)) return null;
    return w.passkeys.map((p) => p.pubkey);
  };
  return {
    async passkeys(wallet, { fresh }) {
      const now = options.nowMs();
      const hit = cache.get(wallet);
      if (!fresh && hit && now - hit.at < options.ttlMs) return hit.passkeys;
      const passkeys = await read(wallet);
      cache.set(wallet, { at: now, passkeys });
      // Bounded: old entries go first (Map keeps insertion order).
      if (cache.size > 10_000) cache.delete(cache.keys().next().value!);
      return passkeys;
    },
  };
}

/** True when `key` is one of `passkeys`. */
export function hasPasskey(passkeys: readonly Uint8Array[], key: Uint8Array): boolean {
  return passkeys.some((p) => equalBytes(p, key));
}
