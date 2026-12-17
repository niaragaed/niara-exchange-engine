import { scrubUrls } from "../net/url-secrets.ts";
import type { ChainId } from "../chains.ts";
import type { Match, Side } from "../engine/types.ts";
import type { Queryable } from "./database.ts";

/**
 * Settlement worker reads and writes (run as service_role by the caller). Settlement
 * rows: one per match (`settlements.match_id` unique), updated in place across
 * attempts.
 *
 *   pending    created, or waiting for a retry after a transient failure
 *   submitted  handed to the chain adapter for this attempt; with tx_hash once the
 *              transaction was sent and its outcome is not known yet (it may still land)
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
  status: MatchStatus;
  attempts: number;
  /**
   * The last attempt handed to the chain whose outcome was not recorded (settlement
   * `submitted` with a tx hash, e.g. after a restart): resolved on-chain before any new send.
   */
  lastAttempt: { txHash: string; sentAt: number } | null;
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
    sent_at: string | null;
    buy_scheme: OrderSigner["scheme"];
    buy_signer: string | null;
    sell_scheme: OrderSigner["scheme"];
    sell_signer: string | null;
  }>(
    `select m.id::text, m.seq::text, m.chain_id, m.asset, b.payment_asset, m.buy_order::text, m.sell_order::text,
            m.maker_order::text, b.wallet as buyer, s.wallet as seller,
            (case when m.maker_order = m.buy_order then 'buy' else 'sell' end) as maker_side,
            m.quantity::text, m.lot_size::text, m.price::text, m.payment_amount::text,
            extract(epoch from m.expires_at)::bigint::text as expires_at, m.status::text, st.attempts,
            st.status::text as settlement_status, st.tx_hash, extract(epoch from st.updated_at)::bigint::text as sent_at,
            b.signature_scheme::text as buy_scheme, encode(b.signer_public_key, 'hex') as buy_signer,
            s.signature_scheme::text as sell_scheme, encode(s.signer_public_key, 'hex') as sell_signer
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
    lastAttempt:
      row.settlement_status === "submitted" && row.tx_hash !== null && row.sent_at !== null
        ? { txHash: row.tx_hash, sentAt: Number(row.sent_at) }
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

export async function writeSettlement(
  tx: Queryable,
  s: { matchId: string; chain: ChainId; status: SettlementStatus; attempts: number; txHash: string | null; error: string | null },
): Promise<void> {
  await tx.query(
    `insert into public.settlements (match_id, chain_id, status, attempts, tx_hash, error)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (match_id) do update set
       status = excluded.status, attempts = excluded.attempts, tx_hash = excluded.tx_hash, error = excluded.error`,
    // Served by GET /v1/matches/:id: no URL (an RPC URL may carry its API key) is stored.
    [s.matchId, s.chain, s.status, s.attempts, s.txHash, s.error === null ? null : scrubUrls(s.error)],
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

/** A match's settlement state (public fields only: no wallets). */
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
