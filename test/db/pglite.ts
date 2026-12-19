/**
 * TEST ONLY: an in-memory PGlite (Postgres 17 in WASM, in this process) with the real
 * migrations of `supabase/migrations`, wrapped in the `Database` interface. Nothing is
 * applied to any Supabase project. The Supabase roles are recreated with the
 * attributes that matter: `service_role` bypasses RLS, `anon`/`authenticated` don't.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Database, Queryable } from "../../src/db/database.ts";
import { EVM_SETTLEMENT, SOL_PROGRAM } from "../intents/fixtures.ts";

const MIGRATIONS = join(import.meta.dirname, "../../supabase/migrations");

export interface TestDb {
  pglite: PGlite;
  db: Database;
}

/** `before`: apply only the migrations whose file name sorts before it. */
export async function startPglite(options: { before?: string } = {}): Promise<TestDb> {
  const pglite = await PGlite.create();
  await pglite.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    if (options.before !== undefined && file >= options.before) break;
    await applyMigration(pglite, file);
  }
  return { pglite, db: pgliteDatabase(pglite) };
}

export async function applyMigration(pglite: PGlite, file: string): Promise<void> {
  await pglite.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
}

/**
 * Applies every migration whose file name sorts after `file`, in order: a database built
 * `before` a migration, once that migration's own test is done, gets the schema the
 * current code reads (REQUIRED_MIGRATIONS).
 */
export async function applyMigrationsAfter(pglite: PGlite, file: string): Promise<void> {
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    if (f > file) await applyMigration(pglite, f);
  }
}

export function pgliteDatabase(pglite: PGlite): Database {
  const wrap = (q: { query: PGlite["query"] }): Queryable => ({
    query: async <T>(sql: string, params: readonly unknown[] = []) => {
      const r = await q.query<T>(sql, [...params]);
      return { rows: r.rows };
    },
  });
  return {
    // PGlite runs a standalone query under the same lock as a transaction: a query called
    // while a transaction is open waits for it (test/db/repository.test.ts checks this).
    serialized: true,
    ...wrap(pglite),
    transaction: (fn) => pglite.transaction((tx) => fn(wrap(tx))),
    // Each test file closes its own PGlite in afterAll.
    close: async () => undefined,
  };
}

/** Empties orders, matches, settlements and listings, and resets the chains' config. */
export async function resetData(pglite: PGlite): Promise<void> {
  await pglite.exec(`
    delete from public.settlements;
    delete from public.match_reversals;
    delete from public.matches;
    delete from public.webauthn_assertions;
    delete from public.orders;
    delete from public.listings;
    update public.chains set settlement_program = null, quote_asset = null, min_order_notional = 0,
      max_intent_validity_secs = 2592000;
  `);
}

/**
 * Gives every chain a settlement program (patterned test values: SOL_PROGRAM on Solana
 * chains, EVM_SETTLEMENT on EVM ones). An order is admitted under its chain's program
 * (orders.settlement_program, E4a3h): a fixture that inserts orders without naming one
 * gets this one from the database.
 */
export async function setTestSettlementPrograms(pglite: PGlite): Promise<void> {
  await pglite.query(`update public.chains set settlement_program = case kind when 'solana' then $1 else $2 end`, [SOL_PROGRAM, EVM_SETTLEMENT]);
}
