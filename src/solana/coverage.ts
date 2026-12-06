import { PublicKey } from "@solana/web3.js";
import type { Match, Side } from "../engine/types.ts";
import { associatedTokenAddress, decodeTokenAccount, isTokenProgram, pdas } from "./accounts.ts";
import type { SolanaRpc } from "./rpc.ts";

/**
 * Delegate check (spec §3.5): an order-book order is live on-chain only while its
 * wallet's token account delegates enough to the program's vault PDA and holds enough.
 * `settle` moves both legs through the vault, so each side is checked on its own leg:
 *
 *   sell order  asset account   delegate = vault, delegated >= remaining, balance >= remaining
 *   buy order   USDT account    delegate = vault, delegated >= payment,   balance >= payment
 *               (payment = remaining / lot_size * limit_price, the most it can pay)
 *
 * This checker is per order: it guards the resting orders an incoming order would trade
 * with (before matching) and each leg before settlement. At admission every order is
 * checked in aggregate instead, with its wallet's other orders on the same mint
 * (`DelegationReader` and `aggregateShortfall` below).
 */

export interface CoverageNeed {
  wallet: string;
  mint: string;
  amount: bigint;
}

/** For each need: null when covered, else a readable reason. Throws on RPC trouble. */
export interface CoverageChecker {
  check(needs: readonly CoverageNeed[]): Promise<(string | null)[]>;
}

export function orderNeed(o: {
  side: Side;
  wallet: string;
  asset: string;
  paymentAsset: string;
  remaining: bigint;
  lotSize: bigint;
  limitPrice: bigint;
}): CoverageNeed {
  return o.side === "sell"
    ? { wallet: o.wallet, mint: o.asset, amount: o.remaining }
    : { wallet: o.wallet, mint: o.paymentAsset, amount: (o.remaining / o.lotSize) * o.limitPrice };
}

/** What `settle` will move for a match: the seller's asset and the buyer's payment. */
export function matchNeeds(m: Match): { seller: CoverageNeed; buyer: CoverageNeed } {
  return {
    seller: { wallet: m.seller, mint: m.asset, amount: m.quantity },
    buyer: { wallet: m.buyer, mint: m.paymentAsset, amount: m.paymentAmount },
  };
}

export function solanaCoverageChecker(rpc: SolanaRpc, programId: PublicKey): CoverageChecker {
  const vault = pdas(programId).vaultAuthority();
  return {
    async check(needs) {
      if (needs.length === 0) return [];
      const mints = [...new Set(needs.map((n) => n.mint))];
      const mintAccounts = await rpc.getAccounts(mints.map((m) => new PublicKey(m)));
      const tokenProgram = new Map(mints.map((m, i) => [m, mintAccounts[i]?.owner]));
      const addresses = needs.map((n) => {
        const program = tokenProgram.get(n.mint);
        return program && isTokenProgram(program)
          ? associatedTokenAddress(new PublicKey(n.mint), new PublicKey(n.wallet), program)
          : null;
      });
      const accounts = await rpc.getAccounts(addresses.filter((a): a is PublicKey => a !== null));
      let next = 0;
      return needs.map((n, i) => {
        if (addresses[i] === null) return `mint ${n.mint} not found`;
        const account = accounts[next++];
        if (!account) return "the wallet has no token account for this mint";
        const t = decodeTokenAccount(account.data);
        if (t.state !== 1) return "the token account is frozen or not initialized";
        if (!t.delegate || !t.delegate.equals(vault)) return "the token account does not delegate to the vault";
        if (t.delegatedAmount < n.amount) return `delegated ${t.delegatedAmount} < needed ${n.amount}`;
        if (t.amount < n.amount) return `balance ${t.amount} < needed ${n.amount}`;
        return null;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Aggregate coverage at admission (spec §3.5, E4a2): every delegation-backed order
// ---------------------------------------------------------------------------

/**
 * What a wallet's standing approval on one mint (token) lets the settlement program pull,
 * read on-chain. One approval per (wallet, mint, spender) is shared by all the wallet's
 * orders on that mint, so admission sums their needs against it.
 *
 * - Solana, Niara wallets (passkey orders): the SPL delegation to the vault authority and
 *   its delegation record (`niaraAllowanceReader`, src/solana/allowance.ts), with expiry.
 * - Solana, other wallets (ed25519 orders): the SPL delegation of the wallet's associated
 *   token account to the vault authority (`splDelegationReader`); classic `approve` has
 *   no expiry.
 * - EVM (EIP-712 orders): `allowance(owner, NiaraSettlement)` and `balanceOf(owner)`
 *   (`evmDelegationReader`, src/evm/coverage.ts); no expiry.
 */
export type DelegationRead =
  | {
      ok: true;
      /** What the spender may still pull. */
      delegatedAmount: bigint;
      balance: bigint;
      /** Unix seconds; null when the approval does not expire. */
      expiresAt: number | null;
      /** How refusals name the approval; "allowance" when absent. */
      label?: string;
    }
  | { ok: false; reason: string };

export interface DelegationReader {
  /** Reads the chain on every call (never cached). Throws on RPC trouble. */
  read(wallet: string, mint: string): Promise<DelegationRead>;
  /** RPC requests one `read` costs, for the sweep's per-run budget. */
  readonly rpcCallsPerRead: number;
}

export type ShortfallCode = "allowance_expired" | "allowance_expires_first" | "allowance_exceeded" | "balance_too_low";

/**
 * Why a wallet's approval on a mint does not cover `total` (the needs of its live orders
 * on the mint, its unsettled match legs on it, and the new order's), or null when it does:
 * `total <= min(delegated amount, balance)`, and an expiring approval must not have
 * expired by `now` nor expire before `validUntil` (the new order's expiry).
 */
export function aggregateShortfall(
  a: Extract<DelegationRead, { ok: true }>,
  need: { now: number; validUntil: number; total: bigint },
): { code: ShortfallCode; detail: string } | null {
  if (a.expiresAt !== null) {
    if (a.expiresAt <= need.now) {
      return { code: "allowance_expired", detail: `the trading allowance expired at ${a.expiresAt} (unix seconds)` };
    }
    if (a.expiresAt < need.validUntil) {
      return {
        code: "allowance_expires_first",
        detail: `the trading allowance expires at ${a.expiresAt}, before ${need.validUntil}: renew it, or sign a shorter expiry`,
      };
    }
  }
  const all = `open orders and unsettled matches need ${need.total} base units of this mint in all`;
  if (need.total > a.delegatedAmount) {
    return { code: "allowance_exceeded", detail: `${all}; the ${a.label ?? "allowance"} has ${a.delegatedAmount} left` };
  }
  if (need.total > a.balance) return { code: "balance_too_low", detail: `${all}; the balance is ${a.balance}` };
  return null;
}

/**
 * The SPL delegation of a (non-Niara) wallet's associated token account for `mint` to the
 * vault authority of `programId` (84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U for the
 * devnet program): its delegated amount and balance. Two `getMultipleAccounts` requests
 * (the mint, for its token program; then the token account).
 */
export function splDelegationReader(rpc: SolanaRpc, programId: PublicKey): DelegationReader {
  const vault = pdas(programId).vaultAuthority();
  return {
    rpcCallsPerRead: 2,
    async read(walletText, mintText) {
      const mint = new PublicKey(mintText);
      const [mintAccount] = await rpc.getAccounts([mint]);
      if (!mintAccount || !isTokenProgram(mintAccount.owner)) return { ok: false, reason: `mint ${mintText} not found` };
      const [account] = await rpc.getAccounts([associatedTokenAddress(mint, new PublicKey(walletText), mintAccount.owner)]);
      if (!account) return { ok: false, reason: "the wallet has no token account for this mint" };
      const t = decodeTokenAccount(account.data);
      if (t.state !== 1) return { ok: false, reason: "the token account is frozen or not initialized" };
      if (!t.delegate || !t.delegate.equals(vault)) {
        return { ok: false, reason: `the token account does not delegate to the vault authority ${vault.toBase58()}` };
      }
      return { ok: true, delegatedAmount: t.delegatedAmount, balance: t.amount, expiresAt: null, label: "delegation to the vault" };
    },
  };
}
