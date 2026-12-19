import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  asServiceRole,
  insertOrder,
  insertWebAuthnAssertion,
  loadOrder,
  loadWebAuthnAssertions,
  missingMigrations,
  updateOrderState,
  type OrderRow,
} from "../../src/db/repository.ts";
import { sha256, toBase64url, type WebAuthnAssertion } from "../../src/intents/webauthn.ts";
import { patternedSolanaAddress } from "../intents/fixtures.ts";
import { testPasskey } from "../intents/passkey.ts";
import { applyMigration, applyMigrationsAfter, setTestSettlementPrograms, startPglite, type TestDb } from "./pglite.ts";

/**
 * Migration 20261206120000_webauthn_signatures on PGlite (Postgres 17, real migrations):
 * the backfill of signature_scheme, the scheme per chain, signer_public_key, the
 * append-only webauthn_assertions and its commit-time checks, the passkey_removed reason,
 * immutability and access. Labeled test values (patterned addresses, per-run keys);
 * nothing is applied to any Supabase project.
 */

const MIGRATION = "20261206120000_webauthn_signatures.sql";
const SOL_ASSET = patternedSolanaAddress(0x02);
const SOL_USDT = patternedSolanaAddress(0x03);
const SOL_WALLET = patternedSolanaAddress(0x0a);
const EVM_ASSET = "0x00000000000000000000000000000000000E0001";
const EVM_USDT = "0x00000000000000000000000000000000000D0001";
const EVM_WALLET = "0x00000000000000000000000000000000000A11CE";

let t: TestDb;
let n = 0;
const passkey = testPasskey();

function assertionFor(orderNonce: string): WebAuthnAssertion {
  return passkey.assert(sha256(new TextEncoder().encode(orderNonce)));
}

function solOrder(over: Partial<OrderRow> = {}): OrderRow {
  n += 1;
  return {
    id: crypto.randomUUID(),
    seq: 1000 + n,
    chain: "solana-devnet",
    asset: SOL_ASSET,
    side: "sell",
    quantity: 10n,
    lotSize: 1n,
    limitPrice: 5n,
    paymentAsset: SOL_USDT,
    wallet: SOL_WALLET,
    nonce: n.toString(16).padStart(32, "0"),
    expiresAt: Math.floor(Date.now() / 1000) + 86_400,
    intentVersion: 2,
    intentSignature: "TEST-SIGNATURE",
    filledQuantity: 0n,
    status: "open",
    ...over,
  };
}

/** A passkey-signed order and its assertion, in one transaction. */
async function insertWebAuthnOrder(over: { assertion?: WebAuthnAssertion | null; signer?: Uint8Array; signature?: string } = {}): Promise<OrderRow> {
  const o = solOrder();
  const a = over.assertion === undefined ? assertionFor(o.nonce) : over.assertion;
  const row: OrderRow = {
    ...o,
    signatureScheme: "webauthn",
    signerPublicKey: over.signer ?? passkey.publicKey,
    intentSignature: over.signature ?? toBase64url((a ?? assertionFor(o.nonce)).signature),
  };
  await asServiceRole(t.db, async (tx) => {
    await insertOrder(tx, row);
    if (a) await insertWebAuthnAssertion(tx, row.id, "intent", a);
  });
  return row;
}

async function asRole<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await t.pglite.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await t.pglite.exec("reset role");
  }
}

beforeAll(async () => {
  t = await startPglite({ before: MIGRATION });
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1),
            ('base-sepolia', $2, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 0, 1)`,
    [SOL_ASSET, EVM_ASSET],
  );
});

afterAll(async () => {
  await t.pglite.close();
});

describe("applying the migration", () => {
  it("is named as missing before, applies in ONE transaction, and gives existing orders their chain's scheme", async () => {
    expect(await missingMigrations(t.db)).toEqual(["20261206120000_webauthn_signatures", "20261217120000_settlement_attempts", "20261219120000_order_settlement_program"]);
    // As the service built before the migration writes them: without the new columns.
    const oldInsert = (chain: string, asset: string, usdt: string, wallet: string) => {
      n += 1;
      return t.pglite.query<{ id: string }>(
        `insert into public.orders (chain_id, asset, side, quantity, lot_size, limit_price, payment_asset, wallet, nonce,
           expires_at, intent_version, intent_signature)
         values ($1, $2, 'sell', 10, 1, 5, $3, $4, $5, now() + interval '1 day', 2, 'TEST-SIGNATURE') returning id::text`,
        [chain, asset, usdt, wallet, n.toString(16).padStart(32, "0")],
      );
    };
    const old = (await oldInsert("solana-devnet", SOL_ASSET, SOL_USDT, SOL_WALLET)).rows[0]!;
    const oldEvm = (await oldInsert("base-sepolia", EVM_ASSET, EVM_USDT, EVM_WALLET)).rows[0]!;
    await t.pglite.exec("begin");
    await applyMigration(t.pglite, MIGRATION);
    await t.pglite.exec("commit");
    expect(await missingMigrations(t.db)).toEqual(["20261217120000_settlement_attempts", "20261219120000_order_settlement_program"]);
    // The later migrations, for the rest of this file: the current repository reads their
    // columns. 20261219120000 refuses while orders are live (their settlement program is not
    // recorded): these two expire first, as production's would.
    await t.pglite.query(`update public.orders set status = 'expired', cancel_reason = 'expired' where id = any($1::uuid[])`, [[old.id, oldEvm.id]]);
    await setTestSettlementPrograms(t.pglite);
    await applyMigrationsAfter(t.pglite, MIGRATION);
    expect(await missingMigrations(t.db)).toEqual([]);
    expect((await asServiceRole(t.db, (tx) => loadOrder(tx, old.id)))!).toMatchObject({ signatureScheme: "ed25519", signerPublicKey: null });
    expect((await asServiceRole(t.db, (tx) => loadOrder(tx, oldEvm.id)))!).toMatchObject({ signatureScheme: "eip712", signerPublicKey: null });
  });

  it("an insert that omits the scheme (a service built before the migration) gets its chain's wallet scheme", async () => {
    const o = solOrder();
    await asServiceRole(t.db, (tx) => insertOrder(tx, o)); // signatureScheme absent: null, filled by the database
    expect((await asServiceRole(t.db, (tx) => loadOrder(tx, o.id)))!.signatureScheme).toBe("ed25519");
  });
});

describe("passkey-signed orders", () => {
  it("stores the order with its signer and its assertion, and reads both back", async () => {
    const o = await insertWebAuthnOrder();
    const stored = (await asServiceRole(t.db, (tx) => loadOrder(tx, o.id)))!;
    expect(stored.signatureScheme).toBe("webauthn");
    expect(stored.signerPublicKey).toEqual(passkey.publicKey);
    const assertions = await asServiceRole(t.db, (tx) => loadWebAuthnAssertions(tx, o.id));
    expect(assertions.intent!.publicKey).toEqual(passkey.publicKey);
    expect(toBase64url(assertions.intent!.signature)).toBe(stored.intentSignature);
    expect(assertions.cancel).toBeUndefined();
  });

  it("refuses at commit an order without its assertion, by another key, or with another signature", async () => {
    await expect(insertWebAuthnOrder({ assertion: null })).rejects.toThrow(/intent assertion/);
    await expect(insertWebAuthnOrder({ signer: testPasskey().publicKey })).rejects.toThrow(/intent assertion/);
    await expect(insertWebAuthnOrder({ signature: toBase64url(new Uint8Array(64).fill(7)) })).rejects.toThrow(/intent assertion/);
  });

  it("refuses a signer key on another scheme, a malformed key, and a scheme of another chain kind", async () => {
    const reject = (row: OrderRow) => expect(asServiceRole(t.db, (tx) => insertOrder(tx, row))).rejects.toThrow();
    await reject(solOrder({ signerPublicKey: passkey.publicKey }));
    await reject(solOrder({ signatureScheme: "webauthn", signerPublicKey: new Uint8Array(33).fill(4), intentSignature: "A".repeat(86) }));
    await reject(solOrder({ signatureScheme: "eip712" }));
    await reject({ ...solOrder(), chain: "base-sepolia", asset: EVM_ASSET, paymentAsset: EVM_USDT, wallet: EVM_WALLET, signatureScheme: "webauthn" });
  });

  it("refuses an assertion on an order that is not passkey-signed", async () => {
    const o = solOrder();
    await expect(
      asServiceRole(t.db, async (tx) => {
        await insertOrder(tx, o);
        await insertWebAuthnAssertion(tx, o.id, "intent", assertionFor(o.nonce));
      }),
    ).rejects.toThrow(/only passkey-signed orders/);
  });

  it("keeps the scheme and the signer immutable", async () => {
    const o = await insertWebAuthnOrder();
    await expect(
      asServiceRole(t.db, (tx) => tx.query(`update public.orders set signer_public_key = decode($2, 'hex') where id = $1`, [o.id, Buffer.from(testPasskey().publicKey).toString("hex")])),
    ).rejects.toThrow(/immutable/);
    await expect(asServiceRole(t.db, (tx) => tx.query(`update public.orders set signature_scheme = 'ed25519', signer_public_key = null where id = $1`, [o.id]))).rejects.toThrow();
  });

  it("a wallet cancellation needs its assertion, whose signature is the stored one", async () => {
    const o = await insertWebAuthnOrder();
    const cancel = passkey.assert(sha256(new TextEncoder().encode(`cancel ${o.nonce}`)));
    const close = (tx: Parameters<typeof updateOrderState>[0]) =>
      updateOrderState(tx, o.id, 0n, "cancelled", { releasedQuantity: 0n, voidedQuantity: 0n }, { reason: "by_wallet", signature: toBase64url(cancel.signature) });
    await expect(asServiceRole(t.db, close)).rejects.toThrow(/cancellation needs its assertion/);
    await asServiceRole(t.db, async (tx) => {
      await close(tx);
      await insertWebAuthnAssertion(tx, o.id, "cancel", cancel);
    });
    expect((await asServiceRole(t.db, (tx) => loadWebAuthnAssertions(tx, o.id))).cancel!.signature).toEqual(cancel.signature);
  });

  it("passkey_removed cancels a passkey-signed order, never another one", async () => {
    const o = await insertWebAuthnOrder();
    await asServiceRole(t.db, (tx) => tx.query(`update public.orders set status = 'cancelled', cancel_reason = 'passkey_removed' where id = $1`, [o.id]));
    expect((await asServiceRole(t.db, (tx) => loadOrder(tx, o.id)))!.cancelReason).toBe("passkey_removed");
    const plain = solOrder();
    await asServiceRole(t.db, (tx) => insertOrder(tx, plain));
    await expect(
      asServiceRole(t.db, (tx) => tx.query(`update public.orders set status = 'cancelled', cancel_reason = 'passkey_removed' where id = $1`, [plain.id])),
    ).rejects.toThrow(/orders_passkey_removed_check/);
  });
});

describe("access", () => {
  it("assertions are append-only for the service and invisible to clients", async () => {
    const o = await insertWebAuthnOrder();
    await expect(asServiceRole(t.db, (tx) => tx.query(`update public.webauthn_assertions set signature = signature where order_id = $1`, [o.id]))).rejects.toThrow(/permission denied/);
    await expect(asServiceRole(t.db, (tx) => tx.query(`delete from public.webauthn_assertions where order_id = $1`, [o.id]))).rejects.toThrow(/permission denied/);
    for (const role of ["anon", "authenticated"]) {
      await expect(asRole(role, () => t.pglite.query(`select * from public.webauthn_assertions`))).rejects.toThrow(/permission denied/);
      await expect(asRole(role, () => t.pglite.query(`select signer_public_key from public.orders`))).rejects.toThrow(/permission denied/);
      await expect(asRole(role, () => t.pglite.query(`select signature_scheme from public.orders`))).rejects.toThrow(/permission denied/);
    }
  });
});
