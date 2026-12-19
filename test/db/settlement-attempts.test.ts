import { randomUUID } from "node:crypto";
import { base58 } from "@scure/base";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SignedAttempt } from "../../src/adapters/settlement-adapter.ts";
import type { ChainId } from "../../src/chains.ts";
import { addSettledQuantity, asServiceRole, insertMatch, insertOrder, missingMigrations } from "../../src/db/repository.ts";
import { nextMatchToSettle, recordSignedAttempt, setMatchStatus, writeSettlement } from "../../src/db/settlements.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { Match } from "../../src/engine/types.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService } from "../../src/service/order-service.ts";
import { closeStarted, closeAfterTest } from "../helpers/teardown.ts";
import { DAY, EVM_ASSET, EVM_SETTLEMENT, EVM_USDT, SOL_ASSET, SOL_PROGRAM, SOL_USDT, evmSigner, solanaSigner } from "../intents/fixtures.ts";
import { applyMigration, applyMigrationsAfter, startPglite, type TestDb } from "./pglite.ts";

/**
 * Migration 20261217120000 (E4a3e): the attempt metadata stored before a settlement's
 * broadcast (signed bytes, Solana last valid block height, EVM nonce), on PGlite with
 * the real migrations. Then the proof that none of it leaves the service: grants, RLS
 * policies, views, functions, the client roles, and every GET route of the API.
 * TESTNET ONLY: made-up signed bytes, heights and nonces; patterned addresses; signers
 * generated per run.
 */

const MIGRATION = "20261217120000_settlement_attempts.sql";
// Made-up values that no other column or route can produce by chance.
const SIGNED = new TextEncoder().encode("TEST-SIGNED-BYTES-NEVER-SERVED");
const LAST_VALID = 987_654_321_123;
const NONCE = 8_642_097_531;
const clock = () => Math.floor(Date.now() / 1000);

let t: TestDb;
let seq = 0;
/** Every match seeded so far (the worker's query takes the oldest open one). */
const seeded: string[] = [];

/** Two filled orders and their match, inserted as the order service writes them. */
async function seedMatch(chain: ChainId, asset: string, payment: string, seller: string, buyer: string, lot: bigint): Promise<Match> {
  const base = {
    chain,
    asset,
    quantity: lot,
    lotSize: lot,
    limitPrice: 25_000_000n,
    paymentAsset: payment,
    expiresAt: clock() + DAY,
    intentVersion: 1,
    intentSignature: "TEST-SIGNATURE",
    filledQuantity: lot,
    status: "filled" as const,
  };
  const sell = { ...base, id: randomUUID(), seq: ++seq, side: "sell" as const, wallet: seller, nonce: seq.toString(16).padStart(32, "0") };
  const buy = { ...base, id: randomUUID(), seq: ++seq, side: "buy" as const, wallet: buyer, nonce: seq.toString(16).padStart(32, "0") };
  const match: Match = {
    id: randomMatchId(),
    sequence: seq,
    chain,
    asset,
    paymentAsset: payment,
    buyOrderId: buy.id,
    sellOrderId: sell.id,
    makerOrderId: sell.id,
    takerSide: "buy",
    buyer,
    seller,
    quantity: lot,
    lotSize: lot,
    price: 25_000_000n,
    paymentAmount: 25_000_000n,
    expiresAt: base.expiresAt,
  };
  await asServiceRole(t.db, async (tx) => {
    await insertOrder(tx, sell);
    await insertOrder(tx, buy);
    await insertMatch(tx, match, asset);
  });
  seeded.push(match.id);
  return match;
}

const solanaAttempt = (txHash: string): SignedAttempt => ({ txHash, signedTx: SIGNED, lastValidBlockHeight: LAST_VALID, evmNonce: null });
const evmAttempt = (txHash: string): SignedAttempt => ({ txHash, signedTx: SIGNED, lastValidBlockHeight: null, evmNonce: NONCE });

async function stored(matchId: string) {
  const r = await t.pglite.query<{ status: string; tx_hash: string | null; signed_tx: string | null; lvbh: string | null; nonce: string | null }>(
    `select status::text, tx_hash, encode(signed_tx, 'hex') as signed_tx, last_valid_block_height::text as lvbh, evm_nonce::text as nonce
       from public.settlements where match_id = $1`,
    [matchId],
  );
  return r.rows[0];
}

let solSeller: string;
let solBuyer: string;
let evmSeller: string;
let evmBuyer: string;

beforeAll(async () => {
  t = await startPglite({ before: MIGRATION });
  solSeller = (await solanaSigner()).wallet;
  solBuyer = (await solanaSigner()).wallet;
  evmSeller = evmSigner().wallet;
  evmBuyer = evmSigner().wallet;
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`, [SOL_PROGRAM, SOL_USDT]);
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'base-sepolia'`, [
    EVM_SETTLEMENT.toLowerCase(),
    EVM_USDT.toLowerCase(),
  ]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size) values
     ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, 1000000),
     ('base-sepolia', $2, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 18, 1000000000000000000)`,
    [SOL_ASSET, EVM_ASSET.toLowerCase()],
  );
});

afterEach(closeStarted);

afterAll(async () => {
  await t.pglite.close();
});

describe("migration 20261217120000_settlement_attempts", () => {
  let legacy: Match;

  it("is named as missing before, applies in ONE transaction over legacy rows (one submitted, 7 confirmed, as in production), which stay valid with no metadata", async () => {
    expect(await missingMigrations(t.db)).toEqual(["20261217120000_settlement_attempts", "20261219120000_order_settlement_program"]);
    // E4a3f: the 7 confirmed rows production holds, written before the migration: id only.
    const confirmed: Match[] = [];
    for (let i = 0; i < 7; i += 1) {
      const m =
        i < 4
          ? await seedMatch("solana-devnet", SOL_ASSET, SOL_USDT, solSeller, solBuyer, 1_000_000n)
          : await seedMatch("base-sepolia", EVM_ASSET.toLowerCase(), EVM_USDT, evmSeller, evmBuyer, 10n ** 18n);
      // As the build before the migration confirmed a settlement: one transaction.
      await asServiceRole(t.db, async (tx) => {
        await setMatchStatus(tx, m.id, "settling");
        await tx.query(`insert into public.settlements (match_id, chain_id, status, attempts, tx_hash) values ($1, $2, 'confirmed', 1, $3)`, [
          m.id,
          m.chain,
          `TEST-LEGACY-CONFIRMED-${i}`,
        ]);
        await setMatchStatus(tx, m.id, "settled");
        await addSettledQuantity(tx, [m.buyOrderId, m.sellOrderId], m.quantity);
      });
      confirmed.push(m);
    }
    legacy = await seedMatch("solana-devnet", SOL_ASSET, SOL_USDT, solSeller, solBuyer, 1_000_000n);
    // As the service built before the migration writes an attempt (71e3cfb): id only.
    await t.pglite.query(`update public.matches set status = 'settling' where id = $1`, [legacy.id]);
    await t.pglite.query(
      `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash) values ($1, 'solana-devnet', 'submitted', 1, 'TEST-LEGACY-SIG')`,
      [legacy.id],
    );
    // As `supabase db push` runs a migration file: inside one transaction.
    await t.pglite.exec("begin");
    await applyMigration(t.pglite, MIGRATION);
    await t.pglite.exec("commit");
    expect(await missingMigrations(t.db)).toEqual(["20261219120000_order_settlement_program"]);
    // E4a3h's migration too (every order here is filled): the current repository reads its column.
    await applyMigrationsAfter(t.pglite, MIGRATION);
    expect(await missingMigrations(t.db)).toEqual([]);
    expect(await stored(legacy.id)).toEqual({ status: "submitted", tx_hash: "TEST-LEGACY-SIG", signed_tx: null, lvbh: null, nonce: null });
    for (const [i, m] of confirmed.entries()) {
      expect(await stored(m.id)).toEqual({ status: "confirmed", tx_hash: `TEST-LEGACY-CONFIRMED-${i}`, signed_tx: null, lvbh: null, nonce: null });
    }
    // Still writable as the service writes a settlement (the trigger and the check fire, and pass).
    const c = confirmed[0]!;
    await asServiceRole(t.db, (tx) =>
      writeSettlement(tx, { matchId: c.id, chain: c.chain, status: "confirmed", attempts: 1, txHash: "TEST-LEGACY-CONFIRMED-0", error: null }),
    );
    expect(await stored(c.id)).toMatchObject({ status: "confirmed", signed_tx: null, lvbh: null, nonce: null });
    // The worker reads it back as a legacy attempt (no metadata).
    const next = await asServiceRole(t.db, (tx) => nextMatchToSettle(tx, ["solana-devnet"]));
    expect(next?.lastAttempt).toMatchObject({ txHash: "TEST-LEGACY-SIG", signedTx: null, lastValidBlockHeight: null, evmNonce: null });
  });

  it("refuses signed bytes without the chain's field or with the other kind's (trigger), metadata without signed bytes and signed bytes without an id (check)", async () => {
    const sol = await seedMatch("solana-devnet", SOL_ASSET, SOL_USDT, solSeller, solBuyer, 1_000_000n);
    const evm = await seedMatch("base-sepolia", EVM_ASSET.toLowerCase(), EVM_USDT, evmSeller, evmBuyer, 10n ** 18n);
    const insert = (m: Match, cols: { tx_hash?: string | null; signed?: boolean; lvbh?: number | null; nonce?: number | null }) =>
      t.pglite.query(
        `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, signed_tx, last_valid_block_height, evm_nonce)
         values ($1, $2, 'submitted', 1, $3, $4, $5, $6)`,
        [m.id, m.chain, cols.tx_hash === undefined ? "TEST-TX" : cols.tx_hash, cols.signed ? SIGNED : null, cols.lvbh ?? null, cols.nonce ?? null],
      );
    // E4a3f: the kind comes from public.chains (trigger settlements_attempt_kind), the shape from the check.
    const shape = /settlements_attempt_metadata_check/;
    const kind = /settlements_attempt_kind: attempt on chain/;
    await expect(insert(sol, { signed: true })).rejects.toThrow(kind); // Solana: no last valid height
    await expect(insert(sol, { signed: true, nonce: 1 })).rejects.toThrow(kind); // Solana with a nonce only
    await expect(insert(sol, { signed: true, lvbh: 1, nonce: 1 })).rejects.toThrow(kind); // Solana with a nonce
    await expect(insert(sol, { lvbh: 1 })).rejects.toThrow(shape); // a height without the bytes
    await expect(insert(sol, { tx_hash: null, signed: true, lvbh: 1 })).rejects.toThrow(shape); // bytes without an id
    await expect(insert(evm, { signed: true })).rejects.toThrow(kind); // EVM: no nonce
    await expect(insert(evm, { signed: true, lvbh: 1 })).rejects.toThrow(kind); // EVM with a height only
    await expect(insert(evm, { signed: true, nonce: 1, lvbh: 1 })).rejects.toThrow(kind); // EVM with a height
    await expect(insert(evm, { nonce: 1 })).rejects.toThrow(shape); // a nonce without the bytes
    await expect(insert(sol, { signed: true, lvbh: -1 })).rejects.toThrow(/last_valid_block_height_check/);
    await insert(sol, { signed: true, lvbh: LAST_VALID });
    await insert(evm, { signed: true, nonce: NONCE });
  });

  it("recordSignedAttempt writes the id, the bytes and the chain's field in one statement; a refused write leaves the row as it was", async () => {
    const m = await seedMatch("solana-devnet", SOL_ASSET, SOL_USDT, solSeller, solBuyer, 1_000_000n);
    await asServiceRole(t.db, (tx) => writeSettlement(tx, { matchId: m.id, chain: m.chain, status: "submitted", attempts: 1, txHash: null, error: null }));
    await asServiceRole(t.db, (tx) => recordSignedAttempt(tx, { matchId: m.id, chain: m.chain, attempts: 1, attempt: solanaAttempt("TEST-SIG-1") }));
    const hex = Buffer.from(SIGNED).toString("hex");
    expect(await stored(m.id)).toEqual({ status: "submitted", tx_hash: "TEST-SIG-1", signed_tx: hex, lvbh: String(LAST_VALID), nonce: null });
    // A Solana attempt without its height is refused by the kind trigger: nothing changes.
    const broken = { ...solanaAttempt("TEST-SIG-2"), lastValidBlockHeight: null };
    await expect(asServiceRole(t.db, (tx) => recordSignedAttempt(tx, { matchId: m.id, chain: m.chain, attempts: 2, attempt: broken }))).rejects.toThrow(
      /settlements_attempt_kind/,
    );
    expect(await stored(m.id)).toMatchObject({ tx_hash: "TEST-SIG-1", lvbh: String(LAST_VALID) });
    // Read back by the worker after a restart, whole.
    await t.pglite.query(`update public.matches set status = 'settling' where id = $1`, [m.id]);
    const next = await asServiceRole(t.db, (tx) => nextMatchToSettle(tx, ["solana-devnet"], seeded.filter((id) => id !== m.id)));
    expect(next?.match.id).toBe(m.id);
    expect(next?.lastAttempt).toMatchObject({ txHash: "TEST-SIG-1", signedTx: SIGNED, lastValidBlockHeight: LAST_VALID, evmNonce: null });
  });

  it("the metadata belongs to its tx_hash: kept by a status write with the same id, cleared when the id changes", async () => {
    const m = await seedMatch("base-sepolia", EVM_ASSET.toLowerCase(), EVM_USDT, evmSeller, evmBuyer, 10n ** 18n);
    await asServiceRole(t.db, (tx) => recordSignedAttempt(tx, { matchId: m.id, chain: m.chain, attempts: 1, attempt: evmAttempt("0xTEST1") }));
    await asServiceRole(t.db, (tx) => writeSettlement(tx, { matchId: m.id, chain: m.chain, status: "submitted", attempts: 1, txHash: "0xTEST1", error: "TEST: retry" }));
    expect(await stored(m.id)).toMatchObject({ tx_hash: "0xTEST1", nonce: String(NONCE) });
    await asServiceRole(t.db, (tx) => writeSettlement(tx, { matchId: m.id, chain: m.chain, status: "confirmed", attempts: 1, txHash: "0xTEST-OTHER", error: null }));
    expect(await stored(m.id)).toEqual({ status: "confirmed", tx_hash: "0xTEST-OTHER", signed_tx: null, lvbh: null, nonce: null });
  });
});

describe("the attempt metadata never leaves the service", () => {
  it("no client role can read it: no grant, no column privilege, no policy, no view, no callable function over settlements", async () => {
    const q = async <T>(sql: string) => (await t.pglite.query<T>(sql)).rows;
    expect(
      await q(`select distinct grantee from information_schema.role_table_grants
                where table_schema = 'public' and table_name = 'settlements' and grantee in ('anon', 'authenticated', 'PUBLIC')`),
    ).toEqual([]);
    expect(
      await q(`select grantee, column_name from information_schema.column_privileges
                where table_schema = 'public' and table_name = 'settlements' and grantee in ('anon', 'authenticated', 'PUBLIC')`),
    ).toEqual([]);
    expect(await q(`select policyname from pg_policies where schemaname = 'public' and tablename = 'settlements'`)).toEqual([]);
    expect(await q(`select relrowsecurity from pg_class where oid = 'public.settlements'::regclass`)).toEqual([{ relrowsecurity: true }]);
    expect(await q(`select view_schema, view_name from information_schema.view_table_usage where table_name = 'settlements'`)).toEqual([]);
    expect(
      await q(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.prosrc ilike '%settlements%' and p.prorettype <> 'pg_catalog.trigger'::regtype`),
    ).toEqual([]);
    // E4a3f: the only function naming settlements is the kind trigger's, which returns no data
    // (a trigger function cannot be called outside its trigger) and no client role may execute.
    expect(
      await q(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.prosrc ilike '%settlements%'`),
    ).toEqual([{ proname: "settlements_attempt_kind" }]);
    for (const role of ["anon", "authenticated"]) {
      await t.pglite.exec("begin");
      await t.pglite.exec(`set local role ${role}`);
      await expect(t.pglite.query("select signed_tx, last_valid_block_height, evm_nonce from public.settlements")).rejects.toThrow(/permission denied/);
      await t.pglite.exec("rollback");
    }
  });

  it("no route returns it: every GET of the API, with one confirmed and one in-flight attempt per chain", async () => {
    const solConfirmed = await seedMatch("solana-devnet", SOL_ASSET, SOL_USDT, solSeller, solBuyer, 1_000_000n);
    const solInFlight = await seedMatch("solana-devnet", SOL_ASSET, SOL_USDT, solSeller, solBuyer, 1_000_000n);
    const evmConfirmed = await seedMatch("base-sepolia", EVM_ASSET.toLowerCase(), EVM_USDT, evmSeller, evmBuyer, 10n ** 18n);
    const evmInFlight = await seedMatch("base-sepolia", EVM_ASSET.toLowerCase(), EVM_USDT, evmSeller, evmBuyer, 10n ** 18n);
    const record = (m: Match, a: SignedAttempt) =>
      asServiceRole(t.db, async (tx) => {
        await setMatchStatus(tx, m.id, "settling");
        await recordSignedAttempt(tx, { matchId: m.id, chain: m.chain, attempts: 1, attempt: a });
      });
    // As the worker confirms (src/worker/worker.ts): same tx_hash, so the metadata stays on the row.
    const confirm = (m: Match, txHash: string) =>
      asServiceRole(t.db, async (tx) => {
        await writeSettlement(tx, { matchId: m.id, chain: m.chain, status: "confirmed", attempts: 1, txHash, error: null });
        await setMatchStatus(tx, m.id, "settled");
        await addSettledQuantity(tx, [m.buyOrderId, m.sellOrderId], m.quantity);
      });
    await record(solConfirmed, solanaAttempt("TEST-SIG-CONFIRMED"));
    await confirm(solConfirmed, "TEST-SIG-CONFIRMED");
    await record(solInFlight, solanaAttempt("TEST-SIG-IN-FLIGHT"));
    await record(evmConfirmed, evmAttempt("0xTEST-CONFIRMED"));
    await confirm(evmConfirmed, "0xTEST-CONFIRMED");
    await record(evmInFlight, evmAttempt("0xTEST-IN-FLIGHT"));
    expect(await stored(solConfirmed.id)).toMatchObject({ status: "confirmed", lvbh: String(LAST_VALID) });
    expect(await stored(evmConfirmed.id)).toMatchObject({ status: "confirmed", nonce: String(NONCE) });

    const service = closeAfterTest(
      await OrderService.start({
        db: t.db,
        clock,
        newOrderId: randomUUID,
        newMatchId: randomMatchId,
        settlementMarginSecs: 60,
        maxOpenOrdersPerWallet: 50,
        onFatal: (e) => {
          throw e;
        },
      }),
    );
    const app = createApp(service, { maxBodyBytes: 4096, commit: "test123" });
    const paths = [
      ...[solConfirmed, solInFlight, evmConfirmed, evmInFlight].flatMap((m) => [`/v1/matches/${m.id}`, `/v1/orders/${m.buyOrderId}`, `/v1/orders/${m.sellOrderId}`]),
      `/v1/matches?chain=solana-devnet&wallet=${solSeller}`,
      `/v1/matches?chain=solana-devnet&wallet=${solBuyer}`,
      `/v1/matches?chain=base-sepolia&wallet=${evmSeller}`,
      `/v1/matches?chain=base-sepolia&wallet=${evmBuyer}`,
      `/v1/orders?chain=solana-devnet&wallet=${solSeller}`,
      `/v1/orders?chain=base-sepolia&wallet=${evmBuyer}`,
      `/v1/trades/solana-devnet/${SOL_ASSET}`,
      `/v1/trades/base-sepolia/${EVM_ASSET}`,
      `/v1/books/solana-devnet/${SOL_ASSET}`,
      `/v1/books/base-sepolia/${EVM_ASSET}`,
      "/v1/markets",
      "/health",
    ];
    // Every spelling the bytes or the numbers could take in JSON.
    const forbidden = [
      Buffer.from(SIGNED).toString("hex"),
      Buffer.from(SIGNED).toString("base64"),
      Buffer.from(SIGNED).toString("base64url"),
      base58.encode(SIGNED),
      new TextDecoder().decode(SIGNED),
      String(LAST_VALID),
      String(NONCE),
      `0x${NONCE.toString(16)}`,
    ];
    const forbiddenKeys = /signed_?tx|last_?valid_?block_?height|evm_?nonce/i;
    let checked = 0;
    for (const path of paths) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      const text = await res.text();
      for (const f of forbidden) expect(text, `${path} contains ${f}`).not.toContain(f);
      expect(text, path).not.toMatch(forbiddenKeys);
      checked += 1;
    }
    expect(checked).toBe(paths.length);
    // The routes did serve the settlements (so the absence above is not an empty answer).
    const one = (await (await app.request(`/v1/matches/${solConfirmed.id}`)).json()) as { settlement: unknown };
    expect(one.settlement).toEqual({ status: "confirmed", attempts: 1, txHash: "TEST-SIG-CONFIRMED", error: null });
    const trades = (await (await app.request(`/v1/trades/base-sepolia/${EVM_ASSET}`)).json()) as { trades: { txHash: string }[] };
    // Newest first: this test's confirmed attempt, then the 3 legacy EVM rows of the migration test.
    expect(trades.trades.map((x) => x.txHash)).toEqual(["0xTEST-CONFIRMED", "TEST-LEGACY-CONFIRMED-6", "TEST-LEGACY-CONFIRMED-5", "TEST-LEGACY-CONFIRMED-4"]);
  });
});
