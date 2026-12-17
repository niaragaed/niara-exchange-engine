import { describe, expect, it } from "vitest";
import { ClosedError, DrainTimeoutError, InFlight } from "../../src/service/in-flight.ts";

describe("InFlight (E4a3c)", () => {
  it("close waits for the running operations, then refuses new ones", async () => {
    const f = new InFlight("test component");
    let done = false;
    const op = f.run("slow", () => new Promise<number>((r) => setTimeout(() => { done = true; r(7); }, 50)));
    await f.close(1_000);
    expect(done).toBe(true);
    expect(await op).toBe(7);
    expect(f.closed).toBe(true);
    await expect(f.run("late", async () => 1)).rejects.toBeInstanceOf(ClosedError);
    expect(() => f.assertOpen("a write")).toThrow("test component is closed: a write refused");
  });

  it("a failed operation counts as finished", async () => {
    const f = new InFlight("test component");
    const op = f.run("failing", async () => { throw new Error("TEST: boom"); });
    await expect(op).rejects.toThrow("TEST: boom");
    await f.close(10);
  });

  it("past the bound close throws, naming what still runs", async () => {
    const f = new InFlight("test component");
    void f.run("stuck", () => new Promise(() => undefined));
    void f.run("quick", async () => 1);
    const e = await f.close(30).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DrainTimeoutError);
    expect((e as DrainTimeoutError).pending).toEqual(["stuck"]);
  });
});
