import { randomBytes, randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Queryable } from "../../src/db/database.ts";
import { addSettledQuantity, asServiceRole, loadOrder } from "../../src/db/repository.ts";
import { setMatchStatus, writeSettlement } from "../../src/db/settlements.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { Match } from "../../src/engine/types.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { TOKEN_2022_PROGRAM_ID, associatedTokenAddress, pdas } from "../../src/solana/accounts.ts";
import { splDelegationReader } from "../../src/solana/coverage.ts";
import { DEFAULT_SNAPSHOT_LIMITS, KeyedMutex, SettlementLedger, type SnapshotLimits } from "../../src/service/coverage-snapshot.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService, UnserializedDatabaseError, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { Sweeper } from "../../src/worker/sweep.ts";
import { SettlementWorker } from "../../src/worker/worker.ts";
import type { SettlementAdapter } from "../../src/adapters/settlement-adapter.ts";
import { loadSettlement } from "../../src/db/settlements.ts";
import { niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";
import { mintData, mockRpc, tokenAccount, tokenAccountData, type MockRpc } from "../solana/mock-rpc.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";

/**
 * E4a3: chain reads run outside the global matching lock. The aggregate coverage of an
 * order is read on-chain first (slot-tagged), then checked under a per-(chain, wallet,
 * mint) lock; the global mutex is held only for the book mutation. Concurrency tests on
 * PGlite with the real migrations and a mocked RPC whose answers can be held or delayed.
 * Keys are generated per run; addresses are patterned test values. TESTNET ONLY.
 */

const MIN_NOTIONAL = 10_000_000n;
const SOL_LOT = 1_000_000n;
const BIG = 10n ** 30n;

let t: TestDb;
let rpc: MockRpc;
let ledger: SettlementLedger;
let service: OrderService;
let app: ReturnType<typeof createApp>;
let alice: SolanaSigner;
let bob: SolanaSigner;
let carol: SolanaSigner;
let fatal: unknown[] = [];
let logs: { event: string; data?: Record<string, unknown> }[] = [];
let nowMs = Date.now();
/** The landing slot reader the service is given (default: the mocked node's current slot). */
let landing: (txHash: string) => Promise<bigint | null>;
const clock = () => Math.floor(Date.now() / 1000);
const nonce = () => randomBytes(16).toString("hex");
const program = new PublicKey(SOL_PROGRAM);
const vault = pdas(program).vaultAuthority();
const solAsset = new PublicKey(SOL_ASSET);
const solUsdt = new PublicKey(SOL_USDT);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deps(limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS): OrderServiceDeps {
  return {
    db: t.db,
    clock,
    nowMs: () => nowMs,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 50,
    delegations: { "solana-devnet": splDelegationReader(rpc, program) },
    settlementLedger: ledger,
    landingSlot: { "solana-devnet": (txHash) => landing(txHash) },
    snapshotLimits: limits,
    onFatal: (e) => fatal.push(e),
    log: (event, data) => logs.push({ event, ...(data && { data }) }),
  };
}

function json(i: OrderIntent): Record<string, unknown> {
  return { ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() };
}

async function submit(signer: SolanaSigner, intent: OrderIntent): Promise<{ status: number; body: any }> {
  const res = await app.request("/v1/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ intent: json(intent), signature: await signer.sign(intent) }),
  });
  return { status: res.status, body: await res.json() };
}

const ata = (owner: string, mint: PublicKey) => associatedTokenAddress(mint, new PublicKey(owner), TOKEN_2022_PROGRAM_ID);

/** The wallet's token account for `mint`, delegating `delegated` to the vault. */
function delegate(owner: string, mint: PublicKey, balance: bigint, delegated: bigint): void {
  rpc.set(
    ata(owner, mint),
    tokenAccount(tokenAccountData({ mint, owner: new PublicKey(owner), amount: balance, delegate: vault, delegatedAmount: delegated })),
  );
}

const sell = (s: SolanaSigner, over: Partial<OrderIntent> = {}) =>
  solanaIntent(s.wallet, { side: "sell", nonce: nonce(), expiresAt: clock() + DAY, ...over }); // 5 lots at 25: needs 5_000_000 of the asset
const buy = (s: SolanaSigner, over: Partial<OrderIntent> = {}) =>
  solanaIntent(s.wallet, { side: "buy", nonce: nonce(), expiresAt: clock() + DAY, ...over }); // needs 125_000_000 USDT

/** Holds every read of `owner`'s token account for `mint` until `release()`; counts reads in flight. */
function gate(owner: string, mint: PublicKey) {
  const key = ata(owner, mint).toBase58();
  let release!: () => void;
  const opened = new Promise<void>((r) => (release = r));
  const state = { reads: 0, inFlight: 0, maxInFlight: 0, release: () => release() };
  rpc.beforeRead = async (keys) => {
    if (!keys.some((k) => k.toBase58() === key)) return;
    state.reads += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await opened;
    state.inFlight -= 1;
  };
  return state;
}

/** What the worker's confirm does when a match lands (at the current slot): the ledger first, then the database. */
async function settleLikeTheWorker(m: Match): Promise<void> {
  expect(await service.recordSettled(m, "TEST-SIGNATURE")).toMatchObject({ recorded: true });
  await asServiceRole(t.db, async (tx) => {
    await writeSettlement(tx, { matchId: m.id, chain: m.chain, status: "confirmed", attempts: 1, txHash: "TEST-SIGNATURE", error: null });
    await setMatchStatus(tx, m.id, "settled");
    await addSettledQuantity(tx, [m.buyOrderId, m.sellOrderId], m.quantity);
  });
}

// E4a3c: whatever a test started is closed, and its in-flight work drained, before
// the next test resets the database (test/helpers/teardown.ts).
afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
  alice = await solanaSigner();
  bob = await solanaSigner();
  carol = await solanaSigner();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  fatal = [];
  logs = [];
  nowMs = Date.now();
  rpc = mockRpc();
  landing = async () => BigInt(rpc.slot);
  ledger = new SettlementLedger({ retainMs: 300_000, nowMs: () => nowMs });
  rpc.set(solAsset, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
  rpc.set(solUsdt, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
  await resetData(t.pglite);
  await t.pglite.query(
    `update public.chains set settlement_program = $1, quote_asset = $2, min_order_notional = $3 where id = 'solana-devnet'`,
    [SOL_PROGRAM, SOL_USDT, MIN_NOTIONAL.toString()],
  );
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, $2)`,
    [SOL_ASSET, SOL_LOT.toString()],
  );
  service = closeAfterTest(await OrderService.start(deps()));
  app = createApp(service, { maxBodyBytes: 16 * 1024 });
});

describe("two orders of the same wallet and mint racing", () => {
  it("both read the chain at once; under the key lock exactly one is admitted when only one fits", async () => {
    delegate(alice.wallet, solAsset, BIG, 5_000_000n); // room for one 5M sell
    const g = gate(alice.wallet, solAsset);
    const first = submit(alice, sell(alice));
    const second = submit(alice, sell(alice, { limitPrice: 26_000_000n }));
    while (g.reads < 2) await sleep(5);
    expect(g.maxInFlight).toBe(2); // the two snapshots really were in flight together
    g.release();
    const r = await Promise.all([first, second]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 422]);
    expect(r.find((x) => x.status === 422)!.body.error).toBe("allowance_exceeded");
    expect(service.state().orders.filter((o) => o.wallet === alice.wallet)).toHaveLength(1);
    expect(fatal).toEqual([]);
  });

  it("when both fit together, both are admitted (no false refusal from the race)", async () => {
    delegate(alice.wallet, solAsset, BIG, 10_000_000n);
    const g = gate(alice.wallet, solAsset);
    const both = Promise.all([submit(alice, sell(alice)), submit(alice, sell(alice, { limitPrice: 26_000_000n }))]);
    while (g.reads < 2) await sleep(5);
    g.release();
    expect((await both).map((x) => x.status)).toEqual([201, 201]);
  });

  it("ten racing orders, room for four: exactly four admitted", async () => {
    delegate(alice.wallet, solAsset, BIG, 20_000_000n);
    const g = gate(alice.wallet, solAsset);
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => submit(alice, sell(alice, { limitPrice: 25_000_000n + BigInt(i) * 1_000_000n }))));
    while (g.reads < 10) await sleep(5);
    g.release();
    const statuses = (await all).map((x) => x.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(4);
    expect(statuses.filter((s) => s === 422)).toHaveLength(6);
  });
});

describe("different wallets never block each other", () => {
  it("while one wallet's chain read is held, other wallets are admitted and matched", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG);
    delegate(bob.wallet, solAsset, BIG, BIG);
    delegate(carol.wallet, solUsdt, BIG, BIG);
    const g = gate(alice.wallet, solAsset);
    const held = submit(alice, sell(alice, { limitPrice: 30_000_000n }));
    while (g.reads < 1) await sleep(5);
    // Alice's read is in flight (held); bob and carol trade meanwhile.
    expect((await submit(bob, sell(bob))).status).toBe(201);
    const m = await submit(carol, buy(carol));
    expect(m.status).toBe(201);
    expect(m.body.matches).toHaveLength(1);
    expect(g.inFlight).toBe(1); // still held
    g.release();
    expect((await held).status).toBe(201);
  });

  it("the same wallet on another mint is another key: not blocked either", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG);
    delegate(alice.wallet, solUsdt, BIG, BIG);
    const g = gate(alice.wallet, solAsset);
    const held = submit(alice, sell(alice, { limitPrice: 30_000_000n }));
    while (g.reads < 1) await sleep(5);
    expect((await submit(alice, buy(alice, { limitPrice: 20_000_000n }))).status).toBe(201); // spends USDT
    g.release();
    expect((await held).status).toBe(201);
  });
});

describe("an injected 5 s RPC delay on one wallet", () => {
  it("does not delay matching for the others", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG);
    delegate(bob.wallet, solAsset, BIG, BIG);
    delegate(carol.wallet, solUsdt, BIG, BIG);
    const slow = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (keys.some((k) => k.toBase58() === slow)) await sleep(5_000);
    };
    const started = performance.now();
    const held = submit(alice, sell(alice, { limitPrice: 30_000_000n }));
    await sleep(20); // alice's read is under way
    const t0 = performance.now();
    expect((await submit(bob, sell(bob))).status).toBe(201);
    const m = await submit(carol, buy(carol));
    const others = performance.now() - t0;
    expect(m.body.matches).toHaveLength(1);
    expect(others).toBeLessThan(1_000); // 5 s if they waited for alice
    expect((await held).status).toBe(201);
    expect(performance.now() - started).toBeGreaterThanOrEqual(4_900);
  }, 20_000);
});

/** Alice sold 5M to bob; the match is unsettled. Alice holds 10M of the asset. */
async function unsettledSale(): Promise<Match> {
  delegate(alice.wallet, solAsset, 10_000_000n, BIG);
  delegate(bob.wallet, solUsdt, BIG, BIG);
  expect((await submit(alice, sell(alice))).status).toBe(201);
  const r = await submit(bob, buy(bob));
  expect(r.body.matches).toHaveLength(1);
  const m = r.body.matches[0];
  return {
    ...m,
    quantity: BigInt(m.quantity),
    lotSize: BigInt(m.lotSize),
    price: BigInt(m.price),
    paymentAmount: BigInt(m.paymentAmount),
    seller: alice.wallet,
    buyer: bob.wallet,
  } as Match;
}

describe("no time-of-check/time-of-use gap", () => {
  async function settle(m: Match): Promise<void> {
    await settleLikeTheWorker(m);
  }

  it("a settlement that lands during the read is re-read, never missed", async () => {
    const m = await unsettledSale();
    // Alice sells 8M more. Before the settlement: 5M unsettled + 8M > 10M (refused).
    // After it: balance 5M, nothing unsettled: 8M > 5M (refused). Only a snapshot from
    // before the settlement checked against the exposure after it would admit it (8M <= 10M).
    let reads = 0;
    const key = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (!keys.some((k) => k.toBase58() === key) || reads++ > 0) return;
      // The node answered at the old slot (balance 10M); the settlement then lands.
      delegate(alice.wallet, solAsset, 5_000_000n, BIG);
      rpc.slot += 10;
      await settle(m);
    };
    const r = await submit(alice, sell(alice, { quantity: 8n * SOL_LOT }));
    expect(r).toMatchObject({ status: 422, body: { error: "balance_too_low" } });
    expect(reads).toBe(2);
    expect(logs.find((l) => l.event === "snapshot_reread")?.data).toMatchObject({ wallet: alice.wallet, mint: SOL_ASSET, reads: 1 });
  });

  it("the re-read is at the settlement's landing slot or later (a lagging node is refused, 503)", async () => {
    const m = await unsettledSale();
    let reads = 0;
    const key = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (!keys.some((k) => k.toBase58() === key) || reads++ > 0) return;
      rpc.slot += 10;
      await settle(m);
      rpc.slot -= 10; // every later read comes from a node behind the landing slot
    };
    expect(await submit(alice, sell(alice, { quantity: 8n * SOL_LOT }))).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
  });

  it("a settlement of another wallet or mint does not force a re-read", async () => {
    const m = await unsettledSale();
    let reads = 0;
    const key = ata(carol.wallet, solAsset).toBase58();
    delegate(carol.wallet, solAsset, BIG, BIG);
    rpc.beforeRead = async (keys) => {
      if (!keys.some((k) => k.toBase58() === key)) return;
      reads += 1;
      rpc.slot += 1;
      await settle(m); // alice's and bob's keys, not carol's
    };
    expect((await submit(carol, sell(carol))).status).toBe(201);
    expect(reads).toBe(1);
  });
});

describe("snapshot age", () => {
  it("a snapshot too many slots behind the newest seen is read again", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG);
    let reads = 0;
    const key = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (!keys.some((k) => k.toBase58() === key) || reads++ > 0) return;
      ledger.observe("solana-devnet", BigInt(rpc.slot) + 151n); // the chain moved on meanwhile
      rpc.slot += 151;
    };
    expect((await submit(alice, sell(alice))).status).toBe(201);
    expect(reads).toBe(2);
    expect(logs.find((l) => l.event === "snapshot_reread")?.data?.["why"]).toMatch(/151 slots behind/);
  });

  it("a snapshot that stays too old is refused after the bounded reads (503 chain_unavailable)", async () => {
    service = closeAfterTest(await OrderService.start(deps({ ...DEFAULT_SNAPSHOT_LIMITS, maxAgeMs: 1_000, maxReads: 3 })));
    app = createApp(service, { maxBodyBytes: 16 * 1024 });
    delegate(alice.wallet, solAsset, BIG, BIG);
    let reads = 0;
    const key = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (!keys.some((k) => k.toBase58() === key)) return;
      reads += 1;
      nowMs += 2_000; // every read takes longer than the bound
    };
    const r = await submit(alice, sell(alice));
    expect(r).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    expect(reads).toBe(3);
    expect(service.state().orders).toHaveLength(0);
  });
});

describe("the sweep reads the chain outside the global lock too", () => {
  function sweeper() {
    return closeAfterTest(new Sweeper({
      service,
      delegations: { "solana-devnet": splDelegationReader(rpc, program) },
      maxRpcCalls: 200,
      clock,
      nowMs: () => nowMs,
      log: (event, data) => logs.push({ event, ...(data && { data }) }),
    }));
  }

  it("a 5 s coverage read in the sweep does not delay matching", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG);
    delegate(bob.wallet, solAsset, BIG, BIG);
    delegate(carol.wallet, solUsdt, BIG, BIG);
    expect((await submit(alice, sell(alice, { limitPrice: 30_000_000n }))).status).toBe(201);
    const slow = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (keys.some((k) => k.toBase58() === slow)) await sleep(5_000);
    };
    const run = sweeper().runOnce();
    await sleep(20);
    const t0 = performance.now();
    expect((await submit(bob, sell(bob))).status).toBe(201);
    expect((await submit(carol, buy(carol))).body.matches).toHaveLength(1);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect((await run).errors).toBe(0);
  }, 20_000);

  it("a settlement recorded during the sweep's read: the group is skipped this run (nothing decided on a torn view)", async () => {
    delegate(alice.wallet, solAsset, 10_000_000n, BIG);
    delegate(bob.wallet, solUsdt, BIG, BIG);
    const o = (await submit(alice, sell(alice))).body.order; // 5M resting
    const r = await submit(bob, buy(bob, { quantity: 2n * SOL_LOT })); // 2M of it unsettled
    const m = { ...r.body.matches[0], quantity: 2n * SOL_LOT, paymentAmount: BigInt(r.body.matches[0].paymentAmount), seller: alice.wallet, buyer: bob.wallet } as Match;
    const key = ata(alice.wallet, solAsset).toBase58();
    rpc.beforeRead = async (keys) => {
      if (!keys.some((k) => k.toBase58() === key)) return;
      // The node answered with 10M; the 2M settle meanwhile (balance 8M, nothing unsettled):
      // the view "10M, 0 unsettled" never existed, and nothing must be decided on it.
      delegate(alice.wallet, solAsset, 8_000_000n, BIG);
      rpc.slot += 5;
      await settleLikeTheWorker(m);
    };
    const s = await sweeper().runOnce();
    expect(s.orders_staled).toBe(0);
    expect(logs.find((l) => l.event === "sweep_snapshot_skipped")).toBeDefined();
    expect((await loadOrder(t.db, o.id))!.status).toBe("partially_filled");
  });
});

describe("an unknown landing slot never under-counts the exposure (E4a3b)", () => {
  let failed: string[] = [];
  beforeEach(() => {
    failed = [];
  });

  /** A chain where each match of `onChain` is settled already (its record exists), by that transaction. */
  function settledOnChain(onChain: ReadonlyMap<string, string>): SettlementAdapter {
    return {
      chain: "solana-devnet",
      findSettlement: async (m) => onChain.get(m.id) ?? null,
      settle: async () => {
        throw new Error("TEST: these matches are settled on-chain; nothing may be sent");
      },
      attemptState: async (m) => ({ state: "landed", txHash: onChain.get(m.id)! }),
      isListed: async () => true,
    };
  }

  /** The settlement worker as main.ts wires it: the ledger (with the landing slot) before the database. */
  function worker(adapter: SettlementAdapter, maxAttempts = 3): SettlementWorker {
    return closeAfterTest(new SettlementWorker({
      db: t.db,
      adapters: { "solana-devnet": adapter },
      niaraWallets: niaraWalletDirectory(rpc, { ttlMs: 0, nowMs: Date.now }),
      settlementProgram: (chain) => service.chainConfig(chain)?.settlementProgram ?? null,
      failMatch: async (f) => {
        failed.push(f.match.id);
        return { status: 200 };
      },
      onSettled: (match, txHash) => service.recordSettled(match, txHash),
      rpcHosts: { "solana-devnet": "rpc.example.test" },
      clock,
      sleep: async () => undefined,
      maxAttempts,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      deadlineMarginSecs: 60,
      log: (event, data) => logs.push({ event, ...(data && { data }) }),
    }));
  }

  const events = (name: string) => logs.filter((l) => l.event === name).map((l) => l.data);

  it("a null landing slot: the match stays unsettled and counted; the next poll, with the slot known, settles it", async () => {
    const m = await unsettledSale();
    const w = worker(settledOnChain(new Map([[m.id, "TEST-SIGNATURE"]])));
    landing = async () => null;
    expect(await w.runOnce()).toBe("deferred");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "pending", status: null });
    expect(await service.unsettledOf("solana-devnet", alice.wallet, SOL_ASSET)).toBe(5_000_000n);
    expect(ledger.mark("solana-devnet").minSlot).toBe(0n); // nothing recorded: no stand-in slot
    expect(events("landing_slot_unknown")).toEqual([
      expect.objectContaining({ level: "warn", matchId: m.id, chain: "solana-devnet", txHash: "TEST-SIGNATURE", polls: 1, maxAttempts: 3, rpcHost: "rpc.example.test" }),
    ]);

    landing = async () => 1100n;
    expect(await w.runOnce()).toBe("already_settled");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: "TEST-SIGNATURE" });
    expect(await service.unsettledOf("solana-devnet", alice.wallet, SOL_ASSET)).toBe(0n);
    expect(ledger.mark("solana-devnet").minSlot).toBe(1100n);
    expect(failed).toEqual([]);
    expect(fatal).toEqual([]);
  });

  it("a landing slot read that throws: the same, and the log line names the RPC host, never its URL or key", async () => {
    const m = await unsettledSale();
    const w = worker(settledOnChain(new Map([[m.id, "TEST-SIGNATURE"]])));
    landing = async () => {
      throw new Error("TEST: request to https://rpc.example.test/v2/TESTKEY0123456789abcdef failed, reason: socket hang up");
    };
    expect(await w.runOnce()).toBe("deferred");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "pending", status: null });
    expect(await service.unsettledOf("solana-devnet", alice.wallet, SOL_ASSET)).toBe(5_000_000n);
    const [line] = events("landing_slot_unknown");
    expect(line).toMatchObject({ level: "warn", matchId: m.id, rpcHost: "rpc.example.test", error: expect.stringMatching(/socket hang up/) });
    expect(JSON.stringify(line)).not.toMatch(/TESTKEY|https?:\/\//);

    landing = async () => 1100n;
    expect(await w.runOnce()).toBe("already_settled");
    expect(await service.unsettledOf("solana-devnet", alice.wallet, SOL_ASSET)).toBe(0n);
  });

  it("past WORKER_MAX_ATTEMPTS polls: landing_slot_unresolved at error level; never failed, re-read every poll", async () => {
    const m = await unsettledSale();
    const w = worker(settledOnChain(new Map([[m.id, "TEST-SIGNATURE"]])), 2);
    let reads = 0;
    landing = async () => {
      reads += 1;
      return null;
    };
    for (let poll = 1; poll <= 4; poll++) expect(await w.runOnce()).toBe("deferred");
    expect(reads).toBe(4);
    expect(events("landing_slot_unknown").map((d) => [d!["polls"], d!["level"]])).toEqual([[1, "warn"], [2, "warn"]]);
    expect(events("landing_slot_unresolved").map((d) => [d!["polls"], d!["level"]])).toEqual([[3, "error"], [4, "error"]]);
    expect(failed).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "pending", status: null });
    expect(await service.unsettledOf("solana-devnet", alice.wallet, SOL_ASSET)).toBe(5_000_000n);
  });

  it("a drain reads an unknown slot once, then settles the matches behind it (no spin, no blocked queue)", async () => {
    const first = await unsettledSale();
    const second = await unsettledSale();
    const w = worker(settledOnChain(new Map([[first.id, "TEST-SIG-1"], [second.id, "TEST-SIG-2"]])));
    const asked: string[] = [];
    landing = async (txHash) => {
      asked.push(txHash);
      return txHash === "TEST-SIG-1" ? null : 1100n;
    };
    expect(await w.drain()).toEqual(["deferred", "already_settled"]);
    expect(asked).toEqual(["TEST-SIG-1", "TEST-SIG-2"]);
    expect((await loadSettlement(t.db, first.id))!.matchStatus).toBe("pending");
    expect((await loadSettlement(t.db, second.id))!.matchStatus).toBe("settled");
    expect(await service.unsettledOf("solana-devnet", alice.wallet, SOL_ASSET)).toBe(5_000_000n); // the first leg only
  });

  it("regression: a lagging snapshot between the old head-slot stand-in and the real landing slot does not admit an order that cannot settle", async () => {
    // Alice sold 5M to bob (unsettled) and holds 10M; the node is at slot 1000, the
    // newest slot the service has seen.
    const m = await unsettledSale();
    // The settlement lands at slot 1100, but its landing slot cannot be read. The old code
    // recorded it at the newest slot seen (1000) and the database dropped the 5M leg.
    landing = async () => null;
    await worker(settledOnChain(new Map([[m.id, "TEST-SIGNATURE"]]))).runOnce();
    // A node 50 slots behind the landing slot (within SNAPSHOT_MAX_LAG_SLOTS, and past the
    // old stand-in) still shows the 10M from before the settlement. Alice really holds 5M,
    // so 8M must be refused; the old code admitted it (8M <= 10M, nothing unsettled).
    rpc.slot = 1050;
    const r = await submit(alice, sell(alice, { quantity: 8n * SOL_LOT }));
    expect(r).toMatchObject({ status: 422, body: { error: "balance_too_low" } });
    expect(service.state().orders.filter((o) => o.wallet === alice.wallet && o.status === "open")).toHaveLength(0);
  });
});

describe("the exposure read is atomic against a placement (E4a3b, Database.serialized)", () => {
  it("refuses a Database that does not declare serialized: true, pointing to the invariant", async () => {
    const { serialized: _, ...unmarked } = t.db;
    const start = OrderService.start({ ...deps(), db: unmarked as unknown as Database });
    await expect(start).rejects.toThrow(UnserializedDatabaseError);
    await expect(start).rejects.toThrow(/src\/service\/coverage-snapshot\.ts/);
  });

  /**
   * `t.db` with a gate on the first `insert into public.orders` after `arm()`: the
   * taker's placement then waits, after `engine.place` and before its rows are written,
   * until `release()`. `serialize: false` is the control: a transaction's statements run
   * one by one as autocommit queries, so another query can run between them (a pool, the
   * transaction pooler); it still claims `serialized: true`, to get past the guard.
   */
  function gatedDb(serialize: boolean) {
    let armed = false;
    let reached!: () => void;
    let release!: () => void;
    const gate = {
      transactions: 0,
      reached: Promise.resolve(),
      opened: Promise.resolve(),
      arm() {
        armed = true;
        gate.reached = new Promise<void>((r) => (reached = r));
        gate.opened = new Promise<void>((r) => (release = r));
      },
      release: () => release(),
    };
    const gated = (q: Queryable): Queryable => ({
      query: async (sql, params) => {
        if (armed && sql.includes("insert into public.orders")) {
          armed = false;
          reached();
          await gate.opened;
        }
        if (!serialize && sql.startsWith("set local role")) return { rows: [] }; // no transaction block to scope it
        return q.query(sql, params);
      },
    });
    const db: Database = {
      serialized: true,
      query: t.db.query,
      transaction: (fn) => {
        gate.transactions += 1;
        return serialize ? t.db.transaction((tx) => fn(gated(tx))) : fn(gated({ query: t.db.query }));
      },
      close: async () => undefined,
    };
    return { db, gate };
  }

  type Exposure = { committed(tx: unknown, chain: string, wallet: string, mint: string, now: number): Promise<bigint> };

  /**
   * Alice rests a 5M sell; her approval covers 10M. Bob's buy fills it; while bob's
   * placement is paused between `engine.place` and its writes, alice submits a 6M sell.
   * Alice's true exposure on the asset is 5M throughout (resting, then an unsettled leg),
   * so 5M + 6M > 10M must be refused. Returns both replies and every exposure that
   * `committed()` computed for alice's asset meanwhile.
   */
  async function takerAgainstAdmission(serialize: boolean) {
    const { db, gate } = gatedDb(serialize);
    service = closeAfterTest(await OrderService.start({ ...deps(), db }));
    app = createApp(service, { maxBodyBytes: 16 * 1024 });
    delegate(alice.wallet, solAsset, BIG, 10_000_000n);
    delegate(bob.wallet, solUsdt, BIG, BIG);
    expect((await submit(alice, sell(alice))).status).toBe(201);
    const spy = vi.spyOn(service as unknown as Exposure, "committed");

    gate.arm();
    const taker = submit(bob, buy(bob));
    await gate.reached; // bob's order is matched in the engine; its rows are not written yet
    const before = gate.transactions;
    const admission = submit(alice, sell(alice, { quantity: 6n * SOL_LOT, limitPrice: 26_000_000n }));
    while (gate.transactions === before) await sleep(1); // alice's exposure read has asked for the database
    await sleep(30);
    gate.release();
    const [takerReply, admissionReply] = await Promise.all([taker, admission]);
    const exposures = await Promise.all(
      spy.mock.calls.flatMap((c, i) => (c[2] === alice.wallet && c[3] === SOL_ASSET ? [spy.mock.results[i]!.value as Promise<bigint>] : [])),
    );
    return { takerReply, admissionReply, exposures };
  }

  it("a taker's placement against a same-wallet admission: the exposure never drops below the true value", async () => {
    const { takerReply, admissionReply, exposures } = await takerAgainstAdmission(true);
    expect(takerReply.status).toBe(201);
    expect(takerReply.body.matches).toHaveLength(1);
    expect(exposures.length).toBeGreaterThan(0);
    for (const e of exposures) expect(e).toBeGreaterThanOrEqual(5_000_000n);
    expect(admissionReply).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
    expect(fatal).toEqual([]);
  });

  it("the sweep reads the exposure atomically too: a placement queued before its read cannot be counted twice (no false stale)", async () => {
    // No aggregate check here: the taker's only transaction is its placement.
    const { db, gate } = gatedDb(true);
    const { delegations: _, ...noAggregate } = deps();
    service = closeAfterTest(await OrderService.start({ ...noAggregate, db }));
    app = createApp(service, { maxBodyBytes: 16 * 1024 });
    // Alice's approval covers exactly her two resting 5M sells.
    delegate(alice.wallet, solAsset, 10_000_000n, 10_000_000n);
    delegate(bob.wallet, solUsdt, BIG, BIG);
    expect((await submit(alice, sell(alice))).status).toBe(201);
    const newest = (await submit(alice, sell(alice, { limitPrice: 26_000_000n }))).body.order;
    const mark = service.coverageMark("solana-devnet");
    const read = await splDelegationReader(rpc, program).read(alice.wallet, SOL_ASSET);

    // Another transaction holds the database; bob's placement queues behind it, its
    // engine.place not run yet. Then the sweep checks alice's asset.
    let unblock!: () => void;
    let holding = false;
    const blocker = t.db.transaction(async () => {
      holding = true;
      await new Promise<void>((r) => (unblock = r));
    });
    while (!holding) await sleep(1);
    const before = gate.transactions;
    const taker = submit(bob, buy(bob)); // fills alice's 25 sell (5M moves to an unsettled leg)
    while (gate.transactions === before) await sleep(1);
    const verdict = service.staleUncovered({ chain: "solana-devnet", wallet: alice.wallet, mint: SOL_ASSET }, { read, mark, readAtMs: nowMs });
    await sleep(20);
    unblock();
    await blocker;
    expect((await taker).body.matches).toHaveLength(1);
    // True exposure: the 26 sell (5M) + the unsettled leg (5M) = 10M, covered. Counting
    // the filled order from before the placement and its leg after it made 15M and
    // staled the newest order.
    expect(await verdict).toMatchObject({ staled: [] });
    expect((await loadOrder(t.db, newest.id))!.status).toBe("open");
  });

  it("control: on a database that lets a query run inside a placement, the same interleaving under-counts (what the marker guards against)", async () => {
    const { takerReply, admissionReply, exposures } = await takerAgainstAdmission(false);
    expect(takerReply.status).toBe(201);
    expect(exposures).toContain(0n); // the need was in neither half
    expect(admissionReply.status).toBe(201); // admitted beyond the 10M approval
  });
});

describe("KeyedMutex and SettlementLedger", () => {
  it("serializes one key, runs different keys concurrently, and forgets idle keys", async () => {
    const m = new KeyedMutex();
    const order: string[] = [];
    let releaseA!: () => void;
    const a1 = m.run("a", () => new Promise<void>((r) => (releaseA = r)).then(() => void order.push("a1")));
    const a2 = m.run("a", async () => void order.push("a2"));
    await m.run("b", async () => void order.push("b"));
    expect(order).toEqual(["b"]); // b did not wait for a
    releaseA();
    await Promise.all([a1, a2]);
    expect(order).toEqual(["b", "a1", "a2"]);
    await sleep(0);
    expect(m.size).toBe(0);
  });

  it("a failing task does not block the next one on its key", async () => {
    const m = new KeyedMutex();
    await expect(m.run("k", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await m.run("k", async () => 7)).toBe(7);
  });

  it("records settlements per key with canonical spellings; marks see only later ones", () => {
    let now = 0;
    const l = new SettlementLedger({ retainMs: 1_000, nowMs: () => now });
    const evmWallet = "0x5e11000000000000000000000000000000000001";
    const token = "0xa5e7000000000000000000000000000000000002";
    const before = l.mark("base-sepolia");
    l.record("base-sepolia", 42n, [{ wallet: evmWallet.toLowerCase(), mint: token.toUpperCase().replace("0X", "0x") }]);
    expect(l.changedSince("base-sepolia", evmWallet, token, before)).toBe(true);
    expect(l.changedSince("base-sepolia", evmWallet, token, l.mark("base-sepolia"))).toBe(false);
    expect(l.mark("base-sepolia").minSlot).toBe(42n);
    expect(l.changedSince("solana-devnet", evmWallet, token, before)).toBe(false);
    // Old entries go once past the retention (snapshots older than it are refused anyway).
    now = 5_000;
    l.record("base-sepolia", 40n, []);
    expect(l.changedSince("base-sepolia", evmWallet, token, before)).toBe(false);
    expect(l.mark("base-sepolia").minSlot).toBe(42n); // an older landing slot never lowers it
  });
});
