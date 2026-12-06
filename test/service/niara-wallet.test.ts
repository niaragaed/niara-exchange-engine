import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadOrder, loadWebAuthnAssertions } from "../../src/db/repository.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import { webauthnCancelChallenge } from "../../src/intents/cancel.ts";
import { webauthnIntentChallenge } from "../../src/intents/solana.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { toBase64url, webauthnOrigins, webauthnSignatureJson } from "../../src/intents/webauthn.ts";
import { niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, cancelOf, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";
import { testPasskey, type AssertOptions, type TestPasskey } from "../intents/passkey.ts";
import { mockRpc, type MockRpc } from "../solana/mock-rpc.ts";
import { setWallet, testWallet, type TestWallet } from "../solana/niara-wallet-data.ts";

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
  service = await OrderService.start(deps());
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

async function restart(over: Partial<OrderServiceDeps>, o: { withoutDirectory?: boolean } = {}): Promise<OrderService> {
  const d = deps(over);
  if (o.withoutDirectory) delete d.niaraWallets;
  // Same session: the single-instance advisory lock is taken again.
  const s = await OrderService.start(d);
  app = createApp(s, { maxBodyBytes: 16 * 1024 });
  return s;
}
