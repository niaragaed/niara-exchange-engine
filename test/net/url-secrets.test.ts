import net from "node:net";
import { Connection } from "@solana/web3.js";
import { BaseError, HttpRequestError, createPublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/config.ts";
import { writeSettlement } from "../../src/db/settlements.ts";
import { httpTransport } from "../../src/evm/client.ts";
import { redactError, redactUrl, redactingMethods, scrubUrls, urlSecrets } from "../../src/net/url-secrets.ts";
import { connectionRpc } from "../../src/solana/rpc.ts";

/**
 * The RPC key never leaves in an error: the RPC adapters remove their URL's credentials
 * from every error at the boundary, and the settlements table never stores a URL.
 * Test-only fake keys.
 */

const PATH_KEY = "PATHKEY-test-0123456789abcdef";
const QUERY_KEY = "QUERYKEY-test-0123456789abcdef";
const PASSWORD = "pa55word-test-secret";
const KEYS = [PATH_KEY, QUERY_KEY, PASSWORD, encodeURIComponent(PASSWORD)];
const keyed = (port: number) => `http://user:${PASSWORD}@127.0.0.1:${port}/v2/${PATH_KEY}?api-key=${QUERY_KEY}`;

/** Every string reachable from an error (own properties, causes), to search for a key. */
function allText(e: unknown, seen = new Set<unknown>()): string {
  if (typeof e === "string") return e;
  if (e === null || typeof e !== "object" || seen.has(e)) return "";
  seen.add(e);
  const parts: string[] = [];
  for (const k of Object.getOwnPropertyNames(e)) parts.push(allText((e as Record<string, unknown>)[k], seen));
  return parts.join("\n");
}

async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("redactUrl", () => {
  const url = `https://user:${PASSWORD}@devnet.helius-rpc.example/v2/${PATH_KEY}?api-key=${QUERY_KEY}`;

  it("replaces the URL by its host, and each credential piece wherever it appears", () => {
    const text = `request to ${new URL(url).href} failed; key ${PATH_KEY}; q ${QUERY_KEY}; pw ${encodeURIComponent(PASSWORD)}`;
    const out = redactUrl(text, url);
    for (const k of KEYS) expect(out).not.toContain(k);
    expect(out).toContain("https://devnet.helius-rpc.example/<redacted>");
  });

  it("a bare endpoint becomes host/<redacted> once (no doubled marker), and short path segments are left alone", () => {
    expect(redactUrl("to https://api.devnet.solana.com/ and https://api.devnet.solana.com", "https://api.devnet.solana.com")).toBe(
      "to https://api.devnet.solana.com/<redacted> and https://api.devnet.solana.com/<redacted>",
    );
    expect(urlSecrets("https://rpc.hyperliquid-testnet.xyz/evm")).toEqual([]);
    expect(redactUrl("the /evm path", "https://rpc.hyperliquid-testnet.xyz/evm")).toBe("the /evm path");
  });

  it("scrubUrls masks any URL (for texts whose URL is unknown)", () => {
    expect(scrubUrls(`failed: request to ${url} failed, reason: x`)).toBe("failed: request to <url> failed, reason: x");
  });
});

describe("redactError", () => {
  it("cleans a viem error in place: same class, message, shortMessage, details, url, metaMessages and causes", () => {
    const url = keyed(1);
    const cause = new Error(`fetch failed for ${url}`);
    const e = new HttpRequestError({ url, body: { method: "eth_chainId" }, details: `connect ECONNREFUSED ${url}`, cause });
    expect(allText(e)).toContain(PATH_KEY);
    const out = redactError(e, url);
    expect(out).toBe(e);
    expect(out).toBeInstanceOf(HttpRequestError);
    expect(out).toBeInstanceOf(BaseError);
    const text = allText(out);
    for (const k of KEYS) expect(text).not.toContain(k);
    expect(e.shortMessage).toBe("HTTP request failed.");
  });

  it("a thrown string becomes an Error without the key", () => {
    const out = redactError(`boom ${keyed(1)}`, keyed(1));
    expect(out).toBeInstanceOf(Error);
    expect((out as Error).message).not.toContain(PATH_KEY);
  });

  it("redactingMethods covers sync throws and rejections, and passes results through", async () => {
    const url = keyed(1);
    const o = redactingMethods(
      {
        ok: async () => 7,
        rejects: async () => {
          throw new Error(`no answer from ${url}`);
        },
        throws: () => {
          throw new Error(`bad ${url}`);
        },
      },
      url,
    );
    expect(await o.ok()).toBe(7);
    const rejected = await o.rejects().catch((e: unknown) => e);
    expect(allText(rejected)).not.toContain(PATH_KEY);
    let thrown: unknown;
    try {
      o.throws();
    } catch (e) {
      thrown = e;
    }
    expect(allText(thrown)).not.toContain(PATH_KEY);
  });
});

describe("the real RPC clients, against a closed port", () => {
  it("web3.js: the raw Connection quotes the key; connectionRpc's errors do not", async () => {
    const url = keyed(await closedPort());
    const connection = new Connection(url, "confirmed");
    const raw = await connection.getSlot().catch((e: unknown) => e);
    expect(allText(raw)).toContain(PATH_KEY); // the leak the boundary removes
    const rpc = connectionRpc(connection);
    for (const call of [() => rpc.getSlot(), () => rpc.getGenesisHash(), () => rpc.getAccountsAt([])]) {
      const e = await call().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      const text = allText(e);
      for (const k of KEYS) expect(text).not.toContain(k);
      expect(text).toContain("127.0.0.1");
    }
  });

  it("viem: httpTransport's errors keep their class and lose the key", async () => {
    const url = keyed(await closedPort());
    const client = createPublicClient({ chain: baseSepolia, transport: httpTransport(url) });
    const e = await client.getChainId().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BaseError);
    const text = allText(e);
    for (const k of KEYS) expect(text).not.toContain(k);
  });
});

describe("what is stored and logged", () => {
  it("writeSettlement stores the error without any URL (GET /v1/matches/:id serves it)", async () => {
    const params: unknown[][] = [];
    const tx = { query: async (_sql: string, p: readonly unknown[] = []) => (params.push([...p]), { rows: [] }) };
    await writeSettlement(tx as never, {
      matchId: "m",
      chain: "base-sepolia",
      status: "failed",
      attempts: 3,
      txHash: null,
      error: `HTTP request failed. URL: https://base-sepolia.example/v2/${PATH_KEY}`,
    });
    await writeSettlement(tx as never, { matchId: "m", chain: "base-sepolia", status: "pending", attempts: 0, txHash: null, error: null });
    expect(params[0]![5]).toBe("HTTP request failed. URL: <url>");
    expect(params[1]![5]).toBeNull();
  });

  it("redactSecrets keepHosts: the host stays for the TLS lines, the rest of the URL goes", () => {
    const env = { SOLANA_RPC_URL: `https://devnet.helius-rpc.example/v2/${PATH_KEY}?api-key=${QUERY_KEY}` };
    const line = `{"host":"devnet.helius-rpc.example","note":"${env.SOLANA_RPC_URL} ${PATH_KEY} ${QUERY_KEY}"}`;
    const kept = redactSecrets(line, env, { keepHosts: true });
    expect(kept).toContain('"host":"devnet.helius-rpc.example"');
    for (const k of [PATH_KEY, QUERY_KEY]) expect(kept).not.toContain(k);
    expect(redactSecrets(line, env)).not.toContain("devnet.helius-rpc.example");
  });
});
