import { randomBytes, randomUUID } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadOrder } from "../../src/db/repository.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import { webauthnIntentChallenge } from "../../src/intents/solana.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { webauthnSignatureJson } from "../../src/intents/webauthn.ts";
import { WALLET_DISCRIMINATOR, niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { createApp, type EdgeOptions } from "../../src/service/http.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { DAY, SOL_ASSET, SOL_PROGRAM, SOL_USDT, solanaIntent, solanaSigner, type SolanaSigner } from "../intents/fixtures.ts";
import { testPasskey, type TestPasskey } from "../intents/passkey.ts";
import { mockRpc, type MockRpc } from "../solana/mock-rpc.ts";
import { setWallet, testWallet, walletAccount, type TestWallet } from "../solana/niara-wallet-data.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";

/**
 * `POST /v1/wallets/:wallet/passkeys/recheck` (W6 on request): a Niara Wallet user's
 * orders signed by a passkey since removed are cancelled at once, read on-chain (mocked
 * RPC), with its own rate limits and CORS for the wallet app's origin on this route only.
 * PGlite with the real migrations. Keys are generated per run; addresses are patterned
 * test values. TESTNET ONLY.
 */

const MIN_NOTIONAL = 10_000_000n;
const SOL_LOT = 1_000_000n;
const WALLET_APP = "https://wallet.niaraglobal.com";
const SITE = "https://niara-site.test";

let t: TestDb;
let rpc: MockRpc;
let nowMs = Date.now();
const clock = () => Math.floor(nowMs / 1000);
let fatal: unknown[] = [];
let service: OrderService;
let app: ReturnType<typeof createApp>;
let phone: TestPasskey;
let laptop: TestPasskey;
let wallet: TestWallet;
let alice: SolanaSigner;
let ip = "203.0.113.7";

const nonce = () => randomBytes(16).toString("hex");

function deps(): OrderServiceDeps {
  return {
    db: t.db,
    clock,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 10,
    niaraWallets: niaraWalletDirectory(rpc, { ttlMs: 15_000, nowMs: () => nowMs }),
    onFatal: (e) => fatal.push(e),
  };
}

function edge(over: Partial<EdgeOptions> = {}): EdgeOptions & { maxBodyBytes: number } {
  return { maxBodyBytes: 16 * 1024, corsOrigins: [SITE], recheck: { key: () => ip, now: () => nowMs }, ...over };
}

function json(i: OrderIntent): Record<string, unknown> {
  return { ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() };
}

async function place(pk: TestPasskey, over: Partial<OrderIntent> = {}): Promise<{ status: number; body: any }> {
  const intent = solanaIntent(wallet.address.toBase58(), { version: 2, timeInForce: "GTC", side: "sell", nonce: nonce(), expiresAt: clock() + DAY, ...over });
  const res = await app.request("/v1/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ intent: json(intent), signature: webauthnSignatureJson(pk.assert(webauthnIntentChallenge(intent))) }),
  });
  return { status: res.status, body: await res.json() };
}

async function recheck(w: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await app.request(`/v1/wallets/${w}/passkeys/recheck`, { method: "POST", headers });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

// E4a3c: whatever a test started is closed, and its in-flight work drained, before
// the next test resets the database (test/helpers/teardown.ts).
afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
  phone = testPasskey();
  laptop = testPasskey();
  wallet = testWallet(phone.publicKey);
  alice = await solanaSigner();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  nowMs = Date.now();
  ip = "203.0.113.7";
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
  app = createApp(service, edge());
});

describe("POST /v1/wallets/:wallet/passkeys/recheck", () => {
  it("without live passkey orders: 200 {cancelled: []} and no RPC call", async () => {
    rpc.calls.length = 0;
    expect(await recheck(wallet.address.toBase58())).toMatchObject({ status: 200, body: { cancelled: [] } });
    expect(await recheck(alice.wallet)).toMatchObject({ status: 200, body: { cancelled: [] } }); // not a Niara wallet
    expect(rpc.calls).toEqual([]);
  });

  it("refuses a wallet that is not a base58 Solana address (400 invalid_wallet)", async () => {
    for (const w of ["not-an-address", "0x5e11000000000000000000000000000000000001", "1".repeat(50)]) {
      expect(await recheck(w), w).toMatchObject({ status: 400, body: { error: "invalid_wallet" } });
    }
  });

  it("cancels only the orders of the removed passkey, at once (bypassing the admission cache), then drops the cache", async () => {
    const lost1 = (await place(laptop)).body.order;
    const lost2 = (await place(laptop, { limitPrice: 30_000_000n })).body.order;
    const kept = (await place(phone)).body.order;
    setWallet(rpc, wallet, [phone.publicKey]); // the laptop is removed on-chain; the cache still lists it
    rpc.calls.length = 0;
    const r = await recheck(wallet.address.toBase58());
    expect(r.status).toBe(200);
    expect(new Set(r.body.cancelled)).toEqual(new Set([lost1.id, lost2.id]));
    expect(rpc.calls).toEqual(["getAccounts"]);
    for (const id of [lost1.id, lost2.id]) {
      expect(await loadOrder(t.db, id)).toMatchObject({ status: "cancelled", cancelReason: "passkey_removed", cancelSignature: null });
    }
    expect((await loadOrder(t.db, kept.id))!.status).toBe("open");
    // The admission cache was dropped for the wallet: the laptop is refused at once.
    expect(await place(laptop)).toMatchObject({ status: 401, body: { error: "unknown_passkey" } });
    // Again: nothing left to cancel.
    expect((await recheck(wallet.address.toBase58())).body).toEqual({ cancelled: [] });
    expect(fatal).toEqual([]);
  });

  it("cancels every passkey order of a wallet that is no longer a Niara wallet", async () => {
    const a = (await place(phone)).body.order;
    rpc.accounts.delete(wallet.address.toBase58()); // the wallet account is gone
    expect((await recheck(wallet.address.toBase58())).body).toEqual({ cancelled: [a.id] });
  });

  it("answers 503 chain_unavailable when the wallet cannot be read, and cancels nothing", async () => {
    const lost = (await place(laptop)).body.order;
    setWallet(rpc, wallet, [phone.publicKey]);
    rpc.failNextRead = new Error("RPC: 503 Service Unavailable");
    expect(await recheck(wallet.address.toBase58())).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    expect((await loadOrder(t.db, lost.id))!.status).toBe("open");
  });

  // E4a3: the niara_wallet upgrade of 2026-12-16 (806-byte wallets; 313 and 534 still live).
  for (const layout of ["window", "day_counter", "legacy"] as const) {
    it(`a ${layout} wallet account: admitted, and a re-check cancels only the removed passkey's orders`, async () => {
      setWallet(rpc, wallet, [phone.publicKey, laptop.publicKey], layout);
      const kept = await place(phone);
      expect(kept.status).toBe(201);
      const lost = (await place(laptop)).body.order;
      setWallet(rpc, wallet, [phone.publicKey], layout);
      expect((await recheck(wallet.address.toBase58())).body).toEqual({ cancelled: [lost.id] });
      expect((await loadOrder(t.db, kept.body.order.id))!.status).toBe("open");
    });
  }

  it("a wallet migrating 534 -> 806 bytes between admission and re-check keeps its orders", async () => {
    setWallet(rpc, wallet, [phone.publicKey, laptop.publicKey], "day_counter");
    const a = (await place(phone)).body.order;
    const b = (await place(laptop)).body.order;
    setWallet(rpc, wallet, [phone.publicKey, laptop.publicKey], "window"); // its first owner action grew it
    expect((await recheck(wallet.address.toBase58())).body).toEqual({ cancelled: [] });
    for (const id of [a.id, b.id]) expect((await loadOrder(t.db, id))!.status).toBe("open");
  });

  it("a Wallet account in a layout the engine does not know: 503 chain_unavailable, nothing cancelled", async () => {
    const a = (await place(phone)).body.order;
    const future = new Uint8Array(1_100);
    future.set(WALLET_DISCRIMINATOR, 0);
    rpc.set(wallet.address, walletAccount(future));
    expect(await recheck(wallet.address.toBase58())).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    expect((await loadOrder(t.db, a.id))!.status).toBe("open");
  });

  it("rate limit: 6 per minute per wallet, 429 with Retry-After", async () => {
    const w = wallet.address.toBase58();
    for (let i = 0; i < 6; i++) {
      ip = `198.51.100.${i}`; // other addresses: the per-wallet limit applies alone
      expect((await recheck(w)).status).toBe(200);
    }
    const r = await recheck(w);
    expect(r).toMatchObject({ status: 429, body: { error: "rate_limited" } });
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(r.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect((await recheck(alice.wallet)).status).toBe(200); // another wallet is not affected
    nowMs += 60_000;
    expect((await recheck(w)).status).toBe(200);
  });

  it("rate limit: 30 per minute per client IP, across wallets", async () => {
    for (let i = 0; i < 30; i++) expect((await recheck(Keypair.generate().publicKey.toBase58())).status).toBe(200);
    const r = await recheck(Keypair.generate().publicKey.toBase58());
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).not.toBeNull();
    ip = "203.0.113.8";
    expect((await recheck(Keypair.generate().publicKey.toBase58())).status).toBe(200);
  });
});

describe("CORS: the wallet app's origin on the re-check route only", () => {
  const preflight = (path: string, origin: string) =>
    app.request(path, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } });
  const route = () => `/v1/wallets/${wallet.address.toBase58()}/passkeys/recheck`;

  it("allows https://wallet.niaraglobal.com on the re-check route, preflight and response", async () => {
    expect((await preflight(route(), WALLET_APP)).headers.get("access-control-allow-origin")).toBe(WALLET_APP);
    const r = await recheck(wallet.address.toBase58(), { origin: WALLET_APP });
    expect(r.headers.get("access-control-allow-origin")).toBe(WALLET_APP);
  });

  it("does not allow it anywhere else, and the configured list is unchanged", async () => {
    for (const path of ["/v1/orders", "/v1/orders/cancel", "/health", "/v1/wallets/x/passkeys", `${route()}/more`]) {
      expect((await preflight(path, WALLET_APP)).headers.get("access-control-allow-origin"), path).toBeNull();
    }
    expect((await app.request("/health", { headers: { origin: WALLET_APP } })).headers.get("access-control-allow-origin")).toBeNull();
    expect((await preflight("/v1/orders", SITE)).headers.get("access-control-allow-origin")).toBe(SITE);
    expect((await preflight(route(), SITE)).headers.get("access-control-allow-origin")).toBe(SITE);
    expect((await preflight(route(), "https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("a 429 on the route carries the wallet app's origin, so the app can read Retry-After", async () => {
    app = createApp(service, edge({ recheck: { key: () => ip, now: () => nowMs, perIpPerMinute: 1 } }));
    await recheck(alice.wallet, { origin: WALLET_APP });
    const r = await recheck(alice.wallet, { origin: WALLET_APP });
    expect(r.status).toBe(429);
    expect(r.headers.get("access-control-allow-origin")).toBe(WALLET_APP);
  });
});
