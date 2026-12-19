import { randomBytes, randomUUID } from "node:crypto";
import { getAddress } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CHAINS } from "../../src/chains.ts";
import { loadOrder } from "../../src/db/repository.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import {
  DAY,
  EVM_ASSET,
  EVM_SETTLEMENT,
  EVM_USDT,
  SOL_ASSET,
  SOL_PROGRAM,
  SOL_USDT,
  evmIntent,
  evmSigner,
  patternedSolanaAddress,
  solanaIntent,
  solanaSigner,
  type EvmSigner,
  type SolanaSigner,
} from "../intents/fixtures.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";

/**
 * E4a3h through the order service on PGlite (real migrations), with signed intents: an
 * order is stamped with the settlement program/contract it was admitted under, and when
 * public.chains.settlement_program changes, the orders of the old one are cancelled
 * (settlement_changed) at the market refresh or at startup, logged per chain with counts.
 * Patterned test addresses: no deployed program or contract. TESTNET ONLY.
 */

const SOL_LOT = 1_000_000n;
/** A second (redeployed) TEST program and contract. */
const SOL_PROGRAM_2 = patternedSolanaAddress(0x21);
const EVM_SETTLEMENT_2 = "0x00000000000000000000000000000000005E7702";

let t: TestDb;
let service: OrderService;
let app: ReturnType<typeof createApp>;
let logs: { event: string; data: any }[];
let fatal: unknown[];
let alice: SolanaSigner;
let bob: SolanaSigner;
let evmA: EvmSigner;

const clock = () => Math.floor(Date.now() / 1000);
const nonce = () => randomBytes(16).toString("hex");

function deps(): OrderServiceDeps {
  return {
    db: t.db,
    clock,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 10,
    onFatal: (e) => fatal.push(e),
    log: (event, data) => logs.push({ event, data }),
  };
}

async function start(): Promise<void> {
  service = closeAfterTest(await OrderService.start(deps()));
  app = createApp(service, { maxBodyBytes: 4096 });
}

async function submit(signer: SolanaSigner | EvmSigner, intent: OrderIntent) {
  const body = {
    intent: { ...intent, quantity: intent.quantity.toString(), lotSize: intent.lotSize.toString(), limitPrice: intent.limitPrice.toString() },
    signature: await signer.sign(intent),
  };
  const res = await app.request("/v1/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

const sol = (signer: SolanaSigner, over: Partial<OrderIntent> = {}) =>
  solanaIntent(signer.wallet, { nonce: nonce(), expiresAt: clock() + DAY, ...over });
const evm = (over: Partial<OrderIntent> = {}) => evmIntent(evmA.wallet, { nonce: nonce(), expiresAt: clock() + DAY, ...over });

async function setRow(chain: "solana-devnet" | "base-sepolia", program: string | null): Promise<void> {
  await t.pglite.query(`update public.chains set settlement_program = $2 where id = $1`, [chain, program]);
}

const cancelledLogs = () => logs.filter((l) => l.event === "settlement_changed_orders_cancelled").map((l) => l.data);

beforeAll(async () => {
  t = await startPglite();
  alice = await solanaSigner();
  bob = await solanaSigner();
  evmA = evmSigner();
});

afterAll(async () => {
  await t.pglite.close();
});

afterEach(closeStarted);

beforeEach(async () => {
  logs = [];
  fatal = [];
  await resetData(t.pglite);
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`, [SOL_PROGRAM, SOL_USDT]);
  // Stored lowercase on purpose: the service stamps the checksummed spelling.
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'base-sepolia'`, [
    EVM_SETTLEMENT.toLowerCase(),
    EVM_USDT.toLowerCase(),
  ]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, $2),
            ('base-sepolia', $3, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 18, $4)`,
    [SOL_ASSET, SOL_LOT.toString(), EVM_ASSET.toLowerCase(), (10n ** 18n).toString()],
  );
  await start();
});

describe("admission", () => {
  it("stamps each order with its chain's current settlement program (EVM checksummed)", async () => {
    const s = await submit(alice, sol(alice, { side: "sell" }));
    const e = await submit(evmA, evm());
    expect([s.status, e.status]).toEqual([201, 201]);
    expect((await loadOrder(t.db, s.body.order.id))!.settlementProgram).toBe(SOL_PROGRAM);
    expect((await loadOrder(t.db, e.body.order.id))!.settlementProgram).toBe(getAddress(EVM_SETTLEMENT));
    // Never served.
    expect(JSON.stringify(s.body)).not.toContain(SOL_PROGRAM);
  });
});

describe("a changed settlement program", () => {
  it("at the market refresh: cancels that chain's orders of the old program, logs the counts, and admits only the new one", async () => {
    const a = (await submit(alice, sol(alice, { side: "sell" }))).body.order;
    const b = (await submit(bob, sol(bob, { side: "buy", limitPrice: 20_000_000n }))).body.order;
    const e = (await submit(evmA, evm())).body.order;
    await setRow("solana-devnet", SOL_PROGRAM_2);
    expect((await service.refreshMarkets()).status).toBe(200);

    for (const id of [a.id, b.id]) {
      expect(await loadOrder(t.db, id)).toMatchObject({ status: "cancelled", cancelReason: "settlement_changed", cancelSignature: null });
    }
    expect(await loadOrder(t.db, e.id)).toMatchObject({ status: "open" });
    expect(cancelledLogs()).toEqual([
      {
        source: "refresh",
        chain: "solana-devnet",
        chainId: CHAINS["solana-devnet"].caip2,
        settlementProgram: SOL_PROGRAM_2,
        cancelled: 2,
        admittedUnder: { [SOL_PROGRAM]: 2 },
        orders: [a.id, b.id],
      },
    ]);
    expect(service.state().orders.map((o) => o.id)).toEqual([e.id]);

    // An intent signed for the old program is refused; one for the new program trades.
    expect((await submit(alice, sol(alice, { side: "sell" }))).body.error).toBe("wrong_settlement");
    const fresh = await submit(alice, sol(alice, { side: "sell", settlement: SOL_PROGRAM_2 }));
    expect(fresh.status).toBe(201);
    expect((await loadOrder(t.db, fresh.body.order.id))!.settlementProgram).toBe(SOL_PROGRAM_2);
    // A second refresh with the same row cancels nothing more.
    await service.refreshMarkets();
    expect(cancelledLogs()).toHaveLength(1);
    expect(fatal).toEqual([]);
  });

  it("at startup: a row changed while the service was down cancels the old program's orders before anything runs", async () => {
    const e1 = (await submit(evmA, evm())).body.order;
    const e2 = (await submit(evmA, evm())).body.order;
    const s = (await submit(alice, sol(alice, { side: "sell" }))).body.order;
    await closeStarted();
    await setRow("base-sepolia", EVM_SETTLEMENT_2.toLowerCase());
    logs = [];
    await start();
    for (const id of [e1.id, e2.id]) expect(await loadOrder(t.db, id)).toMatchObject({ status: "cancelled", cancelReason: "settlement_changed" });
    expect(await loadOrder(t.db, s.id)).toMatchObject({ status: "open" });
    expect(cancelledLogs()).toEqual([
      expect.objectContaining({
        source: "startup",
        chain: "base-sepolia",
        settlementProgram: getAddress(EVM_SETTLEMENT_2),
        cancelled: 2,
        admittedUnder: { [getAddress(EVM_SETTLEMENT)]: 2 },
      }),
    ]);
    // Before service_started.
    const events = logs.map((l) => l.event);
    expect(events.indexOf("settlement_changed_orders_cancelled")).toBeLessThan(events.indexOf("service_started"));
  });

  it("a row changed only in letter case cancels nothing", async () => {
    const e = (await submit(evmA, evm())).body.order;
    await setRow("base-sepolia", getAddress(EVM_SETTLEMENT));
    await service.refreshMarkets();
    expect(await loadOrder(t.db, e.id)).toMatchObject({ status: "open" });
    expect(cancelledLogs()).toEqual([]);
  });

  it("a frozen chain (row null) cancels nothing and admits nothing; the same program back, its orders trade again", async () => {
    const a = (await submit(alice, sol(alice, { side: "sell" }))).body.order;
    await setRow("solana-devnet", null);
    await service.refreshMarkets();
    expect(await loadOrder(t.db, a.id)).toMatchObject({ status: "open" });
    expect(cancelledLogs()).toEqual([]);
    const refused = await submit(bob, sol(bob, { side: "buy", limitPrice: 30_000_000n }));
    expect([refused.status, refused.body.error]).toEqual([422, "chain_not_ready"]);
    await setRow("solana-devnet", SOL_PROGRAM);
    await service.refreshMarkets();
    const r = await submit(bob, sol(bob, { side: "buy", limitPrice: 30_000_000n }));
    expect(r.status).toBe(201);
    expect(r.body.matches.map((m: { sellOrderId: string }) => m.sellOrderId)).toEqual([a.id]);
  });
});
