import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { pgTls } from "../../src/db/pg.ts";
import {
  PQ_GROUP,
  PQ_GROUPS,
  applyTlsPolicy,
  canOffer,
  describeTls,
  offeredGroups,
  probeTls,
  probeUpstream,
  upstreamTls,
} from "../../src/net/tls-policy.ts";
import { testCertificate } from "../helpers/self-signed.ts";

/**
 * The post-quantum TLS policy, end to end on loopback (no network): every TLS client the
 * engine uses (tls.connect as pg uses it, node:https as node-fetch under web3.js uses
 * it, Node's fetch (undici) as viem uses it) follows tls.DEFAULT_ECDH_CURVE, so
 * applyTlsPolicy makes all of them offer X25519MLKEM768.
 */

const cert = testCertificate();
const originalDefault = tls.DEFAULT_ECDH_CURVE;
afterEach(() => {
  tls.DEFAULT_ECDH_CURVE = originalDefault;
});

interface Loopback {
  port: number;
  handshakes: number;
  close(): Promise<void>;
}

/** A loopback HTTPS server that accepts only `groups` (server side). */
function server(groups: string): Promise<Loopback> {
  const state = { handshakes: 0 };
  const s = https.createServer({ cert: cert.cert, key: cert.key, ecdhCurve: groups }, (_req, res) => res.end("ok"));
  s.on("secureConnection", () => (state.handshakes += 1));
  return new Promise((resolve) =>
    s.listen(0, "127.0.0.1", () =>
      resolve({
        port: (s.address() as net.AddressInfo).port,
        get handshakes() {
          return state.handshakes;
        },
        close: () =>
          new Promise<void>((r) => {
            s.closeAllConnections();
            s.close(() => r());
          }),
      }),
    ),
  );
}

/** A fake Postgres: answers the SSLRequest with `answer`, then (on 'S') speaks TLS with `groups`. */
function fakePostgres(answer: "S" | "N", groups: string): Promise<Loopback> {
  const state = { handshakes: 0 };
  const ctx = tls.createSecureContext({ cert: cert.cert, key: cert.key, ecdhCurve: groups });
  const sockets = new Set<net.Socket>();
  const s = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("data", () => {
      sock.write(answer);
      if (answer === "N") {
        sock.end();
        return;
      }
      const t = new tls.TLSSocket(sock, { isServer: true, secureContext: ctx });
      t.on("secure", () => {
        state.handshakes += 1;
        setImmediate(() => t.destroy());
      });
      t.on("error", () => t.destroy());
    });
    sock.on("error", () => undefined);
  });
  return new Promise((resolve) =>
    s.listen(0, "127.0.0.1", () =>
      resolve({
        port: (s.address() as net.AddressInfo).port,
        get handshakes() {
          return state.handshakes;
        },
        close: () =>
          new Promise<void>((r) => {
            for (const x of sockets) x.destroy();
            s.close(() => r());
          }),
      }),
    ),
  );
}

function tlsConnect(port: number): Promise<{ ok: true; d: ReturnType<typeof describeTls> } | { ok: false }> {
  return new Promise((resolve) => {
    const t = tls.connect({ host: "127.0.0.1", port, ca: cert.cert });
    t.once("secureConnect", () => {
      const d = describeTls(t);
      t.destroy();
      resolve({ ok: true, d });
    });
    t.once("error", () => resolve({ ok: false }));
  });
}

function httpsGet(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.get({ host: "127.0.0.1", port, path: "/", ca: cert.cert, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode === 200));
    });
    req.on("error", () => resolve(false));
  });
}

async function fetchOk(port: number): Promise<boolean> {
  try {
    const r = await fetch(`https://127.0.0.1:${port}/`);
    return r.ok;
  } catch {
    return false;
  }
}

describe("groups and the policy", () => {
  it("offers X25519MLKEM768 first, with a key share, and no other KEM", () => {
    expect(offeredGroups(PQ_GROUPS)).toEqual(["X25519MLKEM768", "X25519", "P-256", "P-384", "P-521"]);
    expect(PQ_GROUPS.startsWith(`*${PQ_GROUP}:*X25519:`)).toBe(true);
  });

  it("this runtime's OpenSSL can offer it; an unknown group cannot be offered", () => {
    expect(canOffer(PQ_GROUPS)).toBe(true);
    expect(canOffer("NoSuchGroup")).toBe(false);
  });

  it("applyTlsPolicy sets the process default; a runtime that cannot offer the list leaves it and answers pq: false", () => {
    const p = applyTlsPolicy();
    expect(p).toMatchObject({ pq: true, groups: PQ_GROUPS, node: process.versions.node, openssl: process.versions.openssl });
    expect(tls.DEFAULT_ECDH_CURVE).toBe(PQ_GROUPS);
    tls.DEFAULT_ECDH_CURVE = originalDefault;
    const refused = applyTlsPolicy("NoSuchGroup");
    expect(refused.pq).toBe(false);
    expect(tls.DEFAULT_ECDH_CURVE).toBe(originalDefault);
  });
});

describe("every client follows the policy (loopback server that accepts only X25519MLKEM768)", () => {
  let originalCAs: string[];
  beforeAll(() => {
    // Node's fetch takes no `ca` option: trust the test certificate process-wide, for this file only.
    originalCAs = tls.getCACertificates("default");
    tls.setDefaultCACertificates([...originalCAs, cert.cert]);
  });
  afterAll(() => {
    tls.setDefaultCACertificates(originalCAs);
  });

  // A fresh server (a new origin) per test: fetch keeps connections alive per origin, and
  // a reused connection makes no new handshake. That is also why main.ts applies the
  // policy before its first connection.
  it("with the policy: tls.connect, node:https and fetch all negotiate X25519MLKEM768", async () => {
    const pqOnly = await server(PQ_GROUP);
    try {
      applyTlsPolicy();
      const r = await tlsConnect(pqOnly.port);
      expect(r).toEqual({ ok: true, d: { protocol: "TLSv1.3", group: PQ_GROUP, pq: true, cipher: expect.any(String) } });
      expect(await httpsGet(pqOnly.port)).toBe(true);
      expect(await fetchOk(pqOnly.port)).toBe(true);
    } finally {
      await pqOnly.close();
    }
  });

  it("control: with a classical-only default, the same three clients are refused (so the default is what they offer)", async () => {
    const pqOnly = await server(PQ_GROUP);
    try {
      tls.DEFAULT_ECDH_CURVE = "X25519:P-256";
      expect((await tlsConnect(pqOnly.port)).ok).toBe(false);
      expect(await httpsGet(pqOnly.port)).toBe(false);
      expect(await fetchOk(pqOnly.port)).toBe(false);
      expect(pqOnly.handshakes).toBe(0);
    } finally {
      await pqOnly.close();
    }
  });

  it("pg's TLS upgrade follows it too (fake Postgres that accepts only X25519MLKEM768)", async () => {
    const fake = await fakePostgres("S", PQ_GROUP);
    const attempt = async () => {
      const c = new pg.Client({ host: "127.0.0.1", port: fake.port, user: "x", database: "x", ssl: { ca: cert.cert, servername: "localhost" } });
      await c.connect().catch(() => undefined);
      await c.end().catch(() => undefined);
    };
    try {
      tls.DEFAULT_ECDH_CURVE = "X25519:P-256";
      await attempt();
      expect(fake.handshakes).toBe(0);
      applyTlsPolicy();
      await attempt();
      expect(fake.handshakes).toBe(1);
    } finally {
      await fake.close();
    }
  });
});

describe("describeTls against classical servers", () => {
  it("names the classical group the server chose; pq is false", async () => {
    applyTlsPolicy();
    for (const [groups, expected] of [
      ["X25519", "X25519"],
      ["P-256", "P-256"],
      ["P-384", "P-384"],
    ] as const) {
      const s = await server(groups);
      try {
        const r = await tlsConnect(s.port);
        expect(r).toEqual({ ok: true, d: { protocol: "TLSv1.3", group: expected, pq: false, cipher: expect.any(String) } });
      } finally {
        await s.close();
      }
    }
  });

  it("an empty key-exchange answer is read as X25519MLKEM768 only when it is the one KEM offered", () => {
    const fake = { getProtocol: () => "TLSv1.3", getCipher: () => ({ name: "TLS_AES_256_GCM_SHA384" }), getEphemeralKeyInfo: () => ({}) };
    const socket = fake as unknown as tls.TLSSocket;
    expect(describeTls(socket, PQ_GROUPS)).toMatchObject({ group: PQ_GROUP, pq: true });
    expect(describeTls(socket, "auto")).toMatchObject({ group: "unknown", pq: false });
    expect(describeTls(socket, "X25519MLKEM768:SecP256r1MLKEM768")).toMatchObject({ group: "unknown", pq: false });
  });
});

describe("probeTls", () => {
  it("HTTPS: one handshake, the negotiated group", async () => {
    applyTlsPolicy();
    const s = await server(PQ_GROUP);
    try {
      expect(await probeTls({ host: "127.0.0.1", port: s.port, ca: cert.cert })).toMatchObject({ ok: true, protocol: "TLSv1.3", group: PQ_GROUP, pq: true });
    } finally {
      await s.close();
    }
  });

  it("Postgres: SSLRequest, then the handshake; a server that refuses TLS is reported as such", async () => {
    applyTlsPolicy();
    const yes = await fakePostgres("S", `${PQ_GROUP}:X25519`);
    const no = await fakePostgres("N", PQ_GROUP);
    try {
      expect(await probeTls({ host: "127.0.0.1", port: yes.port, postgres: true, ca: cert.cert })).toMatchObject({ ok: true, group: PQ_GROUP, pq: true });
      expect(await probeTls({ host: "127.0.0.1", port: no.port, postgres: true, ca: cert.cert })).toEqual({ ok: false, error: "postgres_refused_tls" });
    } finally {
      await yes.close();
      await no.close();
    }
  });

  it("errors are reported by code only; an untrusted certificate fails like the real clients would", async () => {
    const s = await server(PQ_GROUP);
    const closed = await server(PQ_GROUP);
    const closedPort = closed.port;
    await closed.close();
    try {
      applyTlsPolicy();
      expect(await probeTls({ host: "127.0.0.1", port: closedPort })).toEqual({ ok: false, error: "ECONNREFUSED" });
      const untrusted = await probeTls({ host: "127.0.0.1", port: s.port });
      expect(untrusted.ok).toBe(false);
      expect((untrusted as { error: string }).error).toMatch(/^[A-Z0-9_/]+$/);
    } finally {
      await s.close();
    }
  });

  it("times out", async () => {
    const silent = net.createServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (silent.address() as net.AddressInfo).port;
      expect(await probeTls({ host: "127.0.0.1", port, timeoutMs: 100 })).toEqual({ ok: false, error: "timeout" });
    } finally {
      silent.close();
    }
  });
});

describe("the tls_upstream record names the host only", () => {
  const url = "https://alice:pa55word-secret@devnet.helius-rpc.example:8443/v2/PATHKEY-0123456789?api-key=QUERYKEY-0123456789";

  it("never a user, password, port, path or query", () => {
    const r = upstreamTls("solana-rpc", url, "probe", { protocol: "TLSv1.3", group: PQ_GROUP, pq: true, cipher: "TLS_AES_128_GCM_SHA256" });
    expect(r).toEqual({ upstream: "solana-rpc", host: "devnet.helius-rpc.example", via: "probe", tls: "TLSv1.3", group: PQ_GROUP, pq: true, cipher: "TLS_AES_128_GCM_SHA256" });
    const line = JSON.stringify(r);
    for (const secret of ["alice", "pa55word", "8443", "PATHKEY", "QUERYKEY", "/v2", "api-key"]) expect(line).not.toContain(secret);
  });

  it("a failed probe and a plaintext upstream", async () => {
    expect(upstreamTls("postgres", url, "connection", null)).toEqual({ upstream: "postgres", host: "devnet.helius-rpc.example", via: "connection", tls: false });
    expect(upstreamTls("evm-rpc:base-sepolia", url, "probe", { ok: false, error: "timeout" })).toMatchObject({ tls: false, error: "timeout" });
    // http:// (a local node): nothing to probe, no connection made.
    expect(await probeUpstream("solana-rpc", "http://127.0.0.1:8899/SECRET-PATH-123")).toEqual({ upstream: "solana-rpc", host: "127.0.0.1", via: "probe", tls: false });
    expect(await probeUpstream("solana-rpc", "not a url")).toEqual({ upstream: "solana-rpc", host: null, via: "probe", tls: false, error: "not_a_url" });
  });
});

describe("pgTls", () => {
  it("reads the live TLS socket of a pg client; a plaintext connection is null", async () => {
    applyTlsPolicy();
    const s = await server(PQ_GROUP);
    try {
      const t = tls.connect({ host: "127.0.0.1", port: s.port, ca: cert.cert });
      await new Promise((r) => t.once("secureConnect", r));
      expect(pgTls({ connection: { stream: t } })).toMatchObject({ protocol: "TLSv1.3", group: PQ_GROUP, pq: true });
      t.destroy();
      expect(pgTls({ connection: { stream: new net.Socket() } })).toBeNull();
      expect(pgTls({})).toBeNull();
    } finally {
      await s.close();
    }
  });
});
