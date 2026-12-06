import { createHash, createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto";
import { base64urlnopad } from "@scure/base";
import { IntentError } from "./types.ts";

/**
 * WebAuthn (passkey) signatures of order intents and cancellations: the scheme of a
 * Niara Wallet, whose address is a PDA of the `niara_wallet` program and so has no
 * ed25519 key (docs/wallet-settlement-design.md §2, option a). TESTNET ONLY.
 *
 * The exact bytes (decision W8) are specified in docs/webauthn-intent-spec.md, with test
 * vectors in docs/webauthn-intent-vectors.json that the wallet app reuses:
 *
 *   challenge = SHA-256( domain || u32_le(len(text)) || text )
 *
 * `domain` is `WEBAUTHN_INTENT_DOMAIN` or `WEBAUTHN_CANCEL_DOMAIN` (ASCII), `text` the
 * UTF-8 bytes of the same signed text a Solana wallet signs with `signMessage`
 * (`solanaIntentMessage`, `solanaCancelMessage`). The passkey signs the 32 challenge
 * bytes through `navigator.credentials.get`; clientDataJSON then carries them as
 * unpadded base64url (43 characters).
 *
 * The assertion is checked as the `niara_wallet` program checks its owner path
 * (niara-wallet `programs/niara_wallet/src/webauthn.rs`), so that the on-chain intent
 * check of phase 2 (decision W9) can accept exactly what the engine accepts:
 * clientDataJSON type, challenge, origin and its rpIdHash pair, no cross-origin, no
 * topOrigin, UP and UV flags, and a P-256 signature over
 * `authenticatorData || SHA-256(clientDataJSON)` with a low S (as the secp256r1
 * precompile requires, SIMD-0075). Which passkeys belong to the wallet is checked
 * separately, on-chain (src/solana/niara-wallet.ts).
 */

/** Domain of an order intent's challenge. Distinct from every `niara-wallet:*` domain. */
export const WEBAUTHN_INTENT_DOMAIN = "niara-exchange:intent:v1";
/** Domain of a cancellation's challenge. Same length as the intent domain, different bytes. */
export const WEBAUTHN_CANCEL_DOMAIN = "niara-exchange:cancel:v1";

/** The Niara Wallet app's origin: the only origin accepted in production (decision W3). */
export const WALLET_ORIGIN = "https://wallet.niaraglobal.com";
/** The wallet app in local development; accepted only outside production. */
export const LOCALHOST_ORIGIN = "http://localhost:3000";

/** An accepted clientDataJSON origin and the relying party ids its rpIdHash may be the hash of. */
export interface WebAuthnOrigin {
  origin: string;
  rpIds: readonly string[];
}

/**
 * Production (decision W3 and wallet decision T1): the wallet origin, with the rpId of
 * the existing devnet wallets (`niaraglobal.com`) or of new wallets
 * (`wallet.niaraglobal.com`).
 */
export const PRODUCTION_WEBAUTHN_ORIGINS: readonly WebAuthnOrigin[] = [
  { origin: WALLET_ORIGIN, rpIds: ["niaraglobal.com", "wallet.niaraglobal.com"] },
];

/** Outside production only: the wallet app served on localhost (rpId `localhost`). */
export const DEVELOPMENT_WEBAUTHN_ORIGINS: readonly WebAuthnOrigin[] = [
  ...PRODUCTION_WEBAUTHN_ORIGINS,
  { origin: LOCALHOST_ORIGIN, rpIds: ["localhost"] },
];

export function webauthnOrigins(options: { allowLocalhost: boolean }): readonly WebAuthnOrigin[] {
  return options.allowLocalhost ? DEVELOPMENT_WEBAUTHN_ORIGINS : PRODUCTION_WEBAUTHN_ORIGINS;
}

/** A WebAuthn assertion as the engine checks it (decoded from the wire form). */
export interface WebAuthnAssertion {
  /** The signing passkey: compressed SEC1 P-256 (0x02 or 0x03, then X), as the wallet stores it. */
  publicKey: Uint8Array;
  authenticatorData: Uint8Array;
  /** The exact bytes the browser returned. */
  clientDataJSON: Uint8Array;
  /** Raw r || s, 32 bytes each, S in the lower half of the order. */
  signature: Uint8Array;
}

/** Why an assertion is refused, one code per rule (the vectors name them). */
export type WebAuthnRule =
  | "invalid_public_key"
  | "authenticator_data_too_short"
  | "client_data_malformed"
  | "wrong_type"
  | "challenge_mismatch"
  | "top_origin"
  | "cross_origin"
  | "origin_not_allowed"
  | "rp_id_mismatch"
  | "user_not_present"
  | "user_not_verified"
  | "high_s"
  | "bad_signature";

export const P256_COMPRESSED_LEN = 33;
export const P256_SIGNATURE_LEN = 64;
/** rpIdHash (32) | flags (1) | signCount (4). */
export const AUTHENTICATOR_DATA_MIN_LEN = 37;
/** Wire limits: far above what a browser returns, low enough to bound the work. */
export const AUTHENTICATOR_DATA_MAX_LEN = 1024;
export const CLIENT_DATA_JSON_MAX_LEN = 2048;

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;

/** P-256 group order n, and n / 2: a signature's S must not exceed it (SIMD-0075). */
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export const P256_HALF_N = P256_N >> 1n;

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

/** The challenge (32 bytes): SHA-256(domain || u32_le(len(text)) || text). */
export function webauthnChallenge(domain: string, text: Uint8Array): Uint8Array {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, text.length, true);
  return sha256(new TextEncoder().encode(domain), length, text);
}

export function toBase64url(bytes: Uint8Array): string {
  return base64urlnopad.encode(bytes);
}

/** Strict unpadded base64url: the alphabet only, and the canonical encoding of its bytes. */
export function fromBase64url(value: string, field: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error("alphabet");
    bytes = base64urlnopad.decode(value);
  } catch {
    throw new IntentError("invalid_signature_format", `${field} must be unpadded base64url`);
  }
  if (base64urlnopad.encode(bytes) !== value) {
    throw new IntentError("invalid_signature_format", `${field} is not canonical base64url`);
  }
  return bytes;
}

/**
 * Parses the `signature` member of a request signed by a passkey:
 * `{ scheme: "webauthn", publicKey, authenticatorData, clientDataJSON, signature }`, every
 * value unpadded base64url. Unknown members are refused. Lengths are checked here; the
 * rules on the content are `checkWebAuthnAssertion`'s.
 */
export function parseWebAuthnSignature(json: unknown): WebAuthnAssertion {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new IntentError("invalid_signature_format", "signature must be a string or a webauthn object");
  }
  const o = json as Record<string, unknown>;
  const fields = ["scheme", "publicKey", "authenticatorData", "clientDataJSON", "signature"];
  for (const key of Object.keys(o)) {
    if (!fields.includes(key)) throw new IntentError("invalid_signature_format", `unexpected signature field: ${key}`);
  }
  if (o["scheme"] !== "webauthn") throw new IntentError("invalid_signature_format", 'signature.scheme must be "webauthn"');
  const field = (name: string, min: number, max: number): Uint8Array => {
    const v = o[name];
    // 4/3 of the byte limit, plus slack: refuse oversized strings before decoding.
    if (typeof v !== "string" || v.length > Math.ceil((max * 4) / 3) + 4) {
      throw new IntentError("invalid_signature_format", `signature.${name} must be a base64url string of at most ${max} bytes`);
    }
    const bytes = fromBase64url(v, `signature.${name}`);
    if (bytes.length < min || bytes.length > max) {
      throw new IntentError(
        "invalid_signature_format",
        min === max ? `signature.${name} must be ${min} bytes` : `signature.${name} must be ${min} to ${max} bytes`,
      );
    }
    return bytes;
  };
  const publicKey = field("publicKey", P256_COMPRESSED_LEN, P256_COMPRESSED_LEN);
  if (publicKey[0] !== 0x02 && publicKey[0] !== 0x03) {
    throw new IntentError("invalid_signature_format", "signature.publicKey must be a compressed P-256 key (0x02 or 0x03 prefix)");
  }
  return {
    publicKey,
    // Shorter than 37 bytes is a rule of its own (authenticator_data_too_short), checked later.
    authenticatorData: field("authenticatorData", 1, AUTHENTICATOR_DATA_MAX_LEN),
    clientDataJSON: field("clientDataJSON", 1, CLIENT_DATA_JSON_MAX_LEN),
    signature: field("signature", P256_SIGNATURE_LEN, P256_SIGNATURE_LEN),
  };
}

/** The wire form of an assertion (inverse of `parseWebAuthnSignature`). */
export function webauthnSignatureJson(a: WebAuthnAssertion): Record<string, string> {
  return {
    scheme: "webauthn",
    publicKey: toBase64url(a.publicKey),
    authenticatorData: toBase64url(a.authenticatorData),
    clientDataJSON: toBase64url(a.clientDataJSON),
    signature: toBase64url(a.signature),
  };
}

// DER prefix of a SubjectPublicKeyInfo holding a compressed P-256 point (id-ecPublicKey,
// prime256v1, BIT STRING of 34 bytes: 0 unused bits, then the 33-byte point).
const P256_COMPRESSED_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x39, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d,
  0x03, 0x01, 0x07, 0x03, 0x22, 0x00,
]);

/** The key object of a compressed P-256 key; null when it is not a point of the curve. */
export function p256PublicKey(compressed: Uint8Array): KeyObject | null {
  if (compressed.length !== P256_COMPRESSED_LEN || (compressed[0] !== 0x02 && compressed[0] !== 0x03)) return null;
  const spki = new Uint8Array(P256_COMPRESSED_SPKI_PREFIX.length + P256_COMPRESSED_LEN);
  spki.set(P256_COMPRESSED_SPKI_PREFIX);
  spki.set(compressed, P256_COMPRESSED_SPKI_PREFIX.length);
  try {
    return createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" });
  } catch {
    return null;
  }
}

function bigFromBytes(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Checks a passkey assertion against the expected challenge and the accepted origins.
 * Returns null when every rule holds, else the first rule broken, in this order:
 * public key, authenticatorData length, clientDataJSON form (a `topOrigin` member is
 * found there), type, challenge, crossOrigin, origin, rpIdHash, UP, UV, low S,
 * signature. Whether the key is one of the wallet's passkeys is not checked here.
 */
export function checkWebAuthnAssertion(
  a: WebAuthnAssertion,
  challenge: Uint8Array,
  origins: readonly WebAuthnOrigin[],
): WebAuthnRule | null {
  const key = p256PublicKey(a.publicKey);
  if (key === null) return "invalid_public_key";
  if (a.authenticatorData.length < AUTHENTICATOR_DATA_MIN_LEN) return "authenticator_data_too_short";
  const client = parseClientData(a.clientDataJSON);
  if (typeof client === "string") return client;
  if (client.type !== "webauthn.get") return "wrong_type";
  if (client.challenge !== toBase64url(challenge)) return "challenge_mismatch";
  if (client.crossOrigin === true) return "cross_origin";
  const accepted = origins.find((o) => o.origin === client.origin);
  if (!accepted) return "origin_not_allowed";
  const rpIdHash = a.authenticatorData.subarray(0, 32);
  if (!accepted.rpIds.some((rpId) => equalBytes(sha256(new TextEncoder().encode(rpId)), rpIdHash))) return "rp_id_mismatch";
  const flags = a.authenticatorData[32]!;
  if ((flags & FLAG_UP) === 0) return "user_not_present";
  if ((flags & FLAG_UV) === 0) return "user_not_verified";
  if (a.signature.length !== P256_SIGNATURE_LEN) return "bad_signature";
  const s = bigFromBytes(a.signature.subarray(32));
  if (s > P256_HALF_N) return "high_s";
  const signed = new Uint8Array(a.authenticatorData.length + 32);
  signed.set(a.authenticatorData);
  signed.set(sha256(a.clientDataJSON), a.authenticatorData.length);
  let ok = false;
  try {
    ok = verifySignature("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, a.signature);
  } catch {
    ok = false;
  }
  return ok ? null : "bad_signature";
}

// ---------------------------------------------------------------------------
// clientDataJSON
// ---------------------------------------------------------------------------

export interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin: boolean | undefined;
}

const MAX_JSON_DEPTH = 8;

/**
 * Reads the members of clientDataJSON the rules need, accepting only what both a JSON
 * parser and the wallet program's own parser (`parse_client_data` in niara-wallet
 * `webauthn.rs`) accept, so the off-chain and the future on-chain check never disagree:
 *
 * - valid UTF-8 and valid JSON, whose top level is an object;
 * - `type`, `challenge` and `origin`: strings without escapes, each exactly once;
 * - `crossOrigin`: absent or a boolean, at most once;
 * - `topOrigin` (a cross-origin iframe): refused (`top_origin`);
 * - no escape in any top-level member name (stricter than the program, which skips
 *   escaped names: a JSON parser would read them as the names above);
 * - other members are skipped, nested at most 8 deep.
 */
export function parseClientData(bytes: Uint8Array): ClientData | "client_data_malformed" | "top_origin" {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return "client_data_malformed";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "client_data_malformed";
  try {
    return new Scanner(bytes).clientData();
  } catch (e) {
    if (e instanceof TopOrigin) return "top_origin";
    if (e instanceof Malformed) return "client_data_malformed";
    throw e;
  }
}

class Malformed extends Error {}
class TopOrigin extends Error {}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const latin1 = new TextDecoder("latin1");

/** A port of the wallet program's byte-level parser (webauthn.rs `Parser`). */
class Scanner {
  private i = 0;
  private readonly s: Uint8Array;
  constructor(s: Uint8Array) {
    this.s = s;
  }

  clientData(): ClientData {
    let type: string | undefined;
    let challenge: string | undefined;
    let origin: string | undefined;
    let crossOrigin: boolean | undefined;
    this.ws();
    this.expect(0x7b); // {
    this.ws();
    if (this.peek() === 0x7d) throw new Malformed();
    for (;;) {
      this.ws();
      const [key, keyEscaped] = this.string();
      if (keyEscaped) throw new Malformed();
      this.ws();
      this.expect(0x3a); // :
      this.ws();
      if (key === "type" || key === "challenge" || key === "origin") {
        const [value, escaped] = this.string();
        const seen = key === "type" ? type : key === "challenge" ? challenge : origin;
        if (escaped || seen !== undefined) throw new Malformed();
        if (key === "type") type = value;
        else if (key === "challenge") challenge = value;
        else origin = value;
      } else if (key === "crossOrigin") {
        if (crossOrigin !== undefined) throw new Malformed();
        crossOrigin = this.boolean();
      } else if (key === "topOrigin") {
        throw new TopOrigin();
      } else {
        this.skipValue(0);
      }
      this.ws();
      const c = this.next();
      if (c === 0x2c) continue; // ,
      if (c === 0x7d) break; // }
      throw new Malformed();
    }
    this.ws();
    if (this.i !== this.s.length || type === undefined || challenge === undefined || origin === undefined) throw new Malformed();
    return { type, challenge, origin, crossOrigin };
  }

  private peek(): number | undefined {
    return this.s[this.i];
  }
  private next(): number | undefined {
    const c = this.peek();
    if (c !== undefined) this.i++;
    return c;
  }
  private ws(): void {
    while (this.peek() === 0x20 || this.peek() === 0x09 || this.peek() === 0x0a || this.peek() === 0x0d) this.i++;
  }
  private expect(c: number): void {
    if (this.next() !== c) throw new Malformed();
  }
  /** The raw bytes between the quotes (as latin1 text, so ASCII compares exactly) and whether they hold escapes. */
  private string(): [string, boolean] {
    this.expect(QUOTE);
    const start = this.i;
    let escaped = false;
    for (;;) {
      const c = this.next();
      if (c === undefined || c < 0x20) throw new Malformed();
      if (c === QUOTE) return [latin1.decode(this.s.subarray(start, this.i - 1)), escaped];
      if (c === BACKSLASH) {
        escaped = true;
        if (this.next() === undefined) throw new Malformed();
      }
    }
  }
  private literal(lit: string): boolean {
    for (let k = 0; k < lit.length; k++) if (this.s[this.i + k] !== lit.charCodeAt(k)) return false;
    this.i += lit.length;
    return true;
  }
  private boolean(): boolean {
    if (this.literal("true")) return true;
    if (this.literal("false")) return false;
    throw new Malformed();
  }
  private skipValue(depth: number): void {
    if (depth >= MAX_JSON_DEPTH) throw new Malformed();
    const c = this.peek();
    if (c === QUOTE) {
      this.string();
    } else if (c === 0x74 || c === 0x66) {
      this.boolean();
    } else if (c === 0x6e) {
      if (!this.literal("null")) throw new Malformed();
    } else if (c !== undefined && (c === 0x2d || (c >= 0x30 && c <= 0x39))) {
      for (;;) {
        const d = this.peek();
        if (d === undefined || !(d === 0x2d || d === 0x2b || d === 0x2e || d === 0x65 || d === 0x45 || (d >= 0x30 && d <= 0x39))) break;
        this.i++;
      }
    } else if (c === 0x7b || c === 0x5b) {
      const close = c === 0x7b ? 0x7d : 0x5d;
      this.i++;
      this.ws();
      if (this.peek() === close) {
        this.i++;
        return;
      }
      for (;;) {
        this.ws();
        if (c === 0x7b) {
          this.string();
          this.ws();
          this.expect(0x3a);
          this.ws();
        }
        this.skipValue(depth + 1);
        this.ws();
        const n = this.next();
        if (n === 0x2c) continue;
        if (n === close) return;
        throw new Malformed();
      }
    } else {
      throw new Malformed();
    }
  }
}
