import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getAddress, type Address } from "viem";
import { connectEvm, latestBlockNumber, type EvmClient } from "../../src/evm/client.ts";
import type { SettlementEvmChain } from "../../src/evm/settings.ts";
import { applyEvmListingSync, planEvmListingSync } from "../../src/sync/evm-listings.ts";
import { LotSizeChangeError } from "../../src/sync/solana-listings.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { MockEvmChain, T } from "../evm/mock-chain.ts";

/**
 * EVM listing sync: ListingRegistry events on a mocked JSON-RPC node (test/evm/mock-chain.ts),
 * the database on PGlite with the real migrations. Patterned test addresses, not
 * deployments. TESTNET ONLY.
 */

const SHARE = 10n ** 18n;
const OPERATOR = getAddress("0x0000000000000000000000000000000000000001");

let t: TestDb;
let mock: MockEvmChain;
let client: EvmClient;

function settings(over: Partial<SettlementEvmChain> = {}): SettlementEvmChain {
  return {
    chain: "base-sepolia",
    evmChainId: 84532,
    deployed: true,
    reviewed: true,
    contracts: { listingRegistry: getAddress(T.registry), cashbackDistributor: getAddress(T.distributor) },
    settlement: getAddress(T.settlement),
    quoteAsset: getAddress(T.usdt),
    operator: OPERATOR,
    fromBlock: 1n,
    gas: { pricing: "eip1559", multiplierPct: 130, maxGasPerTx: null, feeToken: null },
    explorer: null,
    lotSizes: {
      [getAddress(T.equity)]: { symbol: "tEQTY", lotSize: SHARE },
      [getAddress(T.usdt)]: { symbol: "mockUSDT", lotSize: 1n },
      [getAddress(T.bond)]: { symbol: "tBOND", lotSize: SHARE },
    } as Record<Address, { symbol: string; lotSize: bigint }>,
    ...over,
  };
}

beforeAll(async () => {
  t = await startPglite();
});

afterAll(async () => {
  await t.pglite.close();
});

/** The row the operator sets (E4a3g): the sync reads public.chains.settlement_program, never writes it. */
async function setSettlementRow(address: string | null): Promise<void> {
  await t.pglite.query(`update public.chains set settlement_program = $1 where id = 'base-sepolia'`, [address]);
}

beforeEach(async () => {
  await resetData(t.pglite);
  await setSettlementRow(getAddress(T.settlement));
  mock = new MockEvmChain(84532); // lists mockUSDT, mockBRL, tEQTY and tBOND, all Approved
  client = await connectEvm("base-sepolia", mock.transport());
});

describe("plan (read-only on-chain)", () => {
  it("finds tokens from the registry's events, reads their current listing, and needs a reviewed lot size", async () => {
    const pending = getAddress("0x7e57000000000000000000000000000000000e02");
    mock.addToken(pending, 18);
    mock.setListing(pending, { assetClass: 0, status: 1, issuer: T.issuer });
    mock.setListing(T.bond, { assetClass: 1, status: 4, issuer: T.issuer }); // delisted since
    const plan = await planEvmListingSync(client, settings());
    expect(plan).toMatchObject({ chain: "base-sepolia", settlementProgram: getAddress(T.settlement), quoteAsset: getAddress(T.usdt), fromBlock: 1n });
    expect(plan.upserts.map((u) => [u.symbol, u.assetClass, u.assetDecimals, u.lotSize])).toEqual([
      ["mockUSDT", "currency", 6, 1n],
      ["tEQTY", "equity", 18, SHARE],
    ]);
    const equity = plan.upserts.find((u) => u.symbol === "tEQTY")!;
    expect(equity).toMatchObject({ issuer: getAddress(T.issuer), cashbackEligible: true, docHash: "ab".repeat(32), status: "approved" });
    // symbol() and name() of the token itself.
    expect(equity.metadata).toEqual({ symbol: "tEQTY", name: "Test Demo Equity" });
    expect(plan.warnings).toEqual([]);
    expect(equity.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const usdt = plan.upserts.find((u) => u.symbol === "mockUSDT")!;
    expect(usdt).toMatchObject({ issuer: null, cashbackEligible: false, docHash: null });
    expect(plan.statusOnly).toEqual([
      { asset: getAddress(T.bond), status: "delisted" },
      { asset: pending, status: "pending" },
    ]);
    expect(plan.skipped).toEqual([{ asset: getAddress(T.brl), reason: "no reviewed lot size in the config file" }]);
  });

  it("scans in chunks, halving a range the RPC refuses", async () => {
    mock.maxLogRange = 300n;
    const plan = await planEvmListingSync(client, settings(), { logChunk: 10_000n });
    expect(plan.upserts).toHaveLength(3); // mockUSDT, tEQTY, tBOND
    expect(mock.count("eth_getLogs")).toBeGreaterThan(5);
  });

  it("refuses a config whose quote asset or registry is not NiaraSettlement's", async () => {
    await expect(planEvmListingSync(client, settings({ quoteAsset: getAddress(T.brl) }))).rejects.toThrow(/not NiaraSettlement.feeToken/);
    await expect(
      planEvmListingSync(client, settings({ contracts: { ...settings().contracts, listingRegistry: getAddress(T.distributor) } })),
    ).rejects.toThrow(/not NiaraSettlement.listingRegistry/);
  });
});

describe("token metadata (symbol, name)", () => {
  it("stores null, with a warning, for a token whose symbol() and name() revert or are not storable", async () => {
    const silent = getAddress("0x7e57000000000000000000000000000000000e03");
    mock.addToken(silent, 18); // no symbol() / name()
    mock.setListing(silent, { assetClass: 0, status: 2, issuer: T.issuer });
    const noisy = getAddress("0x7e57000000000000000000000000000000000e04");
    mock.addToken(noisy, 18, { symbol: "  TEST\u0007BELL ", name: "x".repeat(129) });
    mock.setListing(noisy, { assetClass: 0, status: 2, issuer: T.issuer });
    const s = settings();
    const lotSizes = {
      ...s.lotSizes,
      [silent]: { symbol: "tSILENT", lotSize: SHARE },
      [noisy]: { symbol: "tNOISY", lotSize: SHARE },
    } as Record<Address, { symbol: string; lotSize: bigint }>;
    const plan = await planEvmListingSync(client, settings({ lotSizes }));
    expect(plan.upserts.find((u) => u.asset === silent)!.metadata).toEqual({ symbol: null, name: null });
    expect(plan.upserts.find((u) => u.asset === noisy)!.metadata).toEqual({ symbol: null, name: null });
    expect(plan.warnings).toHaveLength(4);
    expect(plan.warnings.filter((w) => w.startsWith(silent)).join("\n")).toMatch(/symbol\(\) not read[\s\S]*name\(\) not read/);
    expect(plan.warnings.filter((w) => w.startsWith(noisy)).join("\n")).toMatch(/symbol not stored[\s\S]*name not stored/);
    await applyEvmListingSync(t.db, plan);
    const r = await t.pglite.query<{ symbol: string | null; name: string | null }>(
      `select symbol, name from public.listings where chain_id = 'base-sepolia' and asset in ($1, $2)`,
      [silent, noisy],
    );
    expect(r.rows).toEqual([
      { symbol: null, name: null },
      { symbol: null, name: null },
    ]);
  });
});

describe("apply (PGlite, real migrations)", () => {
  async function listings() {
    const r = await t.pglite.query<{
      asset: string;
      asset_class: string;
      status: string;
      lot_size: string;
      tx_hash: string | null;
      issuer: string | null;
      symbol: string | null;
      name: string | null;
    }>(
      `select asset, asset_class::text, status::text, lot_size::text, tx_hash, issuer, symbol, name
         from public.listings where chain_id = 'base-sepolia' order by asset`,
    );
    return r.rows;
  }

  it("writes the listings with their approval transaction and the chain's USDT, never the settlement address; idempotent", async () => {
    const plan = await planEvmListingSync(client, settings());
    expect(await applyEvmListingSync(t.db, plan)).toEqual({ upserted: 3, statusUpdated: 0 });
    expect(await applyEvmListingSync(t.db, plan)).toEqual({ upserted: 3, statusUpdated: 0 });
    const rows = await listings();
    // tBOND (FixedIncome) is mirrored for the listing view; the engine refuses it as a market.
    expect(rows.map((r) => [r.asset, r.asset_class, r.status, r.lot_size])).toEqual([
      [getAddress(T.bond), "fixed_income", "approved", SHARE.toString()],
      [getAddress(T.usdt), "currency", "approved", "1"],
      [getAddress(T.equity), "equity", "approved", SHARE.toString()],
    ]);
    expect(rows.every((r) => /^0x[0-9a-f]{64}$/.test(r.tx_hash ?? ""))).toBe(true);
    expect(rows.map((r) => [r.symbol, r.name])).toEqual([
      ["tBOND", "Test Demo Bond"],
      ["mockUSDT", "Test Mock USDT"],
      ["tEQTY", "Test Demo Equity"],
    ]);
    const chain = await t.pglite.query<{ settlement_program: string; quote_asset: string }>(
      `select settlement_program, quote_asset from public.chains where id = 'base-sepolia'`,
    );
    expect(chain.rows[0]).toEqual({ settlement_program: getAddress(T.settlement), quote_asset: getAddress(T.usdt) });
  });

  it("checks the plan against the row: another or no settlement address writes nothing, and the row is never changed (E4a3g)", async () => {
    const plan = await planEvmListingSync(client, settings());
    const other = getAddress("0x5e771e00000000000000000000000000000000ff");
    for (const row of [other, null]) {
      await setSettlementRow(row);
      await expect(applyEvmListingSync(t.db, plan)).rejects.toThrow(/settlement_program is no longer 0x5E771E0000000000000000000000000000000001.*nothing written/);
      const chain = await t.pglite.query<{ settlement_program: string | null; quote_asset: string | null }>(
        `select settlement_program, quote_asset from public.chains where id = 'base-sepolia'`,
      );
      expect(chain.rows[0]!.settlement_program).toBe(row);
      expect(await listings()).toEqual([]);
    }
    // Another spelling of the same address is the same address.
    await setSettlementRow(T.settlement.toLowerCase());
    expect(await applyEvmListingSync(t.db, plan)).toEqual({ upserted: 3, statusUpdated: 0 });
    const chain = await t.pglite.query<{ settlement_program: string }>(`select settlement_program from public.chains where id = 'base-sepolia'`);
    expect(chain.rows[0]!.settlement_program).toBe(T.settlement.toLowerCase());
  });

  it("the sync's SQL never names settlement_program as a column to write", () => {
    const src = readFileSync(join(import.meta.dirname, "../../src/sync/evm-listings.ts"), "utf8");
    expect(src).not.toMatch(/set[^;`]*settlement_program\s*=/i);
    expect(src).toMatch(/update public\.chains set quote_asset = \$2 where id = \$1 and lower\(settlement_program\) = lower\(\$3\)/);
  });

  it("keeps the stored spelling of an address, and mirrors a suspension", async () => {
    await applyEvmListingSync(t.db, await planEvmListingSync(client, settings()));
    await t.pglite.query(`update public.listings set asset = lower(asset) where asset = $1`, [getAddress(T.equity)]);
    mock.setListing(T.equity, { assetClass: 0, status: 3, issuer: T.issuer });
    expect(await applyEvmListingSync(t.db, await planEvmListingSync(client, settings()))).toEqual({ upserted: 2, statusUpdated: 1 });
    expect((await listings()).find((r) => r.asset === T.equity.toLowerCase())?.status).toBe("suspended");
  });

  it("refuses to change a lot size while the market has live orders, and writes nothing", async () => {
    await applyEvmListingSync(t.db, await planEvmListingSync(client, settings()));
    await t.pglite.query(
      `insert into public.orders (chain_id, asset, side, quantity, lot_size, limit_price, payment_asset, wallet, nonce,
         expires_at, intent_version, intent_signature, filled_quantity, status)
       values ('base-sepolia', $1, 'sell', $2, $2, 25000000, $3, $4, repeat('1', 32), now() + interval '1 day', 1, 'TEST-SIGNATURE', 0, 'open')`,
      [getAddress(T.equity), SHARE.toString(), getAddress(T.usdt), getAddress(T.seller)],
    );
    const changed = settings({
      lotSizes: { ...settings().lotSizes, [getAddress(T.equity)]: { symbol: "tEQTY", lotSize: 10n * SHARE } },
    });
    await expect(applyEvmListingSync(t.db, await planEvmListingSync(client, changed))).rejects.toThrow(LotSizeChangeError);
    expect((await listings()).find((r) => r.asset === getAddress(T.equity))?.lot_size).toBe(SHARE.toString());
  });
});

describe("block reads are never served from viem's cache (E4a3f)", () => {
  it("the plan's toBlock is the node's head when the plan runs: blocks produced a moment later show in the next plan", async () => {
    const first = await planEvmListingSync(client, settings());
    mock.advance(3); // well within viem's 4 s block number cache
    const second = await planEvmListingSync(client, settings());
    expect(second.toBlock).toBe(first.toBlock + 3n);
    // The cached read this replaces would have answered the old head here.
    mock.advance(2);
    expect(await client.getBlockNumber()).toBe(second.toBlock);
    expect(await latestBlockNumber(client)).toBe(second.toBlock + 2n);
  });

  it("src/ reads the EVM block number only through latestBlockNumber", () => {
    const root = join(import.meta.dirname, "../../src");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    const callers = files.filter((f) => /\.getBlockNumber\(/.test(readFileSync(join(root, f), "utf8")));
    expect(callers).toEqual([join("evm", "client.ts")]);
    expect(readFileSync(join(root, "evm", "client.ts"), "utf8")).toContain("client.getBlockNumber({ cacheTime: 0 })");
  });
});
