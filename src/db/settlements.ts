import { scrubUrls } from "../net/url-secrets.ts";
import type { SentAttempt, SignedAttempt } from "../adapters/settlement-adapter.ts";
import type { ChainId } from "../chains.ts";
import type { Match, Side } from "../engine/types.ts";
import type { StoredIntent } from "../intents/reverify.ts";
import type { Queryable } from "./database.ts";
import { ORDER_COLUMNS, loadWebAuthnAssertions, toOrderRow, type RawOrder } from "./repository.ts";

/**
 * Settlement worker reads and writes (run as service_role by the caller). Settlement
 * rows: one per match (`settlements.match_id` unique), updated in place across
 * attempts.
 *
 *   pending    created, or waiting for a retry after a transient failure
 *   submitted  handed to the chain adapter for this attempt; with tx_hash once the
 *              transaction was signed (before its broadcast) and its outcome is not
 *              known yet (it may still land), with its signed bytes and its chain's
 *              field (signed_tx, last_valid_block_height / evm_nonce: migration
 *              20261217120000). Those three are internal: no function here that serves
 *              the API selects them.
 *   confirmed  settled on-chain (tx_hash set)
 *   failed     will not be settled (error set)
 */

export type MatchStatus = "pending" | "settling" | "settled" | "failed";

/** How an order of a match was signed, and by which passkey (webauthn orders only). */
export interface OrderSigner {
  scheme: "ed25519" | "eip712" | "webauthn";
  /** Compressed P-256 key of the signing passkey; null for other schemes. */
  publicKey: Uint8Array | null;
}

export interface MatchToSettle {
  match: Match;
  /** The buy and the sell order's signers (passkey re-checks before settlement, W6). */
  signers: { buyer: OrderSigner; seller: OrderSigner };
  /**
   * The settlement program/contract each order was admitted under
   * (`orders.settlement_program`, E4a3h): the worker settles only when both are the
   * chain's current one.
   */
  settlementPrograms: { buyer: string; seller: string };
  status: MatchStatus;
  attempts: number;
  /**
   * The last attempt handed to the chain whose outcome was not recorded (settlement
   * `submitted` with a tx hash, e.g. after a restart), with its stored metadata:
   * resolved on-chain before any new send.
   */
  lastAttempt: SentAttempt | null;
}

/**
 * The oldest (lowest seq) match still to settle on one of `chains`, with its parties;
 * matches whose id is in `skip` are passed over (a drain's deferred matches).
 */
export async function nextMatchToSettle(tx: Queryable, chains: readonly ChainId[], skip: readonly string[] = []): Promise<MatchToSettle | null> {
  if (chains.length === 0) return null;
  const r = await tx.query<{
    id: string;
    seq: string;
    chain_id: ChainId;
    asset: string;
    payment_asset: string;
    buy_order: string;
    sell_order: string;
    maker_order: string;
    buyer: string;
    seller: string;
    maker_side: Side;
    quantity: string;
    lot_size: string;
    price: string;
    payment_amount: string;
    expires_at: string;
    status: MatchStatus;
    attempts: number | null;
    settlement_status: string | null;
    tx_hash: string | null;
    signed_tx: string | null;
    last_valid_block_height: string | null;
    evm_nonce: string | null;
    buy_scheme: OrderSigner["scheme"];
    buy_signer: string | null;
    sell_scheme: OrderSigner["scheme"];
    sell_signer: string | null;
    buy_settlement: string;
    sell_settlement: string;
  }>(
    `select m.id::text, m.seq::text, m.chain_id, m.asset, b.payment_asset, m.buy_order::text, m.sell_order::text,
            m.maker_order::text, b.wallet as buyer, s.wallet as seller,
            (case when m.maker_order = m.buy_order then 'buy' else 'sell' end) as maker_side,
            m.quantity::text, m.lot_size::text, m.price::text, m.payment_amount::text,
            extract(epoch from m.expires_at)::bigint::text as expires_at, m.status::text, st.attempts,
            st.status::text as settlement_status, st.tx_hash,
            encode(st.signed_tx, 'hex') as signed_tx, st.last_valid_block_height::text, st.evm_nonce::text,
            b.signature_scheme::text as buy_scheme, encode(b.signer_public_key, 'hex') as buy_signer,
            s.signature_scheme::text as sell_scheme, encode(s.signer_public_key, 'hex') as sell_signer,
            b.settlement_program as buy_settlement, s.settlement_program as sell_settlement
       from public.matches m
       join public.orders b on b.id = m.buy_order
       join public.orders s on s.id = m.sell_order
       left join public.settlements st on st.match_id = m.id
      where m.status in ('pending', 'settling') and m.chain_id = any($1) and not (m.id::text = any($2::text[]))
      order by m.seq
      limit 1`,
    [chains, skip],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    status: row.status,
    attempts: row.attempts ?? 0,
    signers: {
      buyer: { scheme: row.buy_scheme, publicKey: row.buy_signer === null ? null : Uint8Array.from(Buffer.from(row.buy_signer, "hex")) },
      seller: { scheme: row.sell_scheme, publicKey: row.sell_signer === null ? null : Uint8Array.from(Buffer.from(row.sell_signer, "hex")) },
    },
    settlementPrograms: { buyer: row.buy_settlement, seller: row.sell_settlement },
    lastAttempt:
      row.settlement_status === "submitted" && row.tx_hash !== null
        ? {
            txHash: row.tx_hash,
            signedTx: row.signed_tx === null ? null : Uint8Array.from(Buffer.from(row.signed_tx, "hex")),
            lastValidBlockHeight: safeInt(row.last_valid_block_height, "last_valid_block_height"),
            evmNonce: safeInt(row.evm_nonce, "evm_nonce"),
          }
        : null,
    match: {
      id: row.id,
      sequence: Number(row.seq),
      chain: row.chain_id,
      asset: row.asset,
      paymentAsset: row.payment_asset,
      buyOrderId: row.buy_order,
      sellOrderId: row.sell_order,
      buyer: row.buyer,
      seller: row.seller,
      makerOrderId: row.maker_order,
      takerSide: row.maker_side === "buy" ? "sell" : "buy",
      quantity: BigInt(row.quantity),
      lotSize: BigInt(row.lot_size),
      price: BigInt(row.price),
      paymentAmount: BigInt(row.payment_amount),
      expiresAt: Number(row.expires_at),
    },
  };
}

/**
 * What `wallet`'s unsettled matches (`pending` or `settling`) on `chain` will still pull
 * from `mint`: its sell legs of that asset (quantity) and its buy legs paid in it
 * (payment amount: the whole of what `settle` takes from the buyer on both chains; the
 * protocol fee is carved out of it on the way to the seller, never added on top: see
 * docs/webauthn-intent-spec.md §7, "What settle pulls from the buyer"). Part of the aggregate checked at admission
 * (`aggregateShortfall`, src/solana/coverage.ts). `storedAsset`: the listing's stored
 * spelling of `mint` (`matches.asset` keeps it; EVM addresses may differ in case from the
 * engine's checksummed spelling); payment assets are stored in the engine's spelling.
 */
export async function unsettledPulls(tx: Queryable, chain: ChainId, wallet: string, mint: string, storedAsset: string = mint): Promise<bigint> {
  const r = await tx.query<{ total: string }>(
    `select (coalesce(sum(m.payment_amount) filter (where b.wallet = $2 and b.payment_asset = $3), 0)
           + coalesce(sum(m.quantity) filter (where s.wallet = $2 and m.asset = $4), 0))::text as total
       from public.matches m
       join public.orders b on b.id = m.buy_order
       join public.orders s on s.id = m.sell_order
      where m.chain_id = $1 and m.status in ('pending', 'settling') and (b.wallet = $2 or s.wallet = $2)`,
    [chain, wallet, mint, storedAsset],
  );
  return BigInt(r.rows[0]!.total);
}

export async function setMatchStatus(tx: Queryable, matchId: string, status: MatchStatus): Promise<void> {
  const r = await tx.query<{ id: string }>(
    `update public.matches set status = $2 where id = $1 and status is distinct from $2 returning id::text`,
    [matchId, status],
  );
  if (r.rows.length === 0) {
    const cur = await tx.query<{ status: string }>(`select status::text from public.matches where id = $1`, [matchId]);
    if (cur.rows[0]?.status !== status) throw new Error(`match ${matchId} not found`);
  }
}

export type SettlementStatus = "pending" | "submitted" | "confirmed" | "failed";

/** A stored block height or nonce (bigint column) as a number; refuses one beyond 2^53. */
function safeInt(text: string | null, column: string): number | null {
  if (text === null) return null;
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`settlements.${column} ${text} is not a safe integer`);
  return n;
}

/**
 * Writes the settlement's status. The attempt metadata (signed_tx,
 * last_valid_block_height, evm_nonce) belongs to its tx_hash: it is kept while the
 * tx_hash stays the same and cleared when it changes (a new attempt is recorded only by
 * `recordSignedAttempt`).
 */
export async function writeSettlement(
  tx: Queryable,
  s: { matchId: string; chain: ChainId; status: SettlementStatus; attempts: number; txHash: string | null; error: string | null },
): Promise<void> {
  await tx.query(
    `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, error)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (match_id) do update set
       status = excluded.status, attempts = excluded.attempts, tx_hash = excluded.tx_hash, error = excluded.error,
       signed_tx = case when excluded.tx_hash is not distinct from public.settlements.tx_hash then public.settlements.signed_tx end,
       last_valid_block_height = case when excluded.tx_hash is not distinct from public.settlements.tx_hash
                                      then public.settlements.last_valid_block_height end,
       evm_nonce = case when excluded.tx_hash is not distinct from public.settlements.tx_hash then public.settlements.evm_nonce end`,
    // Served by GET /v1/matches/:id: no URL (an RPC URL may carry its API key) is stored.
    [s.matchId, s.chain, s.status, s.attempts, s.txHash, s.error === null ? null : scrubUrls(s.error)],
  );
}

/**
 * Records a signed attempt BEFORE its broadcast (E4a3e), in ONE statement: `submitted`,
 * its id, its exact signed bytes and its chain's field (Solana last valid block height,
 * EVM nonce). The table's check refuses signed bytes without the chain's field. If this
 * throws, the caller must not broadcast.
 */
export async function recordSignedAttempt(
  tx: Queryable,
  s: { matchId: string; chain: ChainId; attempts: number; attempt: SignedAttempt },
): Promise<void> {
  const { txHash, signedTx, lastValidBlockHeight, evmNonce } = s.attempt;
  await tx.query(
    `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, error, signed_tx, last_valid_block_height, evm_nonce)
     values ($1, $2, 'submitted', $3, $4, null, decode($5, 'hex'), $6::bigint, $7::bigint)
     on conflict (match_id) do update set
       status = 'submitted', attempts = excluded.attempts, tx_hash = excluded.tx_hash, error = null,
       signed_tx = excluded.signed_tx, last_valid_block_height = excluded.last_valid_block_height, evm_nonce = excluded.evm_nonce`,
    [
      s.matchId,
      s.chain,
      s.attempts,
      txHash,
      Buffer.from(signedTx).toString("hex"),
      lastValidBlockHeight === null ? null : String(lastValidBlockHeight),
      evmNonce === null ? null : String(evmNonce),
    ],
  );
}

export interface SettlementRow {
  matchId: string;
  matchStatus: MatchStatus;
  status: SettlementStatus | null;
  attempts: number;
  txHash: string | null;
  error: string | null;
}

/** A match's settlement state (public fields only: no wallets, no attempt metadata). */
export async function loadSettlement(tx: Queryable, matchId: string): Promise<SettlementRow | null> {
  const r = await tx.query<{
    id: string;
    match_status: MatchStatus;
    status: SettlementStatus | null;
    attempts: number | null;
    tx_hash: string | null;
    error: string | null;
  }>(
    `select m.id::text, m.status::text as match_status, st.status::text, st.attempts, st.tx_hash, st.error
       from public.matches m left join public.settlements st on st.match_id = m.id
      where m.id = $1`,
    [matchId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    matchId: row.id,
    matchStatus: row.match_status,
    status: row.status,
    attempts: row.attempts ?? 0,
    txHash: row.tx_hash,
    error: row.error,
  };
}

/**
 * The signed fields of `orderIds` as stored, with a passkey order's intent assertion: what
 * the worker verifies again against the chain's current settlement program before a send
 * (E4a3h, `signedFor`). Internal: never served.
 */
export async function loadStoredIntents(tx: Queryable, orderIds: readonly string[]): Promise<Map<string, StoredIntent>> {
  const r = await tx.query<RawOrder>(`select ${ORDER_COLUMNS} from public.orders where id::text = any($1::text[])`, [orderIds]);
  const out = new Map<string, StoredIntent>();
  for (const raw of r.rows) {
    const o = toOrderRow(raw);
    const scheme = o.signatureScheme ?? "ed25519";
    out.set(o.id, {
      orderId: o.id,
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
      scheme,
      signature: o.intentSignature,
      assertion: scheme === "webauthn" ? ((await loadWebAuthnAssertions(tx, o.id)).intent ?? null) : null,
    });
  }
  return out;
}
