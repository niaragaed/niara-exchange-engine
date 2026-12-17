import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/database.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { ClosedError, DrainTimeoutError } from "../../src/service/in-flight.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";

/**
 * A timed-out test must not affect the next one (E4a3c). What a timeout leaves behind is a
 * test that has ended while its work still runs: the first test below ends, on purpose,
 * while its placement is stalled before its transaction (E4a3d: a plain test asserting
 * exactly that, no expected failure). The teardown must wait for it; the next test must
 * start on an empty database with a healthy service, and the stalled placement must never
 * land in it. TESTNET ONLY: patterned test addresses.
 *
 * Before E4a3c the next test failed: each engine numbers its orders from seq 1, so the
 * stalled placement and the next test's both wrote seq 1, and the later one hit
 * `orders_seq_key` and took its service down (the E4a3b baseline's 503).
 */

const SOL_LOT = 1_000_000n;
const STALL_MS = 1_500;

let t: TestDb;
let service: OrderService;
let alice: SolanaSigner;
let fatal: unknown[] = [];
/** While set, every transaction waits for it before it starts (the artificial stall). */
let gate: Promise<void> | undefined;
/** The first test's placement, still running when that test ends. */
let leftBehind: Promise<number> | undefined;

function gated(db: Database): Database {
  return {
    ...db,
    transaction: async (fn) => {
      if (gate) await gate;
      return db.transaction(fn);
    },
  };
}

function json(i: OrderIntent): Record<string, unknown> {
  return { ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() };
}

async function submitSell(s: OrderService): Promise<number> {
  const intent = solanaIntent(alice.wallet, {
    nonce: randomBytes(16).toString("hex"),
    expiresAt: Math.floor(Date.now() / 1000) + DAY,
    side: "sell",
  });
  return (await s.submitOrder({ intent: json(intent), signature: await alice.sign(intent) })).status;
}

async function orderRows(): Promise<number> {
  return Number((await t.pglite.query<{ n: string }>("select count(*)::text as n from public.orders")).rows[0]!.n);
}

beforeAll(async () => {
  t = await startPglite();
  alice = await solanaSigner();
});

afterEach(closeStarted);

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  gate = undefined;
  fatal = [];
  await resetData(t.pglite);
  await t.pglite.query(
    `update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`,
    [SOL_PROGRAM, SOL_USDT],
  );
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash,
       asset_decimals, lot_size) values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, $2)`,
    [SOL_ASSET, SOL_LOT.toString()],
  );
  service = closeAfterTest(await OrderService.start(deps()));
});

function deps(): OrderServiceDeps {
  return {
    db: gated(t.db),
    clock: () => Math.floor(Date.now() / 1000),
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 10,
    onFatal: (e) => fatal.push(e),
  };
}

describe("a timed-out test does not leak into the next one", () => {
  it("a test ends while its placement is still running (what a timeout leaves behind)", async () => {
    gate = new Promise((release) => setTimeout(release, STALL_MS));
    leftBehind = submitSell(service);
    const after300ms = await Promise.race([
      leftBehind.then((status) => `finished ${status}`),
      new Promise<string>((r) => setTimeout(() => r("still running"), 300)),
    ]);
    expect(after300ms).toBe("still running");
    expect(await orderRows()).toBe(0);
  });

  it("the next test starts on an empty database, its service answers, and the stalled placement never lands", async () => {
    // The teardown waited for it: it finished and was stored before this test's reset.
    expect(await leftBehind).toBe(201);
    expect(await orderRows()).toBe(0);
    expect(await submitSell(service)).toBe(201);
    // Longer than the stall: had the previous test's placement still been running, it
    // would have written by now, into this test's data.
    await new Promise((r) => setTimeout(r, STALL_MS + 200));
    expect(await orderRows()).toBe(1);
    expect(service.state().orders).toHaveLength(1);
    expect(fatal).toEqual([]);
  });
});

describe("close: a bounded wait that fails loudly, and no write after it", () => {
  it("a stall longer than the bound: close throws DrainTimeoutError naming the operation, and the operation, once it resumes, writes nothing", async () => {
    const s = await OrderService.start(deps());
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const placing = submitSell(s);
    await new Promise((r) => setTimeout(r, 50)); // signature checked, now waiting at the gate
    const closing = s.close(200);
    await expect(closing).rejects.toBeInstanceOf(DrainTimeoutError);
    await expect(closing).rejects.toThrow(/order service: 1 operation\(s\) still running 200 ms after close: submitOrder/);
    release();
    expect(await placing).toBe(503); // "stopping": it reached its write after close
    expect(await orderRows()).toBe(0);
    expect(fatal).toEqual([]);
    await expect(s.submitOrder({})).rejects.toBeInstanceOf(ClosedError);
  });

  it("nothing running: close returns at once and later calls are refused", async () => {
    const s = await OrderService.start(deps());
    await s.close(1);
    await expect(s.book("solana-devnet", SOL_ASSET)).rejects.toThrow(/order service is closed: book refused/);
  });
});
