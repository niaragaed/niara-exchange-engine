import type { ChainId } from "../chains.ts";
import type { Side, TimeInForce } from "../engine/types.ts";
import { verifyEvmIntent } from "./evm.ts";
import { verifySolanaIntent, webauthnIntentChallenge } from "./solana.ts";
import { IntentError, SUPPORTED_INTENT_VERSIONS, type IntentVersion, type OrderIntent } from "./types.ts";
import type { SignatureScheme } from "./verify.ts";
import { DEVELOPMENT_WEBAUTHN_ORIGINS, checkWebAuthnAssertion, type WebAuthnAssertion } from "./webauthn.ts";

/**
 * An order's signed fields as stored (`orders`, `webauthn_assertions`), without the
 * settlement program: what `signedFor` rebuilds the intent from. TESTNET ONLY.
 */
export interface StoredIntent {
  orderId: string;
  version: number;
  chain: ChainId;
  wallet: string;
  side: Side;
  asset: string;
  quantity: bigint;
  lotSize: bigint;
  limitPrice: bigint;
  paymentAsset: string;
  nonce: string;
  expiresAt: number;
  timeInForce: TimeInForce;
  /** v3 only. */
  displayQuantity: bigint | null;
  scheme: SignatureScheme;
  /** `orders.intent_signature` (base58, 0x hex, or base64url r || s for a passkey). */
  signature: string;
  /** webauthn: the stored assertion of the intent; null otherwise (or if missing). */
  assertion: WebAuthnAssertion | null;
}

/** The order's intent, rebuilt from its stored fields with `settlement` as its program/contract. */
export function rebuildIntent(s: StoredIntent, settlement: string): OrderIntent {
  if (!(SUPPORTED_INTENT_VERSIONS as readonly number[]).includes(s.version)) {
    throw new IntentError("unsupported_version", `order ${s.orderId}: intent version ${s.version}`);
  }
  const version = s.version as IntentVersion;
  return {
    version,
    chain: s.chain,
    settlement,
    wallet: s.wallet,
    side: s.side,
    asset: s.asset,
    quantity: s.quantity,
    lotSize: s.lotSize,
    limitPrice: s.limitPrice,
    paymentAsset: s.paymentAsset,
    nonce: s.nonce,
    expiresAt: s.expiresAt,
    ...(version >= 2 && { timeInForce: s.timeInForce }),
    ...(version === 3 && s.displayQuantity !== null && { displayQuantity: s.displayQuantity }),
  };
}

/**
 * E4a3h, the second check of an order's settlement program: true when the order's stored
 * signature is valid over its intent rebuilt with `settlement`, i.e. the wallet signed this
 * order for that program/contract. The signature binds it: the EIP-712 domain's
 * `verifyingContract` (src/intents/evm.ts, `evmIntentTypedData`), the `Program:` line of
 * the Solana text (src/intents/solana.ts, `solanaIntentMessage`), which a passkey's
 * challenge hashes (`webauthnIntentChallenge`).
 *
 * A passkey's assertion is checked against the challenge with every origin admission can
 * accept (`DEVELOPMENT_WEBAUTHN_ORIGINS`): the origin policy was enforced when the order
 * was admitted; what is checked again here is what the passkey signed. Anything that
 * cannot be rebuilt or decoded counts as not signed for it.
 */
export async function signedFor(s: StoredIntent, settlement: string): Promise<boolean> {
  try {
    const intent = rebuildIntent(s, settlement);
    switch (s.scheme) {
      case "ed25519":
        return await verifySolanaIntent(intent, s.signature);
      case "eip712":
        return await verifyEvmIntent(intent, s.signature);
      case "webauthn":
        return s.assertion !== null && checkWebAuthnAssertion(s.assertion, webauthnIntentChallenge(intent), DEVELOPMENT_WEBAUTHN_ORIGINS) === null;
    }
  } catch (e) {
    if (e instanceof IntentError) return false;
    throw e;
  }
}
