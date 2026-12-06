import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { admitCancelIntent, parseCancelIntent, solanaCancelMessage, webauthnCancelChallenge } from "../../src/intents/cancel.ts";
import { solanaIntentMessage, webauthnIntentChallenge } from "../../src/intents/solana.ts";
import { IntentError, type OrderIntent } from "../../src/intents/types.ts";
import { parseOrderIntent } from "../../src/intents/validate.ts";
import { admitOrderIntent, type ChainConfig } from "../../src/intents/verify.ts";
import {
  WEBAUTHN_CANCEL_DOMAIN,
  WEBAUTHN_INTENT_DOMAIN,
  checkWebAuthnAssertion,
  parseClientData,
  parseWebAuthnSignature,
  sha256,
  toBase64url,
  webauthnChallenge,
  webauthnOrigins,
  webauthnSignatureJson,
} from "../../src/intents/webauthn.ts";
import { DAY, NOW, SOL_PROGRAM, SOL_USDT, cancelOf, evmIntent, evmSigner, solanaIntent, solanaSigner } from "./fixtures.ts";
import { testPasskey } from "./passkey.ts";

/**
 * Passkey-signed (WebAuthn) intents and cancellations: the committed vectors of
 * docs/webauthn-intent-vectors.json (the reference the wallet app reuses), each rule,
 * and admission. Keys of the extra cases are generated per run. TESTNET ONLY.
 */

const vectors = JSON.parse(readFileSync(join(import.meta.dirname, "../../docs/webauthn-intent-vectors.json"), "utf8"));
const utf8 = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("W8 challenge bytes (vectors)", () => {
  it("the domains are fixed", () => {
    expect(WEBAUTHN_INTENT_DOMAIN).toBe("niara-exchange:intent:v1");
    expect(WEBAUTHN_CANCEL_DOMAIN).toBe("niara-exchange:cancel:v1");
    expect(vectors.domains).toEqual({ intent: WEBAUTHN_INTENT_DOMAIN, cancel: WEBAUTHN_CANCEL_DOMAIN });
  });

  for (const c of vectors.challenges) {
    it(`${c.name}: text, preimage and challenge are rebuilt from the structured ${c.intent ? "intent" : "cancel"}`, () => {
      const text = c.intent ? solanaIntentMessage(parseOrderIntent(c.intent)) : solanaCancelMessage(parseCancelIntent(c.cancel));
      expect(new TextDecoder().decode(text)).toBe(c.textUtf8);
      expect(text.length).toBe(c.textLength);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, text.length, true);
      expect(hex(utf8(c.domain)) + hex(length) + hex(text)).toBe(c.preimageHex);
      expect(hex(sha256(Buffer.from(c.preimageHex, "hex")))).toBe(c.challengeHex);
      const challenge = c.intent ? webauthnIntentChallenge(parseOrderIntent(c.intent)) : webauthnCancelChallenge(parseCancelIntent(c.cancel));
      expect(hex(challenge)).toBe(c.challengeHex);
      expect(toBase64url(challenge)).toBe(c.challengeBase64url);
      expect(c.challengeBase64url).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
  }

  it("the vectors' wallet is the niara_wallet PDA of their passkey (id = SHA-256 of the first passkey)", () => {
    const pk = Buffer.from(vectors.passkey.publicKeyHex, "hex");
    const [pda] = PublicKey.findProgramAddressSync([utf8("wallet"), sha256(pk)], new PublicKey(vectors.passkey.walletProgram));
    expect(pda.toBase58()).toBe(vectors.passkey.wallet);
    expect(vectors.intent.wallet).toBe(vectors.passkey.wallet);
  });

  it("the challenge is SHA-256(domain || u32 LE length || text): the length prefix and the domain both matter", () => {
    const text = utf8("abc");
    expect(hex(webauthnChallenge("d", text))).toBe(hex(sha256(utf8("d"), Uint8Array.from([3, 0, 0, 0]), text)));
    expect(hex(webauthnChallenge(WEBAUTHN_INTENT_DOMAIN, text))).not.toBe(hex(webauthnChallenge(WEBAUTHN_CANCEL_DOMAIN, text)));
  });
});

describe("assertion vectors", () => {
  const intent = parseOrderIntent(vectors.intent);
  const cancel = parseCancelIntent(vectors.cancel);
  const names = new Set<string>();
  for (const v of vectors.assertions) {
    it(`${v.name} (${v.mode}, ${v.kind}): ${v.expected}`, () => {
      expect(names.has(v.name)).toBe(false);
      names.add(v.name);
      if (v.expected === "invalid_signature_format") {
        expect(() => parseWebAuthnSignature(v.signature)).toThrow(IntentError);
        return;
      }
      const a = parseWebAuthnSignature(v.signature);
      const challenge = v.kind === "intent" ? webauthnIntentChallenge(intent) : webauthnCancelChallenge(cancel);
      const got = checkWebAuthnAssertion(a, challenge, webauthnOrigins({ allowLocalhost: v.mode === "development" }));
      expect(got ?? "valid").toBe(v.expected);
      expect(hex(a.authenticatorData)).toBe(v.authenticatorDataHex);
      if (v.clientDataJSONText !== null) expect(new TextDecoder().decode(a.clientDataJSON)).toBe(v.clientDataJSONText);
    });
  }

  it("every rule has at least one invalid vector, and there are valid ones for both kinds and both rpIds", () => {
    const expected = new Set(vectors.assertions.map((v: { expected: string }) => v.expected));
    for (const rule of [
      "invalid_public_key",
      "authenticator_data_too_short",
      "client_data_malformed",
      "wrong_type",
      "challenge_mismatch",
      "top_origin",
      "cross_origin",
      "origin_not_allowed",
      "rp_id_mismatch",
      "user_not_present",
      "user_not_verified",
      "high_s",
      "bad_signature",
      "invalid_signature_format",
    ]) {
      expect(expected.has(rule), rule).toBe(true);
    }
    const valid = vectors.assertions.filter((v: { expected: string }) => v.expected === "valid");
    expect(valid.some((v: { kind: string }) => v.kind === "cancel")).toBe(true);
    expect(valid.filter((v: { mode: string }) => v.mode === "production").length).toBeGreaterThanOrEqual(2);
  });
});

describe("clientDataJSON parser (the wallet program's rules)", () => {
  const ok = (s: string) => parseClientData(utf8(s));
  it("reads Chrome's clientDataJSON with extra members", () => {
    expect(
      ok('{"type":"webauthn.get","challenge":"abc","origin":"https://wallet.niara.app","crossOrigin":false,"other_keys_can_be_added_here":"x"}'),
    ).toEqual({ type: "webauthn.get", challenge: "abc", origin: "https://wallet.niara.app", crossOrigin: false });
  });
  it("refuses duplicates, escapes, trailing data, a missing member and topOrigin; skips nested values", () => {
    expect(ok('{"type":"webauthn.get","type":"x","challenge":"a","origin":"o"}')).toBe("client_data_malformed");
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o\\/x"}')).toBe("client_data_malformed");
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o"} x')).toBe("client_data_malformed");
    expect(ok('{"type":"webauthn.get","challenge":"a"}')).toBe("client_data_malformed");
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o","crossOrigin":true}')).toMatchObject({ crossOrigin: true });
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o","topOrigin":"t"}')).toBe("top_origin");
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o","x":{"y":[1,2,{"z":null}]}}')).toMatchObject({ origin: "o" });
  });
  it("refuses what JSON refuses even when the program's scanner would skip it", () => {
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o","n":1-2}')).toBe("client_data_malformed");
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o",}')).toBe("client_data_malformed");
    expect(ok("[]")).toBe("client_data_malformed");
    expect(ok('{"type":"webauthn.get","challenge":"a","origin":"o","x":[[[[[[[[[1]]]]]]]]]}')).toBe("client_data_malformed");
  });
});

describe("signature wire form", () => {
  const p = testPasskey();
  const a = p.assert(sha256(utf8("x")));
  it("round-trips", () => {
    expect(parseWebAuthnSignature(webauthnSignatureJson(a))).toEqual(a);
  });
  it("refuses a missing or wrong scheme, a non-canonical encoding and oversized members", () => {
    const wire = webauthnSignatureJson(a);
    const { scheme: _s, ...noScheme } = wire;
    for (const bad of [
      noScheme,
      { ...wire, scheme: "ed25519" },
      { ...wire, signature: `${wire["signature"]!.slice(0, -1)}B` }, // trailing bits set: not canonical
      { ...wire, clientDataJSON: "A".repeat(4000) },
      { ...wire, publicKey: toBase64url(Uint8Array.from([0x05, ...a.publicKey.subarray(1)])) },
      "not an object",
      null,
    ]) {
      expect(() => parseWebAuthnSignature(bad), JSON.stringify(bad)?.slice(0, 60)).toThrow(IntentError);
    }
  });
});

describe("admission of passkey-signed intents and cancellations", () => {
  const passkey = testPasskey();
  // Any 32-byte address: the wallet's devices are checked by the order service, not here.
  const wallet = new PublicKey(sha256(passkey.publicKey)).toBase58();
  const chain: ChainConfig = { chain: "solana-devnet", settlementProgram: SOL_PROGRAM, quoteAsset: SOL_USDT, maxIntentValiditySecs: 30 * DAY };
  const intent: OrderIntent = solanaIntent(wallet, { version: 2, timeInForce: "GTC" });
  const admit = (signature: Parameters<typeof admitOrderIntent>[0]["signature"], over: Partial<Parameters<typeof admitOrderIntent>[0]> = {}) =>
    admitOrderIntent({ intent, signature, orderId: "00000000-0000-4000-8000-000000000001", now: NOW, chain, ...over });

  it("admits an intent signed by a passkey and returns the assertion and the stored signature", async () => {
    const a = passkey.assert(webauthnIntentChallenge(intent));
    const r = await admit(a);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scheme).toBe("webauthn");
    expect(r.webauthn?.publicKey).toEqual(passkey.publicKey);
    expect(r.signature).toBe(toBase64url(a.signature));
    expect(r.order.wallet).toBe(wallet);
  });

  it("refuses with the rule broken (webauthn_rejected)", async () => {
    const r = await admit(passkey.assert(webauthnIntentChallenge(intent), { flags: 0x01 }));
    expect(r).toMatchObject({ ok: false, reason: "webauthn_rejected", rule: "user_not_verified" });
  });

  it("refuses an assertion of another intent (every signed field is covered)", async () => {
    const r = await admit(passkey.assert(webauthnIntentChallenge({ ...intent, quantity: intent.quantity + intent.lotSize })));
    expect(r).toMatchObject({ ok: false, reason: "webauthn_rejected", rule: "challenge_mismatch" });
  });

  it("accepts localhost only with the development origins", async () => {
    const a = passkey.assert(webauthnIntentChallenge(intent), { origin: "http://localhost:3000", rpId: "localhost" });
    expect(await admit(a)).toMatchObject({ ok: false, rule: "origin_not_allowed" });
    expect(await admit(a, { webauthnOrigins: webauthnOrigins({ allowLocalhost: true }) })).toMatchObject({ ok: true });
  });

  it("refuses a passkey signature on an EVM chain", async () => {
    const evm = evmIntent(evmSigner().wallet);
    const r = await admitOrderIntent({
      intent: evm,
      signature: passkey.assert(sha256(utf8("any"))),
      orderId: "00000000-0000-4000-8000-000000000002",
      now: NOW,
      chain: { chain: "base-sepolia", settlementProgram: evm.settlement, quoteAsset: evm.paymentAsset, maxIntentValiditySecs: 30 * DAY },
    });
    expect(r).toMatchObject({ ok: false, reason: "webauthn_not_supported" });
  });

  it("checks the chain configuration and expiry before the passkey, as for every scheme", async () => {
    const a = passkey.assert(webauthnIntentChallenge(intent));
    expect(await admit(a, { now: intent.expiresAt })).toMatchObject({ ok: false, reason: "expired" });
    expect(await admit(a, { chain: { ...chain, settlementProgram: SOL_USDT } })).toMatchObject({ ok: false, reason: "wrong_settlement" });
  });

  it("cancels: admits the cancel challenge, refuses the intent's assertion as a cancel", async () => {
    const cancel = cancelOf(intent);
    const ok = await admitCancelIntent({ cancel, signature: passkey.assert(webauthnCancelChallenge(cancel)), chain });
    expect(ok).toMatchObject({ ok: true, cancel });
    if (ok.ok) expect(ok.webauthn?.publicKey).toEqual(passkey.publicKey);
    const replayed = await admitCancelIntent({ cancel, signature: passkey.assert(webauthnIntentChallenge(intent)), chain });
    expect(replayed).toMatchObject({ ok: false, reason: "webauthn_rejected", rule: "challenge_mismatch" });
  });

  it("existing schemes are unchanged: ed25519 and EIP-712 admissions report their scheme", async () => {
    const s = await solanaSigner();
    const i = solanaIntent(s.wallet);
    const r = await admitOrderIntent({ intent: i, signature: await s.sign(i), orderId: "00000000-0000-4000-8000-000000000003", now: NOW, chain });
    expect(r).toMatchObject({ ok: true, scheme: "ed25519" });
    if (r.ok) expect(r.webauthn).toBeUndefined();
    const e = evmSigner();
    const ei = evmIntent(e.wallet);
    const er = await admitOrderIntent({
      intent: ei,
      signature: await e.sign(ei),
      orderId: "00000000-0000-4000-8000-000000000004",
      now: NOW,
      chain: { chain: "base-sepolia", settlementProgram: ei.settlement, quoteAsset: ei.paymentAsset, maxIntentValiditySecs: 30 * DAY },
    });
    expect(er).toMatchObject({ ok: true, scheme: "eip712" });
    const c = cancelOf(i);
    expect(await admitCancelIntent({ cancel: c, signature: await s.signCancel(c), chain })).toMatchObject({ ok: true, signature: expect.any(String) });
  });

  it("an ed25519 signature by any other key does not pass for the passkey wallet", async () => {
    const s = await solanaSigner();
    const r = await admit(await s.signBytes(solanaIntentMessage(intent)));
    expect(r).toMatchObject({ ok: false, reason: "bad_signature" });
  });
});
