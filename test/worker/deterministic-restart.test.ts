import { randomUUID } from "node:crypto";
import { base58 } from "@scure/base";
import { VersionedTransaction } from "@solana/web3.js";
import { bytesToHex, getAddress, keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EvmSettlementAdapter, REPLACEMENT_BUMP_PCT, feesOfSigned, type EvmAdapterOptions } from "../../src/adapters/evm-adapter.ts";
import { RpcIdGuard } from "../../src/adapters/rpc-id-guard.ts";
import type { SentAttempt, SettlementAdapter } from "../../src/adapters/settlement-adapter.ts";
import { SolanaSettlementAdapter } from "../../src/adapters/solana-adapter.ts";
import type { ChainId } from "../../src/chains.ts";
import type { Database, Queryable } from "../../src/db/database.ts";
import { asServiceRole, insertMatch, insertOrder } from "../../src/db/repository.ts";
import { loadSettlement, nextMatchToSettle, setMatchStatus, writeSettlement } from "../../src/db/settlements.ts";
import { uuidToBytes } from "../../src/engine/ids.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { Match } from "../../src/engine/types.ts";
import { connectEvm, type EvmClient } from "../../src/evm/client.ts";
import type { SettlementEvmChain } from "../../src/evm/settings.ts";
import { createApp } from "../../src/service/http.ts";
import { OrderService } from "../../src/service/order-service.ts";
import { pdas } from "../../src/solana/accounts.ts";
import { PROGRAM_ID } from "../../src/solana/idl.ts";
import { niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { SettlementWorker, type WorkerOptions } from "../../src/worker/worker.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { MockEvmChain, T } from "../evm/mock-chain.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";
import { signedOrder, signingEvmWallet, signingKeypair } from "../helpers/signed-orders.ts";
import { mockRpc } from "../solana/mock-rpc.ts";
import { world, type World } from "../solana/world.ts";

/**
 * E4a3e: whether a settlement attempt is final is decided from chain data only (Solana
 * block height, EVM nonce), never from the wall clock, and from what the database
 * stored before the broadcast (signed bytes, last valid block height, nonce). The real
 * worker and the real adapters, on PGlite, over mocked chains. The worker's clock is
 * moved on purpose (`clockAhead`): it must change nothing about an attempt's state.
 *
 * TESTNET ONLY: mocked chains, keys generated per run, patterned addresses and ids.
 */

let t: TestDb;
let seq = 0;
let failures: string[];
let landings: { matchId: string; txHash: string; slot: bigint }[];
let lines: { event: string; data: Record<string, unknown> | undefined }[];
/** Seconds the worker's wall clock runs ahead of the real one. */
let clockAhead: number;
const now = () => Math.floor(Date.now() / 1000);
/** Each chain's settlement program here (public.chains is set to these in each describe). */
const PROGRAMS: Partial<Record<ChainId, string>> = { "solana-devnet": PROGRAM_ID.toBase58(), "base-sepolia": getAddress(T.settlement) };
/** The EVM seller and buyer: test keys generated per run, so their intents are really signed. */
const EVM_SELLER = signingEvmWallet();
const EVM_BUYER = signingEvmWallet();
const HOUR = 3_600;

/** A worker that is never closed: the one a test "kills" in its send (a dead process never writes again). */
function rawWorker(
  chain: ChainId,
  adapter: SettlementAdapter,
  landingSlot: (txHash: string) => Promise<bigint | null>,
  over: Partial<WorkerOptions> = {},
): SettlementWorker {
  return new SettlementWorker({
    db: t.db,
    adapters: { [chain]: adapter },
    niaraWallets: niaraWalletDirectory(mockRpc(), { ttlMs: 0, nowMs: Date.now }),
    settlementProgram: (c) => PROGRAMS[c] ?? null,
    failMatch: async (f) => {
      failures.push(`${f.match.id}: ${f.reason}`);
      return { status: 200 };
    },
    onSettled: async (match, txHash) => {
      const slot = await landingSlot(txHash);
      if (slot === null) return { recorded: false, why: "TEST: no slot yet" };
      landings.push({ matchId: match.id, txHash, slot });
      return { recorded: true, slot };
    },
    clock: () => now() + clockAhead,
    sleep: async () => undefined,
    maxAttempts: 2,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    deadlineMarginSecs: 90,
    log: (event, data) => void lines.push({ event, data }),
    ...over,
  });
}

/** A worker closed (its work drained) after the test. */
function newWorker(...args: Parameters<typeof rawWorker>): SettlementWorker {
  return closeAfterTest(rawWorker(...args));
}

/** A killed process: its worker is left hanging in the send; this waits until it got there. */
async function killDuringSend(worker: SettlementWorker, reached: () => boolean): Promise<void> {
  void worker.runOnce().catch(() => undefined);
  for (let i = 0; i < 500 && !reached(); i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(reached()).toBe(true);
  await new Promise((r) => setTimeout(r, 20));
}

async function seed(chain: ChainId, m: Omit<Match, "id" | "sequence" | "buyOrderId" | "sellOrderId" | "makerOrderId">, storedAsset: string): Promise<Match> {
  const base = {
    chain,
    asset: storedAsset,
    quantity: m.quantity,
    lotSize: m.lotSize,
    limitPrice: m.price,
    paymentAsset: m.paymentAsset,
    expiresAt: m.expiresAt,
    intentVersion: 1,
    filledQuantity: m.quantity,
    status: "filled" as const,
  };
  const sell = await signedOrder({ ...base, id: randomUUID(), seq: ++seq, side: "sell" as const, wallet: m.seller, nonce: seq.toString(16).padStart(32, "0") }, PROGRAMS[chain]!);
  const buy = await signedOrder({ ...base, id: randomUUID(), seq: ++seq, side: "buy" as const, wallet: m.buyer, nonce: seq.toString(16).padStart(32, "0") }, PROGRAMS[chain]!);
  const match: Match = { ...m, id: randomUUID(), sequence: seq, buyOrderId: buy.id, sellOrderId: sell.id, makerOrderId: sell.id };
  await asServiceRole(t.db, async (tx) => {
    await insertOrder(tx, sell);
    await insertOrder(tx, buy);
    await insertMatch(tx, match, storedAsset);
  });
  return match;
}

/** A `submitted` row as the code before E4a3e wrote it: the attempt's id only, no bytes, height or nonce. */
async function legacyRow(match: Match, txHash: string): Promise<void> {
  await asServiceRole(t.db, async (tx) => {
    await setMatchStatus(tx, match.id, "settling");
    await writeSettlement(tx, { matchId: match.id, chain: match.chain, status: "submitted", attempts: 1, txHash, error: null });
  });
}

/**
 * `db`, except that the one-statement write of a signed attempt (recordSignedAttempt) is
 * refused while `refuse(txHash)` says so: the database failing right before a broadcast.
 */
function refusingSignedWrites(db: Database, refuse: (txHash: string) => boolean): Database {
  const guard = (tx: Queryable): Queryable => ({
    query: <T>(sql: string, params?: readonly unknown[]) =>
      sql.includes("decode($5, 'hex')") && refuse(String(params?.[3])) ? Promise.reject(new Error("TEST: the database refused the write")) : tx.query<T>(sql, params),
  });
  return { serialized: true, query: (sql, params) => db.query(sql, params), transaction: (fn) => db.transaction((tx) => fn(guard(tx))), close: () => db.close() };
}

async function stored(chain: ChainId): Promise<SentAttempt> {
  return (await asServiceRole(t.db, (tx) => nextMatchToSettle(tx, [chain])))!.lastAttempt!;
}

const traces = (outcome: string) => lines.filter((l) => l.event === "settlement_attempt" && l.data?.["outcome"] === outcome).map((l) => l.data!);

beforeAll(async () => {
  t = await startPglite();
});

afterEach(closeStarted);

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  await resetData(t.pglite);
  failures = [];
  landings = [];
  lines = [];
  clockAhead = 0;
});

describe("Solana: final by block height only", () => {
  let w: World;
  let m: Match;

  function land(signature: string, slot: number): void {
    w.rpc.set(pdas().settlementRecord(uuidToBytes(m.id)), { owner: PROGRAM_ID, lamports: 695_960, data: new Uint8Array(9) });
    w.rpc.signaturesFor.set(pdas().settlementRecord(uuidToBytes(m.id)).toBase58(), [signature]);
    w.rpc.statuses.set(signature, { err: null, confirmationStatus: "confirmed", slot });
  }
  const signatureOf = (tx: VersionedTransaction) => base58.encode(tx.signatures[0]!);
  const solanaSlot = async (signature: string) => {
    const st = await w.rpc.getSignatureStatus(signature);
    return st?.slot === undefined ? null : BigInt(st.slot);
  };
  const adapter = () => SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator, log: (event, data) => void lines.push({ event, data }) });

  beforeEach(async () => {
    w = world();
    signingKeypair(w.seller);
    signingKeypair(w.buyer);
    delete w.rpc.onSend; // a send lands only when the test says so
    await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`, [PROGRAM_ID.toBase58(), w.usdt.toBase58()]);
    await t.pglite.query(
      `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
       values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1)`,
      [w.asset.toBase58()],
    );
    m = await seed("solana-devnet", { ...w.match(), expiresAt: now() + 3 * HOUR }, w.asset.toBase58());
  });

  it("a halted chain (block height frozen) while the clock runs 1 hour ahead: still pending, nothing new sent, never failed; past its last valid height: failed, then exactly one new send", async () => {
    w.rpc.confirmResults = [new Error("TEST: confirmation timed out"), { err: null }];
    const wk = newWorker("solana-devnet", await adapter(), solanaSlot);
    expect(await wk.runOnce()).toBe("pending");
    expect(w.rpc.sent).toHaveLength(1);
    const first = signatureOf(w.rpc.sent[0]!);
    expect(await stored("solana-devnet")).toMatchObject({ txHash: first, lastValidBlockHeight: 1000 });

    clockAhead = HOUR; // finalized block height stays 900
    for (let i = 0; i < 3; i += 1) expect(await wk.runOnce()).toBe("pending");
    expect(w.rpc.sent).toHaveLength(1);
    expect(w.rpc.resent.length).toBeGreaterThan(0);
    for (const bytes of w.rpc.resent) expect(signatureOf(VersionedTransaction.deserialize(bytes))).toBe(first);
    expect(failures).toEqual([]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settling", status: "submitted", txHash: first });

    w.rpc.finalizedHeight = 1001; // past 1000: the attempt can never land
    w.rpc.onSend = (tx) => land(signatureOf(tx), 5_150);
    expect(await wk.runOnce()).toBe("settled");
    expect(w.rpc.sent).toHaveLength(2);
    const second = signatureOf(w.rpc.sent[1]!);
    expect(second).not.toBe(first);
    expect(traces("not_landed")).toEqual([expect.objectContaining({ txHash: first, reason: expect.stringMatching(/finalized block height 1001 passed its last valid 1000/) })]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: second });
    expect(landings).toEqual([{ matchId: m.id, txHash: second, slot: 5_150n }]);
    expect(failures).toEqual([]);
  });

  it("killed after recording, before the node got it: the restart broadcasts the stored bytes, which land with the recorded signature; no new transaction is ever built", async () => {
    w.rpc.freezeOnSend = "before";
    await killDuringSend(rawWorker("solana-devnet", await adapter(), solanaSlot), () => w.rpc.calls.filter((c) => c === "send").length === 1);
    expect(w.rpc.sent).toHaveLength(0);
    const recorded = await stored("solana-devnet");

    delete w.rpc.freezeOnSend;
    w.rpc.onResend = (tx) => land(signatureOf(tx), 5_151);
    clockAhead = HOUR;
    const restarted = newWorker("solana-devnet", await adapter(), solanaSlot);
    expect(await restarted.runOnce()).toBe("pending"); // the stored bytes are broadcast again and land (E4a3f: read on the next run)
    expect(await restarted.runOnce()).toBe("already_settled");
    expect(w.rpc.sent).toHaveLength(0);
    expect(w.rpc.resent).toEqual([recorded.signedTx]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: recorded.txHash });
    expect(landings).toEqual([{ matchId: m.id, txHash: recorded.txHash, slot: 5_151n }]);
    expect(failures).toEqual([]);
  });

  it("the signed attempt cannot be recorded: nothing is broadcast; the next round records it, then sends it once", async () => {
    const sendsAtRefusal: number[] = [];
    const db = refusingSignedWrites(t.db, () => {
      if (sendsAtRefusal.length > 0) return false;
      sendsAtRefusal.push(w.rpc.calls.filter((c) => c === "send").length);
      return true;
    });
    w.rpc.onSend = (tx) => land(signatureOf(tx), 5_153);
    expect(await newWorker("solana-devnet", await adapter(), solanaSlot, { db }).runOnce()).toBe("settled");
    expect(sendsAtRefusal).toEqual([0]); // refused before any broadcast
    expect(w.rpc.calls.filter((c) => c === "send")).toHaveLength(1);
    expect(w.rpc.resent).toHaveLength(0);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", txHash: signatureOf(w.rpc.sent[0]!) });
  });

  it("a legacy row (no stored height): bounded by H0 = the confirmed height at first sight (logged legacy_attempt), final once the finalized height passes H0 + 150, whatever the clock", async () => {
    await legacyRow(m, "TEST-LEGACY-SIGNATURE");
    w.rpc.confirmedHeight = 950;
    w.rpc.onSend = (tx) => land(signatureOf(tx), 5_152);
    const wk = newWorker("solana-devnet", await adapter(), solanaSlot);
    expect(await wk.runOnce()).toBe("pending");
    expect(lines.filter((l) => l.event === "legacy_attempt")).toEqual([
      { event: "legacy_attempt", data: expect.objectContaining({ level: "warn", chain: "solana-devnet", txHash: "TEST-LEGACY-SIGNATURE", h0: 950, lastValidAtMost: 1100 }) },
    ]);
    clockAhead = HOUR;
    w.rpc.confirmedHeight = 2_000; // H0 is fixed at first sight in this process
    w.rpc.finalizedHeight = 1100;
    expect(await wk.runOnce()).toBe("pending");
    expect(w.rpc.sent).toHaveLength(0);
    expect(w.rpc.resent).toHaveLength(0); // no stored bytes to send again
    expect(failures).toEqual([]);

    w.rpc.finalizedHeight = 1101;
    expect(await wk.runOnce()).toBe("settled");
    expect(w.rpc.sent).toHaveLength(1);
    expect(traces("not_landed")).toEqual([expect.objectContaining({ txHash: "TEST-LEGACY-SIGNATURE", reason: expect.stringMatching(/its bound H0 \+ 150 = 1100/) })]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", txHash: signatureOf(w.rpc.sent[0]!) });
  });
});

describe("EVM (Base Sepolia): final by nonce only", () => {
  let chain: MockEvmChain;
  let client: EvmClient;
  let operator: PrivateKeyAccount;
  let m: Match;
  const SHARE = 10n ** 18n;
  const USDT = 1_000_000n;
  const bumped = (fee: bigint) => (fee * (100n + REPLACEMENT_BUMP_PCT) + 99n) / 100n;

  const settings = (): SettlementEvmChain => ({
    chain: "base-sepolia",
    evmChainId: 84532,
    deployed: true,
    reviewed: true,
    contracts: { listingRegistry: getAddress(T.registry), cashbackDistributor: getAddress(T.distributor) },
    settlement: getAddress(T.settlement),
    quoteAsset: getAddress(T.usdt),
    operator: operator.address,
    fromBlock: 1n,
    gas: { pricing: "eip1559", multiplierPct: 130, maxGasPerTx: null, feeToken: null },
    explorer: null,
    lotSizes: {},
  });
  const adapter = (over: Partial<EvmAdapterOptions> = {}) =>
    EvmSettlementAdapter.create({
      client,
      settings: settings(),
      operator,
      receiptTimeoutMs: 60,
      receiptPollMs: 5,
      logChunk: 1_000n,
      replaceAfterBlocks: 5,
      log: (event, data) => void lines.push({ event, data }),
      ...over,
    });
  const evmSlot = async (hash: string) => (await client.getTransactionReceipt({ hash: hash as Hex })).blockNumber;
  const seedEvm = () =>
    seed(
      "base-sepolia",
      {
        chain: "base-sepolia",
        asset: getAddress(T.equity),
        paymentAsset: getAddress(T.usdt),
        buyer: EVM_BUYER,
        seller: EVM_SELLER,
        takerSide: "buy",
        quantity: 10n * SHARE,
        lotSize: SHARE,
        price: 25n * USDT,
        paymentAmount: 250n * USDT,
        expiresAt: now() + 3 * HOUR,
      },
      T.equity,
    );

  beforeEach(async () => {
    operator = privateKeyToAccount(generatePrivateKey());
    chain = new MockEvmChain(84532);
    // The chain's clock is the real one, never the worker's (clockAhead): settle checks its deadline against it.
    chain.genesisTime = BigInt(now()) - chain.block;
    chain.operators.add(operator.address.toLowerCase());
    chain.nativeBalances.set(operator.address.toLowerCase(), 10n ** 18n);
    chain.fund(T.equity, EVM_SELLER, 100n * SHARE);
    chain.fund(T.usdt, EVM_BUYER, 1_000n * USDT);
    chain.approve(T.equity, EVM_SELLER, T.settlement, 50n * SHARE);
    chain.approve(T.usdt, EVM_BUYER, T.settlement, 1_000n * USDT);
    client = await connectEvm("base-sepolia", chain.transport());
    await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'base-sepolia'`, [T.settlement, T.usdt]);
    await t.pglite.query(
      `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
       values ('base-sepolia', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 18, $2)`,
      [T.equity, SHARE.toString()],
    );
    m = await seedEvm();
  });

  it("dropped by the node, the clock 1 hour ahead: the stored bytes are broadcast again (same hash, same nonce) and mined; never a second transaction", async () => {
    chain.holdReceipts = true;
    const wk = newWorker("base-sepolia", await adapter(), evmSlot);
    expect(await wk.runOnce()).toBe("pending");
    const recorded = await stored("base-sepolia");
    expect(recorded.evmNonce).toBe(0);
    chain.forget(recorded.txHash as Hex);
    clockAhead = HOUR;
    const restarted = newWorker("base-sepolia", await adapter(), evmSlot);
    expect(await restarted.runOnce()).toBe("pending");
    expect(chain.sent().map((tx) => tx.hash)).toEqual([recorded.txHash]); // known again: the same transaction
    chain.release();
    expect(await restarted.runOnce()).toBe("already_settled");
    expect(chain.sent().map((tx) => tx.hash)).toEqual([recorded.txHash]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: recorded.txHash });
    expect(failures).toEqual([]);
  });

  it("stuck past EVM_REPLACE_AFTER_BLOCKS as the next nonce: replaced with the same nonce and both fees +15%, recorded before its broadcast, not a new attempt; the replacement settles", async () => {
    chain.holdReceipts = true;
    const wk = newWorker("base-sepolia", await adapter(), evmSlot);
    expect(await wk.runOnce()).toBe("pending");
    const original = await stored("base-sepolia");
    chain.advance(4);
    expect(await wk.runOnce()).toBe("pending");
    expect(traces("replaced")).toEqual([]);
    chain.advance(1);
    expect(await wk.runOnce()).toBe("pending");
    const replacement = await stored("base-sepolia");
    expect(replacement.txHash).not.toBe(original.txHash);
    expect(replacement.evmNonce).toBe(original.evmNonce);
    const before = feesOfSigned(bytesToHex(original.signedTx!));
    expect(feesOfSigned(bytesToHex(replacement.signedTx!))).toEqual({ cap: bumped(before.cap), tip: bumped(before.tip) });
    expect(traces("replaced")).toEqual([expect.objectContaining({ txHash: replacement.txHash, replaces: original.txHash, cancel: false, attempt: 1 })]);
    expect(chain.replaced.map((tx) => tx.hash)).toEqual([original.txHash]);
    expect(chain.sent().map((tx) => tx.hash)).toEqual([replacement.txHash]);
    expect((await loadSettlement(t.db, m.id))!.attempts).toBe(1);

    chain.release();
    expect(await wk.runOnce()).toBe("already_settled");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: replacement.txHash, attempts: 1 });
    expect(failures).toEqual([]);
  });

  it("stuck when the match can no longer land before expires_at: the replacement is a cancellation (same nonce); once mined the match fails as expired and never settles", async () => {
    chain.holdReceipts = true;
    const wk = newWorker("base-sepolia", await adapter(), evmSlot);
    expect(await wk.runOnce()).toBe("pending");
    const original = await stored("base-sepolia");
    chain.advance(5);
    clockAhead = m.expiresAt - now() - 60; // 60 s left: inside the 90 s deadline margin
    expect(await wk.runOnce()).toBe("pending");
    const cancel = await stored("base-sepolia");
    expect(cancel.evmNonce).toBe(original.evmNonce);
    expect(traces("replaced")).toEqual([expect.objectContaining({ replaces: original.txHash, cancel: true })]);
    expect(chain.sent()).toMatchObject([{ hash: cancel.txHash, to: operator.address, data: "0x" }]);
    chain.release();
    expect(await wk.runOnce()).toBe("failed");
    expect(failures).toEqual([`${m.id}: too close to expires_at to settle in time (< 90 s left)`]);
    expect(await (await adapter()).findSettlement(m)).toBeNull();
  });

  it("the nonce mined by another transaction, no receipt for ours: failed, then exactly one new send (the next nonce)", async () => {
    chain.holdReceipts = true;
    const wk = newWorker("base-sepolia", await adapter(), evmSlot);
    expect(await wk.runOnce()).toBe("pending");
    const original = await stored("base-sepolia");
    chain.mineOtherWithNonce(operator.address, 0);
    chain.holdReceipts = false;
    expect(await wk.runOnce()).toBe("settled");
    expect(traces("not_landed")).toEqual([expect.objectContaining({ txHash: original.txHash, reason: expect.stringMatching(/nonce 0 was used by another transaction/) })]);
    expect(chain.dropped.map((tx) => tx.hash)).toEqual([original.txHash]);
    expect(chain.sent().map((tx) => tx.nonce)).toEqual([1]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", txHash: chain.sent()[0]!.hash });
  });

  it("a legacy row (no stored nonce) unknown to the node: bounded by P0 (logged legacy_attempt), pending whatever the clock; stuck, it is replaced at nonce P0", async () => {
    const legacyHash = `0x${"1e".repeat(32)}`;
    await legacyRow(m, legacyHash);
    const wk = newWorker("base-sepolia", await adapter(), evmSlot);
    expect(await wk.runOnce()).toBe("pending");
    expect(lines.filter((l) => l.event === "legacy_attempt")).toEqual([
      { event: "legacy_attempt", data: expect.objectContaining({ level: "warn", txHash: legacyHash, p0: 0, nonce: 0, source: "pending_count" }) },
    ]);
    clockAhead = HOUR;
    expect(await wk.runOnce()).toBe("pending");
    expect(chain.count("eth_sendRawTransaction")).toBe(0);
    expect(failures).toEqual([]);

    chain.advance(5);
    expect(await wk.runOnce()).toBe("pending"); // replaced at nonce P0 and mined at once (E4a3f: read on the next run)
    expect(await wk.runOnce()).toBe("already_settled");
    expect(traces("replaced")).toEqual([expect.objectContaining({ replaces: legacyHash, cancel: false })]);
    expect(chain.sent().map((tx) => tx.nonce)).toEqual([0]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", txHash: chain.sent()[0]!.hash });
  });

  it("the signed attempt cannot be recorded: nothing is broadcast, its nonce stays free; the next round records and sends it once", async () => {
    const refused: string[] = [];
    const db = refusingSignedWrites(t.db, (txHash) => {
      if (refused.length > 0) return false;
      refused.push(`${txHash} after ${chain.count("eth_sendRawTransaction")} sends`);
      return true;
    });
    expect(await newWorker("base-sepolia", await adapter(), evmSlot, { db }).runOnce()).toBe("settled");
    expect(refused).toEqual([expect.stringMatching(/^0x[0-9a-f]{64} after 0 sends$/)]);
    expect(chain.count("eth_sendRawTransaction")).toBe(1);
    expect(chain.sent().map((tx) => tx.nonce)).toEqual([0]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", txHash: chain.sent()[0]!.hash });
  });

  it("the RPC answers wrong hashes: ours is recorded, the RPC's never stored; no new send for them; after 3 the chain's sends pause (the next match is left as it is) and /health shows it", async () => {
    const guard = new RpcIdGuard({ log: (event, data) => void lines.push({ event, data }), rpcHosts: { "base-sepolia": "rpc.test.invalid" } });
    const matches = [m, await seedEvm(), await seedEvm(), await seedEvm()];
    chain.wrongHashAnswers = 3;
    const wk = newWorker("base-sepolia", await adapter({ rpcIds: guard }), evmSlot, { sendsPaused: (c) => guard.paused(c) });
    expect(await wk.drain()).toEqual(["already_settled", "already_settled", "already_settled", "paused"]);
    const sent = chain.sent().map((tx) => tx.hash);
    expect(sent).toHaveLength(3); // one transaction per match: none sent again
    for (const [i, match] of matches.slice(0, 3).entries()) {
      expect(await loadSettlement(t.db, match.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: sent[i] });
    }
    expect(await loadSettlement(t.db, matches[3]!.id)).toMatchObject({ matchStatus: "pending", status: null });
    const theirs = sent.map((h) => keccak256(h as Hex));
    const rows = await t.pglite.query<{ tx_hash: string | null; error: string | null }>("select tx_hash, error from public.settlements");
    for (const r of rows.rows) for (const h of theirs) expect(`${r.tx_hash} ${r.error}`).not.toContain(h.slice(2));
    expect(lines.filter((l) => l.event === "rpc_id_mismatch").map((l) => [l.data!["expected"], l.data!["returned"], l.data!["rpcHost"]])).toEqual(
      sent.map((h, i) => [h, theirs[i], "rpc.test.invalid"]),
    );
    expect(lines.filter((l) => l.event === "settlement_paused")).toEqual([
      { event: "settlement_paused", data: expect.objectContaining({ level: "error", chain: "base-sepolia", reason: "rpc_untrusted", idMismatches: 3 }) },
    ]);

    const service = closeAfterTest(
      await OrderService.start({
        db: t.db,
        clock: now,
        newOrderId: randomUUID,
        newMatchId: randomMatchId,
        settlementMarginSecs: 60,
        maxOpenOrdersPerWallet: 50,
        onFatal: (e) => {
          throw e;
        },
      }),
    );
    const app = createApp(service, { maxBodyBytes: 4096, settlementRpc: () => guard.health() });
    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", settlementRpc: { "base-sepolia": { idMismatches: 3, paused: true } } });
    expect((await app.request("/v1/markets")).status).toBe(200); // reads unchanged
  });
});
