/**
 * TEST ONLY: orders stored with real intent signatures, as the order service stores them,
 * so the settlement worker's E4a3h check (each order's stored signature verified again
 * against the chain's current settlement program) sees what production sees. Wallet keys
 * are generated per run (or are a test world's keypairs); none is a real wallet.
 */
import { getPublicKeyAsync, signAsync, utils } from "@noble/ed25519";
import { base58 } from "@scure/base";
import type { Keypair } from "@solana/web3.js";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { CHAINS, type ChainId } from "../../src/chains.ts";
import type { Side, TimeInForce } from "../../src/engine/types.ts";
import { evmIntentTypedData } from "../../src/intents/evm.ts";
import { rebuildIntent } from "../../src/intents/reverify.ts";
import { solanaIntentMessage, webauthnIntentChallenge } from "../../src/intents/solana.ts";
import type { OrderIntent } from "../../src/intents/types.ts";
import { toBase64url, type WebAuthnAssertion } from "../../src/intents/webauthn.ts";
import type { TestPasskey } from "../intents/passkey.ts";

type Sign = (intent: OrderIntent) => Promise<string>;

/** Signers by wallet (EVM addresses checksummed). */
const signers = new Map<string, Sign>();

/** A Solana test wallet that signs intents (`signMessage`, ed25519): its base58 address. */
export async function signingSolanaWallet(): Promise<string> {
  const secret = utils.randomSecretKey();
  const wallet = base58.encode(await getPublicKeyAsync(secret));
  signers.set(wallet, async (intent) => base58.encode(await signAsync(solanaIntentMessage(intent), secret)));
  return wallet;
}

/** Registers an existing test keypair (a mocked world's seller or buyer) as a signer: its address. */
export function signingKeypair(kp: Keypair): string {
  const seed = kp.secretKey.slice(0, 32);
  const wallet = kp.publicKey.toBase58();
  signers.set(wallet, async (intent) => base58.encode(await signAsync(solanaIntentMessage(intent), seed)));
  return wallet;
}

/** An EVM test wallet that signs intents (EIP-712): its checksummed address. */
export function signingEvmWallet(account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey())): Address {
  signers.set(account.address, (intent) => account.signTypedData(evmIntentTypedData(intent)));
  return account.address;
}

/** The signed fields of an order row, as the fixtures build them for `insertOrder`. */
export interface UnsignedOrder {
  chain: ChainId;
  asset: string;
  side: Side;
  quantity: bigint;
  lotSize: bigint;
  limitPrice: bigint;
  paymentAsset: string;
  wallet: string;
  nonce: string;
  expiresAt: number;
  intentVersion: number;
  timeInForce?: TimeInForce;
  displayQuantity?: bigint | null;
}

function intentOf(o: UnsignedOrder, settlement: string): OrderIntent {
  return rebuildIntent(
    {
      orderId: "fixture",
      version: o.intentVersion,
      chain: o.chain,
      wallet: o.wallet,
      side: o.side,
      asset: o.asset,
      quantity: o.quantity,
      lotSize: o.lotSize,
      limitPrice: o.limitPrice,
      paymentAsset: o.paymentAsset,
      nonce: o.nonce,
      expiresAt: o.expiresAt,
      timeInForce: o.timeInForce ?? "GTC",
      displayQuantity: o.displayQuantity ?? null,
      scheme: CHAINS[o.chain].kind === "evm" ? "eip712" : "ed25519",
      signature: "",
      assertion: null,
    },
    settlement,
  );
}

/**
 * `o` with its wallet's signature over its intent for `settlement`, and that stamp
 * (`settlementProgram`), as admission would have stored it.
 */
export async function signedOrder<T extends UnsignedOrder>(o: T, settlement: string): Promise<T & { intentSignature: string; settlementProgram: string }> {
  const key = CHAINS[o.chain].kind === "evm" ? getAddress(o.wallet) : o.wallet;
  const sign = signers.get(key);
  if (!sign) throw new Error(`test fixture: no signer for wallet ${o.wallet}`);
  return { ...o, intentSignature: await sign(intentOf(o, settlement)), settlementProgram: settlement };
}

/**
 * A passkey-signed order: `o` with the passkey's assertion over its intent for
 * `settlement` (the stored form: base64url r || s as `intentSignature`), and the assertion
 * to store in `webauthn_assertions`.
 */
export function passkeySignedOrder<T extends UnsignedOrder>(
  o: T,
  settlement: string,
  key: TestPasskey,
): { order: T & { signatureScheme: "webauthn"; signerPublicKey: Uint8Array; intentSignature: string; settlementProgram: string }; assertion: WebAuthnAssertion } {
  const assertion = key.assert(webauthnIntentChallenge(intentOf(o, settlement)));
  return {
    order: { ...o, signatureScheme: "webauthn", signerPublicKey: key.publicKey, intentSignature: toBase64url(assertion.signature), settlementProgram: settlement },
    assertion,
  };
}
