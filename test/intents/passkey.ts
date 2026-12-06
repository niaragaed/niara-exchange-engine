import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { P256_N, sha256, toBase64url, type WebAuthnAssertion } from "../../src/intents/webauthn.ts";

/**
 * TEST ONLY: a software P-256 "passkey" that produces WebAuthn assertions the way a
 * browser and an authenticator do (clientDataJSON, authenticatorData, signature over
 * authenticatorData || SHA-256(clientDataJSON)). Keys are generated per run and never
 * leave memory. Used by the tests and by scripts/gen-webauthn-vectors.ts.
 */

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;

export interface AssertOptions {
  /** clientDataJSON origin; default the wallet origin. */
  origin?: string;
  /** The rpId whose SHA-256 starts authenticatorData; default niaraglobal.com. */
  rpId?: string;
  type?: string;
  /** Replaces base64url(challenge) in clientDataJSON. */
  challengeText?: string;
  /** `false` by default (as Chrome writes it); null leaves the member out. */
  crossOrigin?: boolean | null;
  /** Members appended verbatim before the closing brace, e.g. `,"topOrigin":"https://x"`. */
  extra?: string;
  /** Replaces the whole clientDataJSON. */
  clientDataJSON?: Uint8Array;
  /** authenticatorData flags; default UP | UV. */
  flags?: number;
  signCount?: number;
  /** Replaces the whole authenticatorData. */
  authenticatorData?: Uint8Array;
}

export interface TestPasskey {
  /** Compressed SEC1 (33 bytes), as the wallet stores it. */
  publicKey: Uint8Array;
  /** Raw r || s with a low S over SHA-256(message). */
  sign(message: Uint8Array): Uint8Array;
  assert(challenge: Uint8Array, options?: AssertOptions): WebAuthnAssertion;
}

export function clientDataText(challenge: Uint8Array, o: AssertOptions = {}): string {
  const crossOrigin = o.crossOrigin === undefined ? false : o.crossOrigin;
  return (
    `{"type":${JSON.stringify(o.type ?? "webauthn.get")}` +
    `,"challenge":${JSON.stringify(o.challengeText ?? toBase64url(challenge))}` +
    `,"origin":${JSON.stringify(o.origin ?? "https://wallet.niaraglobal.com")}` +
    (crossOrigin === null ? "" : `,"crossOrigin":${crossOrigin}`) +
    (o.extra ?? "") +
    "}"
  );
}

export function authenticatorData(o: AssertOptions = {}): Uint8Array {
  const d = new Uint8Array(37);
  d.set(sha256(new TextEncoder().encode(o.rpId ?? "niaraglobal.com")));
  d[32] = o.flags ?? FLAG_UP | FLAG_UV;
  new DataView(d.buffer).setUint32(33, o.signCount ?? 1, false);
  return d;
}

function bytesToBig(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function bigTo32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

/** The same signature with S replaced by n - S (valid ECDSA, refused as high S). */
export function flipS(signature: Uint8Array): Uint8Array {
  const out = Uint8Array.from(signature);
  out.set(bigTo32(P256_N - bytesToBig(signature.subarray(32))), 32);
  return out;
}

function compressed(key: KeyObject): Uint8Array {
  const jwk = key.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  const out = new Uint8Array(33);
  out[0] = 0x02 + (y[31]! & 1);
  out.set(x, 1);
  return out;
}

export function testPasskey(): TestPasskey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signLowS = (message: Uint8Array): Uint8Array => {
    const sig = new Uint8Array(sign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" }));
    return bytesToBig(sig.subarray(32)) > P256_N >> 1n ? flipS(sig) : sig;
  };
  return {
    publicKey: compressed(publicKey),
    sign: signLowS,
    assert(challenge, o = {}) {
      const clientDataJSON = o.clientDataJSON ?? new TextEncoder().encode(clientDataText(challenge, o));
      const auth = o.authenticatorData ?? authenticatorData(o);
      const signed = new Uint8Array(auth.length + 32);
      signed.set(auth);
      signed.set(sha256(clientDataJSON), auth.length);
      return { publicKey: compressed(publicKey), authenticatorData: auth, clientDataJSON, signature: signLowS(signed) };
    },
  };
}

/** A 33-byte compressed encoding whose X is not on P-256 (found by trial: x^3 - 3x + b has no root). */
export function offCurveKey(): Uint8Array {
  for (let x = 1; ; x++) {
    const k = new Uint8Array(33);
    k[0] = 0x02;
    k.set(bigTo32(BigInt(x)), 1);
    if (!isOnCurve(BigInt(x))) return k;
  }
}

const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

/** True when x^3 - 3x + b is a square mod p (Euler's criterion): X is on the curve. */
function isOnCurve(x: bigint): boolean {
  const rhs = (((x * x * x - 3n * x + B) % P) + P) % P;
  return rhs === 0n || modPow(rhs, (P - 1n) / 2n, P) === 1n;
}
