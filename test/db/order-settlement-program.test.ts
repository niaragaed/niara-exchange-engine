import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingMigrations } from "../../src/db/repository.ts";
import { EVM_SETTLEMENT, SOL_PROGRAM, patternedSolanaAddress } from "../intents/fixtures.ts";
import { applyMigration, startPglite, type TestDb } from "./pglite.ts";

/**
 * Migration 20261219120000_order_settlement_program on PGlite (Postgres 17, real
 * migrations): orders.settlement_program (E4a3h), its guarded backfill, the insert trigger
 * of the build before it, immutability, the match stamp check, the settlement_changed
 * reason and exposure. Labeled test values; nothing is applied to any Supabase project.
 */

const MIGRATION = "20261219120000_order_settlement_program.sql";
const SOL_ASSET = patternedSolanaAddress(0x02);
const SOL_USDT = patternedSolanaAddress(0x03);
const SOL_WALLET = patternedSolanaAddress(0x0a);
const EVM_ASSET = "0x00000000000000000000000000000000000E0001";
const EVM_USDT = "0x00000000000000000000000000000000000D0001";
const ALICE = "0x00000000000000000000000000000000000A11CE";
const BOB = "0x0000000000000000000000000000000000000B0B";
/** A second (redeployed) TEST settlement contract. */
const EVM_SETTLEMENT_2 = "0x00000000000000000000000000000000005E7702";

let nonce = 0;

async function fresh(): Promise<TestDb> {
  const t = await startPglite({ before: MIGRATION });
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1),
            ('base-sepolia', $2, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 0, 1)`,
    [SOL_ASSET, EVM_ASSET],
  );
  return t;
}

/** An order as the service before this migration writes it: no settlement_program. */
async function insertOrder(t: TestDb, o: { chain?: "solana-devnet" | "base-sepolia"; side?: "buy" | "sell"; wallet?: string; settlement?: string } = {}): Promise<string> {
  nonce += 1;
  const chain = o.chain ?? "base-sepolia";
  const [asset, usdt, wallet] = chain === "base-sepolia" ? [EVM_ASSET, EVM_USDT, o.wallet ?? ALICE] : [SOL_ASSET, SOL_USDT, o.wallet ?? SOL_WALLET];
  const extra = o.settlement === undefined ? ["", ""] : [", settlement_program", ", $7"];
  const r = await t.pglite.query<{ id: string }>(
    `insert into public.orders (chain_id, asset, side, quantity, lot_size, limit_price, payment_asset, wallet, nonce,
       expires_at, intent_version, intent_signature${extra[0]})
     values ($1, $2, $3, 10, 1, 5, $4, $5, $6, now() + interval '1 day', 2, 'TEST-SIGNATURE'${extra[1]}) returning id::text`,
    [chain, asset, o.side ?? "sell", usdt, wallet, nonce.toString(16).padStart(32, "0"), ...(o.settlement === undefined ? [] : [o.settlement])],
  );
  return r.rows[0]!.id;
}

async function expire(t: TestDb, id: string): Promise<void> {
  await t.pglite.query(`update public.orders set status = 'expired', cancel_reason = 'expired' where id = $1`, [id]);
}

async function stampOf(t: TestDb, id: string): Promise<string | null> {
  return (await t.pglite.query<{ s: string | null }>(`select settlement_program as s from public.orders where id = $1`, [id])).rows[0]!.s;
}

async function setRows(t: TestDb, evm: string | null, sol: string | null = SOL_PROGRAM): Promise<void> {
  await t.pglite.query(`update public.chains set settlement_program = case kind when 'solana' then $1 else $2 end`, [sol, evm]);
}

async function columnExists(t: TestDb): Promise<boolean> {
  const r = await t.pglite.query(
    `select 1 from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'settlement_program'`,
  );
  return r.rows.length === 1;
}

async function hasReason(t: TestDb): Promise<boolean> {
  const r = await t.pglite.query(`select 1 from pg_enum e join pg_type ty on ty.oid = e.enumtypid where ty.typname = 'cancel_reason' and e.enumlabel = 'settlement_changed'`);
  return r.rows.length === 1;
}

describe("applying the migration", () => {
  // One database built before the migration: each refusal leaves it as it was, the last
  // test applies it.
  let t: TestDb;
  beforeAll(async () => {
    t = await fresh();
    await setRows(t, EVM_SETTLEMENT);
  });
  afterAll(async () => {
    await t.pglite.close();
  });

  const unchanged = async (label: string) => {
    expect(await columnExists(t), label).toBe(false);
    expect(await hasReason(t), label).toBe(false);
    expect(await missingMigrations(t.db), label).toEqual(["20261219120000_order_settlement_program"]);
  };

  it("refuses while any order is open, partially filled or stale, and changes nothing (not even the enum)", async () => {
    for (const status of ["open", "partially_filled", "stale"] as const) {
      const id = await insertOrder(t);
      if (status === "partially_filled") await t.pglite.query(`update public.orders set filled_quantity = 4, status = 'partially_filled' where id = $1`, [id]);
      if (status === "stale") await t.pglite.query(`update public.orders set status = 'stale', cancel_reason = 'stale' where id = $1`, [id]);
      await expect(applyMigration(t.pglite, MIGRATION), status).rejects.toThrow(/order_settlement_program: 1 live order\(s\)/);
      await unchanged(status);
      await expire(t, id);
    }
  });

  it("refuses when an order's chain has no settlement_program to backfill it with", async () => {
    await setRows(t, null);
    try {
      await expect(applyMigration(t.pglite, MIGRATION)).rejects.toThrow(/3 order\(s\) are on a chain whose public.chains.settlement_program is null/);
      await unchanged("null row");
    } finally {
      await setRows(t, EVM_SETTLEMENT);
    }
  });

  it("is named as missing before, and backfills every terminal order with its chain's current row", async () => {
    const evm = await insertOrder(t);
    const sol = await insertOrder(t, { chain: "solana-devnet" });
    const cancelled = await insertOrder(t, { wallet: BOB, side: "buy" });
    await expire(t, evm);
    await expire(t, sol);
    await t.pglite.query(`update public.orders set status = 'cancelled', cancel_reason = 'by_wallet', cancel_signature = 'TEST-CANCEL' where id = $1`, [cancelled]);
    await unchanged("before");
    await applyMigration(t.pglite, MIGRATION);
    expect(await missingMigrations(t.db)).toEqual([]);
    expect(await stampOf(t, evm)).toBe(EVM_SETTLEMENT);
    expect(await stampOf(t, cancelled)).toBe(EVM_SETTLEMENT);
    expect(await stampOf(t, sol)).toBe(SOL_PROGRAM);
    const r = await t.pglite.query<{ n: number }>(`select count(*)::int as n from public.orders where settlement_program is null`);
    expect(r.rows[0]!.n).toBe(0);
    const col = await t.pglite.query<{ is_nullable: string }>(
      `select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'orders' and column_name = 'settlement_program'`,
    );
    expect(col.rows[0]!.is_nullable).toBe("NO");
  });
});

describe("after the migration", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await fresh();
    // No order and no row yet: nothing to backfill, nothing refused.
    await setRows(t, null, null);
    await applyMigration(t.pglite, MIGRATION);
    await setRows(t, EVM_SETTLEMENT);
  });
  afterAll(async () => {
    await t.pglite.close();
  });

  it("an insert without a stamp (the build before it) gets its chain's current row; with no row it is refused", async () => {
    expect(await stampOf(t, await insertOrder(t))).toBe(EVM_SETTLEMENT);
    expect(await stampOf(t, await insertOrder(t, { chain: "solana-devnet" }))).toBe(SOL_PROGRAM);
    await setRows(t, null);
    try {
      await expect(insertOrder(t)).rejects.toThrow(/null value in column "settlement_program"/);
    } finally {
      await setRows(t, EVM_SETTLEMENT);
    }
  });

  it("an insert that names its stamp keeps it, even when the row has changed since", async () => {
    expect(await stampOf(t, await insertOrder(t, { settlement: EVM_SETTLEMENT_2 }))).toBe(EVM_SETTLEMENT_2);
  });

  it("refuses a stamp that is neither an EVM address nor a base58 key", async () => {
    for (const bad of ["TEST-PROGRAM", "0x1234", "0x" + "g".repeat(40), "0".repeat(32)]) {
      await expect(insertOrder(t, { settlement: bad }), bad).rejects.toThrow(/orders_settlement_program_check/);
    }
  });

  it("keeps the stamp immutable", async () => {
    const id = await insertOrder(t);
    await expect(t.pglite.query(`update public.orders set settlement_program = $2 where id = $1`, [id, EVM_SETTLEMENT_2])).rejects.toThrow(
      /signed intent fields are immutable/,
    );
  });

  it("cancels with settlement_changed, without a wallet signature", async () => {
    const id = await insertOrder(t);
    await t.pglite.query(`update public.orders set status = 'cancelled', cancel_reason = 'settlement_changed' where id = $1`, [id]);
    const r = await t.pglite.query<{ reason: string; sig: string | null }>(`select cancel_reason::text as reason, cancel_signature as sig from public.orders where id = $1`, [id]);
    expect(r.rows[0]).toEqual({ reason: "settlement_changed", sig: null });
    // Only a cancelled order carries it.
    const other = await insertOrder(t);
    await expect(t.pglite.query(`update public.orders set status = 'expired', cancel_reason = 'settlement_changed' where id = $1`, [other])).rejects.toThrow(
      /orders_cancel_reason_check/,
    );
  });

  const match = (buy: string, sell: string) =>
    t.pglite.query(
      `insert into public.matches (id, chain_id, asset, buy_order, sell_order, maker_order, quantity, lot_size, price, payment_amount, expires_at)
       values ($1, 'base-sepolia', $2, $3, $4, $4, 10, 1, 5, 50,
               (select least(b.expires_at, s.expires_at) from public.orders b, public.orders s where b.id = $3 and s.id = $4))`,
      [randomUUID(), EVM_ASSET, buy, sell],
    );

  it("refuses a match between orders of different stamps", async () => {
    const sell = await insertOrder(t, { settlement: EVM_SETTLEMENT });
    const buy = await insertOrder(t, { side: "buy", wallet: BOB, settlement: EVM_SETTLEMENT_2 });
    await expect(match(buy, sell)).rejects.toThrow(/admitted under different settlement programs/);
  });

  it("accepts a match whose stamps differ only in letter case (an EVM row stored unchecksummed)", async () => {
    const sell = await insertOrder(t, { settlement: EVM_SETTLEMENT.toLowerCase() });
    const buy = await insertOrder(t, { side: "buy", wallet: BOB, settlement: "0x00000000000000000000000000000000005E7701" });
    await match(buy, sell);
  });

  it("is never readable by anon or authenticated", async () => {
    for (const role of ["anon", "authenticated"]) {
      await t.pglite.exec(`set role ${role}`);
      try {
        await expect(t.pglite.query(`select settlement_program from public.orders`), role).rejects.toThrow(/permission denied/);
      } finally {
        await t.pglite.exec("reset role");
      }
    }
  });
});
