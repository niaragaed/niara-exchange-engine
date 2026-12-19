import fc from "fast-check";
import { describe, expect } from "vitest";
import { propertyIt } from "../helpers/property-it.ts";
import { MatchingEngine, type CancelResult, type EngineEvent, type MatchFault, type OrderView } from "../../src/engine/engine.ts";
import { isUuidV4 } from "../../src/engine/ids.ts";
import type { Match, OrderInput, Side } from "../../src/engine/types.ts";
import { CHAIN, LOT, NOW, OTHER_CHAIN, PROGRAM, USDT, market, seededUuidV4 } from "./helpers.ts";

/**
 * Random command sequences over a few books and wallets, with small price and size
 * ranges so that orders cross, partially fill, self-trade and expire often.
 */

const MARGIN = 60;
const WALLETS = ["wallet-a", "wallet-b", "wallet-c"] as const;
const MARKETS = [
  { chain: CHAIN, asset: "TEST-EQ-1" },
  { chain: OTHER_CHAIN, asset: "TEST-EQ-1" },
  { chain: CHAIN, asset: "TEST-EQ-2" },
] as const;
// A P2P-class market: every order on it must be refused.
const BOND = { chain: CHAIN, asset: "TEST-BOND" } as const;
// Minimum notionals (spec §9.12 item 1), in USDT base units: MARKETS[2] has a fixed
// minimum; MARKETS[1]'s minimum is changed at random by "setMin" (a resting order can
// then be left below it). Notionals here are lots × price, from 1 to 36.
const FIXED_MIN = 5n;
const VARIABLE_MIN_MARKET = 1;
const MINS = [0n, 3n, 8n] as const;

type Command =
  | { kind: "place"; market: number; wallet: number; side: Side; lots: number; price: number; ttl: number; ioc: boolean; display: number }
  | { kind: "cancel"; pick: number; byOwner: boolean }
  | { kind: "stale"; pick: number }
  | { kind: "tick"; secs: number }
  | { kind: "expire" }
  | { kind: "setMin"; pick: number }
  | { kind: "reverse"; pick: number; fault: MatchFault };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("place" as const),
      market: fc.integer({ min: 0, max: MARKETS.length }), // == MARKETS.length → the bond market
      wallet: fc.integer({ min: 0, max: WALLETS.length - 1 }),
      side: fc.constantFrom<Side>("buy", "sell"),
      lots: fc.integer({ min: 1, max: 6 }),
      price: fc.integer({ min: 1, max: 6 }),
      ttl: fc.integer({ min: 30, max: 900 }),
      // About one order in three is IOC (a market order is an IOC with a price cap).
      ioc: fc.integer({ min: 0, max: 2 }).map((x) => x === 0),
      // Lots shown at a time when 1 <= display < lots (an iceberg); an IOC iceberg is refused.
      display: fc.integer({ min: 0, max: 3 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat(), byOwner: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("stale" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("tick" as const), secs: fc.integer({ min: 1, max: 300 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("expire" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("setMin" as const), pick: fc.nat({ max: MINS.length - 1 }) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("reverse" as const),
      pick: fc.nat(),
      fault: fc.constantFrom<MatchFault>("seller", "buyer", "both", "expired", "none"),
    }),
  },
);

interface Run {
  /** Every engine output, in order: events, and cancel results (accepted or not). */
  events: (EngineEvent | CancelResult)[];
  /** Each match with the time and its market's minimum notional when it was made. */
  matches: { match: Match; at: number; min: bigint }[];
  placed: OrderInput[];
  engine: MatchingEngine;
  crossedAfter: number[];
  /** Ids of the matches that failed and were reversed. */
  reversed: Set<string>;
  /** IOC orders as `place` returned them: status, remainder and the reasons it was cancelled. */
  iocPlaced: { id: string; status: string; remaining: bigint; cancelReasons: string[] }[];
  /** Steps after which an IOC order was found in a book. */
  iocRestingAfter: number[];
  /** Iceberg rule breaks seen after a step (slice size, priority order), with the step. */
  icebergBreaks: string[];
}

function run(commands: readonly Command[], seed: number): Run {
  const engine = new MatchingEngine({ newMatchId: seededUuidV4(seed), settlementMarginSecs: MARGIN });
  MARKETS.forEach((m, i) =>
    engine.upsertMarket(market({ chain: m.chain, asset: m.asset, minOrderNotional: i === 2 ? FIXED_MIN : 0n })),
  );
  engine.upsertMarket(market({ chain: BOND.chain, asset: BOND.asset, assetClass: "fixed_income" }));

  const out: Run = {
    events: [],
    matches: [],
    placed: [],
    engine,
    crossedAfter: [],
    reversed: new Set(),
    iocPlaced: [],
    iocRestingAfter: [],
    icebergBreaks: [],
  };
  const iocIds = new Set<string>();
  const mins: bigint[] = MARKETS.map((_, i) => (i === 2 ? FIXED_MIN : 0n));
  let now = NOW;
  let n = 0;
  commands.forEach((c, step) => {
    switch (c.kind) {
      case "place": {
        const m = MARKETS[c.market] ?? BOND;
        const input: OrderInput = {
          id: `order-${++n}`,
          chain: m.chain,
          asset: m.asset,
          paymentAsset: USDT,
          settlement: PROGRAM,
          wallet: WALLETS[c.wallet]!,
          side: c.side,
          quantity: BigInt(c.lots) * LOT,
          limitPrice: BigInt(c.price),
          lotSize: LOT,
          expiresAt: now + c.ttl,
          ...(c.ioc && { timeInForce: "IOC" as const }),
          ...(c.display >= 1 && c.display < c.lots && { displayQuantity: BigInt(c.display) * LOT }),
        };
        const r = engine.place(input, now);
        out.events.push(...r.events);
        if (r.accepted) {
          out.placed.push(input);
          if (c.ioc) {
            iocIds.add(input.id);
            out.iocPlaced.push({
              id: input.id,
              status: r.order.status,
              remaining: r.order.remaining,
              cancelReasons: r.events.flatMap((e) => (e.type === "order_cancelled" && e.orderId === input.id ? [e.reason] : [])),
            });
          }
          for (const match of r.matches) out.matches.push({ match, at: now, min: mins[c.market] ?? 0n });
        }
        break;
      }
      case "cancel": {
        const target = out.placed[c.pick % Math.max(out.placed.length, 1)];
        if (!target) break;
        out.events.push(engine.cancel(target.id, c.byOwner ? target.wallet : `${target.wallet}-other`));
        break;
      }
      case "stale": {
        const target = out.placed[c.pick % Math.max(out.placed.length, 1)];
        if (target) out.events.push(...engine.markStale(target.id));
        break;
      }
      case "tick":
        now += c.secs;
        break;
      case "expire":
        out.events.push(...engine.expire(now));
        break;
      case "reverse": {
        const open = out.matches.filter(({ match }) => !out.reversed.has(match.id));
        const target = open[c.pick % Math.max(open.length, 1)];
        if (!target) break;
        out.reversed.add(target.match.id);
        const r = engine.reverse(target.match, c.fault, now);
        out.events.push(...r.events);
        const i = MARKETS.findIndex((m) => m.chain === target.match.chain && m.asset === target.match.asset);
        for (const match of r.matches) out.matches.push({ match, at: now, min: mins[i] ?? 0n });
        break;
      }
      case "setMin": {
        const m = MARKETS[VARIABLE_MIN_MARKET]!;
        mins[VARIABLE_MIN_MARKET] = MINS[c.pick]!;
        engine.upsertMarket(market({ chain: m.chain, asset: m.asset, minOrderNotional: MINS[c.pick]! }));
        break;
      }
    }
    for (const m of [...MARKETS, BOND]) {
      const b = engine.book(m.chain, m.asset);
      const bid = b.bids[0];
      const ask = b.asks[0];
      if (bid && ask && bid.price >= ask.price) out.crossedAfter.push(step);
    }
    const state = engine.exportState();
    if (iocIds.size > 0 && state.books.some((b) => [...b.bids, ...b.asks].some((id) => iocIds.has(id)))) {
      out.iocRestingAfter.push(step);
    }
    // Icebergs: a resting slice is a positive part of min(display, remaining); each side
    // of a book is in (price, priority) order; no two orders share a priority.
    const byId = new Map(state.orders.map((o) => [o.id, o]));
    const priorities = new Set<number>();
    for (const b of state.books) {
      for (const [side, ids] of [["buy", b.bids], ["sell", b.asks]] as const) {
        let prev: OrderView | undefined;
        for (const id of ids) {
          const o = byId.get(id)!;
          if (priorities.has(o.prioritySeq)) out.icebergBreaks.push(`step ${step}: priority ${o.prioritySeq} twice`);
          priorities.add(o.prioritySeq);
          if (o.displayQuantity !== undefined) {
            const v = o.visibleQuantity ?? -1n;
            const cap = o.displayQuantity < o.remaining ? o.displayQuantity : o.remaining;
            if (v <= 0n || v > cap) out.icebergBreaks.push(`step ${step}: ${id} shows ${v}, cap ${cap}`);
          }
          if (prev) {
            const better = side === "buy" ? prev.limitPrice > o.limitPrice : prev.limitPrice < o.limitPrice;
            if (!better && !(prev.limitPrice === o.limitPrice && prev.prioritySeq < o.prioritySeq)) {
              out.icebergBreaks.push(`step ${step}: ${prev.id} before ${id} out of priority`);
            }
          }
          prev = o;
        }
      }
    }
  });
  return out;
}

const commandsArb = fc.array(commandArb, { minLength: 1, maxLength: 200, size: "max" });
const PARAMS = { numRuns: 300 };

function orderOf(r: Run, id: string): OrderView {
  const o = r.engine.getOrder(id);
  if (!o) throw new Error(`missing order ${id}`);
  return o;
}


// Measured timeouts of the property tests (E4a3h): test/helpers/property-timeouts.ts.
const propIt = propertyIt("test/engine/engine.property.test.ts");

describe("matching engine invariants (fast-check)", () => {
  propIt("no overfill: each order's fills sum to its filled quantity, and net matched never exceeds its quantity", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        const filled = new Map<string, bigint>();
        for (const { match } of r.matches) {
          filled.set(match.buyOrderId, (filled.get(match.buyOrderId) ?? 0n) + match.quantity);
          filled.set(match.sellOrderId, (filled.get(match.sellOrderId) ?? 0n) + match.quantity);
        }
        for (const input of r.placed) {
          const o = orderOf(r, input.id);
          expect(filled.get(input.id) ?? 0n).toBe(o.filledQuantity);
          // Total matched can exceed the quantity after a release re-enters; net cannot.
          expect(o.filledQuantity - o.releasedQuantity - o.voidedQuantity).toBeLessThanOrEqual(input.quantity);
          expect(o.filledQuantity % LOT).toBe(0n);
        }
      }),
      PARAMS,
    );
  });

  propIt("price within both limits, exact payment, USDT quote", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        const byId = new Map(r.placed.map((o) => [o.id, o]));
        for (const { match } of r.matches) {
          const buy = byId.get(match.buyOrderId)!;
          const sell = byId.get(match.sellOrderId)!;
          expect(buy.side).toBe("buy");
          expect(sell.side).toBe("sell");
          expect(match.price).toBeLessThanOrEqual(buy.limitPrice);
          expect(match.price).toBeGreaterThanOrEqual(sell.limitPrice);
          expect(match.price).toBe(byId.get(match.makerOrderId)!.limitPrice);
          expect(match.quantity > 0n && match.quantity % match.lotSize === 0n).toBe(true);
          expect(match.paymentAmount).toBe((match.quantity / match.lotSize) * match.price);
          expect(match.paymentAsset).toBe(USDT);
          expect([buy.chain, buy.asset, sell.chain, sell.asset]).toEqual([match.chain, match.asset, match.chain, match.asset]);
        }
      }),
      PARAMS,
    );
  });

  propIt("quantity conservation: quantity = filled + remaining for every order, and the book holds exactly the live remainders (icebergs: their visible slices)", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        const resting = new Map<string, bigint>();
        for (const input of r.placed) {
          const o = orderOf(r, input.id);
          // Nothing decreases: what failed matches gave back sits in released/voided.
          expect(o.filledQuantity - o.releasedQuantity - o.voidedQuantity + o.remaining).toBe(input.quantity);
          expect(o.status === "filled").toBe(o.remaining === 0n);
          if (o.status === "open" || o.status === "partially_filled") {
            // An iceberg counts for its visible slice only: its hidden quantity is never in the book.
            const key = `${o.chain}/${o.asset}/${o.side}`;
            resting.set(key, (resting.get(key) ?? 0n) + (o.visibleQuantity ?? o.remaining));
          }
        }
        for (const m of MARKETS) {
          const b = r.engine.book(m.chain, m.asset);
          for (const [side, levels] of [["buy", b.bids], ["sell", b.asks]] as const) {
            const total = levels.reduce((s, l) => s + l.quantity, 0n);
            expect(total).toBe(resting.get(`${m.chain}/${m.asset}/${side}`) ?? 0n);
          }
        }
        const bought = r.matches.reduce((s, { match }) => s + match.quantity, 0n);
        const buyFilled = r.placed.filter((o) => o.side === "buy").reduce((s, o) => s + orderOf(r, o.id).filledQuantity, 0n);
        const sellFilled = r.placed.filter((o) => o.side === "sell").reduce((s, o) => s + orderOf(r, o.id).filledQuantity, 0n);
        expect(buyFilled).toBe(bought);
        expect(sellFilled).toBe(bought);
      }),
      PARAMS,
    );
  });

  propIt("no self-match, and the book never crosses", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        for (const { match } of r.matches) expect(match.buyer).not.toBe(match.seller);
        expect(r.crossedAfter).toEqual([]);
      }),
      PARAMS,
    );
  });

  propIt("only approved equity markets match; every match id is a unique UUID v4; matches leave time to settle", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        expect(r.placed.some((o) => o.asset === BOND.asset)).toBe(false);
        const ids = r.matches.map(({ match }) => match.id);
        expect(ids.every(isUuidV4)).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
        expect(r.matches.map(({ match }) => match.sequence)).toEqual(r.matches.map((_, i) => i + 1));
        for (const { match, at } of r.matches) expect(match.expiresAt - at).toBeGreaterThan(MARGIN);
      }),
      PARAMS,
    );
  });

  propIt("determinism: the same input sequence always gives the same matches and events", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const a = run(commands, seed);
        const b = run(commands, seed);
        expect(b.events).toEqual(a.events);
        expect(b.matches).toEqual(a.matches);
        for (const m of [...MARKETS, BOND]) expect(b.engine.book(m.chain, m.asset)).toEqual(a.engine.book(m.chain, m.asset));
      }),
      PARAMS,
    );
  });

  propIt("determinism holds apart from the ids: other id seeds change only the match ids", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const strip = (r: Run) => r.matches.map(({ match }) => ({ ...match, id: "" }));
        expect(strip(run(commands, seed + 1))).toEqual(strip(run(commands, seed)));
      }),
      { numRuns: 100 },
    );
  });

  propIt("minimum notional: no match below the market's minimum, and no remainder below a fixed minimum rests", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        for (const { match, min } of r.matches) expect(match.paymentAmount).toBeGreaterThanOrEqual(min);
        const fixed = MARKETS[2];
        for (const input of r.placed) {
          const o = orderOf(r, input.id);
          if (o.chain !== fixed.chain || o.asset !== fixed.asset) continue;
          if (o.status === "open" || o.status === "partially_filled") {
            expect((o.remaining / o.lotSize) * o.limitPrice).toBeGreaterThanOrEqual(FIXED_MIN);
          }
        }
        // Every below-minimum cancellation leaves its order out of every book.
        for (const e of r.events) {
          if ("type" in e && e.type === "order_cancelled" && e.reason === "below_min_notional") {
            expect(orderOf(r, e.orderId).status).toBe("cancelled");
          }
        }
      }),
      PARAMS,
    );
  });

  propIt("reversals: every order's released + voided equals its reversed matches, and nothing is ever counted twice", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        const back = new Map<string, bigint>();
        for (const { match } of r.matches) {
          if (!r.reversed.has(match.id)) continue;
          for (const id of [match.buyOrderId, match.sellOrderId]) back.set(id, (back.get(id) ?? 0n) + match.quantity);
        }
        for (const input of r.placed) {
          const o = orderOf(r, input.id);
          expect(o.releasedQuantity + o.voidedQuantity).toBe(back.get(input.id) ?? 0n);
          // Net matched stays within the order's quantity.
          const net = o.filledQuantity - o.releasedQuantity - o.voidedQuantity;
          expect(net >= 0n && net <= input.quantity).toBe(true);
        }
      }),
      PARAMS,
    );
  });

  propIt("IOC: never rests in the book, after any command (placement, release by a failed match, restore of state)", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        expect(r.iocRestingAfter).toEqual([]);
        for (const { id } of r.iocPlaced) expect(["filled", "cancelled", "stale", "expired"]).toContain(orderOf(r, id).status);
      }),
      PARAMS,
    );
  });

  propIt("IOC: never fills beyond its signed limit price", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        const ioc = new Map(r.placed.filter((o) => o.timeInForce === "IOC").map((o) => [o.id, o]));
        for (const { match } of r.matches) {
          const buy = ioc.get(match.buyOrderId);
          const sell = ioc.get(match.sellOrderId);
          if (buy) expect(match.price).toBeLessThanOrEqual(buy.limitPrice);
          if (sell) expect(match.price).toBeGreaterThanOrEqual(sell.limitPrice);
        }
      }),
      PARAMS,
    );
  });

  propIt("IOC: its unfilled remainder is always cancelled at placement, as ioc_unfilled unless self-trade or minimum rules cut it first", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        for (const p of r.iocPlaced) {
          if (p.remaining === 0n) {
            expect(p.status).toBe("filled");
            expect(p.cancelReasons).toEqual([]);
          } else {
            expect(p.status).toBe("cancelled");
            expect(p.cancelReasons).toHaveLength(1);
            expect(["ioc_unfilled", "self_trade_prevention", "below_min_notional"]).toContain(p.cancelReasons[0]);
          }
        }
        // ioc_unfilled is the reason of IOC orders only.
        const ioc = new Set(r.iocPlaced.map((p) => p.id));
        for (const e of r.events) {
          if ("type" in e && e.type === "order_cancelled" && e.reason === "ioc_unfilled") expect(ioc.has(e.orderId)).toBe(true);
        }
      }),
      PARAMS,
    );
  });
  propIt("iceberg: a resting slice is always a positive part of min(display, remaining), books stay in price-priority order, priorities are unique", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        expect(run(commands, seed).icebergBreaks).toEqual([]);
      }),
      PARAMS,
    );
  });

  propIt("iceberg: never a match above its visible slice while it rests, GTC only, and no slice below a fixed minimum while hidden quantity remains", () => {
    fc.assert(
      fc.property(commandsArb, fc.nat(), (commands, seed) => {
        const r = run(commands, seed);
        const icebergs = new Map(r.placed.filter((o) => o.displayQuantity !== undefined).map((o) => [o.id, o]));
        for (const o of icebergs.values()) expect(o.timeInForce).not.toBe("IOC");
        for (const { match } of r.matches) {
          const maker = icebergs.get(match.makerOrderId);
          if (maker) expect(match.quantity).toBeLessThanOrEqual(maker.displayQuantity!);
        }
        // An IOC with a display quantity is refused, never accepted.
        for (const e of r.events) {
          if ("type" in e && e.type === "order_rejected" && e.reason === "iceberg_requires_gtc") {
            expect(r.placed.some((p) => p.id === e.orderId)).toBe(false);
          }
        }
        const fixed = MARKETS[2];
        for (const o of icebergs.values()) {
          const v = orderOf(r, o.id);
          if (v.chain !== fixed.chain || v.asset !== fixed.asset) continue;
          if ((v.status === "open" || v.status === "partially_filled") && v.visibleQuantity! < v.remaining) {
            expect((v.visibleQuantity! / v.lotSize) * v.limitPrice).toBeGreaterThanOrEqual(FIXED_MIN);
          }
        }
      }),
      PARAMS,
    );
  });
});
