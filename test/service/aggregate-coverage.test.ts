import { randomBytes, randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { getAddress, type Address } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectEvm, type EvmClient } from "../../src/evm/client.ts";
import { evmDelegationReader } from "../../src/evm/coverage.ts";
import { loadOrder } from "../../src/db/repository.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { TOKEN_2022_PROGRAM_ID, associatedTokenAddress, pdas } from "../../src/solana/accounts.ts";
import { splDelegationReader } from "../../src/solana/coverage.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService, type OrderServiceDeps } from "../../src/service/order-service.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { MockEvmChain } from "../evm/mock-chain.ts";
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
  solanaIntent,
  solanaSigner,
  type EvmSigner,
  type SolanaSigner,
} from "../intents/fixtures.ts";
import { mintData, mockRpc, tokenAccount, tokenAccountData, type MockRpc } from "../solana/mock-rpc.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";

/**
 * Aggregate coverage at admission (spec §3.5, E4a2) for orders not signed by a passkey:
 * Solana ed25519 orders against the SPL delegation to the vault authority (mocked RPC),
 * EVM EIP-712 orders against the ERC-20 allowance to NiaraSettlement (mocked chain). The
 * wallet's live orders, its unsettled matches and the new order must fit min(delegated,
 * balance) on the mint the order spends. PGlite with the real migrations. Keys are
 * generated per run; addresses are patterned test values, not deployments. TESTNET ONLY.
 * (Passkey orders: test/service/niara-wallet.test.ts.)
 */

const MIN_NOTIONAL = 10_000_000n;
const SOL_LOT = 1_000_000n;
const SHARE = 10n ** 18n;
const BIG = 10n ** 30n;

let t: TestDb;
let rpc: MockRpc;
let evm: MockEvmChain;
let client: EvmClient;
let service: OrderService;
let app: ReturnType<typeof createApp>;
let alice: SolanaSigner;
let bob: SolanaSigner;
let evmA: EvmSigner;
let evmB: EvmSigner;
let fatal: unknown[] = [];
let logs: { event: string; data?: Record<string, unknown> }[] = [];
const clock = () => Math.floor(Date.now() / 1000);
const nonce = () => randomBytes(16).toString("hex");
const program = new PublicKey(SOL_PROGRAM);
const vault = pdas(program).vaultAuthority();
const solAsset = new PublicKey(SOL_ASSET);
const solUsdt = new PublicKey(SOL_USDT);
const settlement = getAddress(EVM_SETTLEMENT);

function deps(): OrderServiceDeps {
  return {
    db: t.db,
    clock,
    newOrderId: randomUUID,
    newMatchId: randomMatchId,
    settlementMarginSecs: 60,
    maxOpenOrdersPerWallet: 20,
    delegations: {
      "solana-devnet": splDelegationReader(rpc, program),
      "base-sepolia": evmDelegationReader(client, settlement),
    },
    onFatal: (e) => fatal.push(e),
    log: (event, data) => logs.push({ event, ...(data && { data }) }),
  };
}

function json(i: OrderIntent): Record<string, unknown> {
  return { ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() };
}

async function submit(signer: SolanaSigner | EvmSigner, intent: OrderIntent): Promise<{ status: number; body: any }> {
  const res = await app.request("/v1/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ intent: json(intent), signature: await signer.sign(intent) }),
  });
  return { status: res.status, body: await res.json() };
}

/** The wallet's associated token account for `mint` (Token-2022), delegating `delegated` to `delegate`. */
function delegate(owner: string, mint: PublicKey, balance: bigint, delegated: bigint, to: PublicKey | null = vault): void {
  rpc.set(
    associatedTokenAddress(mint, new PublicKey(owner), TOKEN_2022_PROGRAM_ID),
    tokenAccount(tokenAccountData({ mint, owner: new PublicKey(owner), amount: balance, delegate: delegated > 0n ? to : null, delegatedAmount: delegated })),
  );
}

const sell = (s: SolanaSigner, over: Partial<OrderIntent> = {}) =>
  solanaIntent(s.wallet, { side: "sell", nonce: nonce(), expiresAt: clock() + DAY, ...over }); // needs 5_000_000 of the asset
const buy = (s: SolanaSigner, over: Partial<OrderIntent> = {}) =>
  solanaIntent(s.wallet, { side: "buy", nonce: nonce(), expiresAt: clock() + DAY, ...over }); // needs 125_000_000 USDT
const evmSell = (s: EvmSigner, over: Partial<OrderIntent> = {}) => evmIntent(s.wallet, { nonce: nonce(), expiresAt: clock() + DAY, ...over }); // 5 shares
const evmBuy = (s: EvmSigner, over: Partial<OrderIntent> = {}) =>
  evmIntent(s.wallet, { side: "buy", nonce: nonce(), expiresAt: clock() + DAY, ...over }); // 125_000_000 USDT

// E4a3c: whatever a test started is closed, and its in-flight work drained, before
// the next test resets the database (test/helpers/teardown.ts).
afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
  alice = await solanaSigner();
  bob = await solanaSigner();
  evmA = evmSigner();
  evmB = evmSigner();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  fatal = [];
  logs = [];
  rpc = mockRpc();
  rpc.set(solAsset, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
  rpc.set(solUsdt, { owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: mintData(6) });
  evm = new MockEvmChain(84532);
  evm.addToken(EVM_ASSET as Address, 18);
  evm.addToken(EVM_USDT as Address, 6);
  client = await connectEvm("base-sepolia", evm.transport());
  await resetData(t.pglite);
  await t.pglite.query(
    `update public.chains set settlement_program = $1, quote_asset = $2, min_order_notional = $3 where id = 'solana-devnet'`,
    [SOL_PROGRAM, SOL_USDT, MIN_NOTIONAL.toString()],
  );
  // EVM addresses stored lowercase: matches keep the listing's spelling, the engine checksums.
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'base-sepolia'`, [
    EVM_SETTLEMENT.toLowerCase(),
    EVM_USDT.toLowerCase(),
  ]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, $2),
            ('base-sepolia', $3, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 18, $4)`,
    [SOL_ASSET, SOL_LOT.toString(), EVM_ASSET.toLowerCase(), SHARE.toString()],
  );
  service = closeAfterTest(await OrderService.start(deps()));
  app = createApp(service, { maxBodyBytes: 16 * 1024 });
});

describe("Solana ed25519 orders: aggregate against the SPL delegation to the vault authority", () => {
  it("refuses the order that over-commits the delegation; an exact fit is admitted", async () => {
    delegate(alice.wallet, solAsset, BIG, 10_000_000n);
    expect((await submit(alice, sell(alice))).status).toBe(201);
    expect((await submit(alice, sell(alice))).status).toBe(201); // 5M + 5M = 10M: exact fit
    expect(await submit(alice, sell(alice))).toMatchObject({
      status: 422,
      body: {
        error: "allowance_exceeded",
        detail: "open orders and unsettled matches need 15000000 base units of this mint in all; the delegation to the vault has 10000000 left",
      },
    });
    expect(await submit(alice, sell(alice, { quantity: SOL_LOT }))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
    expect(fatal).toEqual([]);
  });

  it("the balance is aggregate too: open orders together must fit it (exact fit admitted)", async () => {
    delegate(alice.wallet, solAsset, 10_000_000n, BIG);
    expect((await submit(alice, sell(alice))).status).toBe(201);
    expect((await submit(alice, sell(alice))).status).toBe(201);
    expect(await submit(alice, sell(alice))).toMatchObject({
      status: 422,
      body: { error: "balance_too_low", detail: "open orders and unsettled matches need 15000000 base units of this mint in all; the balance is 10000000" },
    });
  });

  it("buys draw on the payment asset's delegation, sells on the asset's", async () => {
    delegate(alice.wallet, solAsset, BIG, 5_000_000n);
    delegate(alice.wallet, solUsdt, BIG, 250_000_000n);
    expect((await submit(alice, sell(alice, { limitPrice: 30_000_000n }))).status).toBe(201);
    expect((await submit(alice, buy(alice, { limitPrice: 25_000_000n }))).status).toBe(201);
    expect((await submit(alice, buy(alice, { limitPrice: 25_000_000n }))).status).toBe(201); // 250M: exact fit
    expect(await submit(alice, buy(alice, { quantity: SOL_LOT, limitPrice: 25_000_000n }))).toMatchObject({
      status: 422,
      body: { error: "allowance_exceeded" },
    });
    expect(await submit(alice, sell(alice, { limitPrice: 30_000_000n }))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
  });

  it("refuses a delegate that is not the vault authority, a revoked delegate and a missing token account (allowance_not_covered)", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG, new PublicKey(SOL_USDT));
    expect(await submit(alice, sell(alice))).toMatchObject({
      status: 422,
      body: { error: "allowance_not_covered", detail: `the token account does not delegate to the vault authority ${vault.toBase58()}` },
    });
    delegate(alice.wallet, solAsset, BIG, 0n);
    expect(await submit(alice, sell(alice))).toMatchObject({ status: 422, body: { error: "allowance_not_covered" } });
    expect(await submit(bob, sell(bob))).toMatchObject({
      status: 422,
      body: { error: "allowance_not_covered", detail: "the wallet has no token account for this mint" },
    });
    expect((await t.pglite.query("select 1 from public.orders")).rows).toEqual([]);
  });

  it("unsettled matches count until they settle", async () => {
    delegate(alice.wallet, solAsset, BIG, 10_000_000n);
    delegate(bob.wallet, solUsdt, BIG, BIG);
    expect((await submit(alice, sell(alice))).status).toBe(201);
    expect((await submit(bob, buy(bob))).body.matches).toHaveLength(1); // alice's 5M now a pending match
    expect((await submit(alice, sell(alice))).status).toBe(201); // 5M pending + 5M
    expect(await submit(alice, sell(alice))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
  });

  it("answers 503 chain_unavailable when the chain cannot be read, and stores nothing", async () => {
    delegate(alice.wallet, solAsset, BIG, BIG);
    rpc.failNextRead = new Error("RPC: 503 Service Unavailable");
    expect(await submit(alice, sell(alice))).toMatchObject({ status: 503, body: { error: "chain_unavailable" } });
    expect((await t.pglite.query("select 1 from public.orders")).rows).toEqual([]);
    expect(logs.some((l) => l.event === "aggregate_check_failed")).toBe(true);
  });

  it("a restart cancels nothing: the orders already resting are counted by the next admission", async () => {
    delegate(alice.wallet, solAsset, BIG, 100_000_000n);
    const first = (await submit(alice, sell(alice))).body.order;
    const second = (await submit(alice, sell(alice))).body.order;
    delegate(alice.wallet, solAsset, BIG, 12_000_000n); // lowered on-chain
    service = closeAfterTest(await OrderService.start(deps()));
    app = createApp(service, { maxBodyBytes: 16 * 1024 });
    expect((await loadOrder(t.db, first.id))!.status).toBe("open");
    expect((await loadOrder(t.db, second.id))!.status).toBe("open");
    expect(await submit(alice, sell(alice))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
  });
});

describe("EVM EIP-712 orders: aggregate against the ERC-20 allowance to NiaraSettlement", () => {
  it("refuses the order that over-commits the allowance; an exact fit is admitted", async () => {
    evm.fund(EVM_ASSET as Address, evmA.wallet as Address, BIG);
    evm.approve(EVM_ASSET as Address, evmA.wallet as Address, settlement, 10n * SHARE);
    expect((await submit(evmA, evmSell(evmA))).status).toBe(201);
    expect((await submit(evmA, evmSell(evmA))).status).toBe(201); // exact fit
    expect(await submit(evmA, evmSell(evmA))).toMatchObject({
      status: 422,
      body: {
        error: "allowance_exceeded",
        detail: `open orders and unsettled matches need ${15n * SHARE} base units of this mint in all; the allowance to the settlement contract has ${10n * SHARE} left`,
      },
    });
  });

  it("the balance is aggregate too", async () => {
    evm.fund(EVM_ASSET as Address, evmA.wallet as Address, 10n * SHARE);
    evm.approve(EVM_ASSET as Address, evmA.wallet as Address, settlement, BIG);
    expect((await submit(evmA, evmSell(evmA))).status).toBe(201);
    expect((await submit(evmA, evmSell(evmA))).status).toBe(201);
    expect(await submit(evmA, evmSell(evmA))).toMatchObject({ status: 422, body: { error: "balance_too_low" } });
  });

  it("counts unsettled sell legs although the listing stores the asset in another spelling", async () => {
    evm.fund(EVM_ASSET as Address, evmA.wallet as Address, BIG);
    evm.approve(EVM_ASSET as Address, evmA.wallet as Address, settlement, 10n * SHARE);
    evm.fund(EVM_USDT as Address, evmB.wallet as Address, BIG);
    evm.approve(EVM_USDT as Address, evmB.wallet as Address, settlement, BIG);
    expect((await submit(evmA, evmSell(evmA))).status).toBe(201);
    expect((await submit(evmB, evmBuy(evmB))).body.matches).toHaveLength(1);
    expect((await submit(evmA, evmSell(evmA))).status).toBe(201); // 5 pending + 5
    expect(await submit(evmA, evmSell(evmA))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
  });

  it("refuses a wallet with no allowance (allowance_exceeded: an ERC-20 allowance always exists, at 0)", async () => {
    evm.fund(EVM_ASSET as Address, evmA.wallet as Address, BIG);
    expect(await submit(evmA, evmSell(evmA))).toMatchObject({ status: 422, body: { error: "allowance_exceeded" } });
  });
});
