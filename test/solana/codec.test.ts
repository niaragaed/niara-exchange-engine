import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hex } from "@scure/base";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { uuidToBytes } from "../../src/engine/ids.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  decodeConfig,
  decodeListing,
  decodeMintDecimals,
  decodeTokenAccount,
  pdas,
} from "../../src/solana/accounts.ts";
import { concat, encodeFields } from "../../src/solana/borsh.ts";
import { IDL, IDL_PATH, PROGRAM_ID, idlInstruction } from "../../src/solana/idl.ts";
import { SettlementFailure, isTransientRpcError, mapTransactionError } from "../../src/solana/errors.ts";
import { assertDevnet } from "../../src/solana/rpc.ts";
import { configData, listingData, mintData, mockRpc, tokenAccountData } from "./mock-rpc.ts";

const SOLANA_REPO_IDL = join(homedir(), "niara-exchange-solana", "target", "idl", "niara_exchange.json");

describe("vendored IDL", () => {
  it.skipIf(!existsSync(SOLANA_REPO_IDL))("equals the Solana repo's build", () => {
    expect(readFileSync(IDL_PATH, "utf8")).toBe(readFileSync(SOLANA_REPO_IDL, "utf8"));
  });

  it("is the E4p build's IDL (845946a), byte for byte: sha256 d0db7848...", () => {
    expect(createHash("sha256").update(readFileSync(IDL_PATH)).digest("hex")).toBe("d0db7848907934086e046f893171e083ee4170340b716f2b8ab87e1c506e6f7e");
  });

  it("is the devnet program, with settle(match_id: [u8; 16], asset_amount: u64, payment_amount: u64, deadline: i64)", () => {
    expect(PROGRAM_ID.toBase58()).toBe("B311xH3PcEx86gdRbuinrGrh1r9G2qzjDCji8uc6eD9v");
    const settle = idlInstruction("settle");
    expect(settle.discriminator).toEqual([175, 42, 185, 87, 144, 131, 102, 212]);
    expect(settle.args).toEqual([
      { name: "match_id", type: { array: ["u8", 16] } },
      { name: "asset_amount", type: "u64" },
      { name: "payment_amount", type: "u64" },
      { name: "deadline", type: "i64" },
    ]);
    expect(settle.accounts).toHaveLength(22);
    expect(settle.accounts.at(-2)?.name).toBe("event_authority");
    expect(IDL.errors.find((e) => e.code === 6025)?.name).toBe("DelegateNotSet");
    expect(IDL.errors.find((e) => e.code === 6061)?.name).toBe("ZeroDeadline");
    expect(IDL.errors.find((e) => e.code === 6062)?.name).toBe("SettlementExpired");
  });

  it("encodes settle's 48 bytes exactly as the program repo's Anchor coder does (fixture built there)", () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "settle-48-anchor.json"), "utf8")) as {
      idl_sha256: string;
      cases: { name: string; match_id: string; asset_amount: string; payment_amount: string; deadline: string; length: number; data_hex: string }[];
    };
    expect(fixture.idl_sha256).toBe(createHash("sha256").update(readFileSync(IDL_PATH)).digest("hex"));
    expect(fixture.cases.map((c) => c.name)).toEqual(["typical", "max", "one"]);
    const settle = idlInstruction("settle");
    for (const c of fixture.cases) {
      const data = concat([
        Uint8Array.from(settle.discriminator),
        encodeFields(settle.args, {
          match_id: uuidToBytes(c.match_id),
          asset_amount: BigInt(c.asset_amount),
          payment_amount: BigInt(c.payment_amount),
          deadline: BigInt(c.deadline),
        }),
      ]);
      expect(data.length).toBe(48);
      expect(c.length).toBe(48);
      expect(hex.encode(data)).toBe(c.data_hex);
    }
    // The layout, field by field (little-endian): discriminator | match_id 16 | u64 | u64 | i64.
    const typical = hex.decode(fixture.cases[0]!.data_hex);
    const dv = new DataView(typical.buffer, typical.byteOffset);
    expect(Array.from(typical.subarray(0, 8))).toEqual([175, 42, 185, 87, 144, 131, 102, 212]);
    expect(Array.from(typical.subarray(8, 24))).toEqual(Array.from(uuidToBytes("0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0")));
    expect(dv.getBigUint64(24, true)).toBe(100n);
    expect(dv.getBigUint64(32, true)).toBe(2_500_000_000n);
    expect(dv.getBigInt64(40, true)).toBe(1_797_644_825n);
  });
});

describe("program addresses", () => {
  it("knows the token programs", () => {
    expect(TOKEN_PROGRAM_ID.toBase58()).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(TOKEN_2022_PROGRAM_ID.toBase58()).toBe("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    expect(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()).toBe("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  });

  it("derives the devnet deployment's PDAs (deployment.json)", () => {
    const p = pdas();
    expect(p.config().toBase58()).toBe("HRbQRCDQDRe4BxfRJfPaywyqeWks9SjoH9jpMsRJDAFE");
    expect(p.vaultAuthority().toBase58()).toBe("84kn8YgJXxTVSRkBuNXLtxmeHDUiBMSSVzfgqzGmuu8U");
    const usdt = new PublicKey("8iWQ7VxYrkUv471vEoZ664eLwDzWinPiCJpRvcTUA24y");
    expect(p.feeVault(usdt).toBase58()).toBe("2A7HdMHydgPvjxrZgU2XEHPCKxhJkkp7eA1JfhWajqCE");
    expect(p.feeLedger(usdt).toBase58()).toBe("FVpx3pynbAiTDmAeCEco7ug4XRf4Pcb1jKeQj5LU4Qf");
    expect(p.listing(usdt).toBase58()).toBe("3akRnDyay46DHopQzEJrcAybki99LKyjVM2YhyhisYNy");
  });

  it("derives associated token accounts per token program", () => {
    const mint = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    expect(associatedTokenAddress(mint, owner, TOKEN_2022_PROGRAM_ID)).not.toEqual(
      associatedTokenAddress(mint, owner, TOKEN_PROGRAM_ID),
    );
  });
});

describe("account decoding", () => {
  it("decodes Config and Listing from their IDL layouts, and refuses another account", () => {
    const op = Keypair.generate().publicKey;
    const fee = Keypair.generate().publicKey;
    expect(decodeConfig(configData({ settlementOperator: op, feeMint: fee, paused: true }))).toEqual({
      settlementOperator: op,
      feeMint: fee,
      feeBps: 50,
      cashbackBps: 2000,
      paused: true,
    });
    const mint = Keypair.generate().publicKey;
    const l = decodeListing(listingData({ mint, assetClass: "Equity", status: "Quoted" }));
    expect([l.assetMint, l.assetClass, l.status, l.cashbackEligible]).toEqual([mint, "Equity", "Quoted", true]);
    expect(() => decodeListing(configData({ settlementOperator: op, feeMint: fee }))).toThrow(/discriminator/);
  });

  it("decodes token accounts (delegate, delegated amount) and mint decimals", () => {
    const mint = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const delegate = Keypair.generate().publicKey;
    expect(decodeTokenAccount(tokenAccountData({ mint, owner, amount: 900n, delegate, delegatedAmount: 10n }))).toEqual({
      mint,
      owner,
      amount: 900n,
      delegate,
      state: 1,
      delegatedAmount: 10n,
    });
    expect(decodeTokenAccount(tokenAccountData({ mint, owner, amount: 5n })).delegate).toBeNull();
    expect(decodeMintDecimals(mintData(6))).toBe(6);
    expect(() => decodeTokenAccount(new Uint8Array(10))).toThrow(/too short/);
  });

  it("encodes u64 and i64 little-endian and refuses out-of-range values", () => {
    const fields = idlInstruction("settle").args;
    const bytes = encodeFields(fields, { match_id: new Uint8Array(16).fill(1), asset_amount: 10n, payment_amount: 258n, deadline: 259n });
    expect(bytes.length).toBe(40);
    expect(Array.from(bytes.subarray(16, 24))).toEqual([10, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(bytes.subarray(24, 26))).toEqual([2, 1]);
    expect(Array.from(bytes.subarray(32, 40))).toEqual([3, 1, 0, 0, 0, 0, 0, 0]);
    expect(() => encodeFields(fields, { match_id: new Uint8Array(16), asset_amount: 1n << 64n, payment_amount: 1n, deadline: 1n })).toThrow(
      /u64/,
    );
    expect(() => encodeFields(fields, { match_id: new Uint8Array(15), asset_amount: 1n, payment_amount: 1n, deadline: 1n })).toThrow(
      /16 bytes/,
    );
    // i64: never wrapped silently.
    expect(() => encodeFields(fields, { match_id: new Uint8Array(16), asset_amount: 1n, payment_amount: 1n, deadline: 1n << 63n })).toThrow(/i64/);
    expect(() => encodeFields(fields, { match_id: new Uint8Array(16), asset_amount: 1n, payment_amount: 1n, deadline: -(1n << 63n) - 1n })).toThrow(/i64/);
    expect(() => encodeFields(fields, { match_id: new Uint8Array(16), asset_amount: 1n, payment_amount: 1n })).toThrow(/missing argument deadline/);
  });
});

describe("errors and cluster", () => {
  it("maps program errors from the IDL, Anchor constraint logs, operator funds and the replay guard", () => {
    const delegate = mapTransactionError({ InstructionError: [0, { Custom: 6025 }] }, []);
    expect(delegate).toBeInstanceOf(SettlementFailure);
    expect((delegate as SettlementFailure).message).toMatch(/DelegateNotSet \(6025\): Token account has not delegated/);
    expect((delegate as SettlementFailure).transient).toBe(false);
    const constraint = mapTransactionError({ InstructionError: [0, { Custom: 3012 }] }, [
      "Program log: AnchorError caused by account: cashback_ledger. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized.",
    ]);
    expect(constraint).toMatchObject({ kind: "account", code: 3012, errorName: "AccountNotInitialized" });
    expect(mapTransactionError({ InstructionError: [0, { Custom: 0 }] }, [
      "Allocate: account Address { address: X, base: None } already in use",
    ])).toBe("already_settled");
    expect(mapTransactionError("InsufficientFundsForFee", [])).toMatchObject({ kind: "operator_funds" });
  });

  it("maps the settle deadline's errors to final failures (E4a3g): 6062 expired_on_chain, 6061 engine_bug, from the code or the Anchor log", () => {
    const expired = mapTransactionError({ InstructionError: [0, { Custom: 6062 }] }, []);
    expect(expired).toMatchObject({ kind: "expired_on_chain", code: 6062, errorName: "SettlementExpired" });
    expect((expired as SettlementFailure).message).toMatch(/^expired_on_chain: SettlementExpired \(6062\): Settlement deadline has passed/);
    expect((expired as SettlementFailure).transient).toBe(false);
    const zero = mapTransactionError({ InstructionError: [0, { Custom: 6061 }] }, []);
    expect(zero).toMatchObject({ kind: "engine_bug", code: 6061, errorName: "ZeroDeadline" });
    expect((zero as SettlementFailure).message).toMatch(/^engine_bug: ZeroDeadline \(6061\)/);
    expect((zero as SettlementFailure).transient).toBe(false);
    // From the program's log line when the error carries no custom code.
    const fromLog = mapTransactionError("AccountInUse" as never, [
      "Program log: AnchorError occurred. Error Code: SettlementExpired. Error Number: 6062. Error Message: Settlement deadline has passed.",
    ]);
    expect(fromLog).toMatchObject({ kind: "expired_on_chain", code: 6062 });
    // A name that is not this program's error under that number is not a deadline error.
    expect(mapTransactionError("AccountInUse" as never, [
      "Program log: AnchorError occurred. Error Code: SettlementExpired. Error Number: 7000. Error Message: someone else's.",
    ])).toMatchObject({ kind: "program", code: 7000 });
  });

  it("classifies transient RPC errors", () => {
    for (const m of ["429 Too Many Requests", "fetch failed", "Blockhash not found", "block height exceeded", "ETIMEDOUT"]) {
      expect(isTransientRpcError(new Error(m))).toBe(true);
    }
    expect(isTransientRpcError(new Error("custom program error: 0x1789"))).toBe(false);
  });

  it("refuses any cluster but devnet", async () => {
    const rpc = mockRpc();
    await expect(assertDevnet(rpc)).resolves.toBeUndefined();
    rpc.genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"; // mainnet-beta
    await expect(assertDevnet(rpc)).rejects.toThrow(/not devnet/);
  });
});
