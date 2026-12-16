/**
 * Keeps an RPC URL's credentials out of error messages, at the boundary where the URL is
 * used. A private RPC URL can carry its API key in the path (`/v2/<key>`), the query
 * (`?api-key=<key>`) or the userinfo; HTTP clients quote the URL in their errors
 * (node-fetch: "request to <url> failed", viem: "URL: <url>"), and an error message can
 * travel to a log line or, through the settlements table, to a public API answer.
 *
 * Only the host survives: it names the provider, never the account.
 */

/** Pieces shorter than this are left alone: they cannot hold a key and would garble text ("/evm"). */
const MIN_SECRET = 8;
const PLACEHOLDER = "\u0000url\u0000";

/** The spellings of `url` itself, as given and as a parsed href (clients quote either). */
function fullSpellings(url: string): string[] {
  const out = new Set<string>([url]);
  try {
    const href = new URL(url).href;
    out.add(href);
    out.add(href.replace(/\/$/, ""));
  } catch {
    // not a URL: the raw value only
  }
  return [...out].filter((s) => s.length > 0);
}

/** The pieces of `url` that may be a credential: userinfo, path segments, the query and its values. */
export function urlSecrets(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  const out = new Set<string>();
  const pieces = [u.username, u.password, u.search.slice(1), ...u.pathname.split("/"), ...u.searchParams.values()];
  for (const p of pieces) {
    if (!p) continue;
    out.add(p);
    try {
      out.add(decodeURIComponent(p));
    } catch {
      // malformed percent-encoding: the raw piece is enough
    }
    out.add(encodeURIComponent(p));
  }
  return [...out].filter((s) => s.length >= MIN_SECRET);
}

/** `text` without `url`'s credentials: the whole URL becomes `<scheme>//<host>/<redacted>`, a piece of it `***`. */
export function redactUrl(text: string, url: string): string {
  let shown = "<redacted url>";
  try {
    const u = new URL(url);
    shown = `${u.protocol}//${u.hostname}/<redacted>`;
  } catch {
    // not a URL: nothing of it is shown
  }
  let out = text;
  // Longest first, the whole URL before its pieces, through a placeholder that no
  // later spelling can match (the shown form begins with the bare URL's text).
  for (const s of fullSpellings(url).sort((a, b) => b.length - a.length)) out = out.split(s).join(PLACEHOLDER);
  for (const s of urlSecrets(url).sort((a, b) => b.length - a.length)) out = out.split(s).join("***");
  return out.split(PLACEHOLDER).join(shown);
}

const TEXT_FIELDS = ["message", "shortMessage", "details", "stack", "url", "reason"] as const;

/**
 * Removes `url`'s credentials from an error IN PLACE (so its class, and the checks made on
 * it, stay the same): message, viem's shortMessage/details/metaMessages/url, the stack,
 * and the same fields of its causes. A thrown non-Error becomes an Error with the
 * redacted text.
 */
export function redactError(e: unknown, url: string, depth = 0): unknown {
  if (!(e instanceof Error)) return depth === 0 ? new Error(redactUrl(String(e), url)) : e;
  const rec = e as unknown as Record<string, unknown>;
  for (const f of TEXT_FIELDS) {
    if (typeof rec[f] === "string") {
      try {
        rec[f] = redactUrl(rec[f] as string, url);
      } catch {
        // a read-only property: left as is (the message, which is writable, carries the URL)
      }
    }
  }
  if (Array.isArray(rec["metaMessages"])) {
    rec["metaMessages"] = (rec["metaMessages"] as unknown[]).map((m) => (typeof m === "string" ? redactUrl(m, url) : m));
  }
  if (depth < 5 && rec["cause"] !== undefined && rec["cause"] !== e) redactError(rec["cause"], url, depth + 1);
  return e;
}

/**
 * The same object with every method's errors passed through `redactError` (sync throws
 * and rejected promises alike). For the adapters that own an RPC URL.
 */
export function redactingMethods<T extends object>(target: T, url: string): T {
  const out = {} as Record<string, unknown>;
  for (const [k, v] of Object.entries(target)) {
    if (typeof v !== "function") {
      out[k] = v;
      continue;
    }
    out[k] = (...args: unknown[]) => {
      try {
        const r = (v as (...a: unknown[]) => unknown).apply(target, args);
        return r instanceof Promise ? r.catch((e: unknown) => Promise.reject(redactError(e, url))) : r;
      } catch (e) {
        throw redactError(e, url);
      }
    };
  }
  return out as T;
}

/**
 * Masks every URL in a text (an RPC URL can carry an API key in its path or query), for
 * texts whose URL is not known: what goes to the logs from the worker and the sweep, and
 * the error text stored in the settlements table (served by GET /v1/matches/:id).
 */
export function scrubUrls(text: string): string {
  return text.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "<url>");
}
