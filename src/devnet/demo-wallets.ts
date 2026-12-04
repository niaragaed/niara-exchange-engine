import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The devnet demo wallets the scripts sign with: the demo run of 2026-11-14. TESTNET
 * ONLY: they hold test tokens (tEQTY, mockUSDT). Key files live outside the repository
 * (mode 600) and are read into memory only; never printed.
 */
export const DEVNET_KEYS = join(homedir(), ".config", "niara-exchange", "devnet");
export const DEMO_RUN = join(DEVNET_KEYS, "demo-runs", "2026-11-14T10-31-02-302Z");
export const DEMO_WALLETS = { "equity-seller": "equity-seller.json", "equity-buyer": "equity-buyer.json" } as const;
export type DemoWallet = keyof typeof DEMO_WALLETS;

export function isDemoWallet(name: string): name is DemoWallet {
  return Object.hasOwn(DEMO_WALLETS, name);
}

export function demoWalletPath(name: DemoWallet): string {
  return join(DEMO_RUN, DEMO_WALLETS[name]);
}
