import { randomUUID } from "node:crypto";
import { base58 } from "@scure/base";
import { VersionedTransaction } from "@solana/web3.js";
import { bytesToHex, getAddress, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EvmSettlementAdapter } from "../../src/adapters/evm-adapter.ts";
import type { SettlementAdapter } from "../../src/adapters/settlement-adapter.ts";
import { SolanaSettlementAdapter } from "../../src/adapters/solana-adapter.ts";
import type { ChainId } from "../../src/chains.ts";
import { asServiceRole, insertMatch, insertOrder } from "../../src/db/repository.ts";
import { loadSettlement, nextMatchToSettle } from "../../src/db/settlements.ts";
import type { Match } from "../../src/engine/types.ts";
import { connectEvm, type EvmClient } from "../../src/evm/client.ts";
import type { SettlementEvmChain } from "../../src/evm/settings.ts";
import { niaraWalletDirectory } from "../../src/solana/niara-wallet.ts";
import { PROGRAM_ID } from "../../src/solana/idl.ts";
import { pdas } from "../../src/solana/accounts.ts";
import { uuidToBytes } from "../../src/engine/ids.ts";
import { SettlementWorker } from "../../src/worker/worker.ts";
import { resetData, startPglite, type TestDb } from "../db/pglite.ts";
import { MockEvmChain, T } from "../evm/mock-chain.ts";
import { closeAfterTest, closeStarted } from "../helpers/teardown.ts";
import { signedOrder, signingEvmWallet, signingKeypair } from "../helpers/signed-orders.ts";
import { mockRpc } from "../solana/mock-rpc.ts";
import { world, type World } from "../solana/world.ts";

/**
 * E4a3d: the process is KILLED (SIGKILL: drain timeout, crash, OOM) while a settlement
 * transaction is being handed to the chain, and a new process starts with a new worker
 * and a new adapter (no memory of the send). Per chain, with the real adapter over a
 * mocked chain and the real worker on PGlite: the match must end recorded with the
 * transaction that settled it and that transaction's landing slot, with ONE transaction
 * ever sent, and never be marked failed.
 *
 * A "killed" worker is left hanging in its send (the mocks' `freezeOnSend`): it never
 * writes again, as a dead process would not. TESTNET ONLY: mocked chains, keys generated
 * per run, patterned addresses.
 */

let t: TestDb;
let seq = 0;
let failures: string[];
let landings: { matchId: string; txHash: string; slot: bigint }[];
const now = () => Math.floor(Date.now() / 1000);
/** Each chain's settlement program here (public.chains is set to these in each describe). */
const PROGRAMS: Partial<Record<ChainId, string>> = { "solana-devnet": PROGRAM_ID.toBase58(), "base-sepolia": getAddress(T.settlement) };
/** The EVM seller and buyer: test keys generated per run, so their intents are really signed. */
const EVM_SELLER = signingEvmWallet();
const EVM_BUYER = signingEvmWallet();

function newWorker(chain: ChainId, adapter: SettlementAdapter, landingSlot: (txHash: string) => Promise<bigint | null>): SettlementWorker {
  return new SettlementWorker({
    db: t.db,
    adapters: { [chain]: adapter },
    niaraWallets: niaraWalletDirectory(mockRpc(), { ttlMs: 0, nowMs: Date.now }),
    settlementProgram: (c) => PROGRAMS[c] ?? null,
    failMatch: async (f) => {
      failures.push(`${f.match.id}: ${f.reason}`);
      return { status: 200 };
    },
    // What main.ts passes: the service records the landing slot (OrderService.recordSettled).
    onSettled: async (match, txHash) => {
      const slot = await landingSlot(txHash);
      if (slot === null) return { recorded: false, why: "TEST: no slot yet" };
      landings.push({ matchId: match.id, txHash, slot });
      return { recorded: true, slot };
    },
    clock: now,
    sleep: async () => undefined,
    maxAttempts: 2,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    deadlineMarginSecs: 90,
  });
}

/** A killed process: its worker is left hanging in the send; this waits until it got there. */
async function killDuringSend(worker: SettlementWorker, reached: () => boolean): Promise<void> {
  void worker.runOnce().catch(() => undefined);
  for (let i = 0; i < 500 && !reached(); i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(reached()).toBe(true);
  await new Promise((r) => setTimeout(r, 20)); // anything it would still do before the send has happened
}

async function seed(chain: ChainId, m: Omit<Match, "id" | "sequence" | "buyOrderId" | "sellOrderId" | "makerOrderId">, storedAsset: string): Promise<Match> {
  const base = {
    chain,
    // The listing's stored spelling (the foreign key), as the order service stores it.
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
});

describe("Solana: killed while sending, a new worker reconciles", () => {
  let w: World;
  let m: Match;

  /** The sent transaction lands: its record, its signature on the record, its status and slot. */
  function land(signature: string, slot: number): void {
    w.rpc.set(pdas().settlementRecord(uuidToBytes(m.id)), { owner: PROGRAM_ID, lamports: 695_960, data: new Uint8Array(9) });
    w.rpc.signaturesFor.set(pdas().settlementRecord(uuidToBytes(m.id)).toBase58(), [signature]);
    w.rpc.statuses.set(signature, { err: null, confirmationStatus: "confirmed", slot });
  }
  const solanaSlot = async (signature: string) => {
    const st = await w.rpc.getSignatureStatus(signature);
    return st?.slot === undefined ? null : BigInt(st.slot);
  };
  const adapter = () => SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator });
  const signatureOf = (i: number) => base58.encode(w.rpc.sent[i]!.signatures[0]!);

  beforeEach(async () => {
    w = world();
    signingKeypair(w.seller);
    signingKeypair(w.buyer);
    delete w.rpc.onSend; // a send lands only when the test says so (land)
    await t.pglite.query(`update public.chains set settlement_program = $1, quote_asset = $2 where id = 'solana-devnet'`, [PROGRAM_ID.toBase58(), w.usdt.toBase58()]);
    await t.pglite.query(
      `insert into public.listings (chain_id, asset, issuer, asset_class, status, cashback_eligible, doc_hash, asset_decimals, lot_size)
       values ('solana-devnet', $1, 'TEST-ISSUER', 'equity', 'approved', true, repeat('ab', 32), 0, 1)`,
      [w.asset.toBase58()],
    );
    const proto = w.match();
    m = await seed("solana-devnet", { ...proto, expiresAt: now() + 3600 }, w.asset.toBase58());
  });

  it("killed right after the node took the transaction, which then lands: recorded with that signature and its slot, sent once", async () => {
    w.rpc.freezeOnSend = "after";
    await killDuringSend(newWorker("solana-devnet", await adapter(), solanaSlot), () => w.rpc.sent.length === 1);
    const signature = signatureOf(0);
    // The signature was in the database before the send: the restart can find it.
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "submitted", txHash: signature });
    land(signature, 4242);

    delete w.rpc.freezeOnSend;
    const restarted = closeAfterTest(newWorker("solana-devnet", await adapter(), solanaSlot));
    expect(await restarted.runOnce()).toBe("already_settled");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: signature });
    expect(landings).toEqual([{ matchId: m.id, txHash: signature, slot: 4242n }]);
    expect(w.rpc.sent).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("killed right after the send, the transaction still in flight at the restart: nothing is sent again; it is recorded once it lands", async () => {
    w.rpc.freezeOnSend = "after";
    await killDuringSend(newWorker("solana-devnet", await adapter(), solanaSlot), () => w.rpc.sent.length === 1);
    const signature = signatureOf(0);

    delete w.rpc.freezeOnSend;
    const restarted = closeAfterTest(newWorker("solana-devnet", await adapter(), solanaSlot));
    expect(await restarted.runOnce()).toBe("pending");
    expect(w.rpc.sent).toHaveLength(1);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settling", status: "submitted", txHash: signature });

    land(signature, 4243);
    expect(await restarted.runOnce()).toBe("already_settled");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: signature });
    expect(landings).toEqual([{ matchId: m.id, txHash: signature, slot: 4243n }]);
    expect(w.rpc.sent).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("killed after recording the signature but before the node got it: its stored bytes are sent again while its blockhash is valid, then exactly one new send once the finalized height passes it", async () => {
    w.rpc.freezeOnSend = "before";
    const calls = () => w.rpc.calls.filter((c) => c === "send").length;
    await killDuringSend(newWorker("solana-devnet", await adapter(), solanaSlot), () => calls() === 1);
    expect(w.rpc.sent).toHaveLength(0);
    const row = (await asServiceRole(t.db, (tx) => nextMatchToSettle(tx, ["solana-devnet"])))!.lastAttempt!;
    expect(row.txHash).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    expect(row.lastValidBlockHeight).toBe(1000); // stored before the send (E4a3e)

    delete w.rpc.freezeOnSend;
    // Its blockhash may still be valid (finalized 900 <= 1000): the same bytes again, no new transaction.
    const early = closeAfterTest(newWorker("solana-devnet", await adapter(), solanaSlot));
    expect(await early.runOnce()).toBe("pending");
    expect(w.rpc.sent).toHaveLength(0);
    expect(w.rpc.resent.length).toBeGreaterThan(0);
    for (const bytes of w.rpc.resent) expect(base58.encode(VersionedTransaction.deserialize(bytes).signatures[0]!)).toBe(row.txHash);

    // Past it: the recorded signature can never land; one new transaction is sent and lands.
    w.rpc.finalizedHeight = 1001;
    w.rpc.onSend = (tx) => land(base58.encode(tx.signatures[0]!), 4244);
    const resentBefore = w.rpc.resent.length;
    const later = closeAfterTest(newWorker("solana-devnet", await adapter(), solanaSlot));
    expect(await later.runOnce()).toBe("settled");
    expect(w.rpc.sent).toHaveLength(1);
    expect(w.rpc.resent).toHaveLength(resentBefore); // an expired attempt is never sent again
    const signature = signatureOf(0);
    expect(signature).not.toBe(row.txHash);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: signature });
    expect(landings).toEqual([{ matchId: m.id, txHash: signature, slot: 4244n }]);
    expect(failures).toEqual([]);
  });
});

describe("EVM (Base Sepolia): killed while sending, a new worker reconciles", () => {
  let chain: MockEvmChain;
  let client: EvmClient;
  let operator: PrivateKeyAccount;
  let m: Match;
  const SHARE = 10n ** 18n;
  const USDT = 1_000_000n;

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
  const adapter = () => EvmSettlementAdapter.create({ client, settings: settings(), operator, receiptTimeoutMs: 60, receiptPollMs: 5, logChunk: 1_000n });
  const evmSlot = async (hash: string) => (await client.getTransactionReceipt({ hash: hash as `0x${string}` })).blockNumber;

  beforeEach(async () => {
    operator = privateKeyToAccount(generatePrivateKey());
    chain = new MockEvmChain(84532);
    // The chain's clock is the real one (the match expires an hour from now; settle checks its deadline).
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
    m = await seed(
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
        expiresAt: now() + 3600,
      },
      T.equity,
    );
  });

  it("killed right after the node took the transaction, which is then mined: recorded with that hash and its block, sent once", async () => {
    chain.holdReceipts = true;
    chain.freezeOnSend = "after";
    await killDuringSend(newWorker("base-sepolia", await adapter(), evmSlot), () => chain.sent().length === 1);
    const hash = chain.sent()[0]!.hash;
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ status: "submitted", txHash: hash });
    chain.release();

    chain.freezeOnSend = undefined;
    const restarted = closeAfterTest(newWorker("base-sepolia", await adapter(), evmSlot));
    expect(await restarted.runOnce()).toBe("already_settled");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: hash });
    expect(landings).toEqual([{ matchId: m.id, txHash: hash, slot: chain.txs.get(hash)!.blockNumber! }]);
    expect(chain.sent()).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("killed right after the send, the transaction still pending at the restart: nothing is sent again; it is recorded once mined", async () => {
    chain.holdReceipts = true;
    chain.freezeOnSend = "after";
    await killDuringSend(newWorker("base-sepolia", await adapter(), evmSlot), () => chain.sent().length === 1);
    const hash = chain.sent()[0]!.hash;

    chain.freezeOnSend = undefined;
    const restarted = closeAfterTest(newWorker("base-sepolia", await adapter(), evmSlot));
    expect(await restarted.runOnce()).toBe("pending");
    expect(chain.sent()).toHaveLength(1);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settling", status: "submitted", txHash: hash });

    chain.release();
    expect(await restarted.runOnce()).toBe("already_settled");
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: hash });
    expect(landings).toEqual([{ matchId: m.id, txHash: hash, slot: chain.txs.get(hash)!.blockNumber! }]);
    expect(chain.sent()).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("killed after recording the hash, the signed bytes and the nonce but before the node got it: the restart broadcasts the same stored bytes (same hash, same nonce), which are mined and recorded; no other transaction", async () => {
    chain.freezeOnSend = "before";
    await killDuringSend(newWorker("base-sepolia", await adapter(), evmSlot), () => chain.count("eth_sendRawTransaction") === 1);
    expect(chain.sent()).toHaveLength(0);
    const stored = (await asServiceRole(t.db, (tx) => nextMatchToSettle(tx, ["base-sepolia"])))!.lastAttempt!;
    expect(stored.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    // E4a3e: stored before the send, in the same statement as the hash.
    expect(stored.evmNonce).toBe(0);
    expect(keccak256(bytesToHex(stored.signedTx!))).toBe(stored.txHash);

    chain.freezeOnSend = undefined;
    const restarted = closeAfterTest(newWorker("base-sepolia", await adapter(), evmSlot));
    expect(await restarted.runOnce()).toBe("settled");
    // Two broadcast calls in all (the one the kill cut off, and the same bytes again), one transaction.
    expect(chain.count("eth_sendRawTransaction")).toBe(2);
    expect(chain.sent().map((tx) => tx.hash)).toEqual([stored.txHash]);
    expect(await loadSettlement(t.db, m.id)).toMatchObject({ matchStatus: "settled", status: "confirmed", txHash: stored.txHash });
    expect(landings).toEqual([{ matchId: m.id, txHash: stored.txHash, slot: chain.txs.get(stored.txHash)!.blockNumber! }]);
    expect(failures).toEqual([]);
  });
});
