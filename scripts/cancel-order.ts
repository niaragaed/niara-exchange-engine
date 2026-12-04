/**
 * Cancels ONE resting order on Solana DEVNET with its owner's signed cancellation, e.g.
 * the counter order placed by scripts/counter-order.ts. TESTNET ONLY: test tokens, no
 * real assets, no real money. No chain transaction: the cancellation is a signed message
 * (Solana signMessage text, ed25519) the order service checks.
 *
 *   node --env-file=.env scripts/cancel-order.ts --order-id <uuid>
 *        [--wallet equity-seller|equity-buyer] [--dry-run]
 *        [--engine-url http://127.0.0.1:8787]
 *
 * --engine-url: the order service (default: the local one). https anywhere; plain http
 * only for localhost. For the deployed service:
 *
 *   node --env-file=.env scripts/cancel-order.ts --engine-url https://api.niaraglobal.com \
 *        --order-id <uuid> --wallet equity-seller
 *
 * What it does:
 *   1. reads the order (GET /v1/orders/:id) and checks it is on solana-devnet, belongs to
 *      the signing demo wallet and is still live, and that the service's program is the
 *      one this repository knows;
 *   2. signs the cancellation (by the order's nonce) and submits it
 *      (POST /v1/orders/cancel). --dry-run stops before signing;
 *   3. prints the order's new state and the book.
 *
 * Wallets: the demo run of 2026-11-14 (src/devnet/demo-wallets.ts), "equity-seller" by
 * default. Keys are read into memory and never printed. The token delegation the order
 * used stays on-chain (no transaction here); a later order's approve replaces it.
 *
 * Log: ~/niara-logs/cancel-order-<time>.log.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { signAsync } from "@noble/ed25519";
import { base58 } from "@scure/base";
import { redactSecrets } from "../src/config.ts";
import { cancelFor, parseOrderId } from "../src/devnet/cancel-order.ts";
import { engineUrl } from "../src/devnet/counter-order.ts";
import { demoWalletPath, isDemoWallet, DEMO_WALLETS } from "../src/devnet/demo-wallets.ts";
import { solanaCancelMessage } from "../src/intents/cancel.ts";
import { PROGRAM_ID } from "../src/solana/idl.ts";
import { loadKeypairFile } from "../src/solana/keypair.ts";

const { values: args } = parseArgs({
  options: {
    "order-id": { type: "string" },
    wallet: { type: "string", default: "equity-seller" },
    "engine-url": { type: "string", default: "http://127.0.0.1:8787" },
    "dry-run": { type: "boolean", default: false },
  },
});

let ENGINE = ""; // set (and validated) first thing in main()

const logDir = join(homedir(), "niara-logs");
mkdirSync(logDir, { recursive: true });
const logFile = join(logDir, `cancel-order-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
function say(line = ""): void {
  const safe = redactSecrets(line);
  console.log(safe);
  appendFileSync(logFile, `${safe}\n`);
}

async function http(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const init: RequestInit =
    body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(new URL(path, ENGINE), init);
  return { status: res.status, body: await res.json() };
}

async function main(): Promise<void> {
  ENGINE = engineUrl(args["engine-url"]);
  const orderId = parseOrderId(args["order-id"]);
  const walletName = args.wallet;
  if (!isDemoWallet(walletName)) throw new Error(`--wallet must be one of ${Object.keys(DEMO_WALLETS).join(", ")}`);

  say("Niara cancel order, Solana DEVNET (TESTNET ONLY: test tokens, no real assets, no real money)");
  say(`log: ${logFile}`);
  say(`engine: ${ENGINE}`);

  // ---- checks -------------------------------------------------------------------
  const markets = await http("GET", "/v1/markets");
  const chain = markets.body.chains?.find((c: { id: string }) => c.id === "solana-devnet");
  if (!chain) throw new Error("the service does not list solana-devnet");
  if (chain.settlementProgram !== PROGRAM_ID.toBase58()) {
    throw new Error(`the service's program ${chain.settlementProgram} is not ${PROGRAM_ID.toBase58()}: refusing to sign for another program`);
  }
  const got = await http("GET", `/v1/orders/${orderId}`);
  if (got.status !== 200) throw new Error(`order ${orderId} not found (${got.status}): ${JSON.stringify(got.body)}`);
  const order = got.body.order;
  const owner = loadKeypairFile(demoWalletPath(walletName), `demo ${walletName} wallet`);
  const cancel = cancelFor(order, { signer: owner.publicKey.toBase58(), program: PROGRAM_ID.toBase58() });
  say(`order:   ${order.id} ${order.side} at ${order.limitPrice} base units per lot, ${order.status}, nonce ${order.nonce}`);
  say(`wallet:  ${owner.publicKey.toBase58()} (demo "${walletName}" wallet, the order's owner)`);
  if (args["dry-run"]) {
    say("Dry run: nothing signed, nothing submitted.");
    return;
  }

  // ---- signed cancellation ---------------------------------------------------------
  const signature = base58.encode(await signAsync(solanaCancelMessage(cancel), owner.secretKey.subarray(0, 32)));
  const reply = await http("POST", "/v1/orders/cancel", { cancel, signature });
  if (reply.status !== 200) throw new Error(`cancel refused (${reply.status}): ${JSON.stringify(reply.body)}`);
  const after = reply.body.order;
  say(`\ncancelled: status ${after.status} (${after.cancelReason}), filled ${after.filledQuantity}, remaining ${after.remaining} left unfilled`);
  const book = await http("GET", `/v1/books/solana-devnet/${order.asset}`);
  say(`book: bids ${JSON.stringify(book.body.bids)} asks ${JSON.stringify(book.body.asks)}`);
  say(`status: ${ENGINE}/v1/orders/${order.id}`);
}

main().catch((e: unknown) => {
  say(`\nERROR: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
