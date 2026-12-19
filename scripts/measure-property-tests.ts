/**
 * Measures the duration of every property test with 100 or more runs (E4a3h, task C), so
 * that each one's explicit timeout is a documented multiple of its worst observed time
 * (docs/decisions.md, "Property test timeouts"). TEST TOOLING ONLY: it runs vitest and
 * reads its JSON reports; nothing touches a network.
 *
 *   node scripts/measure-property-tests.ts alone <reps> [first] [last]
 *       runs each listed test (indexes first..last of PROPERTY_TESTS) by itself
 *       (`vitest run <file> -t <name>`), <reps> times, one vitest at a time;
 *   node scripts/measure-property-tests.ts suite <report.json>...
 *       reads the listed tests' durations from full-suite JSON reports (`vitest run` with
 *       `--testTimeout=600000 --reporter=default --reporter=json --outputFile.json=...`,
 *       e.g. its shards);
 *   node scripts/measure-property-tests.ts table
 *       prints the distribution per test and mode, the worst, and the timeout.
 *
 * Samples are appended to $MEASURE_DIR (default ~/niara-logs/e4a3h-c) as JSON lines. Run
 * it under ~/niara-exchange-solana/scripts/mem-cap.sh, alone (one heavy process at a time).
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MULTIPLE, PROPERTY_TESTS } from "../test/helpers/property-timeouts.ts";


/**
 * The timeout while measuring: long enough that a slow run finishes and is measured
 * instead of being cut at vitest's default 5 s (a timed-out run hides its duration).
 */
const MEASURE_TIMEOUT_MS = 600_000;

const DIR = process.env["MEASURE_DIR"] ?? join(homedir(), "niara-logs", "e4a3h-c");
const ROOT = join(import.meta.dirname, "..");

interface Report {
  numTotalTests: number;
  numPassedTests: number;
  testResults: { name: string; assertionResults: { title: string; status: string; duration?: number | null }[] }[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function durationsOf(report: Report): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of report.testResults) {
    for (const a of f.assertionResults) {
      if (a.status !== "passed" || a.duration == null) continue;
      for (const t of PROPERTY_TESTS) {
        if (f.name.endsWith(t.file) && a.title === t.name) out.set(`${t.file}|${t.name}`, a.duration);
      }
    }
  }
  return out;
}

function record(mode: string, t: { file: string; name: string }, durationMs: number, source: string): void {
  appendFileSync(join(DIR, `${mode}.jsonl`), JSON.stringify({ mode, file: t.file, name: t.name, durationMs, source, at: new Date().toISOString() }) + "\n");
}

function alone(reps: number, first: number, last: number): void {
  const out = join(DIR, "alone-report.json");
  for (let i = first; i <= last; i++) {
    const t = PROPERTY_TESTS[i]!;
    for (let r = 0; r < reps; r++) {
      rmSync(out, { force: true });
      const run = spawnSync(join(ROOT, "node_modules/.bin/vitest"), ["run", t.file, "-t", `(^| )${escape(t.name)}$`, `--testTimeout=${MEASURE_TIMEOUT_MS}`, "--reporter=json", `--outputFile=${out}`], {
        cwd: ROOT,
        encoding: "utf8",
      });
      const report = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as Report) : null;
      if (run.status !== 0 || report?.numPassedTests !== 1) {
        // Kept, never retried away: the report and the output of the failing run.
        const kept = join(DIR, `failure-${i}-rep${r + 1}-${Date.now()}.log`);
        writeFileSync(kept, [`exit ${run.status} signal ${run.signal}`, JSON.stringify(report, null, 2), run.stdout, run.stderr].join("\n\n"));
        appendFileSync(join(DIR, "failures.jsonl"), JSON.stringify({ file: t.file, name: t.name, rep: r + 1, status: run.status, kept }) + "\n");
        console.log(`alone: ${i} rep ${r + 1} FAILED (exit ${run.status}): ${kept}`);
        continue;
      }
      const d = durationsOf(report).get(`${t.file}|${t.name}`);
      if (d === undefined) throw new Error(`${t.name}: no duration in the report`);
      record("alone", t, d, `rep ${r + 1}`);
    }
    console.log(`alone: ${i} ${t.name.slice(0, 60)}: ${reps} reps`);
  }
}

function suite(files: string[]): void {
  for (const f of files) {
    const found = durationsOf(JSON.parse(readFileSync(f, "utf8")) as Report);
    for (const t of PROPERTY_TESTS) {
      const d = found.get(`${t.file}|${t.name}`);
      if (d !== undefined) record("suite", t, d, f);
    }
    console.log(`suite: ${f}: ${found.size} property test duration(s)`);
  }
}

function table(): void {
  const load = (mode: string) =>
    existsSync(join(DIR, `${mode}.jsonl`))
      ? readFileSync(join(DIR, `${mode}.jsonl`), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { file: string; name: string; durationMs: number })
      : [];
  const samples = { alone: load("alone"), suite: load("suite") };
  const stats = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] ?? NaN;
    return { n: s.length, p50: q(0.5), p95: q(0.95), max: s.at(-1) ?? NaN };
  };
  const ms = (x: number) => (Number.isNaN(x) ? "-" : `${Math.round(x)}`);
  const pick = (t: { file: string; name: string }, m: "alone" | "suite") => samples[m].filter((x) => x.file === t.file && x.name === t.name).map((x) => x.durationMs);
  // The longest stall: the largest excess of one sample over its test's median in that
  // mode, over every test and both modes. Stalls hit whichever test is running, so each
  // test's worst counts it on top of its own median (docs/decisions.md).
  let stall = 0;
  for (const t of PROPERTY_TESTS) {
    for (const m of ["alone", "suite"] as const) {
      const xs = pick(t, m);
      if (xs.length > 0) stall = Math.max(stall, Math.max(...xs) - stats(xs).p50);
    }
  }
  console.log(`longest stall: ${ms(stall)} ms; timeout = ceil(${MULTIPLE} x max(worst observed, slower median + longest stall)) s`);
  console.log("| # | Test | Runs | Alone n | Alone p50 / p95 / max (ms) | Suite n | Suite p50 / p95 / max (ms) | Worst observed (ms) | Worst with stall (ms) | Timeout (s) | Set (s) |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  PROPERTY_TESTS.forEach((t, i) => {
    const a = stats(pick(t, "alone"));
    const s = stats(pick(t, "suite"));
    const worst = Math.max(a.max || 0, s.max || 0);
    const withStall = Math.max(worst, Math.max(a.p50 || 0, s.p50 || 0) + stall);
    const timeout = Math.ceil((MULTIPLE * withStall) / 1000);
    const label = `${t.file.replace(/^test\//, "")}: ${t.name.length > 70 ? `${t.name.slice(0, 67)}...` : t.name}`;
    console.log(
      `| ${i} | ${label} | ${t.runs} | ${a.n} | ${ms(a.p50)} / ${ms(a.p95)} / ${ms(a.max)} | ${s.n} | ${ms(s.p50)} / ${ms(s.p95)} / ${ms(s.max)} | ${ms(worst)} | ${ms(withStall)} | ${timeout} | ${t.timeoutMs / 1000} |`,
    );
  });
}

mkdirSync(DIR, { recursive: true });
const [mode, ...args] = process.argv.slice(2);
if (mode === "alone") alone(Number(args[0] ?? 20), Number(args[1] ?? 0), Number(args[2] ?? PROPERTY_TESTS.length - 1));
else if (mode === "suite") suite(args);
else if (mode === "table") table();
else {
  console.error("usage: measure-property-tests.ts alone <reps> [first] [last] | suite <report.json>... | table");
  process.exitCode = 2;
}
