import net from "node:net";
import tls from "node:tls";

/**
 * Post-quantum TLS for every outbound connection of the engine (docs/crypto-policy.md).
 *
 * Every TLS client in the process (node-fetch under @solana/web3.js, Node's fetch (undici)
 * under viem, `pg`) builds its context through `tls.connect`, whose `ecdhCurve` defaults
 * to `tls.DEFAULT_ECDH_CURVE`. Setting it once, before the first connection, makes each
 * of them offer the hybrid X25519MLKEM768 first (with a key share, so it costs no extra
 * round trip), then classical groups for servers that do not speak it yet.
 *
 * OpenSSL 3.5's own defaults already put X25519MLKEM768 first. The list is still set
 * explicitly so that the policy does not hang on a library default, and so that
 * X25519MLKEM768 is the ONLY key-encapsulation group offered: Node reports no name for
 * a KEM group (`getEphemeralKeyInfo()` is `{}`), and with one KEM offered an empty answer
 * on TLS 1.3 can only mean that group (`describeTls`).
 */

export const PQ_GROUP = "X25519MLKEM768";

/** `*` = send a key share for that group in the ClientHello. Preference order. */
export const PQ_GROUPS = `*${PQ_GROUP}:*X25519:P-256:P-384:P-521`;

/** The hybrid post-quantum groups OpenSSL 3.5 knows (none is offered but X25519MLKEM768). */
const KEM_GROUPS = new Set(["X25519MLKEM768", "SecP256r1MLKEM768", "SecP384r1MLKEM1024", "MLKEM512", "MLKEM768", "MLKEM1024"]);

export interface TlsPolicy {
  /** True: every TLS client of this process now offers X25519MLKEM768 first. */
  pq: boolean;
  groups: string;
  node: string;
  openssl: string;
}

/** Whether this runtime's OpenSSL accepts `groups` (OpenSSL older than 3.5 has no ML-KEM). */
export function canOffer(groups: string): boolean {
  try {
    tls.createSecureContext({ ecdhCurve: groups });
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes every later TLS connection of the process offer `PQ_GROUPS`. Leaves the default
 * alone and answers `pq: false` when this runtime cannot offer it: the caller refuses to
 * start (the image pins a Node.js whose OpenSSL can, so this only fires on a regression).
 */
export function applyTlsPolicy(groups: string = PQ_GROUPS): TlsPolicy {
  const versions = { node: process.versions.node, openssl: process.versions.openssl ?? "none" };
  if (!canOffer(groups)) return { pq: false, groups: tls.DEFAULT_ECDH_CURVE, ...versions };
  tls.DEFAULT_ECDH_CURVE = groups;
  return { pq: true, groups, ...versions };
}

const CURVE_NAMES: Record<string, string> = { prime256v1: "P-256", secp384r1: "P-384", secp521r1: "P-521" };

export interface TlsDescription {
  protocol: string;
  /** The negotiated key-exchange group, or "unknown" when it cannot be told. */
  group: string;
  /** True when the key exchange is a hybrid post-quantum KEM. */
  pq: boolean;
  cipher: string;
}

/**
 * What a connected TLS socket negotiated. Node has no "negotiated group" call:
 * `getEphemeralKeyInfo()` names classical ECDH groups and answers `{}` for a KEM, so an
 * empty answer on TLS 1.3 is read as the one KEM group the process offered, and only
 * when exactly one was offered (`offered`, by default `tls.DEFAULT_ECDH_CURVE`).
 */
export function describeTls(socket: tls.TLSSocket, offered: string = tls.DEFAULT_ECDH_CURVE): TlsDescription {
  const protocol = socket.getProtocol() ?? "unknown";
  const cipher = socket.getCipher()?.name ?? "unknown";
  const info = socket.getEphemeralKeyInfo() as { type?: string; name?: string } | null;
  if (info && typeof info.name === "string" && info.name !== "") {
    const group = CURVE_NAMES[info.name] ?? info.name;
    return { protocol, group, pq: KEM_GROUPS.has(group), cipher };
  }
  const kems = offeredGroups(offered).filter((g) => KEM_GROUPS.has(g));
  if (info && Object.keys(info).length === 0 && protocol === "TLSv1.3" && kems.length === 1) {
    return { protocol, group: kems[0]!, pq: true, cipher };
  }
  return { protocol, group: "unknown", pq: false, cipher };
}

/** The group names of an OpenSSL groups list, without the `*`, `?` and `/` markers. */
export function offeredGroups(list: string): string[] {
  return list
    .split(/[:/]/)
    .map((g) => g.replace(/^[?*-]+/, "").trim())
    .filter((g) => g !== "" && g !== "auto");
}

export type ProbeResult = ({ ok: true } & TlsDescription) | { ok: false; error: string };

export interface ProbeOptions {
  host: string;
  port: number;
  /** Postgres: ask for TLS with an SSLRequest first (the server answers 'S'). */
  postgres?: boolean;
  timeoutMs?: number;
  /** Tests only: the CA that signed a loopback server's certificate. */
  ca?: string;
}

/**
 * One TLS handshake to learn the negotiated group, with this process's settings (so the
 * same offer as the real clients), and nothing else: no HTTP request, no Postgres
 * startup message, no credential. The certificate is verified like the real clients
 * verify it (system CAs). An error is reported by its code only: never a message, which
 * could quote an address the caller did not mean to log.
 */
export function probeTls(o: ProbeOptions): Promise<ProbeResult> {
  const timeoutMs = o.timeoutMs ?? 5000;
  return new Promise((resolve) => {
    let done = false;
    // The outermost socket: the TLS socket once there is one (destroying it closes the
    // TCP socket under it). Destroying the TCP socket from under a live TLS socket, or
    // either of them inside its own handshake callback, can crash Node 22; so only the
    // outermost one is destroyed, on the next turn of the event loop.
    let outer: net.Socket | undefined;
    const finish = (r: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const s = outer;
      setImmediate(() => s?.destroy());
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
    const fail = (e: unknown) => finish({ ok: false, error: errorCode(e) });
    const handshake = (socket?: net.Socket) => {
      const t = tls.connect({
        host: o.host,
        port: o.port,
        servername: net.isIP(o.host) ? "" : o.host,
        ...(socket && { socket }),
        ...(o.ca !== undefined && { ca: o.ca }),
        ...(o.postgres ? {} : { ALPNProtocols: ["http/1.1"] }),
      });
      outer = t;
      t.once("secureConnect", () => finish({ ok: true, ...describeTls(t) }));
      t.once("error", fail);
    };
    if (!o.postgres) return handshake();
    const raw = net.connect({ host: o.host, port: o.port });
    outer = raw;
    raw.once("error", fail);
    raw.once("connect", () => raw.write(SSL_REQUEST));
    raw.once("data", (b: Buffer) => {
      if (b.length === 1 && b[0] === 0x53 /* 'S' */) {
        raw.removeListener("error", fail); // the TLS socket reports errors from here on
        return handshake(raw);
      }
      finish({ ok: false, error: "postgres_refused_tls" });
    });
  });
}

/** Postgres SSLRequest: length 8, code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  // OpenSSL codes look like ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE.
  return typeof code === "string" && /^[A-Z0-9_/]+$/.test(code) ? code : "handshake_failed";
}

/** The host of a URL, and nothing else of it (no userinfo, port, path or query). */
export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/** One `tls_upstream` log record: the upstream's role and host, never a path, query, user or password. */
export interface UpstreamTls {
  upstream: string;
  host: string | null;
  /** "connection": read from the live connection; "probe": a separate handshake with the same settings. */
  via: "connection" | "probe";
  tls: string | false;
  group?: string;
  pq?: boolean;
  cipher?: string;
  error?: string;
}

export function upstreamTls(upstream: string, url: string, via: UpstreamTls["via"], r: ProbeResult | TlsDescription | null): UpstreamTls {
  const base = { upstream, host: hostOf(url), via };
  if (r === null) return { ...base, tls: false };
  if ("ok" in r && !r.ok) return { ...base, tls: false, error: r.error };
  const d = r as TlsDescription;
  return { ...base, tls: d.protocol, group: d.group, pq: d.pq, cipher: d.cipher };
}

/**
 * Probes an HTTP(S) upstream: an http:// URL (a local node) has no TLS to report; an
 * https:// one gets one handshake to its host and port. Never rejects.
 */
export async function probeUpstream(upstream: string, url: string, timeoutMs = 5000): Promise<UpstreamTls> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { upstream, host: null, via: "probe", tls: false, error: "not_a_url" };
  }
  if (u.protocol !== "https:") return upstreamTls(upstream, url, "probe", null);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const r = await probeTls({ host, port: u.port === "" ? 443 : Number(u.port), timeoutMs });
  return upstreamTls(upstream, url, "probe", r);
}
