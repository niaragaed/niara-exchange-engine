import { PublicKey } from "@solana/web3.js";
import type { SolanaRpc } from "./rpc.ts";

/**
 * Read-only view of Niara Wallet accounts (program `niara_wallet`), for passkey-signed
 * orders (docs/webauthn-intent-spec.md). TESTNET ONLY. Nothing here writes to a chain.
 *
 * Layouts from niara-wallet at 4a8dc50 (read only from here; the program upgrade of
 * 2026-12-16, binary sha256 61107fb6...): `Wallet`, `LegacyWallet` and `DayCounterWallet`
 * in `programs/niara_wallet/src/state.rs`, read by `Wallet::load`. The IDL vendored as
 * `src/solana/idl/niara_wallet.json` (that commit's `client/idl/niara_wallet.json`)
 * describes the current layout; test/solana/niara-wallet-idl.test.ts checks this decoder
 * against it.
 *
 *   Wallet PDA ["wallet", id], id = SHA-256(first passkey); 8-byte discriminator, then
 *   id [32], passkeys Vec<{ pubkey [33] (compressed P-256), credential_id_hash [32] }>
 *   (at most 4), nonce u64, bump u8: the same prefix in all three layouts. Then:
 *
 *   313 bytes  legacy (before the approval policy): nothing; bytes after `bump` may be
 *              leftovers of a removed passkey and are never read.
 *   534 bytes  UTC-day counters (before W7j): approval_threshold u8, day_index i64,
 *              sol_daily_allowance u64, sol_spent_today u64,
 *              allowances Vec<{ mint, amount u64, spent_today u64 }> (at most 4).
 *   806 bytes  sliding 24-hour windows (W7j, current): approval_threshold u8,
 *              sol_daily_allowance u64, sol_window [4 x { at i64, amount u64 }],
 *              allowances Vec<{ mint, amount u64, window [4 x { at i64, amount u64 }] }>.
 *
 * A wallet keeps its layout until its first owner action grows it to 806 bytes, so all
 * three are live at once. The engine reads only the passkeys; the rest is parsed to check
 * the account is well formed.
 *
 * Fail-safe: an account the program owns, with the Wallet discriminator, whose layout
 * this decoder does not know (a later upgrade) is NOT "not a Niara wallet" (that answer
 * cancels every order its passkeys signed): it is `UnknownWalletLayoutError`, handled
 * like an RPC failure (nothing is cancelled, admission answers 503).
 */

export const NIARA_WALLET_PROGRAM_ID = new PublicKey("62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA");

/** sha256("account:Wallet")[0..8]. */
export const WALLET_DISCRIMINATOR = Uint8Array.from([0x18, 0x59, 0x3b, 0x8b, 0x51, 0x9a, 0xe8, 0x5f]);
/** Current layout (W7j, sliding 24-hour windows): `WALLET_SPACE`. */
export const WALLET_SIZE = 806;
/** Approval policy with UTC-day counters (before W7j): `DAY_COUNTER_WALLET_SPACE`. */
export const DAY_COUNTER_WALLET_SIZE = 534;
/** Before the approval policy: `LEGACY_WALLET_SPACE`. */
export const LEGACY_WALLET_SIZE = 313;
export const MAX_PASSKEYS = 4;
export const MAX_ALLOWANCE_MINTS = 4;
const SPEND_WINDOW_ENTRIES = 4;

export type WalletLayout = "legacy" | "day_counter" | "window";

export const WALLET_LAYOUTS: Readonly<Record<number, WalletLayout>> = {
  [LEGACY_WALLET_SIZE]: "legacy",
  [DAY_COUNTER_WALLET_SIZE]: "day_counter",
  [WALLET_SIZE]: "window",
};

export interface WalletPasskey {
  /** Compressed SEC1 P-256 (33 bytes). */
  pubkey: Uint8Array;
  credentialIdHash: Uint8Array;
}

export interface NiaraWalletAccount {
  id: Uint8Array;
  passkeys: WalletPasskey[];
  nonce: bigint;
  bump: number;
  layout: WalletLayout;
  /** The 313-byte layout (no approval policy). */
  legacy: boolean;
  /** Distinct passkeys a protected action needs (1 for a legacy wallet). */
  approvalThreshold: number;
}

/**
 * An account of the Wallet program with the Wallet discriminator that this engine cannot
 * read (unknown size, or malformed at a known size). Never taken as "not a Niara wallet".
 */
export class UnknownWalletLayoutError extends RangeError {
  readonly size: number;
  constructor(size: number, why: string) {
    super(`unrecognized niara_wallet Wallet account (${size} bytes): ${why}`);
    this.name = "UnknownWalletLayoutError";
    this.size = size;
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** True when `data` starts with the Wallet discriminator (whatever its layout). */
export function isWalletAccountData(data: Uint8Array): boolean {
  return data.length >= 8 && equalBytes(data.subarray(0, 8), WALLET_DISCRIMINATOR);
}

/**
 * Decodes a `Wallet` account's data, any of the three layouts. Throws RangeError when the
 * data is not a Wallet account (discriminator), `UnknownWalletLayoutError` when it is
 * one this decoder cannot read.
 */
export function decodeNiaraWallet(data: Uint8Array): NiaraWalletAccount {
  if (!isWalletAccountData(data)) throw new RangeError("not a Wallet account: discriminator");
  const layout = WALLET_LAYOUTS[data.length];
  if (!layout) throw new UnknownWalletLayoutError(data.length, "size not one of 313, 534, 806");
  const dv = new DataView(data.buffer, data.byteOffset, data.length);
  let at = 8;
  const need = (n: number) => {
    if (at + n > data.length) throw new UnknownWalletLayoutError(data.length, "data ends early");
  };
  need(36);
  const id = Uint8Array.from(data.subarray(at, at + 32));
  at += 32;
  const count = dv.getUint32(at, true);
  at += 4;
  if (count > MAX_PASSKEYS) throw new UnknownWalletLayoutError(data.length, `${count} passkeys`);
  const passkeys: WalletPasskey[] = [];
  need(count * 65 + 9);
  for (let i = 0; i < count; i++) {
    passkeys.push({ pubkey: Uint8Array.from(data.subarray(at, at + 33)), credentialIdHash: Uint8Array.from(data.subarray(at + 33, at + 65)) });
    at += 65;
  }
  const nonce = dv.getBigUint64(at, true);
  at += 8;
  const bump = data[at]!;
  at += 1;
  if (layout === "legacy") return { id, passkeys, nonce, bump, layout, legacy: true, approvalThreshold: 1 };
  // The approval policy: parsed only to check the account is well formed.
  need(1);
  const approvalThreshold = Math.max(1, data[at]!);
  at += 1;
  const window = SPEND_WINDOW_ENTRIES * 16;
  need(layout === "day_counter" ? 8 + 8 + 8 : 8 + window);
  at += layout === "day_counter" ? 24 : 8 + window;
  need(4);
  const allowances = dv.getUint32(at, true);
  at += 4;
  if (allowances > MAX_ALLOWANCE_MINTS) throw new UnknownWalletLayoutError(data.length, `${allowances} allowances`);
  need(allowances * (layout === "day_counter" ? 48 : 40 + window));
  return { id, passkeys, nonce, bump, layout, legacy: false, approvalThreshold };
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
 * (no account, another owner, not the Wallet discriminator, or not at the PDA of its own
 * id and bump: the checks of `Wallet::load`). A Wallet account in a layout this engine
 * cannot read throws `UnknownWalletLayoutError` (never null, never cached).
 */
export interface NiaraWalletDirectory {
  /**
   * `fresh: false` may answer from a cache younger than the TTL (admission);
   * `fresh: true` always reads the chain (settlement: a cached "active" is never
   * trusted there). Throws on RPC trouble.
   */
  passkeys(wallet: string, options: { fresh: boolean }): Promise<Uint8Array[] | null>;
  /** Drops the cached answer for `wallet`: the next admission reads the chain. */
  invalidate(wallet: string): void;
  /**
   * The current passkeys of up to 100 wallets in ONE `getMultipleAccounts` request, read
   * now (never cached; the answers refresh the cache). Throws on RPC trouble. A wallet
   * whose account this engine cannot read (`UnknownWalletLayoutError`) is left out of the
   * map: callers leave its orders alone.
   */
  passkeysOfMany(wallets: readonly string[]): Promise<Map<string, Uint8Array[] | null>>;
}

/** Wallets `passkeysOfMany` reads in one request (getMultipleAccounts takes at most 100). */
export const MAX_WALLETS_PER_READ = 100;

export function niaraWalletDirectory(
  rpc: SolanaRpc,
  options: { ttlMs: number; nowMs: () => number; programId?: PublicKey },
): NiaraWalletDirectory {
  const programId = options.programId ?? NIARA_WALLET_PROGRAM_ID;
  const cache = new Map<string, { at: number; passkeys: Uint8Array[] | null }>();
  const read = async (wallet: string): Promise<Uint8Array[] | null> => {
    const address = new PublicKey(wallet);
    const [account] = await rpc.getAccounts([address]);
    return passkeysOfAccount(address, account ?? null);
  };
  const passkeysOfAccount = (address: PublicKey, account: { owner: PublicKey; data: Uint8Array } | null): Uint8Array[] | null => {
    if (!account || !account.owner.equals(programId)) return null;
    let w: NiaraWalletAccount;
    try {
      w = decodeNiaraWallet(account.data);
    } catch (e) {
      // A Wallet account in a layout this engine does not know: an error, never "not a wallet".
      if (e instanceof UnknownWalletLayoutError) throw e;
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
      let passkeys: Uint8Array[] | null;
      try {
        passkeys = await read(wallet);
      } catch (e) {
        if (e instanceof UnknownWalletLayoutError) cache.delete(wallet);
        throw e;
      }
      cache.set(wallet, { at: now, passkeys });
      // Bounded: old entries go first (Map keeps insertion order).
      if (cache.size > 10_000) cache.delete(cache.keys().next().value!);
      return passkeys;
    },
    invalidate(wallet) {
      cache.delete(wallet);
    },
    async passkeysOfMany(wallets) {
      if (wallets.length > MAX_WALLETS_PER_READ) throw new RangeError(`at most ${MAX_WALLETS_PER_READ} wallets per read`);
      const addresses = wallets.map((w) => new PublicKey(w));
      const accounts = await rpc.getAccounts(addresses);
      const now = options.nowMs();
      const out = new Map<string, Uint8Array[] | null>();
      wallets.forEach((w, i) => {
        let passkeys: Uint8Array[] | null;
        try {
          passkeys = passkeysOfAccount(addresses[i]!, accounts[i] ?? null);
        } catch (e) {
          if (!(e instanceof UnknownWalletLayoutError)) throw e;
          cache.delete(w);
          return;
        }
        out.set(w, passkeys);
        cache.delete(w); // re-inserted: Map order = oldest first
        cache.set(w, { at: now, passkeys });
      });
      while (cache.size > 10_000) cache.delete(cache.keys().next().value!);
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Delegation records (D3): the trading allowance of a wallet's token account
// ---------------------------------------------------------------------------

/**
 * sha256("account:Delegation")[0..8] (niara-wallet `app/src/lib/accounts.ts`; the IDL at
 * 0045946 does not list the Delegation account yet). Layout (state.rs `Delegation`, 194
 * bytes): version u8, wallet, token_account, mint, delegate (32 each), amount u64,
 * expires_at i64, approved_at i64, rent_payer [32], bump u8.
 */
export const DELEGATION_DISCRIMINATOR = Uint8Array.from([0xed, 0x5a, 0x8c, 0x9f, 0x7c, 0xff, 0xf3, 0x50]);
export const DELEGATION_SIZE = 194;

export interface DelegationRecord {
  version: number;
  wallet: PublicKey;
  tokenAccount: PublicKey;
  mint: PublicKey;
  delegate: PublicKey;
  /** Approved amount (base units); the token account's delegated amount goes down as it is spent. */
  amount: bigint;
  /** Unix seconds: after it, anyone may revoke the delegate (`expire_delegation`). */
  expiresAt: number;
  approvedAt: number;
  bump: number;
}

export function decodeDelegationRecord(data: Uint8Array): DelegationRecord {
  if (data.length !== DELEGATION_SIZE) throw new RangeError("not a Delegation account: size");
  if (!equalBytes(data.subarray(0, 8), DELEGATION_DISCRIMINATOR)) throw new RangeError("not a Delegation account: discriminator");
  const dv = new DataView(data.buffer, data.byteOffset, data.length);
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32));
  return {
    version: data[8]!,
    wallet: key(9),
    tokenAccount: key(41),
    mint: key(73),
    delegate: key(105),
    amount: dv.getBigUint64(137, true),
    expiresAt: Number(dv.getBigInt64(145, true)),
    approvedAt: Number(dv.getBigInt64(153, true)),
    bump: data[193]!,
  };
}

/** The delegation record PDA: ["delegation", wallet, mint, delegate] under niara_wallet. */
export function delegationRecordAddress(
  wallet: PublicKey,
  mint: PublicKey,
  delegate: PublicKey,
  programId: PublicKey = NIARA_WALLET_PROGRAM_ID,
): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("delegation"), wallet.toBytes(), mint.toBytes(), delegate.toBytes()], programId)[0];
}

/** True when `key` is one of `passkeys`. */
export function hasPasskey(passkeys: readonly Uint8Array[], key: Uint8Array): boolean {
  return passkeys.some((p) => equalBytes(p, key));
}
