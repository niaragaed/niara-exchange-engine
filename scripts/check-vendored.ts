/**
 * Compares every artifact recorded in vendored.json with the sibling repository it was
 * taken from, read only: the IDL from niara-exchange-solana, the ABIs and the runtime code
 * from niara-contracts' build output, the program binaries, the niara_wallet IDL and build.
 * Run through scripts/check-vendored.sh before every vendoring and every deploy. The test
 * suite never reads another repository (test/vendored.test.ts checks this repository's
 * artifacts against vendored.json only). TESTNET ONLY: nothing is written anywhere and
 * nothing touches a network.
 *
 * The sibling paths: NIARA_EXCHANGE_SOLANA_DIR, NIARA_CONTRACTS_DIR, NIARA_WALLET_DIR and
 * NIARA_LOGS_DIR, defaults in vendored.json. One line per artifact: MATCH, MISMATCH or
 * ABSENT, with the recorded commit and the sibling's HEAD. Exit 0 only if every artifact
 * matches.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { classifyExchangeProgram } from "../src/solana/niara-exchange-program.ts";
import { programDigest } from "../src/solana/niara-wallet-program.ts";

interface Source {
  repo: string;
  path: string;
  commit: string;
  registry?: string;
  registryCommit?: string;
}

interface Artifact {
  id: string;
  kind: "file" | "abi" | "runtime-code" | "exchange-program" | "wallet-program" | "git-file";
  vendored: string;
  sha256: string;
  export?: string;
  immutable?: string;
  entry?: string;
  size?: number;
  source: Source;
}

interface Manifest {
  repos: Record<string, { env: string; default: string }>;
  artifacts: Artifact[];
}

const ROOT = join(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "vendored.json"), "utf8")) as Manifest;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const short = (h: string) => `${h.slice(0, 8)}…`;

function repoDir(repo: string): { dir: string; env: string } {
  const r = manifest.repos[repo];
  if (!r) throw new Error(`vendored.json: unknown repo ${repo}`);
  const raw = process.env[r.env] ?? r.default;
  return { dir: raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw, env: r.env };
}

function git(dir: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** The sibling's HEAD, and how the recorded commit relates to it. */
function headOf(dir: string, commit: string): string {
  if (!existsSync(join(dir, ".git"))) return "not a git repository";
  const head = git(dir, ["rev-parse", "--short", "HEAD"]) ?? "?";
  const known = git(dir, ["cat-file", "-t", commit]) === "commit";
  if (!known) return `HEAD ${head}, recorded commit ${commit} unknown there`;
  const ancestor = git(dir, ["merge-base", "--is-ancestor", commit, "HEAD"]) !== null;
  return `HEAD ${head}${ancestor ? "" : `, ${commit} is not an ancestor of HEAD`}`;
}

/** This repository's artifact, hashed as vendored.json records it. */
async function vendoredHash(a: Artifact): Promise<string> {
  const path = join(ROOT, a.vendored);
  if (a.kind === "abi") {
    const mod = (await import(path)) as Record<string, unknown>;
    return sha(JSON.stringify(mod[a.export!], null, 2));
  }
  if (a.kind === "exchange-program" || a.kind === "wallet-program") {
    const list = JSON.parse(readFileSync(path, "utf8")) as { id: string; sha256: string; size: number }[];
    const e = list.find((x) => x.id === a.entry);
    return e && e.size === a.size ? e.sha256 : `entry ${a.entry} missing or of another size`;
  }
  return sha(readFileSync(path));
}

/** The sibling's artifact, hashed the same way; null when it is not on this machine. */
function siblingHash(a: Artifact, dir: string): { hash: string; detail?: string } | null {
  const file = join(dir, a.source.path);
  switch (a.kind) {
    case "file":
      return existsSync(file) ? { hash: sha(readFileSync(file)) } : null;
    case "abi": {
      if (!existsSync(file)) return null;
      const built = JSON.parse(readFileSync(file, "utf8")) as { abi: unknown };
      return { hash: sha(JSON.stringify(built.abi, null, 2)), detail: `build output sha256 ${short(sha(readFileSync(file)))}` };
    }
    case "runtime-code": {
      if (!existsSync(file)) return null;
      const built = JSON.parse(readFileSync(file, "utf8")) as { deployedBytecode: { object: string; immutableReferences: Record<string, { start: number; length: number }[]> } };
      let code = built.deployedBytecode.object.replace(/^0x/, "");
      const value = a.immutable!.toLowerCase().replace(/^0x/, "").padStart(64, "0");
      const refs = Object.values(built.deployedBytecode.immutableReferences).flat();
      for (const r of refs) code = code.slice(0, r.start * 2) + value + code.slice((r.start + r.length) * 2);
      const fixture = readFileSync(join(ROOT, a.vendored), "utf8");
      // The fixture is the code as one line; compare the code, report the fixture's hash.
      return { hash: `0x${code}` === fixture.trim() ? sha(readFileSync(join(ROOT, a.vendored))) : sha(`0x${code}\n`), detail: `${refs.length} immutable reference(s) filled` };
    }
    case "exchange-program": {
      if (!existsSync(file)) return null;
      const elf = new Uint8Array(readFileSync(file));
      // As the guard sees it: the build as deployed, and after a zero-padded extension.
      const asDeployed = classifyExchangeProgram(elf, 1n);
      const padded = classifyExchangeProgram(Uint8Array.from([...elf, ...new Uint8Array(10_240)]), 1n);
      const label = (c: typeof asDeployed) => (c.status === "known" ? c.label : c.status);
      return { hash: elf.length === a.size ? sha(elf) : `size ${elf.length}`, detail: `guard: ${label(asDeployed)}, padded ${label(padded)}` };
    }
    case "wallet-program": {
      if (!existsSync(file)) return null;
      const d = programDigest(new Uint8Array(readFileSync(file)));
      let detail = "wallet registry absent";
      const registry = join(dir, a.source.registry!);
      if (existsSync(registry)) {
        const list = JSON.parse(readFileSync(registry, "utf8")) as { id: string; sha256: string; size: number }[];
        const e = list.find((x) => x.id === a.entry);
        detail = e && e.sha256 === a.sha256 && e.size === a.size ? `wallet registry ${a.source.registry} lists it` : `wallet registry ${a.source.registry} DIFFERS`;
        if (!detail.endsWith("lists it")) return { hash: "registry differs", detail };
      }
      return { hash: d.size === a.size ? d.sha256 : `size ${d.size}`, detail };
    }
    case "git-file": {
      if (!existsSync(join(dir, ".git"))) return null;
      let bytes: Buffer;
      try {
        bytes = execFileSync("git", ["-C", dir, "show", `${a.source.commit}:${a.source.path}`], { stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        return { hash: `git show ${a.source.commit}:${a.source.path} failed` };
      }
      const changed = git(dir, ["diff", "--quiet", a.source.commit, "HEAD", "--", a.source.path]) === null;
      return { hash: sha(bytes), detail: changed ? `${a.source.path} changed since ${a.source.commit}` : `${a.source.path} unchanged at HEAD` };
    }
  }
}

let failed = 0;
for (const a of manifest.artifacts) {
  const { dir, env } = repoDir(a.source.repo);
  const recorded = `recorded ${a.source.repo}@${a.source.commit}`;
  const mine = await vendoredHash(a);
  const theirs = siblingHash(a, dir);
  const where = `${a.vendored}${a.entry ? `#${a.entry}` : ""}`;
  if (theirs === null) {
    failed += 1;
    console.log(`ABSENT    ${a.id}  ${where}  ${recorded}  ${join(dir, a.source.path)} not found (${env})`);
    continue;
  }
  const ok = mine === a.sha256 && theirs.hash === a.sha256;
  if (!ok) failed += 1;
  const hashes = ok ? `sha256 ${short(a.sha256)}` : `recorded ${short(a.sha256)}, vendored ${mine.length === 64 ? short(mine) : mine}, sibling ${theirs.hash.length === 64 ? short(theirs.hash) : theirs.hash}`;
  console.log(
    `${ok ? "MATCH   " : "MISMATCH"}  ${a.id}  ${where}  ${hashes}  ${recorded}  sibling ${headOf(dir, a.source.commit)}${theirs.detail ? `; ${theirs.detail}` : ""}`,
  );
}
console.log(failed === 0 ? `all ${manifest.artifacts.length} vendored artifacts match` : `${failed} of ${manifest.artifacts.length} vendored artifacts do not match or could not be read`);
process.exitCode = failed === 0 ? 0 : 1;
