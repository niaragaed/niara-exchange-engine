/**
 * READ ONLY. Records real devnet `Wallet` accounts of the niara_wallet program, one per
 * layout the program reads (313, 534 and 806 bytes), as test fixtures, plus the sha256
 * of the deployed binary (ProgramData, trailing zeros trimmed, as niara-wallet's
 * docs/devnet-deploy.md computes it). No transaction, no write, no key.
 *
 *   node scripts/fetch-niara-wallet-fixtures.ts > test/solana/fixtures/niara-wallet-devnet.json
 *
 * Uses the public devnet endpoint (no API key, so nothing secret can reach the output).
 * Refuses any cluster whose genesis hash is not devnet's.
 */
import { createHash } from "node:crypto";
import { Connection, PublicKey } from "@solana/web3.js";
import { base58 } from "@scure/base";
import { SOLANA_DEVNET_GENESIS } from "../src/chains.ts";
import { NIARA_WALLET_PROGRAM_ID, WALLET_DISCRIMINATOR } from "../src/solana/niara-wallet.ts";

const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SIZES = [313, 534, 806] as const;
/** Accounts kept per layout (the oldest addresses first, so a re-run picks the same ones when they still exist). */
const PER_LAYOUT = 2;

const connection = new Connection("https://api.devnet.solana.com", "confirmed");
if ((await connection.getGenesisHash()) !== SOLANA_DEVNET_GENESIS) throw new Error("not devnet: refusing");

const program = await connection.getAccountInfo(NIARA_WALLET_PROGRAM_ID, "confirmed");
if (!program || !program.owner.equals(BPF_UPGRADEABLE_LOADER)) throw new Error("niara_wallet is not an upgradeable program");
const programData = new PublicKey(program.data.subarray(4, 36));
const pd = await connection.getAccountInfoAndContext(programData, "confirmed");
if (!pd.value) throw new Error("ProgramData not found");
// UpgradeableLoaderState::ProgramData: u32 tag, u64 slot, Option<Pubkey> authority (1 + 32): 45 bytes.
const lastDeploySlot = Number(Buffer.from(pd.value.data).readBigUInt64LE(4));
let end = pd.value.data.length;
while (end > 45 && pd.value.data[end - 1] === 0) end--;
const binarySha256 = createHash("sha256").update(pd.value.data.subarray(45, end)).digest("hex");

const layouts: Record<string, unknown[]> = {};
for (const size of SIZES) {
  const r = await connection.getProgramAccounts(NIARA_WALLET_PROGRAM_ID, {
    commitment: "confirmed",
    withContext: true,
    filters: [{ dataSize: size }, { memcmp: { offset: 0, bytes: base58.encode(WALLET_DISCRIMINATOR) } }],
  });
  layouts[String(size)] = r.value
    .map((a) => ({ address: a.pubkey.toBase58(), data: Buffer.from(a.account.data) }))
    .sort((a, b) => (a.address < b.address ? -1 : 1))
    .slice(0, PER_LAYOUT)
    .map((a) => ({ address: a.address, slot: r.context.slot, size, dataBase64: a.data.toString("base64") }));
  layouts[`${size}_count`] = [r.value.length];
}

console.log(
  JSON.stringify(
    {
      note: "TESTNET fixtures: real devnet niara_wallet Wallet accounts, read only (scripts/fetch-niara-wallet-fixtures.ts).",
      cluster: "solana-devnet",
      program: NIARA_WALLET_PROGRAM_ID.toBase58(),
      programData: programData.toBase58(),
      programDataSlot: pd.context.slot,
      lastDeploySlot,
      binarySha256,
      fetchedAt: new Date().toISOString(),
      accounts: SIZES.flatMap((s) => layouts[String(s)]),
      countsAtFetch: Object.fromEntries(SIZES.map((s) => [String(s), (layouts[`${s}_count`] as number[])[0]])),
    },
    null,
    2,
  ),
);
