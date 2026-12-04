import { CANCEL_VERSION, validateCancelIntent, type CancelIntent } from "../intents/cancel.ts";
import { isUuidV4 } from "../engine/ids.ts";

/**
 * A signed cancellation of one resting order on Solana DEVNET by the order's own wallet
 * (scripts/cancel-order.ts). Pure: which order, the checks before signing, and the
 * cancellation; the script reads the order from the service, signs and submits.
 * TESTNET ONLY.
 */

export class CancelOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CancelOrderError";
  }
}

/** The order as `GET /v1/orders/:id` returns it (the fields the cancel needs). */
export interface OrderToCancel {
  id: string;
  chain: string;
  wallet: string;
  nonce: string;
  status: string;
}

/** The statuses an order can be cancelled in (it may still rest in the book). */
export const CANCELLABLE = new Set(["open", "partially_filled", "stale"]);

/** `--order-id`: a match or order UUID as the service prints it. */
export function parseOrderId(raw: string | undefined): string {
  if (!raw) throw new CancelOrderError("--order-id is required (the order's id, as GET /v1/orders/:id or counter-order prints it)");
  const id = raw.trim().toLowerCase();
  if (!isUuidV4(id)) throw new CancelOrderError(`--order-id is not an order id (UUID v4): ${raw}`);
  return id;
}

/**
 * The cancellation the owner signs (by nonce, spec: CANCEL_VERSION). Refuses an order of
 * another chain or another wallet (the service would refuse it too, after a signature
 * the wallet should not have given), and an order that is no longer live.
 */
export function cancelFor(order: OrderToCancel, a: { signer: string; program: string }): CancelIntent {
  if (order.chain !== "solana-devnet") throw new CancelOrderError(`order ${order.id} is on ${order.chain}, not solana-devnet`);
  if (order.wallet !== a.signer) {
    throw new CancelOrderError(`order ${order.id} belongs to ${order.wallet}, not to the signing wallet ${a.signer}: only its owner can cancel it`);
  }
  if (!CANCELLABLE.has(order.status)) throw new CancelOrderError(`order ${order.id} is ${order.status}: nothing to cancel`);
  return validateCancelIntent({ version: CANCEL_VERSION, chain: "solana-devnet", settlement: a.program, wallet: order.wallet, nonce: order.nonce });
}
