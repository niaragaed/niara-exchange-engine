import { it } from "vitest";
import { propertyTimeout } from "./property-timeouts.ts";

/**
 * TEST ONLY: `it` for a property test of 100 or more runs, with its measured timeout from
 * test/helpers/property-timeouts.ts (E4a3h). A name missing from that table throws at
 * collection, so a new or renamed property test cannot run with vitest's default 5 s.
 */
export function propertyIt(file: string): (name: string, fn: () => void | Promise<void>) => void {
  return (name, fn) => it(name, { timeout: propertyTimeout(file, name) }, fn);
}
