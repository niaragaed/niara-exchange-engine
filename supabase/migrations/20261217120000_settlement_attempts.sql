-- E4a3e: what decides whether a settlement attempt is final, stored with its id BEFORE
-- the broadcast, so that a restarted service reads it from the row instead of falling
-- back to the wall clock. TESTNET ONLY: no real assets, no real money.
--
--   signed_tx                the exact signed transaction (Solana: the serialized
--                            VersionedTransaction; EVM: the signed envelope whose
--                            keccak256 is tx_hash). Rebroadcast as is: same bytes, same
--                            id, never a second transaction.
--   last_valid_block_height  Solana: the last block height at which the transaction's
--                            blockhash is valid (getLatestBlockhash). The attempt is
--                            final once the finalized block height has passed it with no
--                            signature status.
--   evm_nonce                EVM: the transaction's nonce. The attempt is final once the
--                            operator's mined nonce has passed it with no receipt.
--
-- The worker writes tx_hash, signed_tx and the chain's field in ONE statement before
-- the broadcast (src/db/settlements.ts, recordSignedAttempt); if that write fails,
-- nothing is broadcast.
--
-- All three are null on the rows written before this migration (legacy attempts:
-- docs/settlement-idempotency.md §4 gives the rules the engine applies to them). The
-- check and the trigger below bind them only when signed_tx is set, so every existing
-- row stays valid.
--
-- Which field a chain carries follows its kind in public.chains, never its id: no chain
-- id is written in this file, so a chain added later (a second Solana cluster, another
-- EVM testnet) needs no change here.
--
-- Internal to the service, never served: settlements has RLS on with no policy and no
-- grant to anon or authenticated, no view reads it, and the API names the columns it
-- selects (src/db/settlements.ts, src/db/history.ts).
-- test/db/settlement-attempts.test.ts checks each of these.

alter table public.settlements
  add column signed_tx bytea,
  add column last_valid_block_height bigint check (last_valid_block_height >= 0),
  add column evm_nonce bigint check (evm_nonce >= 0);

-- Shape only: no field without signed bytes; with signed bytes, the id and exactly one
-- of the two fields. Which one is the trigger's to say (it needs public.chains).
alter table public.settlements add constraint settlements_attempt_metadata_check check (
  case
    when signed_tx is null then last_valid_block_height is null and evm_nonce is null
    else tx_hash is not null and num_nonnulls(last_valid_block_height, evm_nonce) = 1
  end
);

-- Kind binding: with signed bytes, a Solana chain's attempt carries
-- last_valid_block_height and an EVM chain's carries evm_nonce, as public.chains.kind
-- says. A chain of no known kind is refused. Without signed bytes it has nothing to bind:
-- the check above keeps both fields null.
-- Security invoker: it runs as the writer (the service role, which reads public.chains),
-- with an empty search_path and qualified names.
create function public.settlements_attempt_kind() returns trigger
  language plpgsql
  security invoker
  set search_path = ''
as $$
declare
  k public.chain_kind;
begin
  if new.signed_tx is null then
    return new;
  end if;
  select c.kind into k from public.chains c where c.id = new.chain_id;
  case k
    when 'solana' then
      if new.last_valid_block_height is not null and new.evm_nonce is null then
        return new;
      end if;
    when 'evm' then
      if new.evm_nonce is not null and new.last_valid_block_height is null then
        return new;
      end if;
    else
      null;
  end case;
  raise exception 'settlements_attempt_kind: attempt on chain % (kind %): a solana chain stores last_valid_block_height, an evm chain evm_nonce, never the other',
    new.chain_id, coalesce(k::text, 'unknown')
    using errcode = 'check_violation', constraint = 'settlements_attempt_kind';
end;
$$;

create trigger settlements_attempt_kind
  before insert or update of chain_id, signed_tx, last_valid_block_height, evm_nonce on public.settlements
  for each row execute function public.settlements_attempt_kind();

-- A trigger function, never called by a client.
revoke execute on function public.settlements_attempt_kind() from public, anon, authenticated;

comment on column public.settlements.signed_tx is
  'Internal, never served: exact signed bytes of the attempt in tx_hash, rebroadcast as is (E4a3e).';
comment on column public.settlements.last_valid_block_height is
  'Internal, never served: Solana, last block height at which the attempt''s blockhash is valid (E4a3e).';
comment on column public.settlements.evm_nonce is
  'Internal, never served: EVM, nonce of the attempt in tx_hash (E4a3e).';

-- Re-asserted (20261116120000 already revoked everything): no client role reads
-- settlements, these columns included.
revoke all on public.settlements from anon, authenticated;
