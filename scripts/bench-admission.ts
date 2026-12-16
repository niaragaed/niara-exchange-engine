/**
 * TEST/BENCH ONLY (no network, no chain, no Supabase): admission latency and matching
 * throughput of the order service, on PGlite (Postgres in WASM, in this process) with the
 * real migrations, and a simulated RPC (a delay per read). E4a3 before/after: the same
 * script runs on the tree of any commit that has OrderService.submitOrder.
 *
 *   node scripts/bench-admission.ts [--rpc-ms 40] [--wallets 16] [--orders 25] [--slow-ms 5000]
 *
 * Scenario "normal": `wallets` clients (half sellers, half buyers, crossing at one price)
 * each send `orders` orders back to back; every chain read (aggregate coverage at
 * admission, maker checks) takes rpc-ms +-50 %.
 * Scenario "slow-wallet": the same, plus one more wallet whose reads take slow-ms
 * (an injected stall); the statistics are of the OTHER wallets.
 * Prints one JSON line per scenario: p50/p99 admission latency (ms), orders/s, matches/s.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { randomMatchId } from "../src/engine/random-id.ts";
import type { OrderIntent } from "../src/intents/types.ts";
import { OrderService } from "../src/service/order-service.ts";
import type { CoverageChecker, DelegationReader } from "../src/solana/coverage.ts";
import { resetData, startPglite } from "../test/db/pglite.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, solanaIntent, solanaSigner, type SolanaSigner } from "../test/intents/fixtures.ts";

const { values } = parseArgs({
  options: {
    "rpc-ms": { type: "string", default: "40" },
    wallets: { type: "string", default: "16" },
    orders: { type: "string", default: "25" },
    "slow-ms": { type: "string", default: "5000" },
  },
});
const RPC_MS = Number(values["rpc-ms"]);
const WALLETS = Number(values.wallets);
const ORDERS = Number(values.orders);
const SLOW_MS = Number(values["slow-ms"]);
const SOL_LOT = 1_000_000n;
const BIG = 10n ** 30n;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms * (0.5 + Math.random());
const clock = () => Math.floor(Date.now() / 1000);

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

const t = await startPglite();

async function scenario(name: string, slowWallet: boolean): Promise<void> {
  await resetData(t.pglite);
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2, min_order_notional = 0 where id = 'solana-devnet'`, [
    SOL_PROGRAM,
    SOL_USDT,
  ]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'BENCH-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, $2)`,
    [SOL_ASSET, SOL_LOT.toString()],
  );
  const signers: SolanaSigner[] = [];
  for (let i = 0; i < WALLETS; i++) signers.push(await solanaSigner());
  const slow = slowWallet ? await solanaSigner() : null;
  let slot = 1_000n;
  const delayOf = (wallet: string) => (slow && wallet === slow.wallet ? SLOW_MS : jitter(RPC_MS));
  // Simulated RPC: every wallet has approved and holds plenty (bench values, not chain data).
  const reader: DelegationReader = {
    rpcCallsPerRead: 2,
    read: async (wallet: string) => {
      await sleep(delayOf(wallet));
      return { ok: true, delegatedAmount: BIG, balance: BIG, expiresAt: null, slot: (slot += 1n) };
    },
  };
  const checker: CoverageChecker = {
    check: async (needs) => {
      await sleep(Math.max(...needs.map((n) => delayOf(n.wallet))));
      return needs.map(() => null);
    },
  };
  const service = await OrderService.start({
    db: t.db,
    clock,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 10_000,
    coverage: { "solana-devnet": checker },
    delegations: { "solana-devnet": reader },
    onFatal: (e) => {
      throw e;
    },
  });
  const submit = async (s: SolanaSigner, intent: OrderIntent) => {
    const body = {
      intent: { ...intent, quantity: intent.quantity.toString(), lotSize: intent.lotSize.toString(), limitPrice: intent.limitPrice.toString() },
      signature: await s.sign(intent),
    };
    const t0 = performance.now();
    const r = await service.submitOrder(body);
    return { ms: performance.now() - t0, status: r.status, matches: Array.isArray(r.body["matches"]) ? (r.body["matches"] as unknown[]).length : 0 };
  };
  const latencies: number[] = [];
  let matches = 0;
  let refused = 0;
  const client = async (s: SolanaSigner, side: "buy" | "sell", count: number, record: boolean) => {
    for (let i = 0; i < count; i++) {
      const r = await submit(s, solanaIntent(s.wallet, { side, nonce: randomBytes(16).toString("hex"), expiresAt: clock() + DAY }));
      if (r.status !== 201) refused += 1;
      if (record) {
        latencies.push(r.ms);
        matches += r.matches;
      }
    }
  };
  const started = performance.now();
  const slowRun = slow ? client(slow, "sell", 2, false) : Promise.resolve();
  await sleep(slow ? 50 : 0); // the slow wallet's read is under way
  const t0 = performance.now();
  await Promise.all(signers.map((s, i) => client(s, i % 2 === 0 ? "sell" : "buy", ORDERS, true)));
  const elapsed = (performance.now() - t0) / 1000;
  await slowRun;
  console.log(
    JSON.stringify({
      scenario: name,
      rpcMs: RPC_MS,
      wallets: WALLETS,
      ordersPerWallet: ORDERS,
      ...(slow && { slowWalletMs: SLOW_MS, slowWalletTotalS: Number(((performance.now() - started) / 1000).toFixed(2)) }),
      orders: latencies.length,
      refused,
      p50Ms: Number(pct(latencies, 50).toFixed(1)),
      p99Ms: Number(pct(latencies, 99).toFixed(1)),
      maxMs: Number(Math.max(...latencies).toFixed(1)),
      ordersPerSec: Number((latencies.length / elapsed).toFixed(1)),
      matches,
      matchesPerSec: Number((matches / elapsed).toFixed(1)),
      elapsedS: Number(elapsed.toFixed(2)),
    }),
  );
}

await scenario("normal", false);
await scenario("slow-wallet", true);
await t.pglite.close();
