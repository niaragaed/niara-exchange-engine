import { randomBytes, randomUUID } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadOrder, type PasskeySignedOrder } from "../../src/db/repository.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import { webauthnIntentChallenge } from "../../src/intents/solana.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { webauthnSignatureJson } from "../../src/intents/webauthn.ts";
import { TOKEN_2022_PROGRAM_ID, associatedTokenAddress, pdas } from "../../src/solana/accounts.ts";
import { niaraAllowanceReader } from "../../src/solana/allowance.ts";
import { splDelegationReader } from "../../src/solana/coverage.ts";
import { WALLET_DISCRIMINATOR, niaraWalletDirectory, type NiaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { Sweeper, ordersToStale, type SweepOptions, type SweepService } from "../../src/worker/sweep.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";
import { testPasskey, type TestPasskey } from "../intents/passkey.ts";
import { mintData, mockRpc, tokenAccount, tokenAccountData, type MockRpc } from "../solana/mock-rpc.ts";
import { setAllowance, setWallet, testWallet, walletAccount, type TestWallet } from "../solana/niara-wallet-data.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";

/**
 * The periodic sweep (E4a2): removed passkeys and coverage drift, through the real order
 * service on PGlite (real migrations) with a mocked Solana RPC. Keys are generated per
 * run; addresses are patterned test values, not deployments. TESTNET ONLY.
 */

const MIN_NOTIONAL = 10_000_000n;
const SOL_LOT = 1_000_000n;
const BIG = 10n ** 15n;

let t: TestDb;
let rpc: MockRpc;
let nowMs = Date.now();
const clock = () => Math.floor(nowMs / 1000);
let fatal: unknown[] = [];
let logs: { event: string; data?: Record<string, unknown> }[] = [];
let service: OrderService;
let app: ReturnType<typeof createApp>;
let directory: NiaraWalletDirectory;
let phone: TestPasskey;
let laptop: TestPasskey;
let wallet: TestWallet;
let alice: SolanaSigner;
let bob: SolanaSigner;
const program = new PublicKey(SOL_PROGRAM);
const vault = pdas(program).vaultAuthority();
const asset = new PublicKey(SOL_ASSET);
const usdt = new PublicKey(SOL_USDT);
const nonce = () => randomBytes(16).toString("hex");
const log = (event: string, data?: Record<string, unknown>) => logs.push({ event, ...(data && { data }) });

function deps(): OrderServiceDeps {
  return {
    db: t.db,
    clock,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 20,
    niaraWallets: directory,
    niaraAllowances: niaraAllowanceReader(rpc, { exchangeProgramId: program }),
    delegations: { "solana-devnet": splDelegationReader(rpc, program) },
    onFatal: (e) => fatal.push(e),
    log,
  };
}

/** The sweep over this test's service and readers; an `undefined` option leaves that reader out. */
function sweeper(over: { [K in keyof SweepOptions]?: SweepOptions[K] | undefined } = {}): Sweeper {
  const o: Record<string, unknown> = {
    service,
    niaraWallets: directory,
    niaraAllowances: niaraAllowanceReader(rpc, { exchangeProgramId: program }),
    delegations: { "solana-devnet": splDelegationReader(rpc, program) },
    maxRpcCalls: 200,
    clock,
    nowMs: () => nowMs,
    log,
    ...over,
  };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return closeAfterTest(new Sweeper(o as unknown as SweepOptions));
}

function json(i: OrderIntent): Record<string, unknown> {
  return { ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() };
}

async function post(body: unknown): Promise<{ status: number; body: any }> {
  const res = await app.request("/v1/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/** A passkey-signed sell of the Niara wallet (5 lots: needs 5_000_000 of the asset). */
async function placeNiara(pk: TestPasskey, over: Partial<OrderIntent> = {}) {
  const i = solanaIntent(wallet.address.toBase58(), { version: 2, timeInForce: "GTC", side: "sell", nonce: nonce(), expiresAt: clock() + DAY, ...over });
  const r = await post({ intent: json(i), signature: webauthnSignatureJson(pk.assert(webauthnIntentChallenge(i))) });
  expect(r.status).toBe(201);
  return r.body.order as { id: string };
}

/** An ed25519 order (default: a sell of 5 lots at 25). */
async function placeEd(s: SolanaSigner, over: Partial<OrderIntent> = {}) {
  const i = solanaIntent(s.wallet, { side: "sell", nonce: nonce(), expiresAt: clock() + DAY, ...over });
  const r = await post({ intent: json(i), signature: await s.sign(i) });
  expect(r.status).toBe(201);
  return r.body as { order: { id: string }; matches: { id: string }[] };
}

function delegate(owner: string, mint: PublicKey, balance: bigint, delegated: bigint): void {
  rpc.set(
    associatedTokenAddress(mint, new PublicKey(owner), TOKEN_2022_PROGRAM_ID),
    tokenAccount(tokenAccountData({ mint, owner: new PublicKey(owner), amount: balance, delegate: delegated > 0n ? vault : null, delegatedAmount: delegated })),
  );
}

const allow = (delegated: bigint, over: { expiresAt?: number; balance?: bigint } = {}) =>
  setAllowance(rpc, {
    wallet: wallet.address,
    mint: asset,
    delegate: vault,
    balance: over.balance ?? BIG,
    delegated,
    expiresAt: over.expiresAt ?? clock() + 7 * DAY,
  });

const status = async (id: string) => (await loadOrder(t.db, id))!;
const summaries = () => logs.filter((l) => l.event === "sweep").map((l) => l.data);

// E4a3c: whatever a test started is closed, and its in-flight work drained, before
// the next test resets the database (test/helpers/teardown.ts).
afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
  phone = testPasskey();
  laptop = testPasskey();
  wallet = testWallet(phone.publicKey);
  alice = await solanaSigner();
  bob = await solanaSigner();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  nowMs = Date.now();
  fatal = [];
  logs = [];
  rpc = mockRpc();
  directory = niaraWalletDirectory(rpc, { ttlMs: 15_000, nowMs: () => nowMs });
  rpc.set(asset, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
  rpc.set(usdt, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
  setWallet(rpc, wallet, [phone.publicKey, laptop.publicKey]);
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

describe("ordersToStale", () => {
  const o = (id: string, seq: number, need: bigint) => ({ id, seq, need });
  it("takes the newest first, until the rest fits", () => {
    const orders = [o("a", 1, 5n), o("c", 3, 5n), o("b", 2, 5n)];
    expect(ordersToStale(orders, 15n)).toEqual([]);
    expect(ordersToStale(orders, 14n)).toEqual(["c"]);
    expect(ordersToStale(orders, 10n)).toEqual(["c"]);
    expect(ordersToStale(orders, 9n)).toEqual(["c", "b"]);
    expect(ordersToStale(orders, 0n)).toEqual(["c", "b", "a"]);
    expect(ordersToStale(orders, -1n)).toEqual(["c", "b", "a"]);
  });
});

describe("sweep: removed passkeys", () => {
  it("cancels the live orders of a passkey removed on-chain, and only those", async () => {
    allow(BIG);
    const lost = await placeNiara(laptop);
    const kept = await placeNiara(phone);
    setWallet(rpc, wallet, [phone.publicKey]); // the laptop is removed; the admission cache still lists it
    const s = await sweeper().runOnce();
    expect(await status(lost.id)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed" });
    expect((await status(kept.id)).status).toBe("open");
    expect(s).toMatchObject({ orders_cancelled: 1, orders_staled: 0, errors: 0, wallets_checked: 1 });
    expect(logs.find((l) => l.event === "passkey_removed_orders_cancelled")?.data).toMatchObject({ source: "sweep", orders: [lost.id] });
    expect(fatal).toEqual([]);
  });

  it("reads the wallets in batches of at most 100, one getMultipleAccounts each", async () => {
    const wallets = Array.from({ length: 250 }, () => Keypair.generate().publicKey.toBase58());
    const orders: PasskeySignedOrder[] = wallets.map((w, i) => ({ id: `order-${i}`, wallet: w, signer: phone.publicKey }));
    const batches: number[] = [];
    const fake: SweepService = {
      passkeySignedOrders: async () => orders,
      restingOrders: async () => [],
      cancelOrphanedPasskeyOrders: async (_o, devices) => ({ status: 200, body: { cancelled: [...devices.keys()].slice(0, 2) } }),
      coverageMark: () => ({ epoch: 0, minSlot: 0n }),
      staleUncovered: async () => ({ staled: [], why: "" }),
    };
    const dir: NiaraWalletDirectory = {
      passkeys: async () => null,
      invalidate: () => {},
      passkeysOfMany: async (ws) => {
        batches.push(ws.length);
        return new Map(ws.map((w) => [w, null]));
      },
    };
    const s = await sweeper({ service: fake, niaraWallets: dir }).runOnce();
    expect(batches).toEqual([100, 100, 50]);
    expect(s).toMatchObject({ rpc_calls: 3, wallets_checked: 250, orders_cancelled: 2 });
  });

  // E4a3: the niara_wallet upgrade of 2026-12-16 (806-byte wallets; 313 and 534 still live).
  for (const layout of ["window", "day_counter", "legacy"] as const) {
    it(`a ${layout} wallet account: only the removed passkey's orders are cancelled`, async () => {
      allow(BIG);
      setWallet(rpc, wallet, [phone.publicKey, laptop.publicKey], layout);
      const lost = await placeNiara(laptop);
      const kept = await placeNiara(phone);
      setWallet(rpc, wallet, [phone.publicKey], layout);
      const s = await sweeper().runOnce();
      expect(await status(lost.id)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed" });
      expect((await status(kept.id)).status).toBe("open");
      expect(s).toMatchObject({ orders_cancelled: 1, errors: 0 });
    });
  }

  it("a Wallet account in a layout the engine does not know cancels nothing (logged, counted)", async () => {
    allow(BIG);
    const a = await placeNiara(phone);
    const future = new Uint8Array(1_100);
    future.set(WALLET_DISCRIMINATOR, 0);
    rpc.set(wallet.address, walletAccount(future));
    const s = await sweeper({ niaraAllowances: undefined, delegations: undefined }).runOnce();
    expect((await status(a.id)).status).toBe("open");
    expect(s).toMatchObject({ orders_cancelled: 0, errors: 1, wallets_checked: 0 });
    expect(logs.find((l) => l.event === "sweep_read_failed")?.data).toMatchObject({ phase: "passkeys", wallets: 1 });
  });

  it("a failed read cancels nothing", async () => {
    allow(BIG);
    const lost = await placeNiara(laptop);
    setWallet(rpc, wallet, [phone.publicKey]);
    rpc.failNextRead = new Error("RPC: 503 Service Unavailable at https://rpc.example/KEY123");
    const s = await sweeper({ niaraAllowances: undefined, delegations: undefined }).runOnce();
    expect((await status(lost.id)).status).toBe("open");
    expect(s).toMatchObject({ orders_cancelled: 0, errors: 1, wallets_checked: 0 });
    const failed = logs.find((l) => l.event === "sweep_read_failed");
    expect(JSON.stringify(failed)).not.toContain("rpc.example");
    expect(JSON.stringify(failed)).not.toContain("KEY123");
  });
});

describe("sweep: coverage drift", () => {
  it("stales the newest orders until the rest fits, oldest kept (ed25519)", async () => {
    delegate(alice.wallet, asset, BIG, 100_000_000n);
    const o1 = (await placeEd(alice)).order;
    const o2 = (await placeEd(alice)).order;
    const o3 = (await placeEd(alice)).order;
    delegate(alice.wallet, asset, BIG, 11_000_000n); // lowered on-chain: 15M no longer fits
    const s = await sweeper().runOnce();
    expect(await status(o3.id)).toMatchObject({ status: "stale", cancelReason: "stale" });
    expect((await status(o2.id)).status).toBe("open");
    expect((await status(o1.id)).status).toBe("open");
    expect(s).toMatchObject({ orders_staled: 1, orders_cancelled: 0, errors: 0 });
    // A second run finds everything fitting.
    expect(await sweeper().runOnce()).toMatchObject({ orders_staled: 0 });
  });

  it("the balance counts too, and unsettled matches take their share first (they are not touched)", async () => {
    delegate(alice.wallet, asset, BIG, BIG);
    delegate(bob.wallet, usdt, BIG, BIG);
    const sold = await placeEd(alice);
    const taken = await placeEd(bob, { side: "buy" });
    expect(taken.matches).toHaveLength(1); // alice's 5M is now a pending match
    const o2 = (await placeEd(alice)).order;
    const o3 = (await placeEd(alice)).order;
    delegate(alice.wallet, asset, 11_000_000n, BIG); // balance: 5M pending + one 5M order
    const s = await sweeper().runOnce();
    expect((await status(o3.id)).status).toBe("stale");
    expect((await status(o2.id)).status).toBe("open");
    expect((await status(sold.order.id)).status).toBe("filled");
    const m = await t.pglite.query<{ status: string }>("select status::text from public.matches where id = $1", [taken.matches[0]!.id]);
    expect(m.rows[0]!.status).toBe("pending");
    expect(s.orders_staled).toBe(1);
  });

  it("a revoked delegation stales every resting order on that mint; other mints are left alone", async () => {
    delegate(alice.wallet, asset, BIG, BIG);
    delegate(alice.wallet, usdt, BIG, BIG);
    const a = (await placeEd(alice)).order;
    const b = (await placeEd(alice)).order;
    const buy = (await placeEd(alice, { side: "buy", limitPrice: 20_000_000n })).order;
    delegate(alice.wallet, asset, BIG, 0n);
    expect(await sweeper().runOnce()).toMatchObject({ orders_staled: 2 });
    expect((await status(a.id)).status).toBe("stale");
    expect((await status(b.id)).status).toBe("stale");
    expect((await status(buy.id)).status).toBe("open");
  });

  it("a Niara wallet's expired allowance stales its orders", async () => {
    allow(BIG, { expiresAt: clock() + DAY + 600 });
    const a = await placeNiara(phone);
    allow(BIG, { expiresAt: clock() - 1 });
    expect(await sweeper().runOnce()).toMatchObject({ orders_staled: 1 });
    expect((await status(a.id)).status).toBe("stale");
  });

  it("a failed read changes nothing for that wallet", async () => {
    delegate(alice.wallet, asset, BIG, 100_000_000n);
    const a = (await placeEd(alice)).order;
    delegate(alice.wallet, asset, BIG, 0n);
    rpc.failNextRead = new Error("RPC: 503 Service Unavailable");
    const s = await sweeper({ niaraWallets: undefined }).runOnce();
    expect((await status(a.id)).status).toBe("open");
    expect(s).toMatchObject({ orders_staled: 0, errors: 1 });
  });

  it("never exceeds the RPC cap: logs the breach, and the next runs carry on where it stopped", async () => {
    const signers = [alice, bob, await solanaSigner()];
    const ids: string[] = [];
    for (const s of signers) {
      delegate(s.wallet, asset, BIG, BIG);
      ids.push((await placeEd(s)).order.id);
    }
    for (const s of signers) delegate(s.wallet, asset, BIG, 0n); // all revoked
    const sw = sweeper({ niaraWallets: undefined, maxRpcCalls: 3 }); // one read (2 requests) per run
    rpc.calls.length = 0;
    const first = await sw.runOnce();
    expect(first).toMatchObject({ rpc_calls: 2, orders_staled: 1, rpc_cap_reached: true });
    expect(rpc.calls.filter((c) => c === "getAccounts")).toHaveLength(2);
    expect(logs.find((l) => l.event === "sweep_rpc_cap_reached")?.data).toMatchObject({ cap: 3, phase: "coverage", skipped: 2 });
    await sw.runOnce();
    await sw.runOnce();
    for (const id of ids) expect((await status(id)).status).toBe("stale");
  });
});

describe("sweep: the log line", () => {
  it("one structured line per run, with the counts and no URLs or keys", async () => {
    allow(BIG);
    await placeNiara(laptop);
    delegate(alice.wallet, asset, BIG, BIG);
    await placeEd(alice);
    setWallet(rpc, wallet, [phone.publicKey]);
    rpc.calls.length = 0;
    nowMs += 1;
    await sweeper().runOnce();
    const lines = summaries();
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]!).sort()).toEqual(
      ["duration_ms", "errors", "orders_cancelled", "orders_staled", "rpc_calls", "rpc_cap_reached", "wallets_checked"].sort(),
    );
    // 1 passkey batch + one coverage read (alice; 2 requests); the Niara wallet's order was cancelled first.
    expect(lines[0]).toMatchObject({ wallets_checked: 2, rpc_calls: 3, orders_cancelled: 1, orders_staled: 0, errors: 0, rpc_cap_reached: false });
    expect(rpc.calls.filter((c) => c === "getAccounts")).toHaveLength(3);
  });
});
