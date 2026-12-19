import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every artifact vendored from another repository against the hash and source commit
 * recorded in vendored.json: this repository only. The comparison with the sibling
 * repositories themselves is scripts/check-vendored.sh, run before every vendoring and
 * every deploy. No test reads another repository's working tree (the scan below).
 */

interface Artifact {
  id: string;
  kind: string;
  vendored: string;
  sha256: string;
  export?: string;
  entry?: string;
  size?: number;
  source: { repo: string; path: string; commit: string };
}

const ROOT = join(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "vendored.json"), "utf8")) as {
  repos: Record<string, { env: string; default: string }>;
  artifacts: Artifact[];
};
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

describe("vendored artifacts (vendored.json)", () => {
  it("lists each artifact once, with a known source repository, a path and a commit", () => {
    const ids = manifest.artifacts.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "niara-exchange-idl",
      "niara-settlement-abi",
      "niara-settlement-runtime-base-sepolia",
      "listing-registry-abi",
      "cashback-distributor-abi",
      "native-asset-token-abi",
      "niara-exchange-program-2026-11-14",
      "niara-exchange-program-e4p",
      "niara-wallet-program-w7j",
      "niara-wallet-idl",
    ]);
    for (const a of manifest.artifacts) {
      expect(manifest.repos[a.source.repo], a.id).toBeDefined();
      expect(a.source.path, a.id).toMatch(/\S/);
      expect(a.source.commit, a.id).toMatch(/^[0-9a-f]{7,40}$/);
      expect(a.sha256, a.id).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  for (const a of manifest.artifacts) {
    it(`${a.id}: ${a.vendored}${a.entry ? `#${a.entry}` : ""} has the recorded hash (${a.source.repo}@${a.source.commit})`, async () => {
      const path = join(ROOT, a.vendored);
      switch (a.kind) {
        case "file":
        case "git-file":
        case "runtime-code":
          expect(sha(readFileSync(path))).toBe(a.sha256);
          break;
        case "abi": {
          const mod = (await import(path)) as Record<string, unknown>;
          expect(sha(JSON.stringify(mod[a.export!], null, 2))).toBe(a.sha256);
          break;
        }
        case "exchange-program":
        case "wallet-program": {
          const list = JSON.parse(readFileSync(path, "utf8")) as { id: string; sha256: string; size: number }[];
          expect(list.find((e) => e.id === a.entry)).toMatchObject({ sha256: a.sha256, size: a.size });
          break;
        }
        default:
          throw new Error(`unknown kind ${a.kind}`);
      }
    });
  }

  it("every build in the vendored program registries is recorded", () => {
    for (const [file, kind] of [
      ["src/solana/niara-exchange-programs.json", "exchange-program"],
      ["src/solana/niara-wallet-programs.json", "wallet-program"],
    ] as const) {
      const list = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as { id: string }[];
      const recorded = manifest.artifacts.filter((a) => a.kind === kind).map((a) => a.entry);
      expect(list.map((e) => e.id), file).toEqual(recorded);
    }
  });
});

describe("hermetic tests", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));

  it("no test reads outside this repository: no home directory, no /mnt path, no sibling repository path, no git or other subprocess", () => {
    const forbidden = [
      /\bhomedir\s*\(/,
      /process\.env\.HOME\b/,
      /["'`]\/mnt\//,
      // A sibling repository as a path (~/x, /home/u/x, "x/...") or as a path segment ("x", ...).
      /(?:~|\/home\/[^/"'`]+|\/Users\/[^/"'`]+)\/niara-(?:exchange-solana|contracts|wallet|logs)\b/,
      /["'`]niara-(?:exchange-solana|contracts|wallet|logs)(?:\/|["'`]\s*[,)])/,
      /\bnode:child_process\b/,
      /\b(?:execFileSync|execSync|spawnSync)\s*\(/,
    ];
    const self = join(ROOT, "test", "vendored.test.ts");
    const offending: string[] = [];
    for (const f of files(join(ROOT, "test"))) {
      if (f === self) continue;
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          const code = line.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "");
          for (const re of forbidden) if (re.test(code)) offending.push(`${relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offending).toEqual([]);
  });
});
