import { beforeEach, describe, expect, it } from "vitest";
import { bytesToHex, getAddress, keccak256, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  EvmSettlementAdapter,
  REPLACEMENT_BUMP_PCT,
  decodeSettled,
  feesOfSigned,
  matchIdBytes16,
  type EvmAdapterOptions,
} from "../../src/adapters/evm-adapter.ts";
import { SettlementFailure } from "../../src/adapters/failure.ts";
import { RpcIdGuard } from "../../src/adapters/rpc-id-guard.ts";
import type { SentAttempt, SignedAttempt } from "../../src/adapters/settlement-adapter.ts";
import type { Match } from "../../src/engine/types.ts";
import { WrongChainError, connectEvm, type EvmClient } from "../../src/evm/client.ts";
import { evmCoverageChecker, evmDelegationReader } from "../../src/evm/coverage.ts";
import type { DeployedEvmChain, EvmChainId, GasRules } from "../../src/evm/settings.ts";
import { MockEvmChain, T } from "./mock-chain.ts";

/**
 * The EVM settlement adapter against a mocked JSON-RPC node (test/evm/mock-chain.ts):
 * real viem encoding, signing and decoding; keys generated per run; patterned addresses.
 * TESTNET ONLY: nothing here touches a network.
 */


/** An attempt as a row written before E4a3e stores it: its id only, no metadata. */
function legacyAttempt(txHash: string): SentAttempt {
  return { txHash, signedTx: null, lastValidBlockHeight: null, evmNonce: null };
}

/** The stuck attempt's fee raised as a replacement raises it (ceil, REPLACEMENT_BUMP_PCT). */
const bumped = (fee: bigint) => (fee * (100n + REPLACEMENT_BUMP_PCT) + 99n) / 100n;

const SHARE = 10n ** 18n;
const USDT = 1_000_000n;
const CHAIN_IDS: Record<EvmChainId, number> = { "base-sepolia": 84532, "robinhood-testnet": 46630, "tempo-testnet": 42431, "hyperevm-testnet": 998 };
const GAS: Record<EvmChainId, GasRules> = {
  "base-sepolia": { pricing: "eip1559", multiplierPct: 130, maxGasPerTx: null, feeToken: null },
  "robinhood-testnet": { pricing: "eip1559", multiplierPct: 200, maxGasPerTx: null, feeToken: null },
  "tempo-testnet": { pricing: "tempo", multiplierPct: 200, maxGasPerTx: 30_000_000n, feeToken: getAddress(T.pathUsd) },
  "hyperevm-testnet": { pricing: "legacy", multiplierPct: 130, maxGasPerTx: 3_000_000n, feeToken: null },
};

let operator: PrivateKeyAccount;
let mock: MockEvmChain;
let client: EvmClient;
let n = 0;

function settings(chain: EvmChainId, over: Partial<DeployedEvmChain> = {}): DeployedEvmChain {
  return {
    chain,
    evmChainId: CHAIN_IDS[chain],
    deployed: true,
    reviewed: true,
    contracts: { listingRegistry: getAddress(T.registry), settlement: getAddress(T.settlement), cashbackDistributor: getAddress(T.distributor) },
    quoteAsset: getAddress(T.usdt),
    operator: operator.address,
    fromBlock: 1n,
    gas: GAS[chain],
    explorer: null,
    lotSizes: {},
    ...over,
  };
}

function match(chain: EvmChainId, over: Partial<Match> = {}): Match {
  n += 1;
  return {
    id: `6f1c1d4e-2a3b-4c5d-8e6f-${n.toString(16).padStart(12, "0")}`,
    sequence: n,
    chain,
    asset: getAddress(T.equity),
    paymentAsset: getAddress(T.usdt),
    buyOrderId: "b",
    sellOrderId: "s",
    buyer: getAddress(T.buyer),
    seller: getAddress(T.seller),
    makerOrderId: "s",
    takerSide: "buy",
    quantity: 10n * SHARE,
    lotSize: SHARE,
    price: 25n * USDT,
    paymentAmount: 250n * USDT,
    expiresAt: 1_900_000_000,
    ...over,
  };
}

async function setup(chain: EvmChainId = "base-sepolia"): Promise<void> {
  mock = new MockEvmChain(CHAIN_IDS[chain]);
  mock.operators.add(operator.address.toLowerCase());
  mock.nativeBalances.set(operator.address.toLowerCase(), 10n ** 18n);
  mock.fund(T.pathUsd, operator.address, 1_000n * USDT);
  mock.fund(T.equity, T.seller, 100n * SHARE);
  mock.fund(T.usdt, T.buyer, 1_000n * USDT);
  // Enough for several matches; tests that need a short allowance set it themselves.
  mock.approve(T.equity, T.seller, T.settlement, 50n * SHARE);
  mock.approve(T.usdt, T.buyer, T.settlement, 1_000n * USDT);
  client = await connectEvm(chain, mock.transport());
}

function adapter(chain: EvmChainId = "base-sepolia", over: Partial<DeployedEvmChain> = {}, extra: Partial<EvmAdapterOptions> = {}) {
  return EvmSettlementAdapter.create({ client, settings: settings(chain, over), operator, receiptTimeoutMs: 60, receiptPollMs: 5, logChunk: 1_000n, ...extra });
}

/** Settles `m` with the receipts held: the call times out (transient) and the signed attempt is returned as the worker records it. */
async function sendHeld(a: EvmSettlementAdapter, m: Match): Promise<SignedAttempt> {
  mock.holdReceipts = true;
  let signed: SignedAttempt | undefined;
  expect((await failure(a.settle(m, { onSigned: async (x) => void (signed = x) }))).kind).toBe("transient");
  return signed!;
}

async function failure(p: Promise<unknown>): Promise<SettlementFailure> {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(SettlementFailure);
  return e as SettlementFailure;
}

beforeEach(async () => {
  operator = privateKeyToAccount(generatePrivateKey());
  await setup();
});

describe("connecting and creating", () => {
  it("refuses an RPC that answers another chain id", async () => {
    await expect(connectEvm("tempo-testnet", new MockEvmChain(1).transport())).rejects.toThrow(WrongChainError);
  });

  it("checks the key is the configured operator and holds SETTLEMENT_OPERATOR_ROLE", async () => {
    const other = privateKeyToAccount(generatePrivateKey()).address;
    expect((await failure(adapter("base-sepolia", { operator: other }))).message).toMatch(/not the configured operator/);
    mock.operators.clear();
    expect((await failure(adapter())).message).toMatch(/does not hold SETTLEMENT_OPERATOR_ROLE/);
  });

  it("checks NiaraSettlement's fee token, registry and distributor against the config", async () => {
    mock.feeToken = getAddress(T.brl);
    expect((await failure(adapter())).message).toMatch(/feeToken/);
    mock.feeToken = getAddress(T.usdt);
    mock.listingRegistryLink = getAddress(T.distributor);
    expect((await failure(adapter())).message).toMatch(/listingRegistry/);
  });

  it("reports a listing tradable only when Approved Equity", async () => {
    const a = await adapter();
    expect(await a.isListed(T.equity)).toBe(true);
    expect(await a.isListed(T.bond)).toBe(false);
    expect(await a.isListed(T.usdt)).toBe(false);
    mock.setListing(T.equity, { assetClass: 0, status: 3 });
    expect(await a.isListed(T.equity)).toBe(false);
  });
});

describe("settle on Base Sepolia (EIP-1559)", () => {
  it("simulates, sends one type-2 transaction with gas = estimate x 1.30, and moves both legs and the fee", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    const out = await a.settle(m);
    expect(out.alreadySettled).toBe(false);
    // Simulated before the send.
    const order = mock.calls.filter((c) => c.fn === "settle" || c.method === "eth_sendRawTransaction").map((c) => c.fn ?? c.method);
    expect(order).toEqual(["settle", "eth_sendRawTransaction"]);
    const [tx] = mock.sent();
    expect(tx).toMatchObject({ hash: out.txHash, from: operator.address, type: "eip1559", gas: (204_428n * 130n + 99n) / 100n, status: "success" });
    // fee = ceil(250 x 50 / 10,000) = 1.25 mockUSDT
    expect(mock.balanceOf(T.equity, T.buyer)).toBe(10n * SHARE);
    expect(mock.balanceOf(T.usdt, T.seller)).toBe(248_750_000n);
    expect(mock.balanceOf(T.usdt, T.distributor)).toBe(1_250_000n);
    const event = decodeSettled(mock.logs.at(-1)! as never);
    expect(event).toMatchObject({ matchId: matchIdBytes16(m.id), buyer: getAddress(T.buyer), seller: getAddress(T.seller), feeCharged: 1_250_000n });
  });

  it("uses the match UUID's 16 bytes as matchId", () => {
    expect(matchIdBytes16("6f1c1d4e-2a3b-4c5d-8e6f-7a8b9c0d1e2f")).toBe("0x6f1c1d4e2a3b4c5d8e6f7a8b9c0d1e2f");
    expect(() => matchIdBytes16("not-a-uuid")).toThrow(SettlementFailure);
  });

  it("checks the replay record first: an already settled match sends nothing and returns the transaction that settled it", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    const first = await a.settle(m);
    mock.maxLogRange = 400n; // the Settled event is found through refused and halved log ranges
    expect(await a.findSettlement(m)).toBe(first.txHash);
    const again = await a.settle(m);
    expect(again).toEqual({ txHash: first.txHash, alreadySettled: true });
    expect(mock.count("eth_sendRawTransaction")).toBe(1);
    expect(await a.findSettlement(match("base-sepolia"))).toBeNull();
  });

  it("never sends a settlement whose simulation reverts, and names the token's error", async () => {
    const a = await adapter();
    mock.approve(T.usdt, T.buyer, T.settlement, 100n * USDT);
    const f = await failure(a.settle(match("base-sepolia")));
    expect([f.kind, f.errorName, f.transient]).toEqual(["program", "ERC20InsufficientAllowance", false]);
    mock.approve(T.usdt, T.buyer, T.settlement, 250n * USDT);
    mock.fund(T.equity, T.seller, 1n);
    expect((await failure(a.settle(match("base-sepolia")))).errorName).toBe("ERC20InsufficientBalance");
    expect(mock.count("eth_sendRawTransaction")).toBe(0);
  });

  it("treats a paused protocol and RPC trouble as transient, the operator's missing gas as operator_funds", async () => {
    const a = await adapter();
    mock.paused = true;
    expect((await failure(a.settle(match("base-sepolia")))).kind).toBe("transient");
    mock.paused = false;
    mock.failNext.set("eth_estimateGas", { code: 429, message: "429 Too Many Requests" });
    expect((await failure(a.settle(match("base-sepolia")))).kind).toBe("transient");
    mock.nativeBalances.set(operator.address.toLowerCase(), 1n);
    expect((await failure(a.settle(match("base-sepolia")))).kind).toBe("operator_funds");
    expect(mock.count("eth_sendRawTransaction")).toBe(0);
  });

  it("refuses a payment asset that is not the fee token, and a match of another chain", async () => {
    const a = await adapter();
    expect((await failure(a.settle(match("base-sepolia", { paymentAsset: getAddress(T.brl) })))).kind).toBe("precondition");
    expect((await failure(a.settle(match("tempo-testnet")))).kind).toBe("precondition");
  });

  it("does not send twice while its transaction is pending, and reports it once mined", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    mock.holdReceipts = true;
    expect((await failure(a.settle(m))).kind).toBe("transient"); // receipt timeout
    expect((await failure(a.settle(m))).message).toMatch(/still pending/);
    // One transaction: the second call only broadcast its same bytes again (same hash).
    expect(mock.sent()).toHaveLength(1);
    mock.release();
    const out = await a.settle(m);
    expect(out).toEqual({ txHash: mock.sent()[0]!.hash, alreadySettled: false });
    expect(mock.sent()).toHaveLength(1);
  });
});

describe("EVM attempt state: by nonce only, never by the clock (E4a3e)", () => {
  it("records the hash, the exact signed bytes and the nonce before the broadcast; pending while the nonce is unmined, landed once mined", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    mock.holdReceipts = true;
    const steps: string[] = [];
    let signed: SignedAttempt | undefined;
    const settling = a.settle(m, {
      onSigned: async (x) => {
        signed = x;
        steps.push(`signed ${x.txHash} (sends so far: ${mock.count("eth_sendRawTransaction")})`);
      },
      onSent: async (h) => void steps.push(`sent ${h}`),
    });
    expect((await failure(settling)).kind).toBe("transient");
    const hash = mock.sent()[0]!.hash;
    expect(steps).toEqual([`signed ${hash} (sends so far: 0)`, `sent ${hash}`]);
    // Our id is keccak256 of the bytes we signed; the stored bytes are the ones broadcast.
    expect(signed).toMatchObject({ txHash: hash, evmNonce: 0, lastValidBlockHeight: null });
    expect(keccak256(bytesToHex(signed!.signedTx))).toBe(hash);
    expect(await a.attemptState(m, signed!)).toMatchObject({ state: "pending", reason: expect.stringMatching(/nonce 0 is the operator's next/) });
    mock.release();
    expect(await a.attemptState(m, signed!)).toEqual({ state: "landed", txHash: hash });
  });

  it("no receipt and unknown to the node, even after a restart: the stored bytes go out again (same hash, same nonce), never a second transaction; failed only once the mined nonce passes it", async () => {
    const m = match("base-sepolia");
    const signed = await sendHeld(await adapter(), m);
    mock.forget(signed.txHash as Hex); // dropped from the mempool
    const restarted = await adapter(); // no memory of the send
    expect(await restarted.attemptState(m, signed)).toMatchObject({ state: "pending" });
    expect(mock.count("eth_sendRawTransaction")).toBe(2);
    expect(mock.sent().map((tx) => tx.hash)).toEqual([signed.txHash]);
    // Known again: "already known" leads to the nonce check, never to a new send.
    expect(await restarted.attemptState(m, signed)).toMatchObject({ state: "pending" });
    expect(mock.sent().map((tx) => tx.hash)).toEqual([signed.txHash]);
    // Another transaction uses nonce 0: "nonce too low" on the rebroadcast, and the nonce check says final.
    mock.mineOtherWithNonce(operator.address, 0);
    expect(await restarted.attemptState(m, signed)).toMatchObject({ state: "failed", reason: expect.stringMatching(/nonce 0 was used by another transaction/) });
    expect(mock.sent()).toHaveLength(0);
    mock.holdReceipts = false;
    expect((await restarted.settle(m)).alreadySettled).toBe(false); // now a new send (nonce 1) is safe
    expect(mock.sent().map((tx) => tx.nonce)).toEqual([1]);
  });

  it("the nonce passed without its receipt but the match is settled (by a same-nonce sibling): landed with the transaction that settled it", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    const settled = await a.settle(m);
    const sibling: SentAttempt = { txHash: `0x${"5e".repeat(32)}`, signedTx: null, lastValidBlockHeight: null, evmNonce: 0 };
    expect(await a.attemptState(m, sibling)).toEqual({ state: "landed", txHash: settled.txHash });
  });

  it("a halted chain never makes an attempt stuck; it is stuck only as the operator's next nonce, unmined for replaceAfterBlocks blocks", async () => {
    const a = await adapter("base-sepolia", {}, { replaceAfterBlocks: 5 });
    const m = match("base-sepolia");
    const signed = await sendHeld(a, m);
    for (let i = 0; i < 20; i += 1) expect(await a.attemptState(m, signed)).not.toHaveProperty("stuck"); // no new block: halted
    mock.advance(4);
    expect(await a.attemptState(m, signed)).toMatchObject({ state: "pending", reason: expect.stringMatching(/unmined for 4 of 5 blocks/) });
    mock.advance(1);
    expect(await a.attemptState(m, signed)).toEqual({ state: "pending", stuck: true, reason: expect.stringMatching(/not mined for 5 blocks/) });
    // Not the operator's next nonce (an earlier one is unmined): waits, never stuck.
    const later: SentAttempt = { ...signed, evmNonce: 1 };
    mock.advance(50);
    expect(await a.attemptState(m, later)).toMatchObject({ state: "pending", reason: expect.stringMatching(/waits for the operator's nonce 0/) });
    expect(await a.attemptState(m, later)).not.toHaveProperty("stuck");
  });

  it("a reverted receipt is final; an RPC error while reading the state is thrown as transient", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    await a.settle(m);
    const hash = mock.sent()[0]!.hash;
    mock.txs.get(hash)!.status = "reverted";
    expect(await a.attemptState(m, legacyAttempt(hash))).toMatchObject({ state: "failed", reason: "reverted on-chain" });
    mock.failNext.set("eth_getTransactionReceipt", new Error("503 Service Unavailable"));
    expect((await failure(a.attemptState(m, legacyAttempt(hash)))).kind).toBe("transient");
  });

  it("if recording the signed attempt fails, nothing is broadcast, and the unrecorded bytes are never sent later", async () => {
    const a = await adapter();
    const m = match("base-sepolia");
    await expect(a.settle(m, { onSigned: async () => Promise.reject(new Error("TEST: database down")) })).rejects.toThrow("TEST: database down");
    expect(mock.count("eth_sendRawTransaction")).toBe(0);
    const out = await a.settle(m);
    expect(mock.sent().map((tx) => [tx.hash, tx.nonce])).toEqual([[out.txHash, 0]]);
    expect(mock.count("eth_sendRawTransaction")).toBe(1);
  });
});

describe("EVM replacement of a stuck attempt: same nonce, higher fees (E4a3e)", () => {
  it.each([
    ["base-sepolia", "eip1559"],
    ["tempo-testnet", "tempo"],
    ["hyperevm-testnet", "legacy"],
  ] as const)("%s (%s): the replacement keeps the nonce, raises each fee by REPLACEMENT_BUMP_PCT, is recorded before its broadcast and takes the stuck one's place; mined, it settles the match", async (chain, type) => {
    await setup(chain);
    const a = await adapter(chain, {}, { replaceAfterBlocks: 5 });
    const m = match(chain);
    const stuck = await sendHeld(a, m);
    await a.attemptState(m, stuck);
    mock.advance(5);
    expect(await a.attemptState(m, stuck)).toMatchObject({ stuck: true });
    const order: string[] = [];
    let next: SignedAttempt | undefined;
    const r = await a.replace(m, stuck, { cancel: false }, {
      onSigned: async (x) => {
        next = x;
        order.push(`signed (sends so far: ${mock.count("eth_sendRawTransaction")})`);
      },
    });
    const sends = mock.count("eth_sendRawTransaction");
    expect(order).toEqual([`signed (sends so far: ${sends - 1})`]);
    expect(r).toEqual({ txHash: next!.txHash, cancel: false });
    expect(next!.evmNonce).toBe(stuck.evmNonce);
    const before = feesOfSigned(bytesToHex(stuck.signedTx!));
    expect(feesOfSigned(bytesToHex(next!.signedTx))).toEqual({ cap: bumped(before.cap), tip: bumped(before.tip) });
    // The node took it in the stuck one's place (geth's rule: both fees +10% at least).
    expect(mock.replaced.map((tx) => tx.hash)).toEqual([stuck.txHash]);
    expect(mock.sent()).toMatchObject([{ hash: next!.txHash, nonce: 0, type }]);
    mock.release();
    expect(await a.attemptState(m, next!)).toEqual({ state: "landed", txHash: next!.txHash });
    // The stuck one can never be mined now: its nonce is used, and the match is settled by its sibling.
    expect(await a.attemptState(m, stuck)).toEqual({ state: "landed", txHash: next!.txHash });
  });

  it("takes the node's current fees when they are higher than the bumped ones", async () => {
    await setup("hyperevm-testnet");
    const b = await adapter("hyperevm-testnet", {}, { replaceAfterBlocks: 5 });
    const m = match("hyperevm-testnet");
    const stuck = await sendHeld(b, m);
    mock.gasPrice *= 3n;
    let next: SignedAttempt | undefined;
    await b.replace(m, stuck, { cancel: false }, { onSigned: async (x) => void (next = x) });
    expect(feesOfSigned(bytesToHex(next!.signedTx))).toEqual({ cap: mock.gasPrice, tip: mock.gasPrice });
  });

  it("cancel: a 0-value transfer to the operator with the same nonce; mined, it frees the nonce and the attempt is failed (no Settled event)", async () => {
    const a = await adapter("base-sepolia", {}, { replaceAfterBlocks: 5 });
    const m = match("base-sepolia");
    const stuck = await sendHeld(a, m);
    let next: SignedAttempt | undefined;
    expect(await a.replace(m, stuck, { cancel: true }, { onSigned: async (x) => void (next = x) })).toMatchObject({ cancel: true });
    expect(mock.sent()).toMatchObject([{ hash: next!.txHash, nonce: 0, to: operator.address, data: "0x", gas: (21_000n * 130n + 99n) / 100n }]);
    mock.release();
    expect(await a.attemptState(m, next!)).toEqual({ state: "failed", reason: expect.stringMatching(/cancellation used its nonce/) });
    expect(await a.attemptState(m, stuck)).toMatchObject({ state: "failed", reason: expect.stringMatching(/nonce 0 was used/) });
    expect(await a.findSettlement(m)).toBeNull();
  });

  it("a settle that would now revert is replaced by a cancellation; an already settled match is not replaced", async () => {
    const a = await adapter("base-sepolia", {}, { replaceAfterBlocks: 5 });
    const m = match("base-sepolia");
    const stuck = await sendHeld(a, m);
    mock.approve(T.usdt, T.buyer, T.settlement, 0n); // the buyer revoked the allowance meanwhile
    let next: SignedAttempt | undefined;
    expect(await a.replace(m, stuck, { cancel: false }, { onSigned: async (x) => void (next = x) })).toMatchObject({ cancel: true });
    expect(mock.sent()).toMatchObject([{ hash: next!.txHash, to: operator.address, data: "0x" }]);

    const other = match("base-sepolia");
    mock.approve(T.usdt, T.buyer, T.settlement, 1_000n * USDT);
    mock.release();
    mock.holdReceipts = false;
    await a.settle(other);
    const f = await failure(a.replace(other, { txHash: `0x${"ab".repeat(32)}`, signedTx: null, lastValidBlockHeight: null, evmNonce: 1 }, { cancel: false }));
    expect([f.kind, f.message]).toEqual(["transient", expect.stringMatching(/already settled on-chain/)]);
  });

  it("if recording the replacement fails, nothing is broadcast and the stuck one stays in the node", async () => {
    const a = await adapter("base-sepolia", {}, { replaceAfterBlocks: 5 });
    const m = match("base-sepolia");
    const stuck = await sendHeld(a, m);
    const sends = mock.count("eth_sendRawTransaction");
    await expect(a.replace(m, stuck, { cancel: false }, { onSigned: async () => Promise.reject(new Error("TEST: database down")) })).rejects.toThrow("TEST: database down");
    expect(mock.count("eth_sendRawTransaction")).toBe(sends);
    expect(mock.sent().map((tx) => tx.hash)).toEqual([stuck.txHash]);
  });

  it("a replacement under the node's price bump is refused ('replacement transaction underpriced'): transient, the stuck one stays", async () => {
    const a = await adapter("base-sepolia", {}, { replaceAfterBlocks: 5 });
    const m = match("base-sepolia");
    const stuck = await sendHeld(a, m);
    mock.priceBumpPct = 20n; // a node stricter than geth's default 10%
    expect((await failure(a.replace(m, stuck, { cancel: false }))).kind).toBe("transient");
    expect(mock.sent().map((tx) => tx.hash)).toEqual([stuck.txHash]);
  });
});

describe("the RPC answers another transaction hash (E4a3e)", () => {
  it("ours is kept, the RPC's never stored nor in the error; possibly broadcast: no new send, resolved on-chain by our hash; 3 in one process pause sends on the chain, reads unchanged", async () => {
    const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
    const guard = new RpcIdGuard({ log: (event, data) => void lines.push({ event, data }), rpcHosts: { "base-sepolia": "rpc.test.invalid" } });
    const a = await adapter("base-sepolia", {}, { rpcIds: guard });
    const m = match("base-sepolia");
    mock.wrongHashAnswers = 1;
    const signed = await sendHeld(a, m);
    const ours = signed.txHash;
    const theirs = keccak256(ours as Hex);
    mock.wrongHashAnswers = 1;
    const f = await failure(a.settle(match("base-sepolia")));
    expect(f.message).toMatch(/rpc_id_mismatch/);
    expect(f.message).not.toContain(theirs.slice(2, 20));
    expect(lines[0]).toEqual({
      event: "rpc_id_mismatch",
      data: expect.objectContaining({ level: "error", chain: "base-sepolia", chainId: "eip155:84532", rpcHost: "rpc.test.invalid", expected: ours, returned: theirs, count: 1 }),
    });
    // Possibly broadcast: the same match again sends no new transaction; our hash resolves it.
    expect((await failure(a.settle(m))).message).toMatch(/still pending/);
    expect(mock.sent()[0]!.hash).toBe(ours);
    mock.release();
    expect(await a.attemptState(m, signed)).toEqual({ state: "landed", txHash: ours });

    // A rebroadcast answered with another hash counts too: the third pauses the chain.
    expect(guard.health()).toEqual({ "base-sepolia": { idMismatches: 2, paused: false } });
    const m3 = match("base-sepolia");
    const s3 = await sendHeld(a, m3);
    mock.forget(s3.txHash as Hex);
    mock.wrongHashAnswers = 1;
    expect(await a.attemptState(m3, s3)).toMatchObject({ state: "pending" });
    expect(guard.paused("base-sepolia")).toBe(true);
    expect(lines.filter((l) => l.event === "settlement_paused")).toEqual([
      { event: "settlement_paused", data: expect.objectContaining({ level: "error", chain: "base-sepolia", reason: "rpc_untrusted", idMismatches: 3 }) },
    ]);
    // Nothing more is sent on the chain: no settlement, no rebroadcast, no replacement.
    const sends = mock.count("eth_sendRawTransaction");
    expect((await failure(a.settle(match("base-sepolia")))).message).toMatch(/sends are paused \(rpc_untrusted/);
    mock.forget(s3.txHash as Hex);
    expect(await a.attemptState(m3, s3)).toMatchObject({ state: "pending" });
    expect((await failure(a.replace(m3, s3, { cancel: true }))).message).toMatch(/sends are paused/);
    expect(mock.count("eth_sendRawTransaction")).toBe(sends);
    // Reads are unchanged.
    expect(await a.isListed(T.equity)).toBe(true);
    expect(await a.findSettlement(m)).toBe(ours);
  });
});

describe("EVM legacy attempt (row without a nonce, before E4a3e)", () => {
  it("still known to the node: its own nonce decides; logged legacy_attempt", async () => {
    const m = match("base-sepolia");
    const signed = await sendHeld(await adapter(), m);
    const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
    const restarted = await adapter("base-sepolia", {}, { log: (event, data) => void lines.push({ event, data }) });
    expect(await restarted.attemptState(m, legacyAttempt(signed.txHash))).toMatchObject({ state: "pending" });
    expect(lines).toEqual([
      {
        event: "legacy_attempt",
        data: expect.objectContaining({ level: "warn", chain: "base-sepolia", chainId: "eip155:84532", matchId: m.id, txHash: signed.txHash, p0: 1, nonce: 0, source: "node" }),
      },
    ]);
    await restarted.attemptState(m, legacyAttempt(signed.txHash));
    expect(lines).toHaveLength(1); // once per attempt and process
    mock.release();
    expect(await restarted.attemptState(m, legacyAttempt(signed.txHash))).toEqual({ state: "landed", txHash: signed.txHash });
  });

  it("unknown to the node: bounded by P0 = the pending nonce count at first sight; the replacement uses nonce P0; final once the mined nonce passes P0", async () => {
    const m = match("base-sepolia");
    const signed = await sendHeld(await adapter(), m);
    mock.forget(signed.txHash as Hex); // never reached the node (or dropped): pending count back to 0
    const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
    const restarted = await adapter("base-sepolia", {}, { replaceAfterBlocks: 5, log: (event, data) => void lines.push({ event, data }) });
    const legacy = legacyAttempt(signed.txHash);
    // replace() needs the bound attemptState records at first sight.
    expect((await failure(restarted.replace(m, legacy, { cancel: false }))).message).toMatch(/no known nonce yet/);
    expect(await restarted.attemptState(m, legacy)).toMatchObject({ state: "pending" });
    expect(lines[0]).toMatchObject({ event: "legacy_attempt", data: { p0: 0, nonce: 0, source: "pending_count" } });
    mock.advance(5);
    expect(await restarted.attemptState(m, legacy)).toMatchObject({ stuck: true });
    let next: SignedAttempt | undefined;
    await restarted.replace(m, legacy, { cancel: false }, { onSigned: async (x) => void (next = x) });
    expect(next!.evmNonce).toBe(0);
    expect(mock.sent().map((tx) => tx.nonce)).toEqual([0]);

    // Another restart, the legacy row seen again with nothing mined: P0 is the bound; once it is used, final.
    const m2 = match("base-sepolia");
    const again = await adapter();
    const old = legacyAttempt(`0x${"0d".repeat(32)}`);
    expect(await again.attemptState(m2, old)).toMatchObject({ state: "pending" }); // P0 = 1 (the replacement is pending)
    mock.release(); // nonce 0 mined (mined = 1): P0 = 1 not used yet
    expect(await again.attemptState(m2, old)).toMatchObject({ state: "pending" });
    mock.mineOtherWithNonce(operator.address, 1);
    expect(await again.attemptState(m2, old)).toMatchObject({ state: "failed", reason: expect.stringMatching(/nonce 1 was used/) });
  });
});

describe("per-chain gas rules", () => {
  it("Robinhood: gas = estimate x 2", async () => {
    await setup("robinhood-testnet");
    await (await adapter("robinhood-testnet")).settle(match("robinhood-testnet"));
    expect(mock.sent()[0]).toMatchObject({ type: "eip1559", gas: 408_856n });
  });

  it("Tempo: a 0x76 transaction paying the fee in pathUSD; the operator's pathUSD must cover gas x max fee (attodollars)", async () => {
    await setup("tempo-testnet");
    mock.nativeBalances.clear(); // Tempo has no native gas token
    await (await adapter("tempo-testnet")).settle(match("tempo-testnet"));
    expect(mock.sent()[0]).toMatchObject({ type: "tempo", feeToken: getAddress(T.pathUsd), gas: 408_856n, status: "success" });

    mock.fund(T.pathUsd, operator.address, 0n);
    const f = await failure((await adapter("tempo-testnet")).settle(match("tempo-testnet")));
    expect([f.kind, f.message]).toEqual(["operator_funds", expect.stringMatching(/fee token/)]);
    expect(mock.count("eth_sendRawTransaction")).toBe(1);
  });

  it("legacy pricing (HyperEVM): a type-0 transaction with gasPrice, refused above the small-block cap", async () => {
    await setup("hyperevm-testnet");
    await (await adapter("hyperevm-testnet")).settle(match("hyperevm-testnet"));
    expect(mock.sent()[0]).toMatchObject({ type: "legacy", gasPrice: mock.gasPrice });
    mock.estimate = 2_400_000n; // x 1.30 = 3.12M > 3M
    const f = await failure((await adapter("hyperevm-testnet")).settle(match("hyperevm-testnet")));
    expect([f.kind, f.message]).toEqual(["precondition", expect.stringMatching(/per-transaction cap 3000000/)]);
  });
});

describe("allowance check (spec §3.5 on EVM)", () => {
  it("reads the allowance to NiaraSettlement and the balance for the aggregate check (no expiry)", async () => {
    const reader = evmDelegationReader(client, getAddress(T.settlement));
    // E4a3: eth_blockNumber, then eth_getCode and both eth_call at that block.
    expect(reader.rpcCallsPerRead).toBe(4);
    expect(await reader.read(T.seller, T.equity)).toEqual({
      ok: true,
      delegatedAmount: 50n * SHARE,
      balance: 100n * SHARE,
      expiresAt: null,
      label: "allowance to the settlement contract",
      slot: mock.block,
    });
    expect(await reader.read(T.issuer, T.equity)).toMatchObject({ ok: true, delegatedAmount: 0n, balance: 0n });
    expect(await reader.read(T.seller, "0x0000000000000000000000000000000000000bad")).toEqual({
      ok: false,
      reason: expect.stringMatching(/^token 0x0+bad not found$/i),
      slot: mock.block,
    });
    // A node behind the snapshot's minimum block is not used.
    await expect(reader.read(T.seller, T.equity, { minSlot: mock.block + 1n })).rejects.toThrow(/RPC is behind/);
  });

  it("names what does not cover a need: allowance, balance, or an unknown token", async () => {
    const check = evmCoverageChecker(client, getAddress(T.settlement));
    const need = (mint: Address, wallet: Address, amount: bigint) => ({ mint, wallet, amount });
    expect(
      await check.check([
        need(T.equity, T.seller, 10n * SHARE),
        need(T.usdt, T.buyer, 250n * USDT),
        need(T.equity, T.seller, 50n * SHARE),
        need(T.usdt, T.issuer, 0n),
        need("0x0000000000000000000000000000000000000bad", T.buyer, 1n),
      ]),
    ).toEqual([
      null,
      null,
      null,
      null,
      expect.stringMatching(/^token 0x0+bad not found$/i),
    ]);
    expect(await check.check([need(T.equity, T.seller, 51n * SHARE)])).toEqual([`allowance ${50n * SHARE} < needed ${51n * SHARE}`]);
    mock.approve(T.usdt, T.buyer, T.settlement, 10n ** 30n);
    mock.fund(T.usdt, T.buyer, 5n);
    expect(await check.check([need(T.usdt, T.buyer, 250n * USDT)])).toEqual([`balance 5 < needed ${250n * USDT}`]);
  });
});
