import { getAddress, type Address } from "viem";
import type { CoverageChecker, DelegationReader } from "../solana/coverage.ts";
import { NATIVE_ASSET_TOKEN_ABI } from "./abi/NativeAssetToken.ts";
import type { EvmClient } from "./client.ts";

/**
 * Allowance check, the EVM equivalent of the Solana delegate check (spec §3.5).
 * `NiaraSettlement.settle` moves both legs with `transferFrom`, so each side needs, on
 * its own leg's token:
 *
 *   sell order  asset token  allowance(wallet, NiaraSettlement) >= remaining, balance >= remaining
 *   buy order   mock USDT    allowance(wallet, NiaraSettlement) >= payment,   balance >= payment
 *
 * `CoverageNeed.mint` is the token address here. As on Solana this checker is per order
 * (makers before matching, legs before settlement); admission sums the wallet's orders
 * on a token against its one allowance (`evmDelegationReader`). Read-only.
 */
export function evmCoverageChecker(client: EvmClient, settlement: Address): CoverageChecker {
  return {
    async check(needs) {
      return Promise.all(
        needs.map(async (n) => {
          const token = getAddress(n.mint);
          const wallet = getAddress(n.wallet);
          const code = await client.getCode({ address: token });
          if (!code || code === "0x") return `token ${token} not found`;
          const [allowance, balance] = await Promise.all([
            client.readContract({ address: token, abi: NATIVE_ASSET_TOKEN_ABI, functionName: "allowance", args: [wallet, settlement] }),
            client.readContract({ address: token, abi: NATIVE_ASSET_TOKEN_ABI, functionName: "balanceOf", args: [wallet] }),
          ]);
          if (allowance < n.amount) return `allowance ${allowance} < needed ${n.amount}`;
          if (balance < n.amount) return `balance ${balance} < needed ${n.amount}`;
          return null;
        }),
      );
    },
  };
}

/**
 * The ERC-20 approval of `wallet` on `token` to NiaraSettlement, for the aggregate check at
 * admission (spec §3.5): `allowance(wallet, settlement)` and `balanceOf(wallet)`; an
 * ERC-20 allowance does not expire. Three requests (eth_getCode, two eth_call).
 */
export function evmDelegationReader(client: EvmClient, settlement: Address): DelegationReader {
  return {
    rpcCallsPerRead: 3,
    async read(walletText, tokenText) {
      const token = getAddress(tokenText);
      const wallet = getAddress(walletText);
      const code = await client.getCode({ address: token });
      if (!code || code === "0x") return { ok: false, reason: `token ${token} not found` };
      const [allowance, balance] = await Promise.all([
        client.readContract({ address: token, abi: NATIVE_ASSET_TOKEN_ABI, functionName: "allowance", args: [wallet, settlement] }),
        client.readContract({ address: token, abi: NATIVE_ASSET_TOKEN_ABI, functionName: "balanceOf", args: [wallet] }),
      ]);
      return { ok: true, delegatedAmount: allowance, balance, expiresAt: null, label: "allowance to the settlement contract" };
    },
  };
}
