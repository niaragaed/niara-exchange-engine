import { beforeEach, describe, expect, it } from "vitest";
import { MatchingEngine, type PlaceResult } from "../../src/engine/engine.ts";
import { NOW, PROGRAM, market, order, seededUuidV4 } from "./helpers.ts";

/**
 * E4a3h: an order is admitted under its chain's settlement program (OrderInput.settlement)
 * and trades only while the market still names it (Market.settlement). Labeled test
 * values: "TEST-PROGRAM" and "TEST-PROGRAM-2" are not real program ids.
 */

const PROGRAM_2 = "TEST-PROGRAM-2";
let engine: MatchingEngine;

function accepted(r: PlaceResult) {
  if (!r.accepted) throw new Error(`rejected: ${r.reason}`);
  return r;
}

beforeEach(() => {
  engine = new MatchingEngine({ newMatchId: seededUuidV4(7) });
  engine.upsertMarket(market());
});

describe("admission", () => {
  it("refuses an order stamped with another program than the market's", () => {
    const r = engine.place(order({ side: "buy", wallet: "bob", settlement: PROGRAM_2 }), NOW);
    expect(r).toMatchObject({ accepted: false, reason: "settlement_changed" });
  });

  it("refuses every order while the market has no program (frozen)", () => {
    engine.upsertMarket(market({ settlement: "" }));
    expect(engine.place(order({ side: "buy", wallet: "bob" }), NOW)).toMatchObject({ accepted: false, reason: "settlement_changed" });
    expect(engine.place(order({ side: "buy", wallet: "bob", settlement: "" }), NOW)).toMatchObject({ accepted: false, reason: "settlement_changed" });
  });
});

describe("matching", () => {
  it("never pairs an order of the old program: a resting one is cancelled when a new taker reaches it", () => {
    const old = accepted(engine.place(order({ side: "sell", wallet: "alice", limitPrice: 900n }), NOW));
    engine.upsertMarket(market({ settlement: PROGRAM_2 }));
    const newer = accepted(engine.place(order({ side: "sell", wallet: "carol", limitPrice: 950n, settlement: PROGRAM_2 }), NOW));
    const taker = accepted(engine.place(order({ side: "buy", wallet: "bob", limitPrice: 1_000n, settlement: PROGRAM_2 }), NOW));
    expect(taker.matches.map((m) => m.sellOrderId)).toEqual([newer.order.id]);
    expect(taker.events).toContainEqual({ type: "order_cancelled", orderId: old.order.id, reason: "settlement_changed", remaining: old.order.quantity });
    expect(engine.getOrder(old.order.id)!.status).toBe("cancelled");
  });

  it("does not pair anything while the market is frozen, and pairs again once the same program is back", () => {
    accepted(engine.place(order({ side: "sell", wallet: "alice", limitPrice: 900n }), NOW));
    const buy = accepted(engine.place(order({ side: "buy", wallet: "bob", limitPrice: 800n }), NOW));
    engine.upsertMarket(market({ settlement: "" }));
    expect(engine.crossingOrders({ ...market(), side: "buy", limitPrice: 1_000n }, NOW, 10)).toEqual([]);
    expect(engine.cancelSettlementChanged()).toEqual([]);
    engine.upsertMarket(market());
    expect(engine.cancelSettlementChanged()).toEqual([]);
    expect(engine.getOrder(buy.order.id)!.status).toBe("open");
  });

  it("crossingOrders skips orders of another program", () => {
    accepted(engine.place(order({ side: "sell", wallet: "alice", limitPrice: 900n }), NOW));
    expect(engine.crossingOrders({ ...market(), side: "buy", limitPrice: 1_000n }, NOW, 10)).toHaveLength(1);
    engine.upsertMarket(market({ settlement: PROGRAM_2 }));
    expect(engine.crossingOrders({ ...market(), side: "buy", limitPrice: 1_000n }, NOW, 10)).toEqual([]);
  });
});

describe("cancelSettlementChanged", () => {
  it("cancels every open and partially filled order of another program, in seq order, and nothing else", () => {
    const a = accepted(engine.place(order({ side: "sell", wallet: "alice", limitPrice: 900n }), NOW));
    const b = accepted(engine.place(order({ side: "buy", wallet: "bob", limitPrice: 800n }), NOW));
    // carol (sell 3 lots at 700) partly fills dave (buy 10 lots at 850).
    const d = accepted(engine.place(order({ side: "buy", wallet: "dave", limitPrice: 850n }), NOW));
    accepted(engine.place(order({ side: "sell", wallet: "carol", limitPrice: 700n, quantity: 300n }), NOW));
    expect(engine.getOrder(d.order.id)!.status).toBe("partially_filled");
    engine.upsertMarket(market({ settlement: PROGRAM_2 }));
    const kept = accepted(engine.place(order({ side: "sell", wallet: "erin", limitPrice: 2_000n, settlement: PROGRAM_2 }), NOW));
    const events = engine.cancelSettlementChanged();
    expect(events.map((e) => [e.orderId, e.reason])).toEqual([
      [a.order.id, "settlement_changed"],
      [b.order.id, "settlement_changed"],
      [d.order.id, "settlement_changed"],
    ]);
    expect(engine.getOrder(kept.order.id)!.status).toBe("open");
    expect(engine.book(market().chain, market().asset)).toMatchObject({ bids: [], asks: [{ price: 2_000n, orders: 1 }] });
    expect(engine.cancelSettlementChanged()).toEqual([]);
  });

  it("is a no-op while the market still names the orders' program", () => {
    accepted(engine.place(order({ side: "sell", wallet: "alice", settlement: PROGRAM }), NOW));
    expect(engine.cancelSettlementChanged()).toEqual([]);
  });
});
