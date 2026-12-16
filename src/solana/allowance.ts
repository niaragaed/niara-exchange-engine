import { PublicKey } from "@solana/web3.js";
import { associatedTokenAddress, decodeTokenAccount, isTokenProgram, pdas } from "./accounts.ts";
import { NIARA_WALLET_PROGRAM_ID, decodeDelegationRecord, delegationRecordAddress } from "./niara-wallet.ts";
import { minContextSlot, type ReadOptions } from "./coverage.ts";
import type { SolanaRpc } from "./rpc.ts";

/**
 * The trading allowance of a Niara wallet (decisions W5, W7; docs/webauthn-intent-spec.md
 * §7). TESTNET ONLY, read only.
 *
 * A Niara wallet grants one standing SPL delegation per mint to the exchange's vault
 * authority (`ApproveDelegation`, D3), with an amount and an expiry kept in a delegation
 * record of the wallet program. Several orders then draw on it, so:
 *
 *   - the sum of what the wallet's open orders and unsettled matches may still pull from
 *     the mint must fit the token account's delegated amount (W7), and
 *   - the delegation record must not be expired (W5: 7 days by default, 30 at most).
 *
 * The token account is the wallet's associated token account, the one `settle` is given
 * (src/adapters/solana-adapter.ts).
 */

export type AllowanceRead =
  | {
      ok: true;
      tokenAccount: PublicKey;
      /** What the vault may still pull (the token account's delegated amount). */
      delegatedAmount: bigint;
      balance: bigint;
      /** The delegation record's expiry (unix seconds). */
      expiresAt: number;
      /** The slot the token account and the record were read at (one request). */
      slot?: bigint;
    }
  | { ok: false; reason: string; slot?: bigint };

export interface AllowanceReader {
  /** Reads the chain on every call (never cached). Throws on RPC trouble. */
  read(wallet: string, mint: string, options?: ReadOptions): Promise<AllowanceRead>;
  /** RPC requests one `read` costs (the mint; then the token account and the record). */
  readonly rpcCallsPerRead: number;
}

export function niaraAllowanceReader(
  rpc: SolanaRpc,
  options: { exchangeProgramId: PublicKey; walletProgramId?: PublicKey },
): AllowanceReader {
  const walletProgram = options.walletProgramId ?? NIARA_WALLET_PROGRAM_ID;
  const vault = pdas(options.exchangeProgramId).vaultAuthority();
  return {
    rpcCallsPerRead: 2,
    async read(walletText, mintText, options = {}) {
      const wallet = new PublicKey(walletText);
      const mint = new PublicKey(mintText);
      const first = await rpc.getAccountsAt([mint], { minContextSlot: minContextSlot(options.minSlot) });
      const [mintAccount] = first.accounts;
      if (!mintAccount || !isTokenProgram(mintAccount.owner)) return { ok: false, reason: `mint ${mintText} not found`, slot: BigInt(first.slot) };
      const tokenAccount = associatedTokenAddress(mint, wallet, mintAccount.owner);
      const recordAddress = delegationRecordAddress(wallet, mint, vault, walletProgram);
      const second = await rpc.getAccountsAt([tokenAccount, recordAddress], { minContextSlot: minContextSlot(options.minSlot, first.slot) });
      const slot = BigInt(second.slot);
      const [account, record] = second.accounts;
      if (!account) return { ok: false, reason: "the wallet has no token account for this mint", slot };
      const t = decodeTokenAccount(account.data);
      if (t.state !== 1) return { ok: false, reason: "the token account is frozen or not initialized", slot };
      if (!t.delegate || !t.delegate.equals(vault)) return { ok: false, reason: "the token account does not delegate to the vault", slot };
      if (!record || !record.owner.equals(walletProgram)) return { ok: false, reason: "no trading allowance (delegation record) for this mint", slot };
      let d;
      try {
        d = decodeDelegationRecord(record.data);
      } catch {
        return { ok: false, reason: "the delegation record cannot be read", slot };
      }
      if (!d.wallet.equals(wallet) || !d.mint.equals(mint) || !d.delegate.equals(vault) || !d.tokenAccount.equals(tokenAccount)) {
        return { ok: false, reason: "the delegation record names another wallet, mint, delegate or token account", slot };
      }
      return { ok: true, tokenAccount, delegatedAmount: t.delegatedAmount, balance: t.amount, expiresAt: d.expiresAt, slot };
    },
  };
}

/**
 * Why an allowance does not cover what is asked of it, or null when it does:
 *
 * - `validUntil`: the allowance must not have expired by then (admission: the order's
 *   expiry, so a resting order never outlives its allowance; settlement: the time the
 *   transaction must land by);
 * - `total`: everything the wallet's open orders and unsettled matches may pull from the
 *   mint, this order or match included, must fit the delegated amount (W7);
 * - `own`: this order's or match's own need must fit the balance (as for every order).
 */
export function allowanceShortfall(
  a: Extract<AllowanceRead, { ok: true }>,
  need: { now: number; validUntil: number; total: bigint; own: bigint },
): { code: "allowance_expired" | "allowance_expires_first" | "allowance_exceeded" | "balance_too_low"; detail: string } | null {
  if (a.expiresAt <= need.now) {
    return { code: "allowance_expired", detail: `the trading allowance expired at ${a.expiresAt} (unix seconds)` };
  }
  if (a.expiresAt < need.validUntil) {
    return {
      code: "allowance_expires_first",
      detail: `the trading allowance expires at ${a.expiresAt}, before ${need.validUntil}: renew it, or sign a shorter expiry`,
    };
  }
  if (need.total > a.delegatedAmount) {
    return {
      code: "allowance_exceeded",
      detail: `open orders and unsettled matches need ${need.total} base units of this mint in all; the allowance has ${a.delegatedAmount} left`,
    };
  }
  if (need.own > a.balance) return { code: "balance_too_low", detail: `balance ${a.balance} < needed ${need.own}` };
  return null;
}
