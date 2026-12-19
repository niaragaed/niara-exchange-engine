import { randomBytes, randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addSettledQuantity, asServiceRole, loadOrder, loadWebAuthnAssertions } from "../../src/db/repository.ts";
import { loadSettlement, setMatchStatus } from "../../src/db/settlements.ts";
import type { SettlementAdapter } from "../../src/adapters/settlement-adapter.ts";
import type { Match } from "../../src/engine/types.ts";
import { SettlementWorker } from "../../src/worker/worker.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import { webauthnCancelChallenge } from "../../src/intents/cancel.ts";
import { webauthnIntentChallenge } from "../../src/intents/solana.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { toBase64url, webauthnOrigins, webauthnSignatureJson } from "../../src/intents/webauthn.ts";
import { TOKEN_2022_PROGRAM_ID, pdas } from "../../src/solana/accounts.ts";
import { niaraAllowanceReader } from "../../src/solana/allowance.ts";
import { niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, cancelOf, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";
import { testPasskey, type AssertOptions, type TestPasskey } from "../intents/passkey.ts";
import { mintData, mockRpc, type MockRpc } from "../solana/mock-rpc.ts";
import { setAllowance, setWallet, testWallet, type TestWallet } from "../solana/niara-wallet-data.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";

/**
 * Orders and cancellations of Niara Wallet users, signed by a passkey, through the order
 * service and its HTTP API on PGlite (real migrations), with the wallet's devices read
 * from a mocked Solana RPC. Keys are generated per run; addresses are patterned test
 * values, not deployed programs or tokens. TESTNET ONLY.
 */

const MIN_NOTIONAL = 10_000_000n;
const SOL_LOT = 1_000_000n;

let t: TestDb;
let rpc: MockRpc;
let nowMs = Date.now();
const clock = () => Math.floor(nowMs / 1000);
let fatal: unknown[] = [];
let service: OrderService;
let app: ReturnType<typeof createApp>;
let phone: TestPasskey;
let laptop: TestPasskey;
let stranger: TestPasskey;
let wallet: TestWallet;
let alice: SolanaSigner;

const nonce = () => randomBytes(16).toString("hex");

function deps(over: Partial<OrderServiceDeps> = {}): OrderServiceDeps {
  return {
    db: t.db,
    clock,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 10,
    niaraWallets: niaraWalletDirectory(rpc, { ttlMs: 15_000, nowMs: () => nowMs }),
    onFatal: (e) => fatal.push(e),
    ...over,
  };
}

function json(i: OrderIntent): Record<string, unknown> {
  return { ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() };
}

async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const init: RequestInit = body === undefined ? { method: "GET" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await app.request(path, init);
  return { status: res.status, body: await res.json() };
}

function intentOf(over: Partial<OrderIntent> = {}): OrderIntent {
  return solanaIntent(wallet.address.toBase58(), { version: 2, timeInForce: "GTC", nonce: nonce(), expiresAt: clock() + DAY, ...over });
}

/** POST /v1/orders with a passkey's assertion over the intent's W8 challenge. */
async function place(pk: TestPasskey, intent: OrderIntent, o: AssertOptions = {}) {
  return call("/v1/orders", { intent: json(intent), signature: webauthnSignatureJson(pk.assert(webauthnIntentChallenge(intent), o)) });
}

async function cancel(pk: TestPasskey, intent: OrderIntent) {
  const c = cancelOf(intent);
  return call("/v1/orders/cancel", { cancel: c, signature: webauthnSignatureJson(pk.assert(webauthnCancelChallenge(c))) });
}

// E4a3c: whatever a test started is closed, and its in-flight work drained, before
// the next test resets the database (test/helpers/teardown.ts).
afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
  phone = testPasskey();
  laptop = testPasskey();
  stranger = testPasskey();
  wallet = testWallet(phone.publicKey);
  alice = await solanaSigner();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  nowMs = Date.now();
  fatal = [];
  rpc = mockRpc();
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

describe("passkey-signed orders (W1, W6 at admission)", () => {
  it("admits an order signed by one of the wallet's passkeys and stores the scheme, the signer and the assertion", async () => {
    const intent = intentOf({ side: "sell" });
    const r = await place(phone, intent);
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ status: "open", wallet: wallet.address.toBase58() });
    const row = (await loadOrder(t.db, r.body.order.id))!;
    expect(row.signatureScheme).toBe("webauthn");
    expect(row.signerPublicKey).toEqual(phone.publicKey);
    const stored = await loadWebAuthnAssertions(t.db, row.id);
    expect(stored.intent!.publicKey).toEqual(phone.publicKey);
    expect(toBase64url(stored.intent!.signature)).toBe(row.intentSignature);
    expect(fatal).toEqual([]);
  });

  it("any current device may sign", async () => {
    expect((await place(laptop, intentOf())).status).toBe(201);
  });

  it("refuses a passkey that is not one of the wallet's devices (401 unknown_passkey)", async () => {
    const r = await place(stranger, intentOf());
    expect(r).toMatchObject({ status: 401, body: { error: "unknown_passkey" } });
  });

  it("refuses a wallet that is not a Niara wallet (422 not_a_niara_wallet)", async () => {
    const r = await call("/v1/orders", {
      intent: json(solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", nonce: nonce(), expiresAt: clock() + DAY })),
      signature: webauthnSignatureJson(phone.assert(new Uint8Array(32))),
    });
    // The challenge is wrong too, but the rules come first: 401 webauthn_rejected.
    expect(r).toMatchObject({ status: 401, body: { error: "webauthn_rejected" } });
    const i = solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", nonce: nonce(), expiresAt: clock() + DAY });
    const r2 = await call("/v1/orders", { intent: json(i), signature: webauthnSignatureJson(phone.assert(webauthnIntentChallenge(i))) });
    expect(r2).toMatchObject({ status: 422, body: { error: "not_a_niara_wallet" } });
  });

  it("refuses an assertion that breaks a rule, with the rule in the detail (401 webauthn_rejected)", async () => {
    const r = await place(phone, intentOf(), { flags: 0x01 });
    expect(r).toMatchObject({ status: 401, body: { error: "webauthn_rejected", detail: "passkey assertion refused: user_not_verified" } });
    const site = await place(phone, intentOf(), { origin: "https://niaraglobal.com" });
    expect(site.body.detail).toMatch(/origin_not_allowed/);
  });

  it("refuses the localhost origin in production, accepts it with the development origins", async () => {
    const local = { origin: "http://localhost:3000", rpId: "localhost" };
    expect((await place(phone, intentOf(), local)).body.detail).toMatch(/origin_not_allowed/);
    service = await restart({ webauthnOrigins: webauthnOrigins({ allowLocalhost: true }) });
    expect((await place(phone, intentOf(), local)).status).toBe(201);
  });

  it("refuses a malformed signature object (400 invalid_signature_format)", async () => {
    const intent = intentOf();
    const wire = webauthnSignatureJson(phone.assert(webauthnIntentChallenge(intent)));
    const r = await call("/v1/orders", { intent: json(intent), signature: { ...wire, signature: "AAAA" } });
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_signature_format" } });
  });

  it("a passkey removed on-chain is refused once the cache expires (short TTL)", async () => {
    expect((await place(laptop, intentOf())).status).toBe(201);
    setWallet(rpc, wallet, [phone.publicKey]); // laptop removed
    expect((await place(laptop, intentOf())).status).toBe(201); // cached within the TTL
    nowMs += 15_000;
    expect(await place(laptop, intentOf())).toMatchObject({ status: 401, body: { error: "unknown_passkey" } });
  });

  it("answers 503 when the wallet cannot be read, and refuses passkeys when no directory is configured", async () => {
    rpc.failNextRead = new Error("RPC: 503 Service Unavailable");
    expect(await place(phone, intentOf())).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    service = await restart({}, { withoutDirectory: true });
    expect(await place(phone, intentOf())).toMatchObject({ status: 422, body: { error: "webauthn_not_enabled" } });
  });

  it("ed25519 orders are unchanged next to passkey orders, and the two wallets trade", async () => {
    const sell = intentOf({ side: "sell" });
    expect((await place(phone, sell)).status).toBe(201);
    const buy = solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", side: "buy", nonce: nonce(), expiresAt: clock() + DAY });
    const r = await call("/v1/orders", { intent: json(buy), signature: await alice.sign(buy) });
    expect(r.status).toBe(201);
    expect(r.body.matches).toHaveLength(1);
    expect((await loadOrder(t.db, r.body.order.id))!).toMatchObject({ signatureScheme: "ed25519", signerPublicKey: null });
  });
});

describe("passkey-signed cancellations", () => {
  it("cancels with any current device; stores the cancellation's assertion", async () => {
    const intent = intentOf();
    const placed = await place(phone, intent);
    const r = await cancel(laptop, intent);
    expect(r).toMatchObject({ status: 200, body: { order: { status: "cancelled", cancelReason: "by_wallet" } } });
    const row = (await loadOrder(t.db, placed.body.order.id))!;
    const stored = await loadWebAuthnAssertions(t.db, row.id);
    expect(stored.cancel!.publicKey).toEqual(laptop.publicKey);
    expect(row.cancelSignature).toBe(toBase64url(stored.cancel!.signature));
    expect(fatal).toEqual([]);
  });

  it("refuses a stranger's passkey and the order's own intent assertion as a cancellation", async () => {
    const intent = intentOf();
    await place(phone, intent);
    expect(await cancel(stranger, intent)).toMatchObject({ status: 401, body: { error: "unknown_passkey" } });
    const replay = await call("/v1/orders/cancel", {
      cancel: cancelOf(intent),
      signature: webauthnSignatureJson(phone.assert(webauthnIntentChallenge(intent))),
    });
    expect(replay).toMatchObject({ status: 401, body: { error: "webauthn_rejected" } });
  });
});

describe("trading allowance (W5, W7): aggregate per (wallet, mint) at admission", () => {
  const program = new PublicKey(SOL_PROGRAM);
  const asset = new PublicKey(SOL_ASSET);
  const usdt = new PublicKey(SOL_USDT);
  /** The wallet's allowance on `mint` to the vault of the (patterned, test) program. */
  const allow = (mint: PublicKey, delegated: bigint, over: { expiresAt?: number; record?: boolean; balance?: bigint } = {}) =>
    setAllowance(rpc, {
      wallet: wallet.address,
      mint,
      delegate: pdas(program).vaultAuthority(),
      balance: over.balance ?? 10n ** 12n,
      delegated,
      expiresAt: over.expiresAt ?? clock() + 7 * DAY,
      ...(over.record !== undefined && { record: over.record }),
    });
  const sell = (over: Partial<OrderIntent> = {}) => intentOf({ side: "sell", ...over }); // needs 5_000_000 of the asset
  const buy = (over: Partial<OrderIntent> = {}) => intentOf({ side: "buy", limitPrice: 20_000_000n, ...over }); // needs 100_000_000 USDT

  beforeEach(async () => {
    rpc.set(asset, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
    rpc.set(usdt, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
    service = await restart({ niaraAllowances: niaraAllowanceReader(rpc, { exchangeProgramId: program }) });
  });

  it("the open orders on one mint must fit the delegated amount together; a cancellation frees room", async () => {
    allow(asset, 12_000_000n);
    const first = sell();
    expect((await place(phone, first)).status).toBe(201);
    expect((await place(laptop, sell())).status).toBe(201);
    const third = sell();
    expect(await place(phone, third)).toMatchObject({
      status: 422,
      body: { error: "allowance_exceeded", detail: "open orders and unsettled matches need 15000000 base units of this mint in all; the allowance has 12000000 left" },
    });
    expect((await cancel(phone, first)).status).toBe(200);
    expect((await place(phone, third)).status).toBe(201);
  });

  it("an exact fit is admitted, and the balance must cover the open orders together too", async () => {
    allow(asset, 10_000_000n, { balance: 10_000_000n });
    expect((await place(phone, sell())).status).toBe(201);
    expect((await place(laptop, sell())).status).toBe(201); // 10M of 10M
    expect(await place(phone, sell({ quantity: SOL_LOT }))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
    allow(asset, 100_000_000n, { balance: 10_000_000n });
    expect(await place(phone, sell({ quantity: SOL_LOT }))).toMatchObject({
      status: 422,
      body: { error: "balance_too_low", detail: "open orders and unsettled matches need 11000000 base units of this mint in all; the balance is 10000000" },
    });
  });

  it("each mint has its own allowance: buys draw on the USDT one, not the asset's", async () => {
    allow(asset, 5_000_000n);
    allow(usdt, 150_000_000n);
    expect((await place(phone, sell())).status).toBe(201);
    expect((await place(phone, buy())).status).toBe(201);
    expect(await place(phone, buy())).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
    expect(await place(phone, sell())).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
  });

  it("unsettled matches count until they settle: a filled order's legs still draw on the allowance", async () => {
    allow(asset, 12_000_000n);
    expect((await place(phone, sell())).status).toBe(201);
    // Alice (ed25519) takes it: the order is filled, its match pending settlement.
    const take = solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", side: "buy", nonce: nonce(), expiresAt: clock() + DAY });
    const taken = await call("/v1/orders", { intent: json(take), signature: await alice.sign(take) });
    expect(taken.body.matches).toHaveLength(1);
    expect((await place(phone, sell())).status).toBe(201); // 5M pending + 5M
    expect(await place(phone, sell())).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } }); // 15M
    // Once the match settled on-chain the token account's delegated amount went down by
    // the same 5M, and the leg is no longer counted.
    const m = taken.body.matches[0];
    await asServiceRole(t.db, async (tx) => {
      await setMatchStatus(tx, m.id, "settled");
      await addSettledQuantity(tx, [m.buyOrderId, m.sellOrderId], BigInt(m.quantity));
    });
    allow(asset, 7_000_000n);
    expect((await place(phone, sell({ quantity: 2_000_000n }))).status).toBe(201); // 5M + 2M
  });

  it("refuses an expired allowance, and one that expires before the order (a shorter expiry is admitted)", async () => {
    allow(asset, 100_000_000n, { expiresAt: clock() });
    expect(await place(phone, sell())).toMatchObject({ status: 422, body: { error: "allowance_expired" } });
    allow(asset, 100_000_000n, { expiresAt: clock() + DAY - 1 });
    expect(await place(phone, sell({ expiresAt: clock() + DAY }))).toMatchObject({ status: 422, body: { error: "allowance_expires_first" } });
    expect((await place(phone, sell({ expiresAt: clock() + DAY - 1 }))).status).toBe(201);
  });

  it("refuses a wallet without a delegation record or with its delegate revoked, and a short balance", async () => {
    allow(asset, 100_000_000n, { record: false });
    expect(await place(phone, sell())).toMatchObject({
      status: 422,
      body: { error: "allowance_not_covered", detail: "no trading allowance (delegation record) for this mint" },
    });
    allow(asset, 0n);
    expect(await place(phone, sell())).toMatchObject({ status: 422, body: { error: "allowance_not_covered" } });
    allow(asset, 100_000_000n, { balance: 4_999_999n });
    expect(await place(phone, sell())).toMatchObject({ status: 422, body: { error: "balance_too_low" } });
  });

  it("orders of a removed passkey are cancelled before the aggregate is checked, freeing their share (W6 then W7)", async () => {
    allow(asset, 5_000_000n);
    const lost = sell();
    expect((await place(laptop, lost)).status).toBe(201);
    expect(await place(phone, sell())).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
    setWallet(rpc, wallet, [phone.publicKey]); // the laptop is removed
    nowMs += 15_000; // past the cache TTL
    expect((await place(phone, sell())).status).toBe(201);
    expect(await loadOrder(t.db, (await orderIdOf(lost))!)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed" });
  });

  it("answers 503 when the allowance cannot be read; ed25519 orders are not subject to it", async () => {
    allow(asset, 100_000_000n);
    expect((await place(phone, sell())).status).toBe(201); // the wallet's passkeys are now cached
    rpc.failNextRead = new Error("RPC: 503 Service Unavailable");
    expect(await place(phone, sell())).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    const other = solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", side: "sell", nonce: nonce(), expiresAt: clock() + DAY });
    expect((await call("/v1/orders", { intent: json(other), signature: await alice.sign(other) })).status).toBe(201);
  });
});

describe("a removed passkey (W6)", () => {
  /** TEST adapter: settles nothing on any chain; records what it was asked to send. */
  function testAdapter(): SettlementAdapter & { settleCalls: string[] } {
    const a = {
      chain: "solana-devnet" as const,
      settleCalls: [] as string[],
      findSettlement: async () => null,
      settle: async (m: Match) => {
        a.settleCalls.push(m.id);
        return { txHash: `TEST-TX-${a.settleCalls.length}`, alreadySettled: false };
      },
      attemptState: async () => {
        throw new Error("TEST adapter: no attempt was sent");
      },
      isListed: async () => true,
    };
    return a;
  }
  const settlementWorker = (adapter: SettlementAdapter) =>
    closeAfterTest(new SettlementWorker({
      db: t.db,
      adapters: { "solana-devnet": adapter },
      niaraWallets: niaraWalletDirectory(rpc, { ttlMs: 15_000, nowMs: () => nowMs }),
      settlementProgram: (chain) => service.chainConfig(chain)?.settlementProgram ?? null,
      failMatch: (f) => service.failMatch(f),
      clock,
      sleep: async () => {},
      maxAttempts: 3,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      deadlineMarginSecs: 60,
    }));

  it("before settlement: the match fails, every live order of that passkey is cancelled, the other device's stay, and the innocent side returns without meeting one of them", async () => {
    const filled = intentOf({ side: "sell" }); // laptop, 5 lots at 25
    const resting = intentOf({ side: "sell" }); // laptop, same price, later: would take the buyer back
    const kept = intentOf({ side: "sell", limitPrice: 30_000_000n }); // phone
    for (const [pk, i] of [[laptop, filled], [laptop, resting], [phone, kept]] as const) expect((await place(pk, i)).status).toBe(201);
    const take = solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", side: "buy", nonce: nonce(), expiresAt: clock() + DAY });
    const taken = await call("/v1/orders", { intent: json(take), signature: await alice.sign(take) });
    expect(taken.body.matches).toHaveLength(1);
    const matchId = taken.body.matches[0].id;

    setWallet(rpc, wallet, [phone.publicKey]); // the laptop is removed on-chain
    const adapter = testAdapter();
    expect(await settlementWorker(adapter).drain()).toEqual(["failed"]);
    expect(adapter.settleCalls).toEqual([]);
    expect(await loadSettlement(t.db, matchId)).toMatchObject({ matchStatus: "failed", status: "failed" });

    const row = async (i: OrderIntent) => (await loadOrder(t.db, (await orderIdOf(i))!))!;
    expect(await row(filled)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed", voidedQuantity: 5_000_000n });
    expect(await row(resting)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed" });
    expect(await row(kept)).toMatchObject({ status: "open", cancelReason: null });
    // Alice's quantity was released and rests again: it did not match the cancelled order.
    expect((await loadOrder(t.db, taken.body.order.id))!).toMatchObject({ status: "open", releasedQuantity: 5_000_000n });
    const live = new Set(service.state().orders.filter((o) => o.status === "open" || o.status === "partially_filled").map((o) => o.id));
    expect(live).toEqual(new Set([taken.body.order.id, (await orderIdOf(kept))!]));
    expect(fatal).toEqual([]);

    // A restart rebuilds the same book from the database.
    service = await restart({});
    const rebuilt = new Set(service.state().orders.filter((o) => o.status === "open" || o.status === "partially_filled").map((o) => o.id));
    expect(rebuilt).toEqual(live);
  });

  it("settles while the signing passkey is still a device, even if another one was removed", async () => {
    const sell = intentOf({ side: "sell" });
    expect((await place(phone, sell)).status).toBe(201);
    const take = solanaIntent(alice.wallet, { version: 2, timeInForce: "GTC", side: "buy", nonce: nonce(), expiresAt: clock() + DAY });
    expect((await call("/v1/orders", { intent: json(take), signature: await alice.sign(take) })).body.matches).toHaveLength(1);
    setWallet(rpc, wallet, [phone.publicKey]);
    const adapter = testAdapter();
    expect(await settlementWorker(adapter).drain()).toEqual(["settled"]);
    expect(adapter.settleCalls).toHaveLength(1);
  });

  it("at admission: the wallet's next passkey order cancels the resting orders of a removed passkey", async () => {
    const lost = intentOf({ side: "sell", limitPrice: 30_000_000n });
    expect((await place(laptop, lost)).status).toBe(201);
    setWallet(rpc, wallet, [phone.publicKey]);
    // Within the cache TTL the laptop still looks current: nothing is cancelled yet.
    expect((await place(phone, intentOf())).status).toBe(201);
    expect((await loadOrder(t.db, (await orderIdOf(lost))!))!.status).toBe("open");
    nowMs += 15_000;
    expect((await place(phone, intentOf())).status).toBe(201);
    expect(await loadOrder(t.db, (await orderIdOf(lost))!)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed", cancelSignature: null });
    expect(await place(laptop, intentOf())).toMatchObject({ status: 401, body: { error: "unknown_passkey" } });
    expect(fatal).toEqual([]);
  });
});

/** The stored order id of an intent (by its wallet and nonce). */
async function orderIdOf(i: OrderIntent): Promise<string | undefined> {
  const r = await t.pglite.query<{ id: string }>(`select id::text from public.orders where chain_id = $1 and wallet = $2 and nonce = $3`, [
    i.chain,
    i.wallet,
    i.nonce,
  ]);
  return r.rows[0]?.id;
}

async function restart(over: Partial<OrderServiceDeps>, o: { withoutDirectory?: boolean } = {}): Promise<OrderService> {
  const d = deps(over);
  if (o.withoutDirectory) delete d.niaraWallets;
  // Same session: the single-instance advisory lock is taken again.
  const s = closeAfterTest(await OrderService.start(d));
  app = createApp(s, { maxBodyBytes: 16 * 1024 });
  return s;
}
