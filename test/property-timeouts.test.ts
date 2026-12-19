import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { PROPERTY_TESTS } from "./helpers/property-timeouts.ts";

/**
 * Every property test of 100 or more fast-check runs has a measured timeout (E4a3h, task
 * C): it is declared with `propIt` (test/helpers/property-it.ts), which takes its timeout
 * from test/helpers/property-timeouts.ts, and that table's run counts are the files' own.
 */

const ROOT = join(import.meta.dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".test.ts") ? [join(dir, d.name)] : []));

/** Each `fc.assert` with the test call around it (`it` or `propIt`) and its run count (fast-check's default: 100). */
function assertions(file: string): { caller: "it" | "propIt"; runs: number; line: number }[] {
  const s = readFileSync(file, "utf8");
  const params = /const PARAMS = \{ numRuns: (\d+) \}/.exec(s);
  const out: { caller: "it" | "propIt"; runs: number; line: number }[] = [];
  const calls = [...s.matchAll(/\b(propIt|it)\(/g)].map((m) => ({ caller: m[1] as "it" | "propIt", at: m.index }));
  for (const m of s.matchAll(/fc\.assert\(/g)) {
    const caller = calls.filter((c) => c.at < m.index).at(-1);
    const next = calls.find((c) => c.at > m.index)?.at ?? s.length;
    const body = s.slice(m.index, next);
    const literal = /numRuns: (\d+)/.exec(body);
    const runs = literal ? Number(literal[1]) : /\bPARAMS\b/.test(body) && params ? Number(params[1]) : 100;
    out.push({ caller: caller?.caller ?? "it", runs, line: s.slice(0, m.index).split("\n").length });
  }
  return out;
}

describe("property test timeouts", () => {
  it("every property test of 100 or more runs is declared with propIt; the others need no measured timeout", () => {
    const missing: string[] = [];
    let measured = 0;
    for (const f of files(join(ROOT, "test"))) {
      for (const a of assertions(f)) {
        if (a.caller === "propIt") measured += 1;
        else if (a.runs >= 100) missing.push(`${relative(ROOT, f)}:${a.line}: ${a.runs} runs under a plain it()`);
      }
    }
    expect(missing).toEqual([]);
    // The three wallet layouts share one propIt in a loop.
    expect(measured).toBe(PROPERTY_TESTS.length - 2);
  });

  it("the table's run counts are the files' own, and every timeout is set", () => {
    for (const file of new Set(PROPERTY_TESTS.map((t) => t.file))) {
      const inFile = assertions(join(ROOT, file)).filter((a) => a.caller === "propIt").map((a) => a.runs);
      const inTable = PROPERTY_TESTS.filter((t) => t.file === file).map((t) => t.runs);
      // The wallet layouts: one assertion in the file, three tests in the table.
      expect([...new Set(inTable)].sort(), file).toEqual([...new Set(inFile)].sort());
    }
    for (const t of PROPERTY_TESTS) expect(t.timeoutMs, t.name).toBeGreaterThan(0);
  });
});
