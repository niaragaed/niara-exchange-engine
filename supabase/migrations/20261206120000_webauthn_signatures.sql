-- Niara Exchange: passkey-signed (WebAuthn) orders and cancellations, and the
-- passkey_removed cancel reason. TESTNET ONLY: no real assets, no real money.
-- Written in niara-exchange-engine, applied by the founder (never from the repo).
--
-- A Niara Wallet user signs order intents and cancellations with a passkey
-- (docs/webauthn-intent-spec.md; decisions W1-W9 of 2026-12-06). The engine keeps
-- everything needed to verify each signature again later, without trusting the engine:
--
--   orders.signature_scheme   ed25519   Solana wallet, signMessage (base58 in intent_signature)
--                             eip712    EVM wallet, EIP-712 (0x hex in intent_signature)
--                             webauthn  Niara Wallet passkey (base64url r || s in intent_signature)
--   orders.signer_public_key  webauthn only: the passkey's compressed P-256 key (33 bytes),
--                             one of the wallet's devices when the order was admitted
--   webauthn_assertions       one row per passkey signature: the order's intent
--                             ('intent') and, when the wallet cancelled it, its
--                             cancellation ('cancel'): public key, authenticatorData,
--                             clientDataJSON and signature, exactly as received.
--                             Append-only.
--
-- With the order's signed fields and the chain's program, a row re-verifies by the rules
-- of the spec: challenge = SHA-256(domain || u32_le(len(text)) || text), signature over
-- authenticatorData || SHA-256(clientDataJSON).
--
-- New cancel reason (decision W6):
--   passkey_removed  the passkey that signed the order is no longer one of its wallet's
--                    devices (checked on-chain before each settlement): the engine
--                    cancelled the order. No wallet signature (cancel_signature null).
--
-- Backward compatible: existing rows are ed25519 (Solana chains) or eip712 (EVM
-- chains), and an insert that omits signature_scheme gets the scheme of its chain's
-- kind, so the service built before this migration keeps working once it is applied.
-- The service built after it refuses to start until it is applied (REQUIRED_MIGRATIONS).
--
-- Safe in one transaction: the new enum value 'passkey_removed' is only compared as text
-- below (Postgres refuses to use a value added in the same transaction as a constant).
--
-- Not granted to anon/authenticated: signatures and keys stay server-side.

alter type public.cancel_reason add value if not exists 'passkey_removed';

create type public.signature_scheme as enum ('ed25519', 'eip712', 'webauthn');

alter table public.orders
  add column signature_scheme public.signature_scheme,
  add column signer_public_key bytea;

update public.orders o
   set signature_scheme = case c.kind when 'solana' then 'ed25519' else 'eip712' end::public.signature_scheme
  from public.chains c
 where c.id = o.chain_id;

alter table public.orders alter column signature_scheme set not null;

comment on column public.orders.signature_scheme is
  'How the intent was signed: ed25519 (Solana signMessage), eip712 (EVM), webauthn (Niara Wallet passkey; assertion in webauthn_assertions).';
comment on column public.orders.signer_public_key is
  'webauthn only: the signing passkey, compressed SEC1 P-256 (33 bytes). Its removal from the wallet cancels the order (passkey_removed).';

alter table public.orders
  -- The passkey key exists exactly for passkey-signed orders, compressed P-256.
  add constraint orders_signer_public_key_check check (
    (signature_scheme = 'webauthn') = (signer_public_key is not null)
    and (signer_public_key is null
         or (octet_length(signer_public_key) = 33 and get_byte(signer_public_key, 0) in (2, 3)))
  ),
  -- base64url of the 64-byte r || s.
  add constraint orders_webauthn_signature_check check (
    signature_scheme <> 'webauthn' or intent_signature ~ '^[A-Za-z0-9_-]{86}$'
  );

-- The scheme follows the chain: ed25519 and webauthn on Solana, eip712 on EVM. An insert
-- that omits it (a service built before this migration) gets its chain's wallet scheme.
create function public.orders_signature_scheme() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  k public.chain_kind;
begin
  select kind into k from public.chains where id = new.chain_id;
  if new.signature_scheme is null then
    new.signature_scheme := (case k when 'solana' then 'ed25519' else 'eip712' end)::public.signature_scheme;
  end if;
  if (k = 'solana' and new.signature_scheme not in ('ed25519', 'webauthn'))
     or (k = 'evm' and new.signature_scheme <> 'eip712') then
    raise exception 'orders: signature scheme % is not one of chain %''s', new.signature_scheme, new.chain_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger orders_signature_scheme before insert on public.orders
  for each row execute function public.orders_signature_scheme();

-- passkey_removed is one of the reasons of a cancelled order (20261124120000's check, plus it).
alter table public.orders drop constraint orders_cancel_reason_check;
alter table public.orders
  add constraint orders_cancel_reason_check check (
    case status
      when 'cancelled' then cancel_reason is not null
                        and cancel_reason::text in ('by_wallet', 'self_trade_prevention', 'below_min_notional',
                                                    'ioc_unfilled', 'passkey_removed')
      when 'expired' then cancel_reason is not null and cancel_reason::text = 'expired'
      when 'stale' then cancel_reason is not null and cancel_reason::text = 'stale'
      else cancel_reason is null
    end
  ),
  -- Only a passkey-signed order loses its passkey.
  add constraint orders_passkey_removed_check check (
    cancel_reason is null or cancel_reason::text <> 'passkey_removed' or signature_scheme = 'webauthn'
  ),
  -- A passkey's cancellation is base64url r || s, like its intent signature.
  add constraint orders_webauthn_cancel_signature_check check (
    signature_scheme <> 'webauthn' or cancel_signature is null or cancel_signature ~ '^[A-Za-z0-9_-]{86}$'
  );

-- The live orders a passkey signed, found when it is removed from its wallet (W6).
create index orders_signer_idx on public.orders (chain_id, wallet, signer_public_key)
  where signer_public_key is not null and status in ('open', 'partially_filled', 'stale');

-- ---------------------------------------------------------------------------
-- webauthn_assertions
-- ---------------------------------------------------------------------------

create table public.webauthn_assertions (
  order_id uuid not null references public.orders (id),
  -- 'intent': the order intent's assertion; 'cancel': the wallet's cancellation.
  purpose text not null check (purpose in ('intent', 'cancel')),
  public_key bytea not null
    check (octet_length(public_key) = 33 and get_byte(public_key, 0) in (2, 3)),
  authenticator_data bytea not null check (octet_length(authenticator_data) between 37 and 1024),
  client_data_json bytea not null check (octet_length(client_data_json) between 1 and 2048),
  signature bytea not null check (octet_length(signature) = 64),
  created_at timestamptz not null default now(),
  primary key (order_id, purpose)
);

comment on table public.webauthn_assertions is
  'Passkey assertions of orders (intent) and of their cancellations (cancel), exactly as received: enough to verify each signature again (docs/webauthn-intent-spec.md). Append-only.';

-- At commit: a passkey-signed order has its intent assertion, by its signer, whose
-- signature is the stored one; a wallet cancellation of such an order has its
-- assertion too, whose signature is the stored cancel_signature; other orders have none.
-- base64url without padding of a signature, as the service stores it (Postgres 17 has no
-- base64url encoding, and wraps base64 at 76 characters).
create function public.base64url(b bytea) returns text
  language sql
  immutable
  set search_path = ''
as $$
  select translate(replace(encode(b, 'base64'), E'\n', ''), '+/=', '-_')
$$;

create function public.check_order_assertions(p_order uuid) returns void
  language plpgsql
  set search_path = ''
as $$
declare
  o record;
  a_intent record;
  a_cancel record;
begin
  select signature_scheme, signer_public_key, intent_signature, cancel_signature, cancel_reason
    into o from public.orders where id = p_order;
  if not found then
    return;
  end if;
  select public_key, signature into a_intent
    from public.webauthn_assertions where order_id = p_order and purpose = 'intent';
  select public_key, signature into a_cancel
    from public.webauthn_assertions where order_id = p_order and purpose = 'cancel';
  if o.signature_scheme = 'webauthn' then
    if a_intent is null or a_intent.public_key <> o.signer_public_key
       or public.base64url(a_intent.signature) <> o.intent_signature then
      raise exception 'order %: a passkey-signed order needs its intent assertion, by its signer', p_order
        using errcode = 'check_violation';
    end if;
    if (o.cancel_signature is not null) <> (a_cancel is not null)
       or (a_cancel is not null
           and public.base64url(a_cancel.signature) <> o.cancel_signature) then
      raise exception 'order %: a passkey cancellation needs its assertion, and only it', p_order
        using errcode = 'check_violation';
    end if;
  elsif a_intent is not null or a_cancel is not null then
    raise exception 'order %: only passkey-signed orders have assertions', p_order
      using errcode = 'check_violation';
  end if;
end;
$$;

create function public.orders_check_assertions() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  perform public.check_order_assertions(new.id);
  return null;
end;
$$;

create constraint trigger orders_check_assertions
  after insert or update of cancel_signature on public.orders
  deferrable initially deferred
  for each row execute function public.orders_check_assertions();

create function public.webauthn_assertions_check() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  perform public.check_order_assertions(new.order_id);
  return null;
end;
$$;

create constraint trigger webauthn_assertions_check
  after insert on public.webauthn_assertions
  deferrable initially deferred
  for each row execute function public.webauthn_assertions_check();

-- ---------------------------------------------------------------------------
-- Signed fields stay immutable: the guard of 20261127120000, with signature_scheme and
-- signer_public_key among them.
-- ---------------------------------------------------------------------------

create or replace function public.orders_guard_update() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if (new.id, new.seq, new.chain_id, new.asset, new.side, new.quantity, new.lot_size,
      new.limit_price, new.payment_asset, new.wallet, new.nonce, new.expires_at,
      new.intent_version, new.intent_signature, new.time_in_force, new.display_quantity,
      new.signature_scheme, new.signer_public_key, new.created_at)
     is distinct from
     (old.id, old.seq, old.chain_id, old.asset, old.side, old.quantity, old.lot_size,
      old.limit_price, old.payment_asset, old.wallet, old.nonce, old.expires_at,
      old.intent_version, old.intent_signature, old.time_in_force, old.display_quantity,
      old.signature_scheme, old.signer_public_key, old.created_at) then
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

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

alter table public.webauthn_assertions enable row level security;
revoke all on public.webauthn_assertions from anon, authenticated, service_role;
-- The audit trail is append-only, for the service too.
grant select, insert on public.webauthn_assertions to service_role;

revoke execute on function public.orders_signature_scheme(), public.base64url(bytea), public.check_order_assertions(uuid),
  public.orders_check_assertions(), public.webauthn_assertions_check(), public.orders_guard_update()
  from public, anon, authenticated;
-- Called from the trigger functions, which run as the writing role.
grant execute on function public.check_order_assertions(uuid), public.base64url(bytea) to service_role;
