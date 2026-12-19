import { base58 } from "@scure/base";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AttemptState, SentAttempt, SettleOutcome, SettlementAdapter, SignedAttempt } from "../../src/adapters/settlement-adapter.ts";
import { SolanaSettlementAdapter } from "../../src/adapters/solana-adapter.ts";
import { asServiceRole, insertMatch, insertOrder, insertWebAuthnAssertion, loadOrder } from "../../src/db/repository.ts";
import { niaraAllowanceReader } from "../../src/solana/allowance.ts";
import { WALLET_DISCRIMINATOR, niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { patternedSolanaAddress } from "../intents/fixtures.ts";
import { testPasskey, type TestPasskey } from "../intents/passkey.ts";
import { setAllowance, setWallet, testWallet, walletAccount } from "../solana/niara-wallet-data.ts";
import { loadSettlement } from "../../src/db/settlements.ts";
import type { Match } from "../../src/engine/types.ts";
import type { CoverageChecker } from "../../src/solana/coverage.ts";
import { solanaCoverageChecker } from "../../src/solana/coverage.ts";
import { SettlementFailure } from "../../src/solana/errors.ts";
import { PROGRAM_ID } from "../../src/solana/idl.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import { OrderService } from "../../src/service/order-service.ts";
import { SettlementWorker, scrubUrls, type WorkerOptions } from "../../src/worker/worker.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { world, type World } from "../solana/world.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";
import { passkeySignedOrder, signedOrder, signingKeypair } from "../helpers/signed-orders.ts";

/**
 * Settlement worker on PGlite (real migrations) with a mocked chain: a scripted fake
 * adapter for the decision logic, and the real SolanaSettlementAdapter over a mocked
 * RPC. Nothing touches a network.
 */

let t: TestDb;
let w: World;
let seq = 0;
let failures: { matchId: string; fault: string; reason: string }[];
let sleeps: number[];

const now = () => Math.floor(Date.now() / 1000);

/**
 * A filled buy and sell order and their match, stored as the order service would: each
 * intent signed for the chain's settlement program (`PROGRAM_ID`) by its wallet (the
 * world's test keypairs). `passkeys`: those sides are passkey-signed orders of the Niara
 * (test) wallet of that passkey, which holds it on the mocked chain (a TEST passkey's
 * assertion over the intent's challenge, stored as the service stores it). `signedFor`:
 * both sides are signed for that program instead, still stamped `PROGRAM_ID`.
 */
async function seedMatch(over: { expiresIn?: number; passkeys?: { buyer?: TestPasskey; seller?: TestPasskey }; signedFor?: string } = {}): Promise<Match> {
  const expiresAt = now() + (over.expiresIn ?? 3600);
  const base = {
    chain: "solana-devnet" as const,
    asset: w.asset.toBase58(),
    quantity: 10n,
    lotSize: 1n,
    limitPrice: 25_000_000n,
    paymentAsset: w.usdt.toBase58(),
    expiresAt,
    intentVersion: 1,
    filledQuantity: 10n,
    status: "filled" as const,
  };
  const program = PROGRAM_ID.toBase58();
  const walletOf = (key: TestPasskey | undefined, fallback: string) => {
    if (!key) return fallback;
    const nw = testWallet(key.publicKey);
    setWallet(w.rpc, nw, [key.publicKey]);
    return nw.address.toBase58();
  };
  const seller = walletOf(over.passkeys?.seller, signingKeypair(w.seller));
  const buyer = walletOf(over.passkeys?.buyer, signingKeypair(w.buyer));
  const signed = async <T extends Parameters<typeof signedOrder>[0]>(o: T, key: TestPasskey | undefined) =>
    // `signedFor`: signed for another program than the one it is stamped with (E4a3h's second check).
    key
      ? (({ order, assertion }) => ({ order: { ...order, settlementProgram: program }, assertion }))(passkeySignedOrder(o, over.signedFor ?? program, key))
      : { order: { ...(await signedOrder(o, over.signedFor ?? program)), settlementProgram: program }, assertion: null };
  const s = await signed({ ...base, id: randomUUID(), seq: ++seq, side: "sell" as const, wallet: seller, nonce: seq.toString(16).padStart(32, "0") }, over.passkeys?.seller);
  const b = await signed({ ...base, id: randomUUID(), seq: ++seq, side: "buy" as const, wallet: buyer, nonce: seq.toString(16).padStart(32, "0") }, over.passkeys?.buyer);
  const sell = s.order;
  const buy = b.order;
  const match = w.match({ id: randomUUID(), sequence: seq, buyOrderId: buy.id, sellOrderId: sell.id, makerOrderId: sell.id, expiresAt, seller, buyer });
  await asServiceRole(t.db, async (tx) => {
    await insertOrder(tx, sell);
    await insertOrder(tx, buy);
    if (s.assertion) await insertWebAuthnAssertion(tx, sell.id, "intent", s.assertion);
    if (b.assertion) await insertWebAuthnAssertion(tx, buy.id, "intent", b.assertion);
    await insertMatch(tx, match, w.asset.toBase58());
  });
  return match;
}

/** A send that reaches the chain (onSigned, then onSent, are called) and then throws `error` (e.g. a confirm timeout). */
interface SentThenThrow {
  sentThenThrow: Error;
}

interface FakeAdapter extends SettlementAdapter {
  settled: Map<string, string>;
  settleCalls: string[];
  /** Scripted settle results, consumed in order; default: success. */
  script: (SettleOutcome | Error | SentThenThrow)[];
  findFailures: Error[];
  /** Scripted attemptState results, consumed in order (the last one repeats). */
  attemptScript: (AttemptState | Error)[];
  attemptCalls: SentAttempt[];
}

/** What the Solana adapter reports before a broadcast (E4a3e): made-up test bytes and height. */
function signedSolana(txHash: string): SignedAttempt {
  return { txHash, signedTx: Uint8Array.of(0x7e, 0x57), lastValidBlockHeight: 1_000, evmNonce: null };
}

function fakeAdapter(): FakeAdapter {
  const a: FakeAdapter = {
    chain: "solana-devnet",
    settled: new Map(),
    settleCalls: [],
    script: [],
    findFailures: [],
    attemptScript: [],
    attemptCalls: [],
    findSettlement: async (m) => {
      const f = a.findFailures.shift();
      if (f) throw f;
      return a.settled.get(m.id) ?? null;
    },
    settle: async (m, hooks) => {
      a.settleCalls.push(m.id);
      const r = a.script.shift() ?? { txHash: `TEST-TX-${a.settleCalls.length}`, alreadySettled: false };
      if (r instanceof Error) throw r;
      // As the real adapters: the id is reported before the broadcast (onSigned), then after it (onSent).
      if ("sentThenThrow" in r) {
        await hooks?.onSigned?.(signedSolana(`TEST-TX-${a.settleCalls.length}`));
        await hooks?.onSent?.(`TEST-TX-${a.settleCalls.length}`);
        throw r.sentThenThrow;
      }
      await hooks?.onSigned?.(signedSolana(r.txHash));
      await hooks?.onSent?.(r.txHash);
      a.settled.set(m.id, r.txHash);
      return r;
    },
    attemptState: async (_m, attempt) => {
      a.attemptCalls.push(attempt);
      const r = a.attemptScript.length > 1 ? a.attemptScript.shift()! : a.attemptScript[0];
      if (!r) throw new Error("fake adapter: no scripted attemptState");
      if (r instanceof Error) throw r;
      return r;
    },
    isListed: async () => true,
  };
  return a;
}

function worker(adapter: SettlementAdapter, over: Partial<WorkerOptions> = {}): SettlementWorker {
  return closeAfterTest(new SettlementWorker({
    db: t.db,
    adapters: { "solana-devnet": adapter },
    niaraWallets: niaraWalletDirectory(w.rpc, { ttlMs: 0, nowMs: Date.now }),
    settlementProgram: (chain) => (chain === "solana-devnet" ? PROGRAM_ID.toBase58() : null),
    failMatch: async (f) => {
      failures.push({ matchId: f.match.id, fault: f.fault, reason: f.reason });
      return { status: 200 };
    },
    clock: now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxAttempts: 4,
    backoffBaseMs: 2_000,
    backoffMaxMs: 5_000,
    deadlineMarginSecs: 90,
    ...over,
  }));
}

const transient = () => new SettlementFailure("transient", "RPC: 429 Too Many Requests");

// E4a3c: whatever a test started is closed, and its in-flight work drained, before
// the next test resets the database (test/helpers/teardown.ts).
afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  await resetData(t.pglite);
  w = world();
  failures = [];
  sleeps = [];
  await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`, [
    PROGRAM_ID.toBase58(),
    w.usdt.toBase58(),
  ]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
     values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1)`,
    [w.asset.toBase58()],
  );
});

describe("settlement worker (fake adapter)", () => {
  it("settles pending matches in seq order and records the tx hash", async () => {
    const first = await seedMatch();
    const second = await seedMatch();
    const adapter = fakeAdapter();
    expect(await worker(adapter).drain()).toEqual(["settled", "settled"]);
    expect(adapter.settleCalls).toEqual([first.id, second.id]);
    expect(await loadSettlement(t.db, first.id)).toEqual({
      matchId: first.id,
      matchStatus: "settled",
      status: "confirmed",
      attempts: 1,
      txHash: "TEST-TX-1",
      error: null,
    });
    expect(await worker(adapter).runOnce()).toBe("idle");
    // The match's quantity is settled on both orders, in the same transaction.
    expect((await loadOrder(t.db, first.buyOrderId))?.settledQuantity).toBe(10n);
    expect((await loadOrder(t.db, first.sellOrderId))?.settledQuantity).toBe(10n);
  });

  it("never settles twice: a match already settled on-chain is confirmed without a send", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.settled.set(m.id, "TEST-EARLIER-TX");
    expect(await worker(adapter).runOnce()).toBe("already_settled");
    expect(adapter.settleCalls).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", txHash: "TEST-EARLIER-TX", attempts: 0 });
  });

  it("resumes a match left settling by a crash: checks the chain first, sends nothing if it landed", async () => {
    const m = await seedMatch();
    await t.pglite.query("update public.matches set status = 'settling' where id = $1", [m.id]);
    await t.pglite.query("insert into public.settlements (match_id, chain_id, status, attempts) values ($1, 'solana-devnet', 'submitted', 1)", [m.id]);
    const adapter = fakeAdapter();
    adapter.settled.set(m.id, "TEST-LANDED-BEFORE-CRASH");
    expect(await worker(adapter).runOnce()).toBe("already_settled");
    expect(adapter.settleCalls).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "confirmed", attempts: 1, txHash: "TEST-LANDED-BEFORE-CRASH" });
  });

  it("fails a match whose expires_at has passed, or is too close to land in time, without sending", async () => {
    const expired = await seedMatch({ expiresIn: 3600 });
    const adapter = fakeAdapter();
    expect(await worker(adapter, { clock: () => now() + 3601 }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: expired.id, fault: "expired", reason: "expired before settlement (expires_at has passed)" }]);
    await t.pglite.query("delete from public.matches where id = $1", [expired.id]);
    const close = await seedMatch({ expiresIn: 60 });
    expect(await worker(adapter).runOnce()).toBe("failed");
    expect(failures[1]).toMatchObject({ matchId: close.id, fault: "expired", reason: expect.stringMatching(/too close to expires_at/) });
    expect(adapter.settleCalls).toEqual([]);
  });

  it("retries transient RPC errors with a bounded exponential backoff, then settles", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [transient(), transient()];
    expect(await worker(adapter).runOnce()).toBe("settled");
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "confirmed", attempts: 3, txHash: "TEST-TX-3", error: null });
  });

  it("gives up after maxAttempts transient failures (backoff capped), checking the chain one last time", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [transient(), transient(), transient(), transient()];
    expect(await worker(adapter).runOnce()).toBe("failed");
    expect(sleeps).toEqual([2_000, 4_000, 5_000]);
    expect(failures).toEqual([{ matchId: m.id, fault: "none", reason: expect.stringMatching(/gave up after 4 attempts: RPC: 429/) }]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ attempts: 4 });
  });

  it("counts transient failures before any send too (reading the record)", async () => {
    await seedMatch();
    const adapter = fakeAdapter();
    adapter.findFailures = [transient(), transient()];
    expect(await worker(adapter).runOnce()).toBe("settled");
    expect(sleeps).toEqual([2_000, 4_000]);
  });

  it("fails at once on a chain refusal, with the readable error", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [new SettlementFailure("program", "InsufficientDelegation (6026): Delegated amount is lower than the settlement amount", { code: 6026 })];
    // A refusal about delegation: both legs are re-checked to find the side at fault.
    // Covered before the send; the buyer revoked by the time the chain refused.
    let checks = 0;
    const coverage: CoverageChecker = {
      check: async (needs) => needs.map((n) => (checks++ >= 2 && n.wallet === m.buyer ? "delegated 0 < needed 250000000" : null)),
    };
    expect(await worker(adapter, { coverage: { "solana-devnet": coverage } }).runOnce()).toBe("failed");
    expect(sleeps).toEqual([]);
    expect(failures).toEqual([
      { matchId: m.id, fault: "buyer", reason: "InsufficientDelegation (6026): Delegated amount is lower than the settlement amount" },
    ]);
  });

  it("treats an EVM token refusal (ERC20InsufficientAllowance) like a delegation refusal: both legs re-checked", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [
      new SettlementFailure("program", "ERC20InsufficientAllowance(0xSETTLEMENT, 0, 10)", { name: "ERC20InsufficientAllowance" }),
    ];
    let checks = 0;
    const coverage: CoverageChecker = {
      check: async (needs) => needs.map((n) => (checks++ >= 2 && n.wallet === m.seller ? "allowance 0 < needed 10" : null)),
    };
    expect(await worker(adapter, { coverage: { "solana-devnet": coverage } }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "seller", reason: "ERC20InsufficientAllowance(0xSETTLEMENT, 0, 10)" }]);
  });

  it("gives fault none to any other contract refusal (no re-check)", async () => {
    const other = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [new SettlementFailure("program", "AssetNotEquity(0xTOKEN)", { name: "AssetNotEquity" })];
    const covered: CoverageChecker = { check: async (needs) => needs.map(() => null) };
    expect(await worker(adapter, { coverage: { "solana-devnet": covered } }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: other.id, fault: "none", reason: "AssetNotEquity(0xTOKEN)" }]);
  });

  it("checks both delegations before settling: an uncovered order is marked stale and the match fails", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    const coverage: CoverageChecker = { check: async (needs) => needs.map((n) => (n.wallet === m.seller ? "delegated 0 < needed 10" : null)) };
    expect(await worker(adapter, { coverage: { "solana-devnet": coverage } }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "seller", reason: expect.stringMatching(/seller: delegated 0 < needed 10/) }]);
    expect(adapter.settleCalls).toEqual([]);
  });

  it("leaves matches of chains without an adapter pending", async () => {
    const m = await seedMatch();
    expect(await worker(fakeAdapter(), { adapters: {} }).runOnce()).toBe("idle");
    expect((await loadSettlement(t.db, m.id))?.matchStatus).toBe("pending");
  });
});

describe("settlement worker: an attempt that may still land is never duplicated", () => {
  const timeout = () => new SettlementFailure("transient", "RPC: confirmation timed out");

  it("attempt 1 lands late: the worker waits for it (pending, read again each run), sends nothing else, and records attempt 1's hash", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [{ sentThenThrow: timeout() }];
    adapter.attemptScript = [
      { state: "pending", reason: "no status yet" },
      { state: "pending", reason: "no status yet" },
      { state: "landed", txHash: "TEST-TX-1" },
    ];
    // E4a3f: a pending attempt ends the run (`pending`, row untouched) and is read again on the next one.
    expect(await worker(adapter).runOnce()).toBe("pending");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settling", status: "submitted", attempts: 1, txHash: "TEST-TX-1" });
    expect(await worker(adapter).runOnce()).toBe("pending");
    expect(await worker(adapter).runOnce()).toBe("settled");
    expect(adapter.settleCalls).toEqual([m.id]); // one send only
    expect(adapter.attemptCalls.map((a) => a.txHash)).toEqual(["TEST-TX-1", "TEST-TX-1", "TEST-TX-1"]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "confirmed", attempts: 1, txHash: "TEST-TX-1", error: null });
  });

  it("attempt 1 expires (final, never landed): only then is attempt 2 sent", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [{ sentThenThrow: new SettlementFailure("transient", "RPC: Signature TEST-TX-1 has expired: block height exceeded.") }];
    adapter.attemptScript = [
      { state: "pending", reason: "blockhash valid until 1000 (finalized 990)" },
      { state: "failed", reason: "expired: finalized block height 1001 passed its last valid 1000, never landed" },
    ];
    expect(await worker(adapter).runOnce()).toBe("pending");
    expect(adapter.settleCalls).toEqual([m.id]);
    expect(await worker(adapter).runOnce()).toBe("settled");
    expect(adapter.settleCalls).toEqual([m.id, m.id]);
    expect(adapter.attemptCalls).toHaveLength(2); // asked again after "pending", sent only after "failed"
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "confirmed", attempts: 2, txHash: "TEST-TX-2" });
  });

  it("an RPC error while checking attempt 1 counts as unknown: no new send, no failure; the match waits for the next run", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [{ sentThenThrow: timeout() }];
    adapter.attemptScript = [new SettlementFailure("transient", "RPC: 503 Service Unavailable")];
    expect(await worker(adapter).runOnce()).toBe("pending");
    expect(adapter.settleCalls).toEqual([m.id]);
    expect(failures).toEqual([]);
    // The row keeps the hash of the attempt still in flight; the match stays settling.
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settling", status: "submitted", attempts: 1, txHash: "TEST-TX-1" });

    // Next run (a new worker, as after a restart): attempt 1 is read back from the row and checked first.
    adapter.attemptScript = [{ state: "landed", txHash: "TEST-TX-1" }];
    expect(await worker(adapter).runOnce()).toBe("settled");
    expect(adapter.settleCalls).toEqual([m.id]);
    expect(adapter.attemptCalls.at(-1)).toMatchObject({ txHash: "TEST-TX-1" });
  });

  it("does not fail an expired match while its attempt may still land", async () => {
    const m = await seedMatch({ expiresIn: 3600 });
    await t.pglite.query("update public.matches set status = 'settling' where id = $1", [m.id]);
    await t.pglite.query(
      "insert into public.settlements (match_id, chain_id, status, attempts, tx_hash) values ($1, 'solana-devnet', 'submitted', 1, 'TEST-TX-INFLIGHT')",
      [m.id],
    );
    const adapter = fakeAdapter();
    adapter.attemptScript = [{ state: "pending", reason: "not mined yet" }];
    expect(await worker(adapter, { clock: () => now() + 3601 }).runOnce()).toBe("pending");
    expect(failures).toEqual([]);
    expect(adapter.settleCalls).toEqual([]);
    adapter.attemptScript = [{ state: "failed", reason: "never mined: nonce used" }];
    expect(await worker(adapter, { clock: () => now() + 3601 }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "expired", reason: "expired before settlement (expires_at has passed)" }]);
  });

  it("a send that lands and fails because another send settled the match first is confirmed, not failed", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    const lost = new SettlementFailure("account", "instruction failed with custom error 0", { code: 0 });
    adapter.script = [{ sentThenThrow: lost }];
    const settle = adapter.settle;
    adapter.settle = async (match, hooks) => {
      adapter.settled.set(match.id, "TEST-OTHER-SEND"); // the record now exists on-chain
      return settle(match, hooks);
    };
    expect(await worker(adapter).runOnce()).toBe("already_settled");
    expect(failures).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "confirmed", txHash: "TEST-OTHER-SEND" });
  });
});

describe("on-chain settle deadline refusals are final (E4a3g)", () => {
  it("a simulation refused as expired_on_chain fails the match at once with fault expired; no retry, no second send", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [new SettlementFailure("expired_on_chain", "expired_on_chain: SettlementExpired (6062): Settlement deadline has passed", { code: 6062, name: "SettlementExpired" })];
    const lines: Record<string, unknown>[] = [];
    expect(await worker(adapter, { log: (event, data) => event === "settlement_attempt" && lines.push(data!) }).runOnce()).toBe("failed");
    expect(sleeps).toEqual([]);
    expect(adapter.settleCalls).toEqual([m.id]);
    expect(failures).toEqual([{ matchId: m.id, fault: "expired", reason: "expired_on_chain: SettlementExpired (6062): Settlement deadline has passed" }]);
    expect(lines.at(-1)).toMatchObject({ outcome: "failed", errorClass: "expired_on_chain", fault: "expired" });
  });

  it("an engine_bug refusal fails the match with fault none and one settlement_engine_bug error line; never retried", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [new SettlementFailure("engine_bug", "engine_bug: ZeroDeadline (6061): Settlement deadline must be greater than zero", { code: 6061, name: "ZeroDeadline" })];
    const events: { event: string; data: Record<string, unknown> }[] = [];
    expect(await worker(adapter, { log: (event, data) => events.push({ event, data: data! }) }).runOnce()).toBe("failed");
    expect(sleeps).toEqual([]);
    expect(failures).toEqual([{ matchId: m.id, fault: "none", reason: "engine_bug: ZeroDeadline (6061): Settlement deadline must be greater than zero" }]);
    const bug = events.filter((e) => e.event === "settlement_engine_bug");
    expect(bug).toHaveLength(1);
    expect(bug[0]!.data).toMatchObject({ level: "error", matchId: m.id, chain: "solana-devnet" });
  });

  it("an attempt that landed refused by its deadline (final) fails the match with that reason: no new send", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [{ sentThenThrow: new SettlementFailure("transient", "RPC: confirmation timed out") }];
    const final = new SettlementFailure("expired_on_chain", "expired_on_chain: SettlementExpired (6062): Settlement deadline has passed", { code: 6062, name: "SettlementExpired" });
    adapter.attemptScript = [{ state: "failed", reason: "landed with an error", final }];
    // The send's outcome is unknown, then the next run reads it: landed and refused for good.
    expect(await worker(adapter, { maxAttempts: 1 }).runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([m.id]);
    expect(failures).toEqual([{ matchId: m.id, fault: "expired", reason: final.message }]);
  });

  it("a stored attempt read back after a restart as landed-and-expired fails the match the same way", async () => {
    const m = await seedMatch();
    const first = fakeAdapter();
    first.script = [{ sentThenThrow: new SettlementFailure("transient", "RPC: confirmation timed out") }];
    first.attemptScript = [{ state: "pending", reason: "not confirmed yet" }];
    expect(await worker(first, { maxAttempts: 1 }).runOnce()).toBe("pending");
    const next = fakeAdapter();
    next.attemptScript = [{ state: "failed", reason: "landed with an error", final: new SettlementFailure("expired_on_chain", "expired_on_chain: SettlementExpired (6062)", { code: 6062 }) }];
    expect(await worker(next).runOnce()).toBe("failed");
    expect(next.settleCalls).toEqual([]);
    expect(next.attemptCalls.map((a) => a.txHash)).toEqual(["TEST-TX-1"]);
    expect(failures).toEqual([{ matchId: m.id, fault: "expired", reason: "expired_on_chain: SettlementExpired (6062)" }]);
  });
});

describe("orders admitted under another settlement program are never settled (E4a3h)", () => {
  /** A redeployed program id: a patterned TEST key, not a deployed program. */
  const NEW_PROGRAM = patternedSolanaAddress(0x21);

  it("a stamp that differs from the chain's current program fails the match at once: fault none, nothing sent, never retried", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    const lines: Record<string, unknown>[] = [];
    const wk = worker(adapter, {
      settlementProgram: () => NEW_PROGRAM,
      log: (event, data) => event === "settlement_attempt" && lines.push(data!),
    });
    expect(await wk.runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([]);
    expect(adapter.findFailures).toEqual([]);
    expect(sleeps).toEqual([]);
    expect(failures).toEqual([
      {
        matchId: m.id,
        fault: "none",
        reason: `settlement_changed: the buyer and the seller orders were admitted under ${PROGRAM_ID.toBase58()}; public.chains.settlement_program of solana-devnet is now ${NEW_PROGRAM}`,
      },
    ]);
    expect(lines.at(-1)).toMatchObject({ outcome: "failed", errorClass: "settlement_changed", fault: "none", txHash: null });
  });

  it("a stamp that names the current program but a stored signature that does not verify for it is refused the same way, with an error line", async () => {
    const m = await seedMatch({ signedFor: NEW_PROGRAM });
    const adapter = fakeAdapter();
    const events: { event: string; data: Record<string, unknown> }[] = [];
    expect(await worker(adapter, { log: (event, data) => events.push({ event, data: data! }) }).runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([]);
    expect(failures).toEqual([
      {
        matchId: m.id,
        fault: "none",
        reason: `settlement_changed: the stored intent signature of the buyer and the seller order does not verify for ${PROGRAM_ID.toBase58()}, the current settlement program of solana-devnet`,
      },
    ]);
    const mismatch = events.filter((e) => e.event === "settlement_signature_mismatch");
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]!.data).toMatchObject({ level: "error", matchId: m.id, sides: ["buyer", "seller"], settlementProgram: PROGRAM_ID.toBase58() });
  });

  it("a passkey-signed order is re-verified against its stored assertion: one made for another program is refused", async () => {
    const m = await seedMatch({ passkeys: { seller: testPasskey() }, signedFor: NEW_PROGRAM });
    const adapter = fakeAdapter();
    expect(await worker(adapter).runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([]);
    expect(failures).toEqual([
      {
        matchId: m.id,
        fault: "none",
        reason: `settlement_changed: the stored intent signature of the buyer and the seller order does not verify for ${PROGRAM_ID.toBase58()}, the current settlement program of solana-devnet`,
      },
    ]);
    // Signed for the stamped program, a passkey order settles: the W5/W6 tests below.
  });

  it("a chain without a settlement program (frozen) leaves its matches pending: paused, nothing sent, nothing written", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    expect(await worker(adapter, { settlementProgram: () => null }).runOnce()).toBe("paused");
    expect(adapter.settleCalls).toEqual([]);
    expect(failures).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "pending" });
    // The same program back: it settles.
    expect(await worker(adapter).runOnce()).toBe("settled");
  });

  it("through the real OrderService: the refused match releases both orders and they are cancelled as settlement_changed", async () => {
    const m = await seedMatch();
    const logs: { event: string; data: any }[] = [];
    const service = closeAfterTest(await OrderService.start({
      db: t.db,
      clock: now,
      newOrderId: randomUUID,
      newMatchId: randomMatchId,
      settlementMarginSecs: 60,
      maxOpenOrdersPerWallet: 50,
      onFatal: (e) => {
        throw e;
      },
      log: (event, data) => logs.push({ event, data }),
    }));
    await t.pglite.query(`update public.chains set settlement_program = $1 where id = 'solana-devnet'`, [NEW_PROGRAM]);
    expect((await service.refreshMarkets()).status).toBe(200);
    const adapter = fakeAdapter();
    const wk = worker(adapter, {
      settlementProgram: (chain) => service.chainConfig(chain)?.settlementProgram ?? null,
      failMatch: (f) => service.failMatch(f),
    });
    expect(await wk.runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "failed", status: "failed" });
    for (const id of [m.buyOrderId, m.sellOrderId]) {
      expect(await loadOrder(t.db, id)).toMatchObject({ status: "cancelled", cancelReason: "settlement_changed", releasedQuantity: 10n });
    }
    expect(logs.filter((l) => l.event === "settlement_changed_orders_cancelled").map((l) => l.data)).toEqual([
      expect.objectContaining({ source: "failed_match", chain: "solana-devnet", settlementProgram: NEW_PROGRAM, cancelled: 2, admittedUnder: { [PROGRAM_ID.toBase58()]: 2 } }),
    ]);
    expect(await wk.runOnce()).toBe("idle");
  });
});

describe("settlement attempt logs", () => {
  it("one structured settlement_attempt line per step: match, chain, CAIP-2 id, attempt, tx hash, outcome, error class", async () => {
    const m = await seedMatch();
    const adapter = fakeAdapter();
    // TEST URL with a fake key, as an RPC error could quote it.
    const leaky = "RPC: 429 Too Many Requests from https://devnet.example.test/v2/TEST-FAKE-API-KEY?api-key=TEST-FAKE";
    adapter.script = [{ sentThenThrow: new SettlementFailure("transient", leaky) }];
    adapter.attemptScript = [
      { state: "pending", reason: "no status yet" },
      { state: "failed", reason: "expired: never landed" },
    ];
    const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
    const wk = worker(adapter, { log: (event, data) => lines.push({ event, data }) });
    expect(await wk.runOnce()).toBe("pending");
    expect(await wk.runOnce()).toBe("settled");
    const steps = lines.filter((l) => l.event === "settlement_attempt").map((l) => l.data!);
    expect(steps.map((d) => [d["attempt"], d["outcome"], d["txHash"], d["errorClass"]])).toEqual([
      [1, "sent", "TEST-TX-1", null],
      [1, "retry", "TEST-TX-1", "transient"],
      [1, "in_flight", "TEST-TX-1", null],
      [1, "not_landed", "TEST-TX-1", null],
      [2, "sent", "TEST-TX-2", null],
      [2, "confirmed", "TEST-TX-2", null],
    ]);
    for (const d of steps) {
      expect(d).toMatchObject({ matchId: m.id, chain: "solana-devnet", chainId: expect.stringMatching(/^solana:/) });
    }
    const text = JSON.stringify(lines);
    expect(text).not.toMatch(/TEST-FAKE|devnet\.example\.test/);
    expect(steps[1]!["error"]).toBe("RPC: 429 Too Many Requests from <url>");
  });

  it("a failed match logs its error class and fault", async () => {
    await seedMatch();
    const adapter = fakeAdapter();
    adapter.script = [new SettlementFailure("program", "DelegateNotSet (6025): delegate not set", { code: 6025, name: "DelegateNotSet" })];
    const lines: Record<string, unknown>[] = [];
    await worker(adapter, { log: (event, data) => event === "settlement_attempt" && lines.push(data!) }).runOnce();
    expect(lines.at(-1)).toMatchObject({ outcome: "failed", errorClass: "program", attempt: 1, txHash: null, fault: "none" });
  });

  it("scrubUrls masks http(s) and ws(s) URLs, keeps the rest", () => {
    expect(scrubUrls("fetch failed: wss://rpc.test/ws?key=TEST-FAKE and https://a.test/x")).toBe("fetch failed: <url> and <url>");
  });
});

describe("settlement worker with the Solana adapter over a mocked RPC", () => {
  it("simulates, sends once and records the transaction; a second run sends nothing", async () => {
    const m = await seedMatch();
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator });
    const coverage = { "solana-devnet": solanaCoverageChecker(w.rpc, PROGRAM_ID) };
    expect(await worker(adapter, { coverage }).runOnce()).toBe("settled");
    expect(w.rpc.calls.filter((c) => c === "simulate" || c === "send")).toEqual(["simulate", "send"]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "confirmed", txHash: base58.encode(w.rpc.sent[0]!.signatures[0]!), attempts: 1 });
    // The match is settled: a second run has nothing to do and sends nothing.
    expect(await worker(adapter, { coverage }).runOnce()).toBe("idle");
    expect(w.rpc.sent).toHaveLength(1);
    expect((await loadOrder(t.db, m.sellOrderId))?.settledQuantity).toBe(10n);
  });

  it("puts the fault on the seller when its on-chain delegation was revoked, and sends nothing", async () => {
    await seedMatch();
    w.setTokens(w.asset, w.seller.publicKey, 900n, 0n);
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator });
    const r = await worker(adapter, { coverage: { "solana-devnet": solanaCoverageChecker(w.rpc, PROGRAM_ID) } }).runOnce();
    expect(r).toBe("failed");
    expect(failures.map((f) => f.fault)).toEqual(["seller"]);
    expect(w.rpc.sent).toEqual([]);
  });

  it("maps a refused simulation to a failed match with the program's error, and sends nothing", async () => {
    const m = await seedMatch();
    w.rpc.simulateResults = [{ err: { InstructionError: [0, { Custom: 6031 }] }, logs: [] }];
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator });
    expect(await worker(adapter).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "none", reason: expect.stringMatching(/^ZeroSellerProceeds \(6031\)/) }]);
    expect(w.rpc.sent).toEqual([]);
  });
});

describe("a match that fails after both orders were filled (real OrderService)", () => {
  async function serviceAndWorker(coverage: CoverageChecker, adapter: SettlementAdapter = fakeAdapter()) {
    const service = closeAfterTest(await OrderService.start({
      db: t.db,
      clock: now,
      newOrderId: randomUUID,
      newMatchId: randomMatchId,
      settlementMarginSecs: 60,
      maxOpenOrdersPerWallet: 50,
      onFatal: (e) => {
        throw e;
      },
    }));
    const wk = worker(adapter, {
      coverage: { "solana-devnet": coverage },
      failMatch: (f) => service.failMatch(f),
    });
    return { service, wk };
  }
  const reversals = async (matchId: string) =>
    (
      await t.pglite.query<{ order_id: string; kind: string; fault: string; quantity: string }>(
        "select order_id::text, kind::text, fault::text, quantity::text from public.match_reversals where match_id = $1 order by kind",
        [matchId],
      )
    ).rows;

  it("seller at fault: the buyer's quantity returns to the book, the seller's is voided, with one audit row each", async () => {
    const m = await seedMatch();
    const sellerOut: CoverageChecker = { check: async (needs) => needs.map((n) => (n.wallet === m.seller ? "delegated 0 < needed 10" : null)) };
    const { service, wk } = await serviceAndWorker(sellerOut);
    expect(await wk.runOnce()).toBe("failed");

    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "failed", status: "failed" });
    expect(await reversals(m.id)).toEqual([
      { order_id: m.buyOrderId, kind: "released", fault: "seller", quantity: "10" },
      { order_id: m.sellOrderId, kind: "voided", fault: "seller", quantity: "10" },
    ]);
    // filled_quantity never decreased; the buy is open again, the sell is stale.
    expect(await loadOrder(t.db, m.buyOrderId)).toMatchObject({ status: "open", filledQuantity: 10n, releasedQuantity: 10n, voidedQuantity: 0n });
    expect(await loadOrder(t.db, m.sellOrderId)).toMatchObject({ status: "stale", filledQuantity: 10n, releasedQuantity: 0n, voidedQuantity: 10n, cancelReason: "stale" });
    expect((await service.book("solana-devnet", w.asset.toBase58())).body).toMatchObject({
      bids: [{ price: "25000000", quantity: "10", orders: 1 }],
      asks: [],
    });
    // The rebuilt engine after a restart holds the same state.
    const again = closeAfterTest(await OrderService.start({
      db: t.db,
      clock: now,
      newOrderId: randomUUID,
      newMatchId: randomMatchId,
      settlementMarginSecs: 60,
      maxOpenOrdersPerWallet: 50,
      onFatal: () => undefined,
    }));
    expect(again.state()).toEqual(service.state());
  });

  it("the released quantity re-enters through matching: it trades with a resting order that now crosses it", async () => {
    const m = await seedMatch();
    // While the buy was out of the book, another seller rested at a crossing price.
    const resting = { id: randomUUID(), seq: ++seq, chain: "solana-devnet" as const, asset: w.asset.toBase58(), side: "sell" as const,
      quantity: 10n, lotSize: 1n, limitPrice: 24_000_000n, paymentAsset: w.usdt.toBase58(), wallet: "TEST-OTHER-SELLER",
      nonce: seq.toString(16).padStart(32, "0"), expiresAt: now() + 3600, intentVersion: 1, intentSignature: "TEST-SIGNATURE",
      filledQuantity: 0n, status: "open" as const };
    await asServiceRole(t.db, (tx) => insertOrder(tx, resting));
    const sellerOut: CoverageChecker = { check: async (needs) => needs.map((n) => (n.wallet === m.seller ? "revoked" : null)) };
    const { service } = await serviceAndWorker(sellerOut);
    const r = await service.failMatch({ match: m, fault: "seller", reason: "TEST: seller delegation revoked", attempts: 1 });
    expect(r.status).toBe(200);
    expect(r.body["matches"]).toEqual([expect.objectContaining({ sellOrderId: resting.id, buyOrderId: m.buyOrderId, price: "24000000", quantity: "10" })]);
    expect(await loadOrder(t.db, m.buyOrderId)).toMatchObject({ status: "filled", filledQuantity: 20n, releasedQuantity: 10n });
    expect(await loadOrder(t.db, resting.id)).toMatchObject({ status: "filled", filledQuantity: 10n });
    // The new match is pending for the worker.
    const pending = await t.pglite.query<{ status: string }>("select status::text from public.matches where sell_order = $1", [resting.id]);
    expect(pending.rows).toEqual([{ status: "pending" }]);
  });

  it("no attributable fault: both quantities are released but stay out of the book (stale), so they do not rematch", async () => {
    const m = await seedMatch();
    const fine: CoverageChecker = { check: async (needs) => needs.map(() => null) };
    const adapter = fakeAdapter();
    adapter.script = [new SettlementFailure("program", "ZeroSellerProceeds (6031): seller proceeds are zero", { code: 6031 })];
    const { service, wk } = await serviceAndWorker(fine, adapter);
    expect(await wk.runOnce()).toBe("failed");
    expect((await reversals(m.id)).map((r) => [r.kind, r.fault])).toEqual([["released", "none"], ["released", "none"]]);
    expect((await loadOrder(t.db, m.buyOrderId))?.status).toBe("stale");
    expect((await loadOrder(t.db, m.sellOrderId))?.status).toBe("stale");
    expect((await service.book("solana-devnet", w.asset.toBase58())).body).toMatchObject({ bids: [], asks: [] });
    expect(await wk.runOnce()).toBe("idle");
  });

  it("expired: both released; the order expiring with the match expires, a longer-lived one returns to the book", async () => {
    const m = await seedMatch({ expiresIn: 3600 });
    // Make the buy live longer than the match (the match expiry is the sell's).
    await t.pglite.query("alter table public.orders disable trigger orders_guard_update");
    await t.pglite.query("update public.orders set expires_at = expires_at + interval '1 day' where id = $1", [m.buyOrderId]);
    await t.pglite.query("alter table public.orders enable trigger orders_guard_update");
    const { service } = await serviceAndWorker({ check: async (needs) => needs.map(() => null) });
    expect((await service.failMatch({ match: m, fault: "expired", reason: "TEST: too close to expires_at", attempts: 0 })).status).toBe(200);
    expect(await loadOrder(t.db, m.sellOrderId)).toMatchObject({ status: "expired", cancelReason: "expired" });
    expect(await loadOrder(t.db, m.buyOrderId)).toMatchObject({ status: "open", releasedQuantity: 10n });
  });
});


describe("passkey-signed orders: trading allowance re-checked before settlement (W5, W7)", () => {
  const allowances = () => niaraAllowanceReader(w.rpc, { exchangeProgramId: PROGRAM_ID });
  let sellerKey: TestPasskey;
  beforeEach(() => {
    sellerKey = testPasskey();
  });
  /** The passkey seller's allowance on the asset (the match pulls 10). */
  const allowSeller = (over: { delegated?: bigint; expiresAt?: number; record?: boolean } = {}) =>
    setAllowance(w.rpc, {
      wallet: testWallet(sellerKey.publicKey).address,
      mint: w.asset,
      delegate: w.vault,
      balance: 900n,
      delegated: over.delegated ?? 10n,
      expiresAt: over.expiresAt ?? now() + 3600,
      ...(over.record !== undefined && { record: over.record }),
    });

  it("settles when the passkey side's allowance is valid past the deadline margin and covers its leg", async () => {
    allowSeller();
    await seedMatch({ passkeys: { seller: sellerKey } });
    const adapter = fakeAdapter();
    expect(await worker(adapter, { niaraAllowances: allowances() }).runOnce()).toBe("settled");
    expect(failures).toEqual([]);
  });

  it.each([
    ["has expired", () => now() - 1, /allowance_expired/],
    ["expires before the transaction can land (deadline margin 90 s)", () => now() + 60, /allowance_expires_first/],
  ])("fails the match, passkey side at fault, when its allowance %s", async (_why, expiresAt, reason) => {
    allowSeller({ expiresAt: expiresAt() });
    const m = await seedMatch({ passkeys: { seller: sellerKey } });
    const adapter = fakeAdapter();
    expect(await worker(adapter, { niaraAllowances: allowances() }).runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([]);
    expect(failures).toEqual([{ matchId: m.id, fault: "seller", reason: expect.stringMatching(reason) }]);
  });

  it.each([
    ["the leg is no longer delegated in full", { delegated: 9n }, /allowance_exceeded/],
    ["the delegation record is gone", { record: false }, /no trading allowance/],
  ])("fails it when %s", async (_why, over, reason) => {
    allowSeller(over);
    const m = await seedMatch({ passkeys: { seller: sellerKey } });
    expect(await worker(fakeAdapter(), { niaraAllowances: allowances() }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "seller", reason: expect.stringMatching(reason) }]);
  });

  it("checks only passkey-signed sides: an ed25519 buyer without a delegation record still settles", async () => {
    allowSeller();
    await seedMatch({ passkeys: { seller: sellerKey } }); // the buyer is an ed25519 order
    expect(await worker(fakeAdapter(), { niaraAllowances: allowances() }).runOnce()).toBe("settled");
  });

  it("a passkey-signed buyer without a delegation record is at fault", async () => {
    allowSeller();
    const buyerKey = testPasskey();
    // Its USDT account delegates enough to the vault, but no delegation record backs it.
    setAllowance(w.rpc, {
      wallet: testWallet(buyerKey.publicKey).address,
      mint: w.usdt,
      delegate: w.vault,
      balance: 10n ** 12n,
      delegated: 10n ** 12n,
      expiresAt: now() + 3600,
      record: false,
    });
    const m = await seedMatch({ passkeys: { buyer: buyerKey, seller: sellerKey } });
    expect(await worker(fakeAdapter(), { niaraAllowances: allowances() }).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "buyer", reason: expect.stringMatching(/buyer: no trading allowance/) }]);
  });

  it("retries, without failing the match, while the allowance cannot be read", async () => {
    allowSeller();
    await seedMatch({ passkeys: { seller: sellerKey } });
    const reader = allowances();
    let failOnce = true;
    const flaky = {
      rpcCallsPerRead: reader.rpcCallsPerRead,
      read: (wallet: string, mint: string) => {
        if (failOnce) {
          failOnce = false;
          return Promise.reject(new Error("RPC: 503 Service Unavailable"));
        }
        return reader.read(wallet, mint);
      },
    };
    expect(await worker(fakeAdapter(), { niaraAllowances: flaky }).runOnce()).toBe("settled");
    expect(sleeps).toHaveLength(1);
    expect(failures).toEqual([]);
  });
});

describe("passkey-signed orders: the signing passkey re-checked before settlement (W6)", () => {
  /** What failMatch was asked to cancel, by side wallet. */
  let asked: { wallet: string; publicKey: Uint8Array }[][];
  const workerW6 = (adapter: SettlementAdapter) =>
    worker(adapter, {
      failMatch: async (f) => {
        failures.push({ matchId: f.match.id, fault: f.fault, reason: f.reason });
        asked.push([...(f.passkeysRemoved ?? [])]);
        return { status: 200 };
      },
    });
  beforeEach(() => {
    asked = [];
  });

  it("settles while the signing passkey is still a device of the wallet, read on-chain every time", async () => {
    const key = testPasskey();
    await seedMatch({ passkeys: { seller: key } });
    const before = w.rpc.calls.filter((c) => c === "getAccounts").length;
    expect(await workerW6(fakeAdapter()).runOnce()).toBe("settled");
    expect(w.rpc.calls.filter((c) => c === "getAccounts").length).toBeGreaterThan(before);
    expect(failures).toEqual([]);
  });

  it("a removed passkey fails the match with its side at fault, asks to cancel its orders, and sends nothing", async () => {
    const key = testPasskey();
    const other = testPasskey();
    const m = await seedMatch({ passkeys: { seller: key } });
    // The wallet replaced the device: the signer is gone, another passkey remains.
    setWallet(w.rpc, testWallet(key.publicKey), [other.publicKey]);
    const adapter = fakeAdapter();
    expect(await workerW6(adapter).runOnce()).toBe("failed");
    expect(adapter.settleCalls).toEqual([]);
    expect(failures).toEqual([{ matchId: m.id, fault: "seller", reason: expect.stringMatching(/seller order is no longer a device.*passkey_removed/) }]);
    expect(asked).toEqual([[{ wallet: m.seller, publicKey: key.publicKey }]]);
  });

  it("both sides' passkeys removed: both at fault; a wallet that is no longer a Niara wallet counts as removed", async () => {
    const buyerKey = testPasskey();
    const sellerKey = testPasskey();
    const m = await seedMatch({ passkeys: { buyer: buyerKey, seller: sellerKey } });
    setWallet(w.rpc, testWallet(sellerKey.publicKey), [testPasskey().publicKey]);
    w.rpc.accounts.delete(testWallet(buyerKey.publicKey).address.toBase58());
    expect(await workerW6(fakeAdapter()).runOnce()).toBe("failed");
    expect(failures).toEqual([{ matchId: m.id, fault: "both", reason: expect.stringMatching(/seller and the buyer order/) }]);
    expect(asked[0]!.map((r) => r.wallet).sort()).toEqual([m.buyer, m.seller].sort());
  });

  // E4a3: the niara_wallet upgrade of 2026-12-16 (806-byte wallets; 313 and 534 still live).
  for (const layout of ["window", "day_counter", "legacy"] as const) {
    it(`settles a passkey order of a ${layout} wallet account (not taken as a removal)`, async () => {
      const key = testPasskey();
      await seedMatch({ passkeys: { seller: key } });
      setWallet(w.rpc, testWallet(key.publicKey), [key.publicKey], layout);
      expect(await workerW6(fakeAdapter()).runOnce()).toBe("settled");
      expect(failures).toEqual([]);
      expect(asked).toEqual([]);
    });
  }

  it("a Wallet account in a layout the engine does not know is retried, never taken as a removal", async () => {
    const key = testPasskey();
    await seedMatch({ passkeys: { seller: key } });
    const future = new Uint8Array(1_100);
    future.set(WALLET_DISCRIMINATOR, 0);
    const nw = testWallet(key.publicKey);
    w.rpc.set(nw.address, walletAccount(future));
    const adapter = fakeAdapter();
    const outcome = await workerW6(adapter).runOnce().catch(() => "left for the next run");
    expect(outcome).not.toBe("settled");
    expect(adapter.settleCalls).toEqual([]);
    expect(asked.flat()).toEqual([]);
    expect(failures.every((f) => !/passkey_removed/.test(f.reason))).toBe(true);
  });

  it("an RPC error while reading the wallet is retried, never taken as a removal", async () => {
    await seedMatch({ passkeys: { seller: testPasskey() } });
    w.rpc.failNextRead = new Error("RPC: 503 Service Unavailable");
    expect(await workerW6(fakeAdapter()).runOnce()).toBe("settled");
    expect(sleeps).toHaveLength(1);
    expect(failures).toEqual([]);
  });
});

describe("a chain whose sends are paused (rpc_untrusted, E4a3e)", () => {
  it("its matches are never sent: the drain skips them and writes nothing for them; a restart (the pause is per process) sends again", async () => {
    const a = fakeAdapter();
    const first = await seedMatch();
    const second = await seedMatch();
    let paused = true;
    const wk = worker(a, { sendsPaused: (chain) => paused && chain === "solana-devnet" });
    expect(await wk.drain()).toEqual(["paused", "paused"]);
    expect(a.settleCalls).toEqual([]);
    for (const m of [first, second]) expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "pending", status: null, txHash: null });
    paused = false;
    expect(await wk.drain()).toEqual(["settled", "settled"]);
    expect(a.settleCalls).toEqual([first.id, second.id]);
  });

  it("they are still read and checked: one past its deadline margin fails as expired, with nothing sent", async () => {
    const a = fakeAdapter();
    const expiring = await seedMatch({ expiresIn: 60 }); // inside the 90 s deadline margin
    expect(await worker(a, { sendsPaused: () => true }).runOnce()).toBe("failed");
    expect(failures.map((f) => [f.matchId, f.fault])).toEqual([[expiring.id, "expired"]]);
    expect(a.settleCalls).toEqual([]);
  });
});
