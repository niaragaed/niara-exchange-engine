import { PublicKey } from "@solana/web3.js";
import { sha256 } from "../../src/intents/webauthn.ts";
import { TOKEN_2022_PROGRAM_ID, associatedTokenAddress } from "../../src/solana/accounts.ts";
import {
  DELEGATION_DISCRIMINATOR,
  DELEGATION_SIZE,
  DAY_COUNTER_WALLET_SIZE,
  LEGACY_WALLET_SIZE,
  NIARA_WALLET_PROGRAM_ID,
  WALLET_DISCRIMINATOR,
  WALLET_SIZE,
  delegationRecordAddress,
  type WalletLayout,
} from "../../src/solana/niara-wallet.ts";
import type { AccountData } from "../../src/solana/rpc.ts";
import { tokenAccount, tokenAccountData, type MockRpc } from "./mock-rpc.ts";

/**
 * TEST ONLY: `niara_wallet` account data as the program writes it (state.rs at niara-wallet
 * 4a8dc50: the three Wallet layouts; Delegation unchanged since 0045946), for the mocked
 * RPC. Nothing here exists on any cluster.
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

const LAYOUT_SIZE: Record<WalletLayout, number> = { legacy: LEGACY_WALLET_SIZE, day_counter: DAY_COUNTER_WALLET_SIZE, window: WALLET_SIZE };

/**
 * A `Wallet` account in one of its three layouts: `window` (current, 806 bytes, the
 * default), `day_counter` (534 bytes, before W7j) or `legacy` (313 bytes, ends at bump).
 * `legacy: true` is `layout: "legacy"`. Policy fields: threshold 1, no allowances.
 */
export function walletData(w: {
  id: Uint8Array;
  bump: number;
  passkeys: readonly Uint8Array[];
  legacy?: boolean;
  layout?: WalletLayout;
  nonce?: bigint;
}): Uint8Array {
  const layout: WalletLayout = w.legacy ? "legacy" : (w.layout ?? "window");
  const d = new Uint8Array(LAYOUT_SIZE[layout]);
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
  if (layout !== "legacy") {
    d[at] = 1; // approval_threshold
    // day_counter: day_index, sol_daily_allowance, sol_spent_today, allowances (0);
    // window: sol_daily_allowance, sol_window (4 empty entries), allowances (0): zero.
  }
  return d;
}

export function walletAccount(data: Uint8Array, owner: PublicKey = NIARA_WALLET_PROGRAM_ID): AccountData {
  return { owner, lamports: 1_000_000, data };
}

/** Puts `wallet`'s account with these passkeys in the mocked RPC (`true`: the legacy layout; default: the current one). */
export function setWallet(rpc: MockRpc, wallet: TestWallet, passkeys: readonly Uint8Array[], layout: boolean | WalletLayout = "window"): void {
  const l: WalletLayout = layout === true ? "legacy" : layout === false ? "window" : layout;
  rpc.set(wallet.address, walletAccount(walletData({ id: wallet.id, bump: wallet.bump, passkeys, layout: l })));
}

/** A `Delegation` record (state.rs, 194 bytes): a wallet's standing approval of one mint. */
export function delegationData(d: {
  wallet: PublicKey;
  tokenAccount: PublicKey;
  mint: PublicKey;
  delegate: PublicKey;
  amount: bigint;
  expiresAt: number;
  approvedAt?: number;
  bump?: number;
}): Uint8Array {
  const out = new Uint8Array(DELEGATION_SIZE);
  const dv = new DataView(out.buffer);
  out.set(DELEGATION_DISCRIMINATOR, 0);
  out[8] = 1; // version
  out.set(d.wallet.toBytes(), 9);
  out.set(d.tokenAccount.toBytes(), 41);
  out.set(d.mint.toBytes(), 73);
  out.set(d.delegate.toBytes(), 105);
  dv.setBigUint64(137, d.amount, true);
  dv.setBigInt64(145, BigInt(d.expiresAt), true);
  dv.setBigInt64(153, BigInt(d.approvedAt ?? d.expiresAt - 7 * 86_400), true);
  out.set(d.wallet.toBytes(), 161); // rent_payer: any key
  out[193] = d.bump ?? 255;
  return out;
}

/**
 * Puts a wallet's trading allowance on `mint` in the mocked RPC, as `approve_delegation`
 * leaves it: the wallet's associated token account (Token-2022) with `balance`, delegating
 * `delegated` to `delegate`, and the delegation record expiring at `expiresAt`.
 * `record: false` leaves the record out; `delegated: 0n` revokes the delegate.
 */
export function setAllowance(
  rpc: MockRpc,
  a: { wallet: PublicKey; mint: PublicKey; delegate: PublicKey; balance: bigint; delegated: bigint; expiresAt: number; record?: boolean },
): PublicKey {
  const ata = associatedTokenAddress(a.mint, a.wallet, TOKEN_2022_PROGRAM_ID);
  rpc.set(
    ata,
    tokenAccount(
      tokenAccountData({ mint: a.mint, owner: a.wallet, amount: a.balance, delegate: a.delegated > 0n ? a.delegate : null, delegatedAmount: a.delegated }),
    ),
  );
  const record = delegationRecordAddress(a.wallet, a.mint, a.delegate);
  if (a.record === false) rpc.accounts.delete(record.toBase58());
  else {
    rpc.set(record, walletAccount(delegationData({ wallet: a.wallet, tokenAccount: ata, mint: a.mint, delegate: a.delegate, amount: a.delegated, expiresAt: a.expiresAt })));
  }
  return ata;
}
