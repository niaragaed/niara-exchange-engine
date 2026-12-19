-- E4a3h: every order records the settlement program (Solana) or NiaraSettlement contract
-- (EVM) it was admitted under, and the settlement_changed cancel reason. TESTNET ONLY: no
-- real assets, no real money. Written in niara-exchange-engine, applied by the founder
-- (never from the repo).
--
--   orders.settlement_program  public.chains.settlement_program in force when the order
--                              was admitted: the address its intent is signed for (EIP-712
--                              domain verifyingContract; the "Program:" line of the Solana
--                              text and of a passkey's challenge). Immutable.
--
-- Why: after public.chains.settlement_program changes (a contract redeploy), an order
-- admitted under the old contract could otherwise match and settle through the new one
-- once its wallet approved the new address. The service now pairs only orders stamped with
-- the chain's current address, its worker refuses a match whose orders carry another
-- (final, `settlement_changed`), and it cancels the live and stale orders of an old stamp
-- when the row names a new address (cancel reason `settlement_changed`).
--
-- New cancel reason:
--   settlement_changed  the chain's settlement program/contract changed after the order
--                       was admitted: it can never settle where it was signed to. No
--                       wallet signature (cancel_signature null).
--
-- Backfill: rows written before this migration get their chain's current
-- settlement_program. Nothing records which address a live order was admitted under, so
-- the migration first REFUSES (and changes nothing) if any order is open, partially filled
-- or stale, or if an order's chain has no settlement_program. Every other order is filled,
-- cancelled or expired. A filled order whose match is still pending or settling gets the
-- row too: that is the address its match settles through today (the worker binds the row),
-- and the address it would trade under again if the match failed and released it, exactly
-- as before this migration. That stamp would be wrong only if the row had changed while the
-- match was in flight; no row has changed yet (the first change is the E4d window,
-- docs/deploy-railway.md §8, which drains the chain's matches before it).
--
-- Backward compatible: an insert that omits settlement_program (the service built before
-- this migration) gets its chain's current settlement_program (trigger
-- orders_settlement_program), which is what that build's admission checked the intent
-- against; with no row value it is refused (not null). The service built after it always
-- writes the stamp itself and refuses to start until this migration is applied
-- (REQUIRED_MIGRATIONS).
--
-- Matches: both orders of a match must carry the same stamp (matches_check_orders).
--
-- Safe in one transaction: the new enum value 'settlement_changed' is only compared as
-- text below (Postgres refuses to use a value added in the same transaction as a constant).
--
-- Exposure: not granted to anon or authenticated (the public grant on orders lists its
-- columns: this one is not among them), and no API route serves it. The address itself is
-- public (GET /v1/markets, public.chains), but which address an order was admitted under
-- is not needed by anyone outside the service.

alter type public.cancel_reason add value if not exists 'settlement_changed';

do $$
declare
  live bigint;
  unstamped bigint;
begin
  select count(*) into live from public.orders where status in ('open', 'partially_filled', 'stale');
  select count(*) into unstamped
    from public.orders o join public.chains c on c.id = o.chain_id
   where c.settlement_program is null;
  if live > 0 then
    raise exception 'order_settlement_program: % live order(s) (open, partially_filled, stale) exist; the settlement program they were admitted under cannot be inferred from public.chains. Let them fill, be cancelled or expire first',
      live;
  end if;
  if unstamped > 0 then
    raise exception 'order_settlement_program: % order(s) are on a chain whose public.chains.settlement_program is null: nothing to backfill them with', unstamped;
  end if;
end;
$$;

alter table public.orders add column settlement_program text;

update public.orders o
   set settlement_program = c.settlement_program
  from public.chains c
 where c.id = o.chain_id;

alter table public.orders
  alter column settlement_program set not null,
  -- An EVM address (0x + 40 hex) or a base58 Solana public key (32 to 44 characters).
  add constraint orders_settlement_program_check check (
    settlement_program ~ '^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$'
  );

comment on column public.orders.settlement_program is
  'Internal, never served: the chains.settlement_program the order was admitted under (the program/contract its intent is signed for). Immutable. Orders of another stamp than the chain''s current one never match, never settle, and are cancelled (settlement_changed) (E4a3h).';

-- An insert without a stamp (a service built before this migration) gets its chain's
-- current settlement_program; with none, the not-null constraint refuses it.
create function public.orders_settlement_program() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if new.settlement_program is null then
    select c.settlement_program into new.settlement_program from public.chains c where c.id = new.chain_id;
  end if;
  return new;
end;
$$;

create trigger orders_settlement_program before insert on public.orders
  for each row execute function public.orders_settlement_program();

-- settlement_changed is one of the reasons of a cancelled order (20261206120000's check, plus it).
alter table public.orders drop constraint orders_cancel_reason_check;
alter table public.orders
  add constraint orders_cancel_reason_check check (
    case status
      when 'cancelled' then cancel_reason is not null
                        and cancel_reason::text in ('by_wallet', 'self_trade_prevention', 'below_min_notional',
                                                    'ioc_unfilled', 'passkey_removed', 'settlement_changed')
      when 'expired' then cancel_reason is not null and cancel_reason::text = 'expired'
      when 'stale' then cancel_reason is not null and cancel_reason::text = 'stale'
      else cancel_reason is null
    end
  );

-- The guard of 20261206120000, with settlement_program among the immutable fields.
create or replace function public.orders_guard_update() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if (new.id, new.seq, new.chain_id, new.asset, new.side, new.quantity, new.lot_size,
      new.limit_price, new.payment_asset, new.wallet, new.nonce, new.expires_at,
      new.intent_version, new.intent_signature, new.time_in_force, new.display_quantity,
      new.signature_scheme, new.signer_public_key, new.settlement_program, new.created_at)
     is distinct from
     (old.id, old.seq, old.chain_id, old.asset, old.side, old.quantity, old.lot_size,
      old.limit_price, old.payment_asset, old.wallet, old.nonce, old.expires_at,
      old.intent_version, old.intent_signature, old.time_in_force, old.display_quantity,
      old.signature_scheme, old.signer_public_key, old.settlement_program, old.created_at) then
    raise exception 'orders: signed intent fields are immutable' using errcode = 'check_violation';
  end if;
  if old.priority_seq is not null
     and (new.priority_seq is null or new.priority_seq < old.priority_seq) then
    raise exception 'orders: priority_seq only moves later' using errcode = 'check_violation';
  end if;
  if new.filled_quantity < old.filled_quantity then
    raise exception 'orders: filled_quantity cannot decrease' using errcode = 'check_violation';
  end if;
  if new.settled_quantity < old.settled_quantity
     or new.released_quantity < old.released_quantity
     or new.voided_quantity < old.voided_quantity then
    raise exception 'orders: settled, released and voided quantities cannot decrease' using errcode = 'check_violation';
  end if;
  if old.status in ('cancelled', 'expired') and new.status is distinct from old.status then
    raise exception 'orders: status % is terminal', old.status using errcode = 'check_violation';
  end if;
  if old.status = 'filled' and new.status is distinct from old.status
     and new.released_quantity = old.released_quantity and new.voided_quantity = old.voided_quantity then
    raise exception 'orders: a filled order changes status only with a release or a void'
      using errcode = 'check_violation';
  end if;
  if old.cancel_signature is not null and new.cancel_signature is distinct from old.cancel_signature then
    raise exception 'orders: cancel_signature is immutable' using errcode = 'check_violation';
  end if;
  if old.cancel_reason is not null and old.cancel_reason <> 'stale'
     and new.cancel_reason is distinct from old.cancel_reason then
    raise exception 'orders: cancel_reason % is final', old.cancel_reason using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

-- The checks of 20261116120000, plus: both orders were admitted under the same settlement
-- program/contract.
create or replace function public.matches_check_orders() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  b public.orders;
  s public.orders;
begin
  select * into b from public.orders where id = new.buy_order;
  select * into s from public.orders where id = new.sell_order;
  if b.side <> 'buy' or s.side <> 'sell' then
    raise exception 'matches: buy_order must be a buy and sell_order a sell' using errcode = 'check_violation';
  end if;
  if (b.chain_id, b.asset, b.lot_size) is distinct from (new.chain_id, new.asset, new.lot_size)
     or (s.chain_id, s.asset, s.lot_size) is distinct from (new.chain_id, new.asset, new.lot_size) then
    raise exception 'matches: orders are not in this market' using errcode = 'check_violation';
  end if;
  -- An EVM address in any letter case (a row may be stored unchecksummed, the service
  -- writes it checksummed); a base58 key exactly.
  if (case when b.settlement_program like '0x%' then lower(b.settlement_program) else b.settlement_program end)
     is distinct from
     (case when s.settlement_program like '0x%' then lower(s.settlement_program) else s.settlement_program end) then
    raise exception 'matches: the orders were admitted under different settlement programs (% and %)',
      b.settlement_program, s.settlement_program using errcode = 'check_violation';
  end if;
  if b.wallet = s.wallet then
    raise exception 'matches: self-trade (wallet %)', b.wallet using errcode = 'check_violation';
  end if;
  if new.price > b.limit_price or new.price < s.limit_price then
    raise exception 'matches: price outside the limit prices' using errcode = 'check_violation';
  end if;
  if new.expires_at <> least(b.expires_at, s.expires_at) then
    raise exception 'matches: expires_at must be the earlier order expiry' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function public.orders_settlement_program(), public.orders_guard_update(), public.matches_check_orders()
  from public, anon, authenticated;
