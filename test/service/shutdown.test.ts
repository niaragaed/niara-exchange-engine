import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/database.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService } from "../../src/service/order-service.ts";
import { createShutdown, type Drainable } from "../../src/service/shutdown.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";

/**
 * Graceful shutdown (E4a3d), with the real order service on PGlite and a recording stand-in
 * for the HTTP server, the database's close and process.exit. TESTNET ONLY: patterned
 * test addresses.
 */

let t: TestDb;
let alice: SolanaSigner;
let service: OrderService;
/** While set, every transaction waits for it before it starts (an artificial stall). */
let gate: Promise<void> | undefined;
let steps: string[];
let lines: { event: string; data: Record<string, unknown> }[];
let exits: number[];
let rowsWhenDbClosed: number | null;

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

async function signedSell(): Promise<{ intent: Record<string, unknown>; signature: string }> {
  const intent = solanaIntent(alice.wallet, { nonce: randomBytes(16).toString("hex"), expiresAt: Math.floor(Date.now() / 1000) + DAY, side: "sell" });
  return { intent: json(intent), signature: await alice.sign(intent) };
}

async function orderRows(): Promise<number> {
  return Number((await t.pglite.query<{ n: string }>("select count(*)::text as n from public.orders")).rows[0]!.n);
}

function shutdownWith(boundMs: number, extra: Drainable[] = []) {
  return createShutdown({
    server: {
      close: () => void steps.push("server.close"),
      closeIdleConnections: () => void steps.push("server.closeIdleConnections"),
      closeAllConnections: () => void steps.push("server.closeAllConnections"),
    },
    components: () => [service, ...extra],
    stopTimers: () => void steps.push("stopTimers"),
    db: {
      close: async () => {
        steps.push("db.close");
        rowsWhenDbClosed = await orderRows();
      },
    },
    boundMs,
    nowMs: Date.now,
    log: (event, data = {}) => {
      lines.push({ event, data });
      if (event.startsWith("shutdown_drain") || event === "shutdown_drained") steps.push(event);
    },
    exit: (code) => void exits.push(code),
  });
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
  steps = [];
  lines = [];
  exits = [];
  rowsWhenDbClosed = null;
  await resetData(t.pglite);
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`, [SOL_PROGRAM, SOL_USDT]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, 1000000)`,
    [SOL_ASSET],
  );
  service = closeAfterTest(
    await OrderService.start({
      db: gated(t.db),
      clock: () => Math.floor(Date.now() / 1000),
      newOrderId: randomUUID,
      newMatchId: randomMatchId,
      settlementMarginSecs: 60,
      maxOpenOrdersPerWallet: 10,
      onFatal: (e) => {
        throw e;
      },
    }),
  );
});

describe("graceful shutdown (E4a3d)", () => {
  it("an in-flight placement finishes, and is stored, before the database closes; then exit 0 with shutdown_drained", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const placing = service.submitOrder(await signedSell());
    await new Promise((r) => setTimeout(r, 50)); // admitted, now waiting for its transaction
    const { shutdown } = shutdownWith(5_000);
    const done = shutdown("SIGTERM");
    await new Promise((r) => setTimeout(r, 100));
    expect(steps).toEqual(["stopTimers", "server.close", "server.closeIdleConnections"]); // still draining
    release();
    await done;
    expect((await placing).status).toBe(201);
    expect(rowsWhenDbClosed).toBe(1);
    expect(steps).toEqual(["stopTimers", "server.close", "server.closeIdleConnections", "shutdown_drained", "server.closeAllConnections", "db.close"]);
    expect(exits).toEqual([0]);
    expect(lines.find((l) => l.event === "shutdown_drained")!.data["elapsedMs"]).toBeGreaterThanOrEqual(100);
  });

  it("a stall past the bound: shutdown_drain_timeout names it, the database is closed anyway, exit 1; the stalled placement then writes nothing", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const placing = service.submitOrder(await signedSell());
    await new Promise((r) => setTimeout(r, 50));
    const sweep: Drainable = { close: async () => undefined };
    await shutdownWith(200, [sweep]).shutdown("SIGTERM");
    expect(exits).toEqual([1]);
    expect(steps).toEqual(["stopTimers", "server.close", "server.closeIdleConnections", "shutdown_drain_timeout", "server.closeAllConnections", "db.close"]);
    expect(lines.find((l) => l.event === "shutdown_drain_timeout")!.data).toMatchObject({
      level: "error",
      boundSecs: 0.2,
      stillRunning: ["order service: submitOrder"],
    });
    expect(rowsWhenDbClosed).toBe(0);
    release();
    expect((await placing).body).toMatchObject({ error: "stopping" });
    expect(await orderRows()).toBe(0);
  });

  it("no new admission after the signal: the API answers 503 stopping", async () => {
    const app = createApp(service, { maxBodyBytes: 4096 });
    await shutdownWith(1_000).shutdown("SIGTERM");
    const res = await app.request("/v1/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await signedSell()) });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "stopping" });
    expect(await orderRows()).toBe(0);
  });

  it("a second signal during the shutdown is logged and changes nothing: one drain, one exit", async () => {
    let finish!: () => void;
    const slow: Drainable = { close: () => new Promise<void>((r) => (finish = r)) };
    const s = shutdownWith(5_000, [slow]);
    const first = s.shutdown("SIGTERM");
    const second = s.shutdown("SIGINT");
    expect(s.stopping).toBe(true);
    expect(lines.map((l) => l.event)).toEqual(["stopping", "shutdown_signal_ignored"]);
    expect(lines[1]!.data).toMatchObject({ signal: "SIGINT" });
    finish();
    await Promise.all([first, second]);
    expect(exits).toEqual([0]);
    expect(steps.filter((x) => x === "db.close")).toHaveLength(1);
  });
});
