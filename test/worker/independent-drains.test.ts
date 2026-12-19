import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttemptState, SettlementAdapter, SignedAttempt } from "../../src/adapters/settlement-adapter.ts";
import type { ChainId } from "../../src/chains.ts";
import { asServiceRole, insertMatch, insertOrder } from "../../src/db/repository.ts";
import { loadSettlement } from "../../src/db/settlements.ts";
import { randomMatchId } from "../../src/engine/random-id.ts";
import type { Match } from "../../src/engine/types.ts";
import { SettlementWorker, dependsOn, type WorkerOptions, type WorkerResult } from "../../src/worker/worker.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";
import { DAY, EVM_ASSET, EVM_SETTLEMENT, EVM_USDT, SOL_ASSET, SOL_PROGRAM, SOL_USDT, patternedSolanaAddress } from "../intents/fixtures.ts";
import { signedOrder, signingEvmWallet, signingSolanaWallet } from "../helpers/signed-orders.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";

/**
 * E4a3f: a pending match never blocks other chains, nor the matches of its chain that do
 * not depend on it. PGlite with the real migrations (the kind trigger checks what the fake
 * adapters record), scripted fake adapters per chain. TESTNET ONLY: made-up transaction
 * ids, heights and nonces; signers generated per run; nothing touches a network.
 */

const SOL_ASSET_2 = patternedSolanaAddress(0x04);
const SOL_ASSET_3 = patternedSolanaAddress(0x05);
const EVM_ASSET_2 = "0x000000000000000000000000000000000000e002";
const now = () => Math.floor(Date.now() / 1000);
/** Each chain's settlement program in these tests (patterned test values, as in public.chains below). */
const PROGRAMS: Partial<Record<ChainId, string>> = { "solana-devnet": SOL_PROGRAM, "base-sepolia": EVM_SETTLEMENT };

let t: TestDb;
let seq = 0;
/** Every adapter call, in order, across chains: `settle:<id>`, `state:<id>`. */
let calls: string[];
let logs: { event: string; data: Record<string, unknown> | undefined }[];

interface FakeChain extends SettlementAdapter {
  settleCalls: string[];
  /** The state of a stored attempt; default pending (a halted chain). May hang. */
  state: (matchId: string) => Promise<AttemptState> | AttemptState;
  settled: Map<string, string>;
}

function fakeChain(chain: ChainId, kind: "solana" | "evm"): FakeChain {
  const signed = (txHash: string, n: number): SignedAttempt =>
    kind === "solana"
      ? { txHash, signedTx: Uint8Array.of(0x7e, 0x57), lastValidBlockHeight: 1_000 + n, evmNonce: null }
      : { txHash, signedTx: Uint8Array.of(0x7e, 0x57), lastValidBlockHeight: null, evmNonce: 10 + n };
  const a: FakeChain = {
    chain,
    settleCalls: [],
    settled: new Map(),
    state: () => ({ state: "pending", reason: "TEST: chain halted, no status" }),
    findSettlement: async (m) => a.settled.get(m.id) ?? null,
    settle: async (m, hooks) => {
      calls.push(`settle:${m.id}`);
      a.settleCalls.push(m.id);
      const txHash = `TEST-${chain}-TX-${a.settleCalls.length}`;
      await hooks?.onSigned?.(signed(txHash, a.settleCalls.length));
      await hooks?.onSent?.(txHash);
      a.settled.set(m.id, txHash);
      return { txHash, alreadySettled: false };
    },
    attemptState: async (m) => {
      calls.push(`state:${m.id}`);
      return a.state(m.id);
    },
    isListed: async () => true,
  };
  return a;
}

function worker(adapters: Partial<Record<ChainId, SettlementAdapter>>, over: Partial<WorkerOptions> = {}): SettlementWorker {
  return closeAfterTest(
    new SettlementWorker({
      db: t.db,
      adapters,
      niaraWallets: {
        passkeys: async () => {
          throw new Error("TEST: no passkey-signed order in these tests");
        },
        invalidate: () => undefined,
        passkeysOfMany: async () => new Map(),
      },
      settlementProgram: (chain) => PROGRAMS[chain] ?? null,
      failMatch: async () => ({ status: 200 }),
      clock: now,
      sleep: async () => undefined,
      maxAttempts: 3,
      backoffBaseMs: 0,
      backoffMaxMs: 0,
      deadlineMarginSecs: 60,
      log: (event, data) => void logs.push({ event, data }),
      ...over,
    }),
  );
}

/** A filled sell and buy order and their match, stored as the order service writes them. */
async function seed(chain: ChainId, asset: string, seller: string, buyer: string): Promise<Match> {
  const payment = chain === "solana-devnet" ? SOL_USDT : EVM_USDT.toLowerCase();
  const base = {
    chain,
    asset,
    quantity: 10n,
    lotSize: 1n,
    limitPrice: 25_000_000n,
    paymentAsset: payment,
    expiresAt: now() + DAY,
    intentVersion: 1,
    filledQuantity: 10n,
    status: "filled" as const,
  };
  const sell = await signedOrder({ ...base, id: randomUUID(), seq: ++seq, side: "sell" as const, wallet: seller, nonce: seq.toString(16).padStart(32, "0") }, PROGRAMS[chain]!);
  const buy = await signedOrder({ ...base, id: randomUUID(), seq: ++seq, side: "buy" as const, wallet: buyer, nonce: seq.toString(16).padStart(32, "0") }, PROGRAMS[chain]!);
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
    quantity: 10n,
    lotSize: 1n,
    price: 25_000_000n,
    paymentAmount: 250_000_000n,
    expiresAt: base.expiresAt,
  };
  await asServiceRole(t.db, async (tx) => {
    await insertOrder(tx, sell);
    await insertOrder(tx, buy);
    await insertMatch(tx, match, asset);
  });
  return match;
}

/** An attempt handed to the chain before (stored with its metadata), outcome unknown. */
async function inFlight(m: Match, txHash: string): Promise<void> {
  await t.pglite.query(`update public.matches set status = 'settling' where id = $1`, [m.id]);
  const solana = m.chain === "solana-devnet";
  await t.pglite.query(
    `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, signed_tx, last_valid_block_height, evm_nonce)
     values ($1, $2, 'submitted', 1, $3, '\\x7e57', $4, $5)`,
    [m.id, m.chain, txHash, solana ? 900 : null, solana ? null : 7],
  );
}

async function status(m: Match): Promise<string | undefined> {
  return (await loadSettlement(t.db, m.id))?.matchStatus;
}

const waiting = () => logs.filter((l) => l.event === "settlement_waiting").map((l) => [l.data!["matchId"], l.data!["behind"]]);
const count = (rs: WorkerResult[], r: WorkerResult) => rs.filter((x) => x === r).length;

let sol: string[];
let evm: string[];

afterEach(closeStarted);

beforeAll(async () => {
  t = await startPglite();
});

afterAll(async () => {
  await t.pglite.close();
});

beforeEach(async () => {
  await resetData(t.pglite);
  calls = [];
  logs = [];
  sol = await Promise.all(Array.from({ length: 8 }, () => signingSolanaWallet()));
  evm = Array.from({ length: 6 }, () => signingEvmWallet());
  await t.pglite.query(`update public.chains set settlement_program = $1 where id = 'solana-devnet'`, [SOL_PROGRAM]);
  await t.pglite.query(`update public.chains set settlement_program = $1 where id = 'base-sepolia'`, [EVM_SETTLEMENT]);
  await t.pglite.query(
    `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size) values
     ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1),
     ('solana-devnet', $2, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1),
     ('solana-devnet', $5, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1),
     ('base-sepolia', $3, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 0, 1),
     ('base-sepolia', $4, 'TEST-ISSUER', 'equity', 'approved', true, repeat('cd', 32), 0, 1)`,
    [SOL_ASSET, SOL_ASSET_2, EVM_ASSET.toLowerCase(), EVM_ASSET_2, SOL_ASSET_3],
  );
});

describe("dependsOn (E4a3f)", () => {
  const m = (chain: ChainId, asset: string, seller: string, buyer: string) => ({ chain, asset, seller, buyer }) as Match;
  it("Solana: a shared wallet (either side, either role) or the asset mint; nothing else", () => {
    const pending = m("solana-devnet", "ASSET-1", "WALLET-A", "WALLET-B");
    expect(dependsOn("solana", m("solana-devnet", "ASSET-2", "WALLET-A", "WALLET-C"), pending)).toBe(true);
    expect(dependsOn("solana", m("solana-devnet", "ASSET-2", "WALLET-C", "WALLET-A"), pending)).toBe(true); // seller now buys
    expect(dependsOn("solana", m("solana-devnet", "ASSET-2", "WALLET-B", "WALLET-C"), pending)).toBe(true);
    expect(dependsOn("solana", m("solana-devnet", "ASSET-1", "WALLET-C", "WALLET-D"), pending)).toBe(true);
    expect(dependsOn("solana", m("solana-devnet", "ASSET-2", "WALLET-C", "WALLET-D"), pending)).toBe(false);
  });
  it("EVM: every later match of the chain (operator nonce order); another chain never", () => {
    const pending = m("base-sepolia", "ASSET-1", "WALLET-A", "WALLET-B");
    expect(dependsOn("evm", m("base-sepolia", "ASSET-2", "WALLET-C", "WALLET-D"), pending)).toBe(true);
    expect(dependsOn("evm", m("tempo-testnet", "ASSET-1", "WALLET-A", "WALLET-B"), pending)).toBe(false);
    expect(dependsOn("solana", m("solana-devnet", "ASSET-1", "WALLET-A", "WALLET-B"), { ...pending, chain: "base-sepolia" })).toBe(false);
  });
});

describe("a pending match never blocks other chains or unrelated matches (E4a3f)", () => {
  it("Solana halted: its pending match is skipped, EVM settles, the unrelated Solana match settles, dependents wait; resumed, the pending one is read first and settles, then its dependents; nothing is sent twice", async () => {
    const [A, B, C, D, E, F, G, H] = sol as [string, string, string, string, string, string, string, string];
    const s1 = await seed("solana-devnet", SOL_ASSET, A, B); // its attempt is in flight on a halted chain
    const s2 = await seed("solana-devnet", SOL_ASSET_2, A, C); // shares wallet A with s1
    const e1 = await seed("base-sepolia", EVM_ASSET.toLowerCase(), evm[0]!, evm[1]!);
    const s3 = await seed("solana-devnet", SOL_ASSET, D, E); // shares the asset mint with s1
    const s4 = await seed("solana-devnet", SOL_ASSET_3, F, G); // unrelated: no wallet, no mint in common with s1, s2, s3
    const s5 = await seed("solana-devnet", SOL_ASSET_2, H, C); // shares wallet C with s2, which waits
    const e2 = await seed("base-sepolia", EVM_ASSET_2, evm[2]!, evm[3]!);
    await inFlight(s1, "TEST-SOL-IN-FLIGHT");
    const solana = fakeChain("solana-devnet", "solana");
    const base = fakeChain("base-sepolia", "evm");
    const wk = worker({ "solana-devnet": solana, "base-sepolia": base });

    const first = await wk.drain();
    expect(count(first, "pending")).toBe(1);
    expect(count(first, "waiting")).toBe(3);
    expect(count(first, "settled")).toBe(3);
    expect(base.settleCalls).toEqual([e1.id, e2.id]);
    expect(solana.settleCalls).toEqual([s4.id]);
    expect(waiting()).toEqual([
      [s2.id, s1.id],
      [s3.id, s1.id],
      [s5.id, s2.id],
    ]);
    for (const m of [e1, e2, s4]) expect(await status(m)).toBe("settled");
    expect(await loadSettlement(t.db, s1.id)).toMatchObject({ matchStatus: "settling", status: "submitted", txHash: "TEST-SOL-IN-FLIGHT" });
    for (const m of [s2, s3, s5]) expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "pending", status: null });

    // Still halted at the next poll: the same, and nothing new is sent.
    calls = [];
    expect(count(await wk.drain(), "waiting")).toBe(3);
    expect(calls).toEqual([`state:${s1.id}`]);

    // The chain resumes: the attempt landed. s1 is read first (it kept its place), then its dependents settle in seq order.
    solana.state = () => ({ state: "landed", txHash: "TEST-SOL-IN-FLIGHT" });
    calls = [];
    expect(await wk.drain()).toEqual(["settled", "settled", "settled", "settled"]);
    expect(calls).toEqual([`state:${s1.id}`, `settle:${s2.id}`, `settle:${s3.id}`, `settle:${s5.id}`]);
    expect(await loadSettlement(t.db, s1.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: "TEST-SOL-IN-FLIGHT" });
    for (const m of [s2, s3, s5]) expect(await status(m)).toBe("settled");
    // Never twice: s1 was never sent again, every other match exactly once.
    const all = [...solana.settleCalls, ...base.settleCalls];
    expect(all).not.toContain(s1.id);
    expect(new Set(all).size).toBe(all.length);
    expect(await wk.drain()).toEqual([]);
  });

  it("EVM: a pending attempt holds back every later match of its chain (operator nonce order), never another chain's", async () => {
    const [A, B, C, D] = sol as [string, string, string, string];
    const e1 = await seed("base-sepolia", EVM_ASSET.toLowerCase(), evm[0]!, evm[1]!);
    const e2 = await seed("base-sepolia", EVM_ASSET_2, evm[2]!, evm[3]!); // unrelated, same chain
    const s1 = await seed("solana-devnet", SOL_ASSET, A, B);
    const s2 = await seed("solana-devnet", SOL_ASSET_2, C, D);
    await inFlight(e1, `0x${"e1".repeat(32)}`);
    const solana = fakeChain("solana-devnet", "solana");
    const base = fakeChain("base-sepolia", "evm");
    const wk = worker({ "solana-devnet": solana, "base-sepolia": base });
    await wk.drain();
    expect(base.settleCalls).toEqual([]);
    expect(waiting()).toEqual([[e2.id, e1.id]]);
    expect(solana.settleCalls).toEqual([s1.id, s2.id]);

    base.state = () => ({ state: "landed", txHash: `0x${"e1".repeat(32)}` });
    expect(await wk.drain()).toEqual(["settled", "settled"]);
    expect(base.settleCalls).toEqual([e2.id]);
    expect(await status(e1)).toBe("settled");
  });

  it("each chain polls on its own: while the Solana RPC hangs, EVM matches added later keep settling; Solana resumes when it answers", async () => {
    const [A, B] = sol as [string, string];
    const s1 = await seed("solana-devnet", SOL_ASSET, A, B);
    await inFlight(s1, "TEST-SOL-IN-FLIGHT");
    let release!: (s: AttemptState) => void;
    const hung = new Promise<AttemptState>((resolve) => {
      release = resolve;
    });
    const solana = fakeChain("solana-devnet", "solana");
    solana.state = () => hung; // the RPC never answers until released
    const base = fakeChain("base-sepolia", "evm");
    const wk = worker({ "solana-devnet": solana, "base-sepolia": base });
    wk.start(10);

    const e1 = await seed("base-sepolia", EVM_ASSET.toLowerCase(), evm[0]!, evm[1]!);
    await vi.waitFor(async () => expect(await status(e1)).toBe("settled"), { timeout: 5_000, interval: 10 });
    const e2 = await seed("base-sepolia", EVM_ASSET_2, evm[2]!, evm[3]!);
    await vi.waitFor(async () => expect(await status(e2)).toBe("settled"), { timeout: 5_000, interval: 10 });
    expect(calls.filter((c) => c === `state:${s1.id}`)).toHaveLength(1); // one Solana drain, still waiting on its RPC
    expect(await status(s1)).toBe("settling");

    release({ state: "landed", txHash: "TEST-SOL-IN-FLIGHT" });
    await vi.waitFor(async () => expect(await status(s1)).toBe("settled"), { timeout: 5_000, interval: 10 });
    expect(solana.settleCalls).toEqual([]);
    expect(base.settleCalls).toEqual([e1.id, e2.id]);
    await wk.close(5_000);
  });

  it("an unreachable chain (every read fails) is pending for this poll: its dependents wait, the other chain settles", async () => {
    const [A, B, C] = sol as [string, string, string];
    const s1 = await seed("solana-devnet", SOL_ASSET, A, B);
    const s2 = await seed("solana-devnet", SOL_ASSET_2, A, C);
    const e1 = await seed("base-sepolia", EVM_ASSET.toLowerCase(), evm[0]!, evm[1]!);
    const solana = fakeChain("solana-devnet", "solana");
    solana.findSettlement = async () => {
      throw new Error("TEST: RPC 503");
    };
    const base = fakeChain("base-sepolia", "evm");
    const wk = worker({ "solana-devnet": solana, "base-sepolia": base });
    const results = await wk.drain();
    expect(count(results, "pending")).toBe(1);
    expect(count(results, "waiting")).toBe(1);
    expect(waiting()).toEqual([[s2.id, s1.id]]);
    expect(await status(e1)).toBe("settled");
    expect(solana.settleCalls).toEqual([]);
    expect(logs.filter((l) => l.event === "settlement_attempt" && l.data!["outcome"] === "unresolved")).toHaveLength(1);
  });
});
