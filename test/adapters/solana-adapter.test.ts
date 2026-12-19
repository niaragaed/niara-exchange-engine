import { base58 } from "@scure/base";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { RpcIdGuard } from "../../src/adapters/rpc-id-guard.ts";
import { SolanaSettlementAdapter } from "../../src/adapters/solana-adapter.ts";
import type { SentAttempt, SignedAttempt } from "../../src/adapters/settlement-adapter.ts";
import { CHAINS } from "../../src/chains.ts";
import { uuidToBytes } from "../../src/engine/ids.ts";
import { SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, pdas } from "../../src/solana/accounts.ts";
import { SettlementFailure } from "../../src/solana/errors.ts";
import { decodeSettledEvent, fetchSettledEvent } from "../../src/solana/events.ts";
import { PROGRAM_ID, idlInstruction } from "../../src/solana/idl.ts";
import { KeypairFileError, REPO_ROOT, keypairFromJson, loadKeypairFile, loadKeypairSource } from "../../src/solana/keypair.ts";
import { settledEventData } from "../solana/mock-rpc.ts";
import { world, type World } from "../solana/world.ts";

const SETTLE = idlInstruction("settle");

/** An attempt as a row written before E4a3e stores it: id and time only, no metadata. */
function legacyAttempt(txHash: string): SentAttempt {
  return { txHash, signedTx: null, lastValidBlockHeight: null, evmNonce: null };
}

async function adapterFor(w: World) {
  return SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator });
}

async function failure(p: Promise<unknown>): Promise<SettlementFailure> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof SettlementFailure)) throw new Error(`expected a SettlementFailure, got ${String(e)}`);
  return e;
}

describe("Solana settle transaction", () => {
  it("is built from the IDL: discriminator, the 16 bytes of the match UUID, u64 amounts, the i64 deadline, and the IDL's account order", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    const outcome = await adapter.settle(match);
    const tx = w.rpc.sent[0]!;
    // The transaction's id: its first signature, base58 (E4a3d: known before the send).
    expect(outcome).toEqual({ txHash: base58.encode(tx.signatures[0]!), alreadySettled: false });

    const ix = tx.message.compiledInstructions[0]!;
    const keys = tx.message.staticAccountKeys;
    expect(keys[ix.programIdIndex]!.equals(PROGRAM_ID)).toBe(true);
    const data = Uint8Array.from(ix.data);
    expect(Array.from(data.subarray(0, 8))).toEqual(SETTLE.discriminator);
    expect(Array.from(data.subarray(8, 24))).toEqual(Array.from(uuidToBytes(match.id)));
    const dv = new DataView(data.buffer, data.byteOffset);
    expect(dv.getBigUint64(24, true)).toBe(10n);
    expect(dv.getBigUint64(32, true)).toBe(250_000_000n);
    // E4a3g: deadline = expiresAt − the Solana clock margin (3 s, measured), i64 LE.
    expect(dv.getBigInt64(40, true)).toBe(BigInt(match.expiresAt - 3));
    expect(data.length).toBe(48);

    const named = Object.fromEntries(SETTLE.accounts.map((a, i) => [a.name, keys[ix.accountKeyIndexes[i]!]!]));
    const p = pdas();
    expect(named["settlement_record"]!.equals(p.settlementRecord(uuidToBytes(match.id)))).toBe(true);
    expect(named["settlement_operator"]!.equals(w.operator.publicKey)).toBe(true);
    expect(named["seller_asset_account"]!.equals(w.ata(w.asset, w.seller.publicKey))).toBe(true);
    expect(named["buyer_payment_account"]!.equals(w.ata(w.usdt, w.buyer.publicKey))).toBe(true);
    expect(named["cashback_ledger"]!.equals(p.cashbackLedger(p.listing(w.asset), w.usdt))).toBe(true);
    expect(named["asset_token_program"]!.equals(TOKEN_2022_PROGRAM_ID)).toBe(true);
    expect(named["system_program"]!.equals(SYSTEM_PROGRAM_ID)).toBe(true);
    expect(named["event_authority"]!.equals(p.eventAuthority())).toBe(true);
    // Only the operator signs (fee payer); the parties' wallets never sign.
    expect(tx.message.header.numRequiredSignatures).toBe(1);
    expect(keys[0]!.equals(w.operator.publicKey)).toBe(true);
    for (const [i, a] of SETTLE.accounts.entries()) {
      expect(tx.message.isAccountWritable(ix.accountKeyIndexes[i]!) || a.writable !== true).toBe(true);
    }
  });

  it("simulates before every send, and sends nothing when the simulation fails, with a readable error", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    await adapter.settle(w.match());
    const order = w.rpc.calls.filter((c) => ["simulate", "send", "confirm"].includes(c));
    expect(order).toEqual(["simulate", "send", "confirm"]);

    w.rpc.simulateResults = [{ err: { InstructionError: [0, { Custom: 6025 }] }, logs: [] }];
    const f = await failure(adapter.settle(w.match()));
    expect(f.kind).toBe("program");
    expect(f.message).toMatch(/DelegateNotSet \(6025\): Token account has not delegated to the vault authority/);
    expect(f.transient).toBe(false);
    expect(w.rpc.sent).toHaveLength(1);
  });

  it("treats an existing settlement record as settled: no simulation, no send, the original transaction returned", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    const record = pdas().settlementRecord(uuidToBytes(match.id));
    w.rpc.set(record, { owner: PROGRAM_ID, lamports: 695_960, data: new Uint8Array(9) });
    // Newest first: the oldest successful signature created the record.
    w.rpc.signaturesFor.set(record.toBase58(), ["TEST-LATER-READ", "TEST-ORIGINAL-SETTLE"]);
    expect(await adapter.settle(match)).toEqual({ txHash: "TEST-ORIGINAL-SETTLE", alreadySettled: true });
    expect(w.rpc.calls).not.toContain("simulate");
    expect(w.rpc.calls).not.toContain("send");

    w.rpc.signaturesFor.delete(record.toBase58());
    expect((await failure(adapter.settle(match))).transient).toBe(true);
  });

  it("treats a simulation refused by the replay guard as settled", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    w.rpc.simulateResults = [
      { err: { InstructionError: [0, { Custom: 0 }] }, logs: ["Allocate: account Address { address: X, base: None } already in use"] },
    ];
    w.rpc.signaturesFor.set(pdas().settlementRecord(uuidToBytes(match.id)).toBase58(), ["TEST-OTHER-SEND"]);
    expect(await adapter.settle(match)).toEqual({ txHash: "TEST-OTHER-SEND", alreadySettled: true });
    expect(w.rpc.sent).toEqual([]);
  });

  it("reports RPC trouble as transient, and a retry after an ambiguous confirmation never sends twice", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    w.rpc.sendResults = [new Error("429 Too Many Requests")];
    expect((await failure(adapter.settle(w.match()))).transient).toBe(true);
    expect(w.rpc.sent).toEqual([]);

    w.rpc.sendResults = [];
    const match = w.match();
    w.rpc.confirmResults = [new Error("TransactionExpiredBlockheightExceededError: block height exceeded")];
    const f = await failure(adapter.settle(match));
    expect(f.transient).toBe(true);
    expect(w.rpc.sent).toHaveLength(1); // it landed after all (onSend created the record)
    w.rpc.signaturesFor.set(pdas().settlementRecord(uuidToBytes(match.id)).toBase58(), ["TEST-SIG-1"]);
    w.rpc.confirmResults = [{ err: null }];
    expect(await adapter.settle(match)).toEqual({ txHash: "TEST-SIG-1", alreadySettled: true });
    expect(w.rpc.sent).toHaveLength(1);
  });

  it("refuses with readable preconditions: paused protocol (retryable), payment not in USDT, not a UUID v4", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    w.setConfig({ paused: true });
    const paused = await failure(adapter.settle(w.match()));
    expect([paused.transient, paused.message]).toEqual([true, "the protocol is paused (Config.paused)"]);
    w.setConfig();
    const other = await failure(adapter.settle(w.match({ paymentAsset: w.asset.toBase58() })));
    expect([other.kind, other.message]).toEqual(["precondition", `payment asset ${w.asset.toBase58()} is not the fee mint (USDT)`]);
    expect((await failure(adapter.settle(w.match({ id: "00000000-0000-0000-0000-000000000000" })))).kind).toBe("precondition");
    expect(w.rpc.sent).toEqual([]);
  });

  it("refuses to start with a key that is not the settlement operator, or off devnet", async () => {
    const w = world();
    await expect(SolanaSettlementAdapter.create({ rpc: w.rpc, operator: Keypair.generate() })).rejects.toThrow(
      /not the program's settlement operator/,
    );
    w.rpc.genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    await expect(adapterFor(w)).rejects.toThrow(/not devnet/);
  });

  it("says whether an asset is an approved Equity listing", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    expect(await adapter.isListed(w.asset.toBase58())).toBe(true);
    expect(await adapter.isListed(w.usdt.toBase58())).toBe(false);
    expect(await adapter.isListed(Keypair.generate().publicKey.toBase58())).toBe(false);
  });
});

describe("Solana settle deadline (E4a3g)", () => {
  it("is expiresAt minus the configured clock margin; a margin below 1 s is refused at construction", async () => {
    const w = world();
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator, clockMarginSecs: 7 });
    const match = w.match();
    await adapter.settle(match);
    const data = Uint8Array.from(w.rpc.sent[0]!.message.compiledInstructions[0]!.data);
    expect(new DataView(data.buffer, data.byteOffset).getBigInt64(40, true)).toBe(BigInt(match.expiresAt - 7));
    await expect(SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator, clockMarginSecs: 0 })).rejects.toThrow(/clockMarginSecs/);
  });

  it("a match whose deadline would not be positive is an engine bug: never signed nor sent", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const f = await failure(adapter.settle({ ...w.match(), expiresAt: 3 }));
    expect(f.kind).toBe("engine_bug");
    expect(f.transient).toBe(false);
    expect(w.rpc.sent).toHaveLength(0);
  });

  it("a simulation refused with SettlementExpired (6062) is expired_on_chain, final; ZeroDeadline (6061) is engine_bug; nothing sent", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    w.rpc.simulateResults = [{ err: { InstructionError: [0, { Custom: 6062 }] }, logs: [] }];
    const expired = await failure(adapter.settle(w.match()));
    expect(expired).toMatchObject({ kind: "expired_on_chain", code: 6062, errorName: "SettlementExpired" });
    expect(expired.transient).toBe(false);
    w.rpc.simulateResults = [{ err: { InstructionError: [0, { Custom: 6061 }] }, logs: [] }];
    expect(await failure(adapter.settle(w.match()))).toMatchObject({ kind: "engine_bug", code: 6061 });
    expect(w.rpc.sent).toHaveLength(0);
  });

  it("an attempt that landed with 6062 or 6061 is failed with a final failure; other landed errors are failed without one", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    const attempt = { ...legacyAttempt("TEST-SIG-D"), lastValidBlockHeight: 1000 };
    w.rpc.statuses.set("TEST-SIG-D", { err: { InstructionError: [0, { Custom: 6062 }] }, confirmationStatus: "confirmed" });
    const expired = await adapter.attemptState(match, attempt);
    expect(expired).toMatchObject({ state: "failed", final: { kind: "expired_on_chain", code: 6062 } });
    w.rpc.statuses.set("TEST-SIG-D", { err: { InstructionError: [0, { Custom: 6061 }] }, confirmationStatus: "confirmed" });
    expect(await adapter.attemptState(match, attempt)).toMatchObject({ state: "failed", final: { kind: "engine_bug" } });
    w.rpc.statuses.set("TEST-SIG-D", { err: { InstructionError: [0, { Custom: 6026 }] }, confirmationStatus: "confirmed" });
    const other = await adapter.attemptState(match, attempt);
    expect(other.state).toBe("failed");
    expect(other).not.toHaveProperty("final");
  });

  it("while the send gate names a reason (unknown program), nothing is signed, sent or rebroadcast; reads go on", async () => {
    const w = world();
    let gate: string | null = "unknown_program";
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator, sendGate: () => gate });
    const f = await failure(adapter.settle(w.match()));
    expect(f.transient).toBe(true);
    expect(f.message).toMatch(/settlement sends are paused \(unknown_program\)/);
    expect(w.rpc.calls).not.toContain("simulate");
    // A stored attempt is not rebroadcast while paused; its state is still read.
    const signed: SentAttempt = { txHash: "TEST-SIG-G", signedTx: new Uint8Array([1, 2, 3]), lastValidBlockHeight: 10_000, evmNonce: null };
    expect(await adapter.attemptState(w.match(), signed)).toMatchObject({ state: "pending" });
    expect(w.rpc.calls).not.toContain("sendRaw");
    expect(w.rpc.sent).toHaveLength(0);
    gate = null;
    await adapter.attemptState(w.match(), signed);
    expect(w.rpc.calls).toContain("sendRaw");
    await adapter.settle(w.match());
    expect(w.rpc.sent).toHaveLength(1);
  });
});

describe("Solana attempt state (before any resend): block height only, never the wall clock (E4a3e)", () => {
  it("a sent attempt is pending, its stored bytes sent again, until the FINALIZED block height passes its stored last valid height, then final", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    w.rpc.confirmResults = [new Error("Signature has expired: block height exceeded.")];
    const steps: string[] = [];
    let signed: SignedAttempt | undefined;
    const settling = adapter.settle(match, {
      onSigned: async (a) => {
        signed = a;
        steps.push(`signed ${a.txHash} (sends so far: ${w.rpc.sent.length})`);
      },
      onSent: async (h) => void steps.push(`sent ${h}`),
    });
    expect((await failure(settling)).kind).toBe("transient");
    const signature = base58.encode(w.rpc.sent[0]!.signatures[0]!);
    // Recorded before the send (E4a3d), reported again after it, both before the confirmation.
    expect(steps).toEqual([`signed ${signature} (sends so far: 0)`, `sent ${signature}`]);
    // E4a3e: the exact bytes sent and the blockhash's last valid height, before the send.
    expect(signed).toEqual({ txHash: signature, signedTx: w.rpc.sent[0]!.serialize(), lastValidBlockHeight: 1000, evmNonce: null });
    const attempt: SentAttempt = signed!;
    w.rpc.finalizedHeight = 1000; // = lastValidBlockHeight: a leader may still include it
    expect(await adapter.attemptState(match, attempt)).toMatchObject({ state: "pending" });
    // The same bytes again: the same signature, never a new transaction.
    expect(w.rpc.resent).toEqual([w.rpc.sent[0]!.serialize()]);
    expect(w.rpc.sent).toHaveLength(1);
    w.rpc.finalizedHeight = 1001;
    expect(await adapter.attemptState(match, attempt)).toMatchObject({ state: "failed", reason: expect.stringMatching(/expired: finalized block height 1001 passed its last valid 1000/) });
    expect(w.rpc.resent).toHaveLength(1); // expired: nothing sent
    // A fresh adapter (a restart) decides the same from the stored height alone.
    w.rpc.finalizedHeight = 1000;
    expect(await (await adapterFor(w)).attemptState(match, attempt)).toMatchObject({ state: "pending" });
  });

  it("a late landing is seen through its signature status: confirmed is landed, processed still pending, an error is final", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    const attempt = { ...legacyAttempt("TEST-SIG-X"), lastValidBlockHeight: 1000 };
    w.rpc.statuses.set("TEST-SIG-X", { err: null, confirmationStatus: "processed" });
    expect(await adapter.attemptState(match, attempt)).toMatchObject({ state: "pending" });
    w.rpc.statuses.set("TEST-SIG-X", { err: null, confirmationStatus: "confirmed" });
    expect(await adapter.attemptState(match, attempt)).toEqual({ state: "landed", txHash: "TEST-SIG-X" });
    w.rpc.statuses.set("TEST-SIG-X", { err: { InstructionError: [0, { Custom: 6026 }] }, confirmationStatus: "confirmed" });
    expect(await adapter.attemptState(match, attempt)).toMatchObject({ state: "failed" });
    // A status found after the height passed: landed in time, still landed.
    w.rpc.finalizedHeight = 5000;
    w.rpc.statuses.set("TEST-SIG-X", { err: null, confirmationStatus: "finalized" });
    expect(await adapter.attemptState(match, attempt)).toEqual({ state: "landed", txHash: "TEST-SIG-X" });
  });

  it("the finalized height is read BEFORE the status, so a status that appears in between is never missed", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    await adapter.attemptState(w.match(), { ...legacyAttempt("TEST-SIG-ORDER"), lastValidBlockHeight: 1000 });
    const reads = w.rpc.calls.filter((c) => c.startsWith("getBlockHeight") || c === "getSignatureStatus");
    expect(reads).toEqual(["getBlockHeight:finalized", "getSignatureStatus"]);
  });

  it("a legacy attempt (no stored height) is bounded at first sight by H0 = the confirmed block height: final once finalized passes H0 + 150; no clock", async () => {
    const w = world();
    const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator, log: (event, data) => lines.push({ event, data }) });
    const attempt = legacyAttempt("TEST-SIG-FROM-DB"); // no stored height: bounded by H0, never by its age
    w.rpc.confirmedHeight = 2000;
    w.rpc.finalizedHeight = 1990;
    expect(await adapter.attemptState(w.match(), attempt)).toMatchObject({ state: "pending", reason: expect.stringMatching(/H0 \+ 150 = 2150/) });
    expect(lines).toEqual([
      {
        event: "legacy_attempt",
        data: expect.objectContaining({ level: "warn", chain: "solana-devnet", txHash: "TEST-SIG-FROM-DB", h0: 2000, lastValidAtMost: 2150 }),
      },
    ]);
    // H0 is kept: the confirmed height moving on does not move the bound; logged once.
    w.rpc.confirmedHeight = 2140;
    w.rpc.finalizedHeight = 2150;
    expect(await adapter.attemptState(w.match(), attempt)).toMatchObject({ state: "pending" });
    expect(lines).toHaveLength(1);
    expect(w.rpc.resent).toEqual([]); // no stored bytes: nothing to send again
    w.rpc.finalizedHeight = 2151;
    expect(await adapter.attemptState(w.match(), attempt)).toMatchObject({ state: "failed", reason: expect.stringMatching(/finalized block height 2151 passed its bound H0 \+ 150 = 2150/) });
  });

  it("an RPC error while reading the attempt's state is thrown as transient (never taken as final)", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    w.rpc.failNextRead = new Error("429 Too Many Requests");
    expect((await failure(adapter.attemptState(w.match(), legacyAttempt("TEST-SIG-1")))).kind).toBe("transient");
  });

  it("a send that lands and fails after another send created the record is reported as already settled", async () => {
    const w = world();
    const adapter = await adapterFor(w);
    const match = w.match();
    const record = pdas().settlementRecord(uuidToBytes(match.id));
    w.rpc.onSend = () => {
      w.rpc.set(record, { owner: PROGRAM_ID, lamports: 1, data: new Uint8Array(9) });
      w.rpc.signaturesFor.set(record.toBase58(), ["TEST-SIG-WINNER"]);
    };
    w.rpc.confirmResults = [{ err: { InstructionError: [0, { Custom: 0 }] } }]; // confirm returns no logs
    expect(await adapter.settle(match)).toEqual({ txHash: "TEST-SIG-WINNER", alreadySettled: true });
  });
});

describe("the RPC answers another signature (E4a3e)", () => {
  it("ours is kept, the RPC's never stored nor in the error; possibly broadcast: no new send; 3 in one process pause sends, reads unchanged", async () => {
    const w = world();
    delete w.rpc.onSend; // nothing lands unless the test says so
    const lines: { event: string; data: Record<string, unknown> | undefined }[] = [];
    const guard = new RpcIdGuard({ log: (event, data) => void lines.push({ event, data }), rpcHosts: { "solana-devnet": "devnet.test.invalid" } });
    const adapter = await SolanaSettlementAdapter.create({ rpc: w.rpc, operator: w.operator, rpcIds: guard });
    const match = w.match();
    w.rpc.sendResults = ["TESTWRONGSIGNATURE1111111111111111111111111111111111111111111111"];
    let signed: SignedAttempt | undefined;
    const f = await failure(adapter.settle(match, { onSigned: async (a) => void (signed = a) }));
    w.rpc.sendResults = [];
    const ours = base58.encode(w.rpc.sent[0]!.signatures[0]!);
    expect(signed!.txHash).toBe(ours);
    expect([f.kind, f.message]).toEqual(["transient", expect.stringMatching(new RegExp(`another signature for transaction ${ours} \\(rpc_id_mismatch\\)`))]);
    expect(f.message).not.toContain("TESTWRONG");
    expect(lines[0]).toEqual({
      event: "rpc_id_mismatch",
      data: expect.objectContaining({ level: "error", chain: "solana-devnet", chainId: CHAINS["solana-devnet"].caip2, rpcHost: "devnet.test.invalid", expected: ours, returned: "TESTWRONGSIGNATURE1111111111111111111111111111111111111111111111", count: 1 }),
    });
    // Resolved by our signature: its stored bytes again while its blockhash is valid, nothing new.
    w.rpc.resendResults = ["TESTWRONG2", "TESTWRONG3"];
    expect(await adapter.attemptState(match, signed!)).toMatchObject({ state: "pending" });
    expect(await adapter.attemptState(match, signed!)).toMatchObject({ state: "pending" });
    expect(w.rpc.sent).toHaveLength(1);
    expect(guard.paused("solana-devnet")).toBe(true);
    expect(lines.map((l) => l.event)).toEqual(["rpc_id_mismatch", "rpc_id_mismatch", "rpc_id_mismatch", "settlement_paused"]);
    // Paused: no new transaction is signed, no rebroadcast; reads unchanged.
    const resent = w.rpc.resent.length;
    expect((await failure(adapter.settle(w.match()))).message).toMatch(/sends are paused \(rpc_untrusted/);
    expect(await adapter.attemptState(match, signed!)).toMatchObject({ state: "pending" });
    expect(w.rpc.resent).toHaveLength(resent);
    expect(w.rpc.sent).toHaveLength(1);
    expect(await adapter.isListed(w.asset.toBase58())).toBe(true);
    expect(guard.health()).toEqual({ "solana-devnet": { idMismatches: 3, paused: true } });
  });
});

describe("Settled event", () => {
  it("is decoded from the settle transaction's inner instructions", async () => {
    const w = world();
    const matchId = uuidToBytes("6f1c1d4e-2a3b-4c5d-8e6f-7a8b9c0d1e2f");
    const data = settledEventData({
      match_id: matchId,
      asset_mint: w.asset,
      payment_mint: w.usdt,
      buyer: w.buyer.publicKey,
      seller: w.seller.publicKey,
      asset_amount: 10n,
      payment_amount: 250_000_000n,
      fee: 1_250_000n,
      cashback: 250_000n,
    });
    w.rpc.transactions.set("TEST-SIG", {
      err: null,
      slot: 1,
      blockTime: 1,
      logs: [],
      innerInstructions: [
        { programId: TOKEN_2022_PROGRAM_ID, data: Uint8Array.of(12) },
        { programId: PROGRAM_ID, data },
      ],
    });
    const e = await fetchSettledEvent(w.rpc, "TEST-SIG");
    expect(e).toMatchObject({ assetAmount: 10n, paymentAmount: 250_000_000n, fee: 1_250_000n, cashback: 250_000n });
    expect(Array.from(e!.matchId)).toEqual(Array.from(matchId));
    expect(e!.buyer.equals(w.buyer.publicKey)).toBe(true);
    expect(decodeSettledEvent(Uint8Array.of(1, 2, 3))).toBeNull();
    expect(await fetchSettledEvent(w.rpc, "TEST-MISSING")).toBeNull();
  });
});

describe("operator keypair file", () => {
  const dir = mkdtempSync(join(tmpdir(), "niara-test-keys-"));
  const kp = Keypair.generate();
  const path = join(dir, "operator.json");
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });

  it("loads a 600 file outside the repository", () => {
    expect(loadKeypairFile(path, "operator").publicKey.equals(kp.publicKey)).toBe(true);
  });

  it("refuses a file readable by others, one inside the repository, and junk, without quoting the content", () => {
    const open = join(dir, "open.json");
    writeFileSync(open, JSON.stringify(Array.from(kp.secretKey)));
    chmodSync(open, 0o644);
    expect(() => loadKeypairFile(open, "operator")).toThrow(/readable by others/);
    expect(() => loadKeypairFile(join(REPO_ROOT, "package.json"), "operator")).toThrow(/inside the repository/);
    const junk = join(dir, "junk.json");
    writeFileSync(junk, JSON.stringify([1, 2, 3]), { mode: 0o600 });
    let message = "";
    try {
      loadKeypairFile(junk, "operator");
    } catch (e) {
      expect(e).toBeInstanceOf(KeypairFileError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/not a 64-byte keypair/);
    expect(message).not.toContain("[1,2,3]");
    expect(() => loadKeypairFile(join(dir, "missing.json"), "operator")).toThrow(/not found/);
  });

  it("loads the same keypair from a variable's content (SOLANA_OPERATOR_KEYPAIR_JSON), never quoting it in errors", () => {
    const json = JSON.stringify(Array.from(kp.secretKey));
    const fromEnv = loadKeypairSource({ from: "env", variable: "SOLANA_OPERATOR_KEYPAIR_JSON", json }, "operator");
    expect(fromEnv.publicKey.equals(kp.publicKey)).toBe(true);
    expect(loadKeypairSource({ from: "file", path }, "operator").publicKey.equals(kp.publicKey)).toBe(true);
    for (const [bad, why] of [
      ["[1,2,3]", /not a 64-byte keypair/],
      [json.slice(0, -1), /not valid JSON/],
      [JSON.stringify([...Array(64)].map(() => 256)), /not a 64-byte keypair/],
    ] as const) {
      let message = "";
      try {
        loadKeypairSource({ from: "env", variable: "SOLANA_OPERATOR_KEYPAIR_JSON", json: bad }, "operator");
      } catch (e) {
        expect(e).toBeInstanceOf(KeypairFileError);
        message = (e as Error).message;
      }
      expect(message).toMatch(why);
      expect(message).toContain("(SOLANA_OPERATOR_KEYPAIR_JSON)");
      expect(message).not.toContain(bad.slice(0, 8));
    }
    expect(() => keypairFromJson(JSON.stringify(Array(64).fill(0)), "zero key")).not.toThrow(/valid JSON/);
  });
});
