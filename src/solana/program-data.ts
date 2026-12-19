import { PublicKey } from "@solana/web3.js";
import { scrubUrls } from "../net/url-secrets.ts";
import type { SolanaRpc } from "./rpc.ts";

/**
 * Reads an upgradeable program's binary from devnet, for the program guards (niara_wallet,
 * E4a3b; niara_exchange, E4a3g). TESTNET ONLY. Read-only: 2 RPC calls (the Program account,
 * then its ProgramData, which holds the binary after a 45-byte header and may end in zero
 * padding when a smaller binary replaced a bigger one or the account was extended).
 */

/** Header of an upgradeable loader ProgramData account: u32 tag 3, u64 slot, Option<Pubkey>. */
export const PROGRAM_DATA_HEADER = 45;
export const BPF_LOADER_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at, true);
const u64 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(at, true);

export type ProgramArea =
  /** `area`: everything after the ProgramData header; `slot`: the slot it was last deployed in. */
  | { ok: true; area: Uint8Array; slot: bigint }
  | { ok: false; error: string };

/**
 * The program area of `programId` (named `name` in the errors). Never rejects: an RPC
 * error, a timeout after `timeoutMs`, or a missing or malformed account is `{ ok: false }`.
 */
export async function readProgramArea(
  rpc: Pick<SolanaRpc, "getAccounts">,
  programId: PublicKey,
  name: string,
  timeoutMs = 15_000,
): Promise<ProgramArea> {
  const read = async (): Promise<ProgramArea> => {
    const [program] = await rpc.getAccounts([programId]);
    // Upgradeable loader `Program` account: u32 tag 2, then the ProgramData address.
    if (!program) return { ok: false, error: `the ${name} program account was not found` };
    if (!program.owner.equals(BPF_LOADER_UPGRADEABLE) || program.data.length < 36 || u32(program.data, 0) !== 2) {
      return { ok: false, error: `the ${name} program account is not an upgradeable loader Program` };
    }
    const programData = new PublicKey(program.data.subarray(4, 36));
    const [data] = await rpc.getAccounts([programData]);
    if (!data || !data.owner.equals(BPF_LOADER_UPGRADEABLE) || data.data.length <= PROGRAM_DATA_HEADER || u32(data.data, 0) !== 3) {
      return { ok: false, error: `the ${name} ProgramData account was not found or is not a ProgramData account` };
    }
    return { ok: true, area: data.data.subarray(PROGRAM_DATA_HEADER), slot: u64(data.data, 4) };
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<ProgramArea>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `no answer within ${timeoutMs} ms` }), timeoutMs);
  });
  try {
    return await Promise.race([read(), timeout]);
  } catch (e) {
    return { ok: false, error: scrubUrls(e instanceof Error ? e.message : String(e)) };
  } finally {
    clearTimeout(timer);
  }
}
