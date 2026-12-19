import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHAIN_IDS, type ChainId } from "../../src/chains.ts";
import { asServiceRole, ChainKindMismatchError, insertMatch, insertOrder, loadChains, missingMigrations } from "../../src/db/repository.ts";
import { recordSignedAttempt } from "../../src/db/settlements.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { Match } from "../../src/engine/types.ts";
import { DAY, EVM_ASSET, EVM_SETTLEMENT, EVM_USDT, SOL_ASSET, SOL_PROGRAM, SOL_USDT, evmSigner, solanaSigner } from "../intents/fixtures.ts";
import { startPglite, type TestDb } from "./pglite.ts";

/**
 * E4a3f: which attempt field a settlement row carries follows public.chains.kind (trigger
 * settlements_attempt_kind), never the chain id; the check settlements_attempt_metadata_check
 * only states the shape. On PGlite with every real migration. TESTNET ONLY: made-up chain
 * ids (TEST-*), signed bytes, heights and nonces; signers generated per run.
 */

const MIGRATION = join(import.meta.dirname, "../../supabase/migrations/20261217120000_settlement_attempts.sql");
const SIGNED = new TextEncoder().encode("TEST-SIGNED-BYTES");
// Chains a later migration could add: one more Solana cluster, one more EVM network.
const TEST_SOLANA = "test-solana-localnet" as ChainId;
const TEST_EVM = "test-evm-localnet" as ChainId;
const clock = () => Math.floor(Date.now() / 1000);

let t: TestDb;
let seq = 0;
let solWallets: [string, string];
let evmWallets: [string, string];

async function seedMatch(chain: ChainId, asset: string, payment: string, [seller, buyer]: [string, string]): Promise<Match> {
  const base = {
    chain,
    asset,
    quantity: 1_000_000n,
    lotSize: 1_000_000n,
    limitPrice: 25_000_000n,
    paymentAsset: payment,
    expiresAt: clock() + DAY,
    intentVersion: 1,
    intentSignature: "TEST-SIGNATURE",
    filledQuantity: 1_000_000n,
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
    quantity: base.quantity,
    lotSize: base.lotSize,
    price: base.limitPrice,
    paymentAmount: 25_000_000n,
    expiresAt: base.expiresAt,
  };
  await asServiceRole(t.db, async (tx) => {
    await insertOrder(tx, sell);
    await insertOrder(tx, buy);
    await insertMatch(tx, match, asset);
  });
  return match;
}

function insert(m: Match, cols: { tx_hash?: string | null; signed?: boolean; lvbh?: number | null; nonce?: number | null }) {
  return t.pglite.query(
    `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, signed_tx, last_valid_block_height, evm_nonce)
     values ($1, $2, 'submitted', 1, $3, $4, $5, $6)`,
    [m.id, m.chain, cols.tx_hash === undefined ? "TEST-TX" : cols.tx_hash, cols.signed ? SIGNED : null, cols.lvbh ?? null, cols.nonce ?? null],
  );
}

const KIND = /settlements_attempt_kind: attempt on chain/;
const SHAPE = /settlements_attempt_metadata_check/;

beforeAll(async () => {
  t = await startPglite();
  solWallets = [(await solanaSigner()).wallet, (await solanaSigner()).wallet];
  evmWallets = [evmSigner().wallet, evmSigner().wallet];
  // As a later migration adding two chains would: widen the id list, insert them with their
  // kind (and, once deployed, their settlement program: orders are admitted under it).
  await t.pglite.exec(`
    alter table public.chains drop constraint chains_id_check;
    insert into public.chains (id, kind, caip2, evm_chain_id, settlement_program) values
      ('${TEST_SOLANA}', 'solana', 'solana:TEST-LOCALNET-GENESIS-000000', null, '${SOL_PROGRAM}'),
      ('${TEST_EVM}', 'evm', 'eip155:31337', 31337, '${EVM_SETTLEMENT}');
  `);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size) values
     ($1, $3, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 6, 1000000),
     ($2, $4, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 6, 1000000)`,
    [TEST_SOLANA, TEST_EVM, SOL_ASSET, EVM_ASSET.toLowerCase()],
  );
});

afterAll(async () => {
  await t.pglite.close();
});

describe("trigger settlements_attempt_kind: the attempt field follows public.chains.kind", () => {
  it("a Solana-kind chain added later accepts last_valid_block_height and refuses evm_nonce", async () => {
    const m = () => seedMatch(TEST_SOLANA, SOL_ASSET, SOL_USDT, solWallets);
    await expect(insert(await m(), { signed: true, nonce: 7 })).rejects.toThrow(KIND);
    await expect(insert(await m(), { signed: true, lvbh: 7, nonce: 7 })).rejects.toThrow(KIND);
    await expect(insert(await m(), { signed: true })).rejects.toThrow(KIND);
    await insert(await m(), { signed: true, lvbh: 7 });
    // Through the service's own write, as the worker records an attempt.
    const w = await m();
    await asServiceRole(t.db, (tx) =>
      recordSignedAttempt(tx, { matchId: w.id, chain: w.chain, attempts: 1, attempt: { txHash: "TEST-SIG", signedTx: SIGNED, lastValidBlockHeight: 9, evmNonce: null } }),
    );
    await expect(
      asServiceRole(t.db, (tx) =>
        recordSignedAttempt(tx, { matchId: w.id, chain: w.chain, attempts: 2, attempt: { txHash: "TEST-SIG-2", signedTx: SIGNED, lastValidBlockHeight: null, evmNonce: 9 } }),
      ),
    ).rejects.toThrow(KIND);
  });

  it("an EVM-kind chain added later accepts evm_nonce and refuses last_valid_block_height", async () => {
    const m = () => seedMatch(TEST_EVM, EVM_ASSET.toLowerCase(), EVM_USDT, evmWallets);
    await expect(insert(await m(), { signed: true, lvbh: 7 })).rejects.toThrow(KIND);
    await expect(insert(await m(), { signed: true, lvbh: 7, nonce: 7 })).rejects.toThrow(KIND);
    await expect(insert(await m(), { signed: true })).rejects.toThrow(KIND);
    await insert(await m(), { signed: true, nonce: 7 });
  });

  it("an update cannot turn an attempt into the other kind's", async () => {
    const sol = await seedMatch(TEST_SOLANA, SOL_ASSET, SOL_USDT, solWallets);
    await insert(sol, { signed: true, lvbh: 7 });
    await expect(
      t.pglite.query(`update public.settlements set last_valid_block_height = null, evm_nonce = 7 where match_id = $1`, [sol.id]),
    ).rejects.toThrow(KIND);
    const evm = await seedMatch(TEST_EVM, EVM_ASSET.toLowerCase(), EVM_USDT, evmWallets);
    await insert(evm, { signed: true, nonce: 7 });
    await expect(
      t.pglite.query(`update public.settlements set evm_nonce = null, last_valid_block_height = 7 where match_id = $1`, [evm.id]),
    ).rejects.toThrow(KIND);
  });

  it("the check states the shape alone: with the trigger off, no field without bytes, the id with them, exactly one field", async () => {
    // Shape errors the trigger lets through (it binds only rows with signed bytes).
    const sol = () => seedMatch(TEST_SOLANA, SOL_ASSET, SOL_USDT, solWallets);
    await expect(insert(await sol(), { lvbh: 7 })).rejects.toThrow(SHAPE);
    await expect(insert(await sol(), { nonce: 7 })).rejects.toThrow(SHAPE);
    await expect(insert(await sol(), { tx_hash: null, signed: true, lvbh: 7 })).rejects.toThrow(SHAPE);
    // The rest the trigger refuses first; the check refuses them on its own as well.
    const rows = [await sol(), await sol(), await sol()];
    await t.pglite.exec("begin");
    try {
      await t.pglite.exec("set local session_replication_role = replica"); // user triggers off, constraints on
      await expect(insert(rows[0]!, { signed: true })).rejects.toThrow(SHAPE);
    } finally {
      await t.pglite.exec("rollback");
    }
    await t.pglite.exec("begin");
    try {
      await t.pglite.exec("set local session_replication_role = replica");
      await expect(insert(rows[1]!, { signed: true, lvbh: 7, nonce: 7 })).rejects.toThrow(SHAPE);
    } finally {
      await t.pglite.exec("rollback");
    }
    // A chain of no known kind: the shape is right, the trigger finds no chain row to bind.
    await t.pglite.exec("begin");
    try {
      // TEST ONLY: the foreign key to matches would refuse the made-up chain id first.
      await t.pglite.exec("alter table public.settlements drop constraint settlements_match_id_chain_id_fkey");
      await expect(
        t.pglite.query(
          `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, signed_tx, last_valid_block_height)
           values ($1, 'TEST-NO-SUCH-CHAIN', 'submitted', 1, 'TEST-TX', $2, 7)`,
          [rows[2]!.id, SIGNED],
        ),
      ).rejects.toThrow(/kind unknown/);
    } finally {
      await t.pglite.exec("rollback");
    }
  });

  it("the function: security invoker, empty search_path, not executable by public, anon or authenticated", async () => {
    const r = await t.pglite.query<{ prosecdef: boolean; proconfig: string[] | null; public_exec: boolean; anon: boolean; authenticated: boolean }>(
      `select p.prosecdef, p.proconfig,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as authenticated
         from pg_proc p where p.oid = 'public.settlements_attempt_kind()'::regprocedure`,
    );
    expect(r.rows).toEqual([{ prosecdef: false, proconfig: ['search_path=""'], public_exec: false, anon: false, authenticated: false }]);
    const trig = await t.pglite.query<{ tgname: string }>(
      `select tgname from pg_trigger where tgrelid = 'public.settlements'::regclass and not tgisinternal order by tgname`,
    );
    expect(trig.rows.map((x) => x.tgname)).toContain("settlements_attempt_kind");
  });

  it("the migration names no chain id", () => {
    const sql = readFileSync(MIGRATION, "utf8");
    for (const id of CHAIN_IDS) expect(sql, id).not.toContain(id);
  });
});

describe("rollback past E4a3e (docs/deploy-railway.md §7)", () => {
  it("the documented SQL clears the metadata, drops the trigger and the function; the service then names the migration missing", async () => {
    const doc = readFileSync(join(import.meta.dirname, "../../docs/deploy-railway.md"), "utf8");
    const block = [...doc.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!).find((b) => b.includes("drop trigger settlements_attempt_kind"));
    expect(block).toBeDefined();
    const body = block!.replace(/^\s*(begin|commit);\s*$/gm, "");
    const signed = await seedMatch(TEST_SOLANA, SOL_ASSET, SOL_USDT, solWallets);
    await insert(signed, { signed: true, lvbh: 7 });
    await t.pglite.exec("begin");
    try {
      await t.pglite.exec(body);
      expect(await missingMigrations(t.db)).toEqual(["20261217120000_settlement_attempts"]);
      const left = await t.pglite.query(`select count(*)::int as n from public.settlements where signed_tx is not null`);
      expect(left.rows).toEqual([{ n: 0 }]);
      const fn = await t.pglite.query(`select to_regprocedure('public.settlements_attempt_kind()') as f`);
      expect(fn.rows).toEqual([{ f: null }]);
    } finally {
      await t.pglite.exec("rollback");
    }
    expect(await missingMigrations(t.db)).toEqual([]);
  });
});

describe("public.chains.kind and src/chains.ts must agree", () => {
  it("loadChains refuses a chain whose stored kind differs from CHAINS", async () => {
    await t.pglite.exec("begin");
    try {
      // TEST ONLY: base-sepolia stored as Solana (the evm_chain_id check needs it cleared).
      await t.pglite.exec(`update public.chains set kind = 'solana', evm_chain_id = null where id = 'base-sepolia'`);
      await expect(loadChains(t.db)).rejects.toThrow(ChainKindMismatchError);
    } finally {
      await t.pglite.exec("rollback");
    }
    expect((await loadChains(t.db)).map((c) => c.id)).toEqual(expect.arrayContaining([...CHAIN_IDS]));
  });
});
