/**
 * Writes docs/webauthn-intent-vectors.json: the test vectors of passkey-signed (WebAuthn)
 * order intents and cancellations (docs/webauthn-intent-spec.md). TESTNET ONLY. Offline:
 * no network, no chain, no key leaves memory.
 *
 *   node scripts/gen-webauthn-vectors.ts
 *
 * The committed file is the reference the engine tests and the wallet app reuse. Each
 * run draws a new test passkey (P-256 ECDSA also draws a random nonce), so re-running
 * changes the keys, wallet address and signatures, never the rules: regenerate only when
 * the format changes, and commit the result.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { solanaCancelMessage, webauthnCancelChallenge, type CancelIntent } from "../src/intents/cancel.ts";
import { solanaIntentMessage, webauthnIntentChallenge } from "../src/intents/solana.ts";
import type { OrderIntent } from "../src/intents/types.ts";
import {
  LOCALHOST_ORIGIN,
  WALLET_ORIGIN,
  WEBAUTHN_CANCEL_DOMAIN,
  WEBAUTHN_INTENT_DOMAIN,
  checkWebAuthnAssertion,
  sha256,
  toBase64url,
  webauthnOrigins,
  webauthnSignatureJson,
  type WebAuthnAssertion,
} from "../src/intents/webauthn.ts";
import { PROGRAM_ID } from "../src/solana/idl.ts";
import { FLAG_UP, FLAG_UV, authenticatorData, flipS, offCurveKey, testPasskey } from "../test/intents/passkey.ts";

const NIARA_WALLET_PROGRAM = new PublicKey("62hYjowYhyhzWNTxMeoNi4fzABn6LaS3qvGeCfitXYSA");
/** TEST placeholders (patterned bytes), not deployed mints. */
const ASSET = new PublicKey(new Uint8Array(32).fill(0x02)).toBase58();
const USDT = new PublicKey(new Uint8Array(32).fill(0x03)).toBase58();

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const utf8 = (s: string) => new TextEncoder().encode(s);

const passkey = testPasskey();
const other = testPasskey();
// A Niara wallet's address: ["wallet", id] under niara_wallet, id = SHA-256(first passkey).
const wallet = PublicKey.findProgramAddressSync([utf8("wallet"), sha256(passkey.publicKey)], NIARA_WALLET_PROGRAM)[0].toBase58();

const intent: OrderIntent = {
  version: 2,
  chain: "solana-devnet",
  settlement: PROGRAM_ID.toBase58(),
  wallet,
  side: "buy",
  asset: ASSET,
  quantity: 10_000_000n,
  lotSize: 1_000_000n,
  limitPrice: 25_000_000n,
  paymentAsset: USDT,
  nonce: "0123456789abcdef0123456789abcdef",
  expiresAt: 1_800_000_000,
  timeInForce: "GTC",
};
const cancel: CancelIntent = { version: 1, chain: "solana-devnet", settlement: PROGRAM_ID.toBase58(), wallet, nonce: intent.nonce };
const otherIntent: OrderIntent = { ...intent, limitPrice: 26_000_000n };

const intentJson = (i: OrderIntent) => ({ ...i, quantity: i.quantity.toString(), lotSize: i.lotSize.toString(), limitPrice: i.limitPrice.toString() });

function challengeVector(name: string, domain: string, text: Uint8Array, challenge: Uint8Array, payload: object) {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, text.length, true);
  return {
    name,
    ...payload,
    domain,
    textUtf8: new TextDecoder().decode(text),
    textLength: text.length,
    preimageHex: hex(utf8(domain)) + hex(length) + hex(text),
    challengeHex: hex(challenge),
    challengeBase64url: toBase64url(challenge),
  };
}

const intentChallenge = webauthnIntentChallenge(intent);
const cancelChallenge = webauthnCancelChallenge(cancel);

type Mode = "production" | "development";
interface Vector {
  name: string;
  description: string;
  mode: Mode;
  kind: "intent" | "cancel";
  /** Wire form, as sent in the `signature` member of POST /v1/orders or /v1/orders/cancel. */
  signature: Record<string, string>;
  clientDataJSONText: string | null;
  authenticatorDataHex: string;
  /** "valid", or the rule the verifier must report, or "invalid_signature_format" (refused before the rules). */
  expected: string;
}

const vectors: Vector[] = [];
function add(name: string, description: string, a: WebAuthnAssertion, expected: string, o: { mode?: Mode; kind?: "intent" | "cancel"; wire?: Record<string, string> } = {}) {
  let text: string | null;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(a.clientDataJSON);
  } catch {
    text = null;
  }
  vectors.push({
    name,
    description,
    mode: o.mode ?? "production",
    kind: o.kind ?? "intent",
    signature: o.wire ?? webauthnSignatureJson(a),
    clientDataJSONText: text,
    authenticatorDataHex: hex(a.authenticatorData),
    expected,
  });
}

const ok = passkey.assert(intentChallenge);
add("valid-intent-rpid-niaraglobal", "An order intent signed on the wallet origin by a passkey of rpId niaraglobal.com (existing devnet wallets).", ok, "valid");
add(
  "valid-intent-rpid-wallet-subdomain",
  "The same, by a passkey of rpId wallet.niaraglobal.com (new wallets).",
  passkey.assert(intentChallenge, { rpId: "wallet.niaraglobal.com" }),
  "valid",
);
add("valid-cancel", "A cancellation of the order, signed on the wallet origin.", passkey.assert(cancelChallenge), "valid", { kind: "cancel" });
add(
  "valid-intent-extra-members",
  "Browsers may add members to clientDataJSON (Chrome's other_keys_can_be_added_here); they are ignored.",
  passkey.assert(intentChallenge, {
    extra: ',"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"',
  }),
  "valid",
);
add("valid-intent-no-crossorigin", "crossOrigin may be absent (it then means false).", passkey.assert(intentChallenge, { crossOrigin: null }), "valid");
add(
  "valid-intent-extensions",
  "authenticatorData longer than 37 bytes (ED flag, extensions) is accepted.",
  passkey.assert(intentChallenge, {
    authenticatorData: Uint8Array.from([...authenticatorData({ flags: FLAG_UP | FLAG_UV | 0x80 }), 0xa0]),
  }),
  "valid",
);
add(
  "valid-localhost-development",
  "The wallet app on localhost (rpId localhost): accepted outside production only.",
  passkey.assert(intentChallenge, { origin: LOCALHOST_ORIGIN, rpId: "localhost" }),
  "valid",
  { mode: "development" },
);
add(
  "localhost-in-production",
  "The same assertion in production.",
  passkey.assert(intentChallenge, { origin: LOCALHOST_ORIGIN, rpId: "localhost" }),
  "origin_not_allowed",
);
add("wrong-type", 'clientDataJSON type "webauthn.create".', passkey.assert(intentChallenge, { type: "webauthn.create" }), "wrong_type");
add(
  "challenge-other-intent",
  "Signed for another intent (a different limit price): the challenge does not match.",
  passkey.assert(webauthnIntentChallenge(otherIntent)),
  "challenge_mismatch",
);
add(
  "challenge-cancel-domain",
  "A cancellation's assertion presented as the order intent: the domains differ, so it never verifies.",
  passkey.assert(cancelChallenge),
  "challenge_mismatch",
);
add(
  "challenge-intent-as-cancel",
  "The order intent's assertion presented as the cancellation.",
  passkey.assert(intentChallenge),
  "challenge_mismatch",
  { kind: "cancel" },
);
add(
  "challenge-padded",
  "The challenge with base64 padding: only unpadded base64url matches.",
  passkey.assert(intentChallenge, { challengeText: `${toBase64url(intentChallenge)}=` }),
  "challenge_mismatch",
);
add(
  "challenge-raw-text",
  "The challenge computed without the domain (SHA-256 of the text alone).",
  passkey.assert(sha256(solanaIntentMessage(intent))),
  "challenge_mismatch",
);
add("cross-origin", "crossOrigin true.", passkey.assert(intentChallenge, { crossOrigin: true }), "cross_origin");
add(
  "top-origin",
  "A topOrigin member (a cross-origin iframe), even with crossOrigin false.",
  passkey.assert(intentChallenge, { extra: ',"topOrigin":"https://niaraglobal.com"' }),
  "top_origin",
);
add("origin-site", "Signed on https://niaraglobal.com (the site is not a signing origin).", passkey.assert(intentChallenge, { origin: "https://niaraglobal.com" }), "origin_not_allowed");
add("origin-trailing-slash", "Origin with a trailing slash: origins compare exactly.", passkey.assert(intentChallenge, { origin: `${WALLET_ORIGIN}/` }), "origin_not_allowed");
add("origin-http", "Origin over http.", passkey.assert(intentChallenge, { origin: "http://wallet.niaraglobal.com" }), "origin_not_allowed");
add("rpid-localhost-on-wallet-origin", "Wallet origin with rpIdHash = SHA-256(\"localhost\").", passkey.assert(intentChallenge, { rpId: "localhost" }), "rp_id_mismatch");
add("rpid-other-domain", 'Wallet origin with rpIdHash = SHA-256("example.com").', passkey.assert(intentChallenge, { rpId: "example.com" }), "rp_id_mismatch");
add(
  "rpid-site-in-development",
  "Localhost origin with rpIdHash = SHA-256(\"niaraglobal.com\"): each origin has its own rpIds.",
  passkey.assert(intentChallenge, { origin: LOCALHOST_ORIGIN, rpId: "niaraglobal.com" }),
  "rp_id_mismatch",
  { mode: "development" },
);
add("no-user-presence", "Flags UV without UP.", passkey.assert(intentChallenge, { flags: FLAG_UV }), "user_not_present");
add("no-user-verification", "Flags UP without UV (decision W4: UV is required).", passkey.assert(intentChallenge, { flags: FLAG_UP }), "user_not_verified");
add("high-s", "A valid ECDSA signature with S above n/2 (the precompile accepts low S only).", { ...ok, signature: flipS(ok.signature) }, "high_s");
add("other-key", "Signed by another key than the one named.", { ...ok, publicKey: other.publicKey }, "bad_signature");
{
  const tampered = Uint8Array.from(ok.authenticatorData);
  tampered[36] = tampered[36]! ^ 1; // signCount changed after signing
  add("tampered-authenticator-data", "authenticatorData changed after signing (signCount).", { ...ok, authenticatorData: tampered }, "bad_signature");
}
{
  const flipped = Uint8Array.from(ok.signature);
  flipped[0] = flipped[0]! ^ 1;
  add("tampered-signature", "One bit of r flipped.", { ...ok, signature: flipped }, "bad_signature");
}
add("off-curve-key", "A compressed key whose X is not on P-256.", { ...ok, publicKey: offCurveKey() }, "invalid_public_key");
add(
  "short-authenticator-data",
  "authenticatorData of 36 bytes.",
  passkey.assert(intentChallenge, { authenticatorData: authenticatorData().subarray(0, 36) }),
  "authenticator_data_too_short",
);
const cdj = (s: string) => passkey.assert(intentChallenge, { clientDataJSON: utf8(s) });
const ch = toBase64url(intentChallenge);
add(
  "client-data-duplicate-challenge",
  "challenge twice (a JSON parser keeps the last, the wallet program refuses).",
  cdj(`{"type":"webauthn.get","challenge":"AAAA","challenge":"${ch}","origin":"${WALLET_ORIGIN}","crossOrigin":false}`),
  "client_data_malformed",
);
add(
  "client-data-escaped-origin",
  "An escape in the origin string.",
  cdj(`{"type":"webauthn.get","challenge":"${ch}","origin":"https:\\/\\/wallet.niaraglobal.com","crossOrigin":false}`),
  "client_data_malformed",
);
add(
  "client-data-escaped-member-name",
  'A member name written with an escape ("typ\\u0065").',
  cdj(`{"typ\\u0065":"webauthn.get","type":"webauthn.get","challenge":"${ch}","origin":"${WALLET_ORIGIN}","crossOrigin":false}`),
  "client_data_malformed",
);
add(
  "client-data-trailing-bytes",
  "Bytes after the object.",
  cdj(`{"type":"webauthn.get","challenge":"${ch}","origin":"${WALLET_ORIGIN}","crossOrigin":false} x`),
  "client_data_malformed",
);
add(
  "client-data-crossorigin-string",
  'crossOrigin as a string ("false").',
  cdj(`{"type":"webauthn.get","challenge":"${ch}","origin":"${WALLET_ORIGIN}","crossOrigin":"false"}`),
  "client_data_malformed",
);
add(
  "client-data-not-utf8",
  "An invalid UTF-8 byte in a skipped member.",
  passkey.assert(intentChallenge, {
    clientDataJSON: Uint8Array.from([...utf8(`{"type":"webauthn.get","challenge":"${ch}","origin":"${WALLET_ORIGIN}","x":"`), 0xff, ...utf8('"}')]),
  }),
  "client_data_malformed",
);
add("client-data-no-origin", "No origin member.", cdj(`{"type":"webauthn.get","challenge":"${ch}"}`), "client_data_malformed");
{
  const wire = webauthnSignatureJson(ok);
  const uncompressed = new Uint8Array(65);
  uncompressed[0] = 0x04;
  add("format-uncompressed-key", "A 65-byte uncompressed key: keys are compressed (33 bytes), as the wallet stores them.", ok, "invalid_signature_format", {
    wire: { ...wire, publicKey: toBase64url(uncompressed) },
  });
  add("format-der-signature", "A DER signature as the authenticator returns it: the client sends raw r || s (64 bytes).", ok, "invalid_signature_format", {
    wire: { ...wire, signature: toBase64url(new Uint8Array(71).fill(0x30)) },
  });
  add("format-padded-base64url", "Padded base64url.", ok, "invalid_signature_format", { wire: { ...wire, clientDataJSON: `${wire["clientDataJSON"]}=` } });
  add("format-unknown-member", "An unknown member in the signature object.", ok, "invalid_signature_format", { wire: { ...wire, credentialId: "AAAA" } });
}

// Self-check before writing: every vector gives its expected result.
for (const v of vectors) {
  if (v.expected === "invalid_signature_format") continue;
  const a = {
    publicKey: Buffer.from(v.signature["publicKey"]!, "base64url"),
    authenticatorData: Buffer.from(v.signature["authenticatorData"]!, "base64url"),
    clientDataJSON: Buffer.from(v.signature["clientDataJSON"]!, "base64url"),
    signature: Buffer.from(v.signature["signature"]!, "base64url"),
  };
  const challenge = v.kind === "intent" ? intentChallenge : cancelChallenge;
  const got = checkWebAuthnAssertion(a, challenge, webauthnOrigins({ allowLocalhost: v.mode === "development" })) ?? "valid";
  if (got !== v.expected) throw new Error(`vector ${v.name}: expected ${v.expected}, got ${got}`);
}

const file = {
  title: "Niara Exchange: passkey (WebAuthn) signed order intents and cancellations, test vectors",
  notice:
    "TESTNET ONLY: no real assets, no real money. Test data: the passkey is a software key generated for these vectors and " +
    "discarded; the wallet is the address that key's first-passkey derivation gives, not a deployed wallet; asset and " +
    "paymentAsset are patterned placeholders, not deployed mints. settlement is the devnet niara_exchange program id.",
  spec: "docs/webauthn-intent-spec.md",
  generator: "scripts/gen-webauthn-vectors.ts",
  domains: { intent: WEBAUTHN_INTENT_DOMAIN, cancel: WEBAUTHN_CANCEL_DOMAIN },
  origins: {
    production: webauthnOrigins({ allowLocalhost: false }),
    development: webauthnOrigins({ allowLocalhost: true }),
  },
  passkey: { publicKeyHex: hex(passkey.publicKey), walletProgram: NIARA_WALLET_PROGRAM.toBase58(), wallet },
  intent: intentJson(intent),
  cancel,
  challenges: [
    challengeVector("intent", WEBAUTHN_INTENT_DOMAIN, solanaIntentMessage(intent), intentChallenge, { intent: intentJson(intent) }),
    challengeVector("cancel", WEBAUTHN_CANCEL_DOMAIN, solanaCancelMessage(cancel), cancelChallenge, { cancel }),
    challengeVector("intent-other-price", WEBAUTHN_INTENT_DOMAIN, solanaIntentMessage(otherIntent), webauthnIntentChallenge(otherIntent), {
      intent: intentJson(otherIntent),
    }),
  ],
  assertions: vectors,
};

const out = join(import.meta.dirname, "../docs/webauthn-intent-vectors.json");
writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
console.log(`wrote ${vectors.length} assertion vectors to docs/webauthn-intent-vectors.json`);
