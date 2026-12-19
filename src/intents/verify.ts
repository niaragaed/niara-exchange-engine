import { getAddress } from "viem";
import { CHAINS, type ChainId } from "../chains.ts";
import type { OrderInput } from "../engine/types.ts";
import { verifyEvmIntent } from "./evm.ts";
import { verifySolanaIntent } from "./solana.ts";
import { IntentError, displayQuantityOf, timeInForceOf, type IntentErrorCode, type OrderIntent } from "./types.ts";
import { validateIntent } from "./validate.ts";
import { webauthnIntentChallenge } from "./solana.ts";
import {
  PRODUCTION_WEBAUTHN_ORIGINS,
  checkWebAuthnAssertion,
  toBase64url,
  type WebAuthnAssertion,
  type WebAuthnOrigin,
  type WebAuthnRule,
} from "./webauthn.ts";

/** Verifies `signature` over `intent` with the scheme of the intent's chain. */
export async function verifyIntentSignature(intent: OrderIntent, signature: string): Promise<boolean> {
  return CHAINS[validateIntent(intent).chain].kind === "solana"
    ? verifySolanaIntent(intent, signature)
    : verifyEvmIntent(intent, signature);
}

/** A row of the `chains` table, as the order service reads it. */
export interface ChainConfig {
  chain: ChainId;
  /** `chains.settlement_program`; null until deployed. */
  settlementProgram: string | null;
  /** `chains.quote_asset` (USDT); null until set up. */
  quoteAsset: string | null;
  /** `chains.max_intent_validity_secs`. */
  maxIntentValiditySecs: number;
}

export type AdmissionRejectReason =
  | IntentErrorCode
  | "wrong_chain"
  | "chain_not_ready"
  | "wrong_settlement"
  | "wrong_payment_asset"
  | "expired"
  | "expiry_too_far"
  | "bad_signature"
  | "webauthn_not_supported"
  | "webauthn_rejected";

/** How an order intent was signed (`orders.signature_scheme`). */
export type SignatureScheme = "ed25519" | "eip712" | "webauthn";

export type AdmissionResult =
  | {
      ok: true;
      intent: OrderIntent;
      /** The signature as stored (`orders.intent_signature`): a WebAuthn one as base64url r || s. */
      signature: string;
      scheme: SignatureScheme;
      /** A passkey's assertion, whose key the caller must find among the wallet's devices. */
      webauthn?: WebAuthnAssertion;
      order: OrderInput;
    }
  | { ok: false; reason: AdmissionRejectReason; detail: string; rule?: WebAuthnRule };

/**
 * The server-side gate in front of `orders` (the only way an order enters): checks the
 * intent against the chain's configuration and its expiry window, then the wallet's
 * signature. Pure apart from the signature check; `now` is passed in (unix seconds).
 * Market checks (listing approved, equity, lot size, minimum notional) are the
 * matching engine's.
 */
export async function admitOrderIntent(args: {
  intent: OrderIntent;
  /** A wallet signature (base58 ed25519, 0x EIP-712), or a Niara Wallet passkey's assertion. */
  signature: string | WebAuthnAssertion;
  orderId: string;
  now: number;
  chain: ChainConfig;
  /** Accepted WebAuthn origins (production ones by default). */
  webauthnOrigins?: readonly WebAuthnOrigin[];
}): Promise<AdmissionResult> {
  const reject = (reason: AdmissionRejectReason, detail: string): AdmissionResult => ({ ok: false, reason, detail });
  let intent: OrderIntent;
  try {
    intent = validateIntent(args.intent);
  } catch (e) {
    if (e instanceof IntentError) return reject(e.code, e.message);
    throw e;
  }
  const { chain, now } = args;
  if (intent.chain !== chain.chain) return reject("wrong_chain", `intent is for ${intent.chain}, config for ${chain.chain}`);
  if (chain.settlementProgram === null || chain.quoteAsset === null) {
    return reject("chain_not_ready", `${chain.chain} has no settlement program or quote asset configured`);
  }
  const same = (a: string, b: string) => (CHAINS[chain.chain].kind === "evm" ? getAddress(a) === getAddress(b) : a === b);
  if (!same(intent.settlement, chain.settlementProgram)) {
    return reject("wrong_settlement", "intent is signed for another program or contract");
  }
  if (!same(intent.paymentAsset, chain.quoteAsset)) {
    return reject("wrong_payment_asset", "the order book pays only in this chain's USDT");
  }
  if (intent.expiresAt <= now) return reject("expired", "intent has expired");
  if (intent.expiresAt > now + chain.maxIntentValiditySecs) {
    return reject("expiry_too_far", `expiresAt is more than ${chain.maxIntentValiditySecs} s ahead`);
  }
  const kind = CHAINS[intent.chain].kind;
  let signed: { signature: string; scheme: SignatureScheme; webauthn?: WebAuthnAssertion };
  if (typeof args.signature !== "string") {
    if (kind !== "solana") return reject("webauthn_not_supported", "passkey (WebAuthn) signatures are accepted on Solana only");
    const rule = checkWebAuthnAssertion(args.signature, webauthnIntentChallenge(intent), args.webauthnOrigins ?? PRODUCTION_WEBAUTHN_ORIGINS);
    if (rule !== null) return { ok: false, reason: "webauthn_rejected", detail: `passkey assertion refused: ${rule}`, rule };
    signed = { signature: toBase64url(args.signature.signature), scheme: "webauthn", webauthn: args.signature };
  } else {
    let valid: boolean;
    try {
      valid = await verifyIntentSignature(intent, args.signature);
    } catch (e) {
      if (e instanceof IntentError) return reject(e.code, e.message);
      throw e;
    }
    if (!valid) return reject("bad_signature", "signature does not match the wallet and intent");
    signed = { signature: args.signature, scheme: kind === "solana" ? "ed25519" : "eip712" };
  }
  return {
    ok: true,
    intent,
    ...signed,
    order: {
      id: args.orderId,
      chain: intent.chain,
      asset: intent.asset,
      paymentAsset: intent.paymentAsset,
      // E4a3h: the address the signature covers (equal to the chain's, checked above);
      // validateIntent returns it checksummed on EVM, as the catalog spells it.
      settlement: intent.settlement,
      wallet: intent.wallet,
      side: intent.side,
      quantity: intent.quantity,
      limitPrice: intent.limitPrice,
      lotSize: intent.lotSize,
      expiresAt: intent.expiresAt,
      timeInForce: timeInForceOf(intent),
      ...(displayQuantityOf(intent) !== undefined && { displayQuantity: displayQuantityOf(intent)! }),
    },
  };
}
