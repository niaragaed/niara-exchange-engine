import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeSettledEvent, EVENT_IX_TAG } from "../../src/solana/events.ts";
import {
  DAY_COUNTER_WALLET_SIZE,
  LEGACY_WALLET_SIZE,
  NIARA_WALLET_PROGRAM_ID,
  UnknownWalletLayoutError,
  WALLET_DISCRIMINATOR,
  WALLET_SIZE,
  decodeNiaraWallet,
  niaraWalletAddress,
  niaraWalletDirectory,
  type WalletLayout,
} from "../../src/solana/niara-wallet.ts";
import { testPasskey } from "../intents/passkey.ts";
import { mockRpc } from "./mock-rpc.ts";
import { setWallet, testWallet, walletAccount } from "./niara-wallet-data.ts";

/**
 * The Wallet decoder against the niara_wallet IDL at niara-wallet 4a8dc50 (the program
 * upgrade of 2026-12-16: 806-byte wallets with sliding 24-hour windows, execute_proposal,
 * AgentProposalExecuted), and against real devnet accounts (read only, recorded by
 * scripts/fetch-niara-wallet-fixtures.ts). TESTNET ONLY.
 *
 * The IDL describes the current layout only; the two older layouts the program still
 * reads (`LegacyWallet`, `DayCounterWallet` in state.rs at 4a8dc50) are written below in
 * the IDL's own type notation, field for field.
 */

const IDL_PATH = join(import.meta.dirname, "../../src/solana/idl/niara_wallet.json");
const IDL = JSON.parse(readFileSync(IDL_PATH, "utf8")) as {
  address: string;
  accounts: { name: string; discriminator: number[] }[];
  events: { name: string; discriminator: number[] }[];
  instructions: { name: string; discriminator: number[] }[];
  types: TypeDef[];
};
const FIXTURES = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/niara-wallet-devnet.json"), "utf8")) as {
  program: string;
  binarySha256: string;
  lastDeploySlot: number;
  accounts: { address: string; slot: number; size: number; dataBase64: string }[];
  countsAtFetch: Record<string, number>;
};

// --- A test-only Borsh codec over IDL types (vec included, unlike src/solana/borsh.ts) ---

type IdlType = string | { array: [IdlType, number] } | { vec: IdlType } | { defined: { name: string } };
interface TypeDef {
  name: string;
  type: { kind: "struct"; fields: { name: string; type: IdlType }[] };
}
type Value = bigint | number | Uint8Array | PublicKey | Value[] | { [k: string]: Value };

/** state.rs at 4a8dc50, `LegacyWallet`, `DayCounterWallet`, `DayCounterAllowance`. */
const OLD_LAYOUTS: TypeDef[] = [
  {
    name: "LegacyWallet",
    type: {
      kind: "struct",
      fields: [
        { name: "id", type: { array: ["u8", 32] } },
        { name: "passkeys", type: { vec: { defined: { name: "Passkey" } } } },
        { name: "nonce", type: "u64" },
        { name: "bump", type: "u8" },
      ],
    },
  },
  {
    name: "DayCounterWallet",
    type: {
      kind: "struct",
      fields: [
        { name: "id", type: { array: ["u8", 32] } },
        { name: "passkeys", type: { vec: { defined: { name: "Passkey" } } } },
        { name: "nonce", type: "u64" },
        { name: "bump", type: "u8" },
        { name: "approval_threshold", type: "u8" },
        { name: "day_index", type: "i64" },
        { name: "sol_daily_allowance", type: "u64" },
        { name: "sol_spent_today", type: "u64" },
        { name: "allowances", type: { vec: { defined: { name: "DayCounterAllowance" } } } },
      ],
    },
  },
  {
    name: "DayCounterAllowance",
    type: {
      kind: "struct",
      fields: [
        { name: "mint", type: "pubkey" },
        { name: "amount", type: "u64" },
        { name: "spent_today", type: "u64" },
      ],
    },
  },
];
const TYPES = new Map([...IDL.types, ...OLD_LAYOUTS].map((t) => [t.name, t]));
/** `#[max_len]` of the Vec fields (state.rs: MAX_PASSKEYS, MAX_ALLOWANCE_MINTS). */
const MAX_LEN: Record<string, number> = { passkeys: 4, allowances: 4 };

function typeDef(name: string): TypeDef {
  const t = TYPES.get(name);
  if (!t || t.type.kind !== "struct") throw new Error(`no struct ${name} in the IDL`);
  return t;
}

const SCALAR: Record<string, number> = { u8: 1, u32: 4, u64: 8, i64: 8, pubkey: 32 };

/** Anchor `InitSpace` of a type, Vec fields at their max_len. */
function space(t: IdlType, field = ""): number {
  if (typeof t === "string") return SCALAR[t]!;
  if ("array" in t) return space(t.array[0]) * t.array[1];
  if ("vec" in t) return 4 + space(t.vec) * MAX_LEN[field]!;
  return typeDef(t.defined.name).type.fields.reduce((n, f) => n + space(f.type, f.name), 0);
}

function encode(t: IdlType, v: Value, out: number[]): void {
  if (typeof t === "string") {
    if (t === "pubkey") return void out.push(...(v as PublicKey).toBytes());
    const n = SCALAR[t]!;
    const b = new Uint8Array(n);
    const dv = new DataView(b.buffer);
    if (t === "u8") b[0] = Number(v);
    else if (t === "u32") dv.setUint32(0, Number(v), true);
    else if (t === "u64") dv.setBigUint64(0, BigInt(v as bigint), true);
    else dv.setBigInt64(0, BigInt(v as bigint), true);
    return void out.push(...b);
  }
  if ("array" in t) {
    if (t.array[0] === "u8") return void out.push(...(v as Uint8Array));
    return (v as Value[]).forEach((x) => encode(t.array[0], x, out));
  }
  if ("vec" in t) {
    encode("u32", (v as Value[]).length, out);
    return (v as Value[]).forEach((x) => encode(t.vec, x, out));
  }
  for (const f of typeDef(t.defined.name).type.fields) encode(f.type, (v as Record<string, Value>)[f.name]!, out);
}

function decode(t: IdlType, d: Uint8Array, at: { i: number }): Value {
  const dv = new DataView(d.buffer, d.byteOffset, d.length);
  if (typeof t === "string") {
    const i = at.i;
    at.i += SCALAR[t]!;
    if (t === "pubkey") return new PublicKey(d.subarray(i, i + 32));
    if (t === "u8") return d[i]!;
    if (t === "u32") return dv.getUint32(i, true);
    if (t === "u64") return dv.getBigUint64(i, true);
    return dv.getBigInt64(i, true);
  }
  if ("array" in t) {
    if (t.array[0] === "u8") {
      const v = Uint8Array.from(d.subarray(at.i, at.i + t.array[1]));
      at.i += t.array[1];
      return v;
    }
    return Array.from({ length: t.array[1] }, () => decode(t.array[0], d, at));
  }
  if ("vec" in t) return Array.from({ length: decode("u32", d, at) as number }, () => decode(t.vec, d, at));
  return Object.fromEntries(typeDef(t.defined.name).type.fields.map((f) => [f.name, decode(f.type, d, at)]));
}

const SIZE_OF: Record<WalletLayout, number> = { window: WALLET_SIZE, day_counter: DAY_COUNTER_WALLET_SIZE, legacy: LEGACY_WALLET_SIZE };
const STRUCT_OF: Record<WalletLayout, string> = { window: "Wallet", day_counter: "DayCounterWallet", legacy: "LegacyWallet" };

/** A Wallet account as the program writes it: discriminator, Borsh, zero-filled to its size (`fill` for the rest). */
function account(layout: WalletLayout, value: Record<string, Value>, fill?: Uint8Array): Uint8Array {
  const body: number[] = [];
  encode({ defined: { name: STRUCT_OF[layout] } }, value, body);
  const out = fill ? Uint8Array.from(fill.subarray(0, SIZE_OF[layout])) : new Uint8Array(SIZE_OF[layout]);
  out.set(WALLET_DISCRIMINATOR, 0);
  out.set(body, 8);
  return out;
}

const disc = (kind: string, name: string) => [...createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8)];

// --- The IDL at 4a8dc50 ---

describe("niara_wallet IDL (niara-wallet 4a8dc50)", () => {
  const repo = join(homedir(), "niara-wallet");

  it.skipIf(!existsSync(join(repo, ".git")))("the vendored copy is that commit's client/idl/niara_wallet.json", () => {
    const upstream = execFileSync("git", ["-C", repo, "show", "4a8dc50:client/idl/niara_wallet.json"], { encoding: "utf8" });
    expect(readFileSync(IDL_PATH, "utf8")).toBe(upstream);
  });

  it("is the devnet program, and its Wallet discriminator is the decoder's", () => {
    expect(IDL.address).toBe(NIARA_WALLET_PROGRAM_ID.toBase58());
    const wallet = IDL.accounts.find((a) => a.name === "Wallet")!;
    expect(wallet.discriminator).toEqual([...WALLET_DISCRIMINATOR]);
    expect(wallet.discriminator).toEqual(disc("account", "Wallet"));
  });

  it("sizes: 8 + InitSpace of Wallet is 806 (WALLET_SPACE), of DayCounterWallet 534, of LegacyWallet 313", () => {
    expect(8 + space({ defined: { name: "Wallet" } })).toBe(WALLET_SIZE);
    expect(8 + space({ defined: { name: "DayCounterWallet" } })).toBe(DAY_COUNTER_WALLET_SIZE);
    expect(8 + space({ defined: { name: "LegacyWallet" } })).toBe(LEGACY_WALLET_SIZE);
  });

  it("the three layouts share the prefix the engine reads: id, passkeys, nonce, bump", () => {
    const names = (s: string) => typeDef(s).type.fields.map((f) => f.name).slice(0, 4);
    for (const s of ["Wallet", "DayCounterWallet", "LegacyWallet"]) expect(names(s)).toEqual(["id", "passkeys", "nonce", "bump"]);
  });

  it("lists execute_proposal and AgentProposalExecuted with Anchor's discriminators", () => {
    expect(IDL.instructions.find((i) => i.name === "execute_proposal")!.discriminator).toEqual(disc("global", "execute_proposal"));
    expect(IDL.events.find((e) => e.name === "AgentProposalExecuted")!.discriminator).toEqual(disc("event", "AgentProposalExecuted"));
  });

  it("no engine event decoder takes an AgentProposalExecuted event-CPI for one of its own", () => {
    const body: number[] = [];
    encode("pubkey", PublicKey.unique(), body);
    encode("u64", 11n, body);
    encode("u8", 1, body);
    encode("pubkey", PublicKey.unique(), body);
    const data = Uint8Array.from([...EVENT_IX_TAG, ...disc("event", "AgentProposalExecuted"), ...body]);
    expect(decodeSettledEvent(data)).toBeNull();
  });
});

// --- Every layout, encoded from the IDL, decodes ---

const bytes = (n: number) => fc.uint8Array({ minLength: n, maxLength: n });
const u64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });
const i64 = fc.bigInt({ min: -(1n << 63n), max: (1n << 63n) - 1n });
const passkeyArb = fc.record({ pubkey: bytes(33), credential_id_hash: bytes(32) });
const pubkeyArb = bytes(32).map((b) => new PublicKey(b));
const windowArb = fc.record({ entries: fc.array(fc.record({ at: i64, amount: u64 }), { minLength: 4, maxLength: 4 }) });
const head = { id: bytes(32), passkeys: fc.array(passkeyArb, { maxLength: 4 }), nonce: u64, bump: fc.integer({ min: 0, max: 255 }) };
const arbs: Record<WalletLayout, fc.Arbitrary<Record<string, Value>>> = {
  window: fc.record({
    ...head,
    approval_threshold: fc.integer({ min: 0, max: 255 }),
    sol_daily_allowance: u64,
    sol_window: windowArb,
    allowances: fc.array(fc.record({ mint: pubkeyArb, amount: u64, window: windowArb }), { maxLength: 4 }),
  }),
  day_counter: fc.record({
    ...head,
    approval_threshold: fc.integer({ min: 0, max: 255 }),
    day_index: i64,
    sol_daily_allowance: u64,
    sol_spent_today: u64,
    allowances: fc.array(fc.record({ mint: pubkeyArb, amount: u64, spent_today: u64 }), { maxLength: 4 }),
  }),
  legacy: fc.record(head),
};

describe("decodeNiaraWallet against the IDL layouts", () => {
  for (const layout of ["window", "day_counter", "legacy"] as const) {
    it(`${layout} (${SIZE_OF[layout]} bytes): every encodable wallet decodes to its id, passkeys, nonce and bump`, () => {
      fc.assert(
        fc.property(arbs[layout], bytes(SIZE_OF[layout]), (v, fill) => {
          // Legacy: bytes after `bump` may be leftovers of a removed passkey (random here), never read.
          const d = account(layout, v, layout === "legacy" ? fill : undefined);
          const w = decodeNiaraWallet(d);
          expect(w.layout).toBe(layout);
          expect(w.legacy).toBe(layout === "legacy");
          expect(w.id).toEqual(v["id"]);
          expect(w.nonce).toBe(v["nonce"]);
          expect(w.bump).toBe(v["bump"]);
          const keys = v["passkeys"] as { pubkey: Uint8Array; credential_id_hash: Uint8Array }[];
          expect(w.passkeys).toEqual(keys.map((p) => ({ pubkey: p.pubkey, credentialIdHash: p.credential_id_hash })));
          expect(w.approvalThreshold).toBe(layout === "legacy" ? 1 : Math.max(1, v["approval_threshold"] as number));
        }),
        { numRuns: 200 },
      );
    });
  }

  it("a Wallet account it cannot read is UnknownWalletLayoutError, never 'not a wallet'", () => {
    const w = account("window", fc.sample(arbs.window, 1)[0]!);
    for (const size of [0 + 8, 312, 533, 535, 805, 807, 1024]) {
      const d = new Uint8Array(size);
      d.set(w.subarray(0, Math.min(size, w.length)));
      expect(() => decodeNiaraWallet(d), `size ${size}`).toThrow(UnknownWalletLayoutError);
    }
    const tooMany = Uint8Array.from(w);
    new DataView(tooMany.buffer).setUint32(40, 5, true);
    expect(() => decodeNiaraWallet(tooMany)).toThrow(UnknownWalletLayoutError);
    // Five allowances in an 806-byte account (at most 4): malformed.
    const v = { ...fc.sample(arbs.window, 1)[0]!, passkeys: [], allowances: [] };
    const d = account("window", v);
    new DataView(d.buffer).setUint32(8 + 32 + 4 + 8 + 1 + 1 + 8 + 64, 5, true);
    expect(() => decodeNiaraWallet(d)).toThrow(UnknownWalletLayoutError);
  });
});

describe("niaraWalletDirectory with every layout", () => {
  const a = testPasskey().publicKey;
  const b = testPasskey().publicKey;

  for (const layout of ["window", "day_counter", "legacy"] as const) {
    it(`${layout}: the wallet's passkeys, single and batched`, async () => {
      const rpc = mockRpc();
      const dir = niaraWalletDirectory(rpc, { ttlMs: 0, nowMs: () => 0 });
      const w = testWallet(a);
      setWallet(rpc, w, [a, b], layout);
      expect(await dir.passkeys(w.address.toBase58(), { fresh: true })).toEqual([a, b]);
      expect(await dir.passkeysOfMany([w.address.toBase58()])).toEqual(new Map([[w.address.toBase58(), [a, b]]]));
    });
  }

  it("an unreadable Wallet account throws on a single read and is left out of a batch (callers cancel nothing)", async () => {
    const rpc = mockRpc();
    const dir = niaraWalletDirectory(rpc, { ttlMs: 60_000, nowMs: () => 0 });
    const odd = testWallet(a);
    const fine = testWallet(b);
    setWallet(rpc, fine, [b]);
    const future = new Uint8Array(1000);
    future.set(WALLET_DISCRIMINATOR, 0);
    rpc.set(odd.address, walletAccount(future));
    await expect(dir.passkeys(odd.address.toBase58(), { fresh: false })).rejects.toThrow(UnknownWalletLayoutError);
    const many = await dir.passkeysOfMany([odd.address.toBase58(), fine.address.toBase58()]);
    expect(many.has(odd.address.toBase58())).toBe(false);
    expect(many.get(fine.address.toBase58())).toEqual([b]);
    // Not cached: a later read tries again.
    await expect(dir.passkeys(odd.address.toBase58(), { fresh: false })).rejects.toThrow(UnknownWalletLayoutError);
  });
});

// --- Real devnet accounts ---

/** `SpendWindow::from_day_counter` (state.rs at 4a8dc50). */
function fromDayCounter(day: bigint, spent: bigint, now: bigint): Value {
  const today = now >= 0n ? now / 86_400n : (now - 86_399n) / 86_400n;
  const at = day >= today ? now : (day + 1n) * 86_400n - 1n;
  const entries = [0, 1, 2, 3].map(() => ({ at: 0n, amount: 0n }) as Record<string, Value>);
  if (spent > 0n && now - at < 86_400n) entries[0] = { at, amount: spent };
  return { entries };
}

describe("real devnet Wallet accounts (fixtures)", () => {
  it("record the program and the deployed binary (sha256 of ProgramData, trailing zeros trimmed)", () => {
    expect(FIXTURES.program).toBe(NIARA_WALLET_PROGRAM_ID.toBase58());
    // = sha256 of target/deploy/niara_wallet.so (61107fb6...) with its 15 trailing zero bytes trimmed.
    expect(FIXTURES.binarySha256).toBe("e74be95ab834bcfe9422a38f624198b1bac13480ddd272e081e5c2d97e3345ee");
    expect(FIXTURES.accounts.length).toBeGreaterThan(0);
  });

  for (const f of FIXTURES.accounts) {
    it(`${f.address} (${f.size} bytes, slot ${f.slot}) decodes at its own PDA, as the IDL layout reads it`, async () => {
      const data = Uint8Array.from(Buffer.from(f.dataBase64, "base64"));
      expect(data.length).toBe(f.size);
      const w = decodeNiaraWallet(data);
      expect(niaraWalletAddress(w.id, w.bump)!.toBase58()).toBe(f.address);
      const layout = w.layout;
      const generic = decode({ defined: { name: STRUCT_OF[layout] } }, data, { i: 8 }) as Record<string, Value>;
      const keys = generic["passkeys"] as { pubkey: Uint8Array }[];
      expect(w.passkeys.map((p) => p.pubkey)).toEqual(keys.map((p) => p.pubkey));
      expect(w.nonce).toBe(generic["nonce"]);

      const rpc = mockRpc();
      const dir = niaraWalletDirectory(rpc, { ttlMs: 0, nowMs: () => 0 });
      rpc.set(new PublicKey(f.address), walletAccount(data));
      expect(await dir.passkeys(f.address, { fresh: true })).toEqual(keys.map((p) => p.pubkey));

      if (layout === "day_counter") {
        // DERIVED, not on-chain: the same wallet after its first owner action grows it to
        // 806 bytes (Wallet::load converts the day counters; execute writes WALLET_SPACE).
        const now = BigInt(Math.floor(Date.now() / 1000));
        const day = generic["day_index"] as bigint;
        const grown = account("window", {
          id: generic["id"]!,
          passkeys: generic["passkeys"]!,
          nonce: (generic["nonce"] as bigint) + 1n,
          bump: generic["bump"]!,
          approval_threshold: generic["approval_threshold"]!,
          sol_daily_allowance: generic["sol_daily_allowance"]!,
          sol_window: fromDayCounter(day, generic["sol_spent_today"] as bigint, now),
          allowances: (generic["allowances"] as Record<string, Value>[]).map((x) => ({
            mint: x["mint"]!,
            amount: x["amount"]!,
            window: fromDayCounter(day, x["spent_today"] as bigint, now),
          })),
        });
        expect(grown.length).toBe(WALLET_SIZE);
        rpc.set(new PublicKey(f.address), walletAccount(grown));
        expect(await dir.passkeys(f.address, { fresh: true })).toEqual(keys.map((p) => p.pubkey));
        // DERIVED: the 313-byte layout of a wallet created before the approval policy.
        const legacy = account("legacy", { id: generic["id"]!, passkeys: generic["passkeys"]!, nonce: generic["nonce"]!, bump: generic["bump"]! }, randomBytes(313));
        rpc.set(new PublicKey(f.address), walletAccount(legacy));
        expect(await dir.passkeys(f.address, { fresh: true })).toEqual(keys.map((p) => p.pubkey));
      }
    });
  }
});
