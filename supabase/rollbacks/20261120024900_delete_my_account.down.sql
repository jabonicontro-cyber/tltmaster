-- Rollback of 20261120024900_delete_my_account (APP1 "Delete my account"). Run with psql -v ON_ERROR_STOP=1 -1 -f.
--   * The functions go (owner decisions 15 and 16, the demo-only deletion and the loads in the owners' notice, live in
--     their bodies and go with them); the app then answers "Delete my account is not available yet" and deletes nothing.
--   * The guards against giving a deleted account access again go, and the profile audit trigger and
--     account_unblock_allowed are restored exactly as before.
--   * private.prevent_modification is restored exactly as 20261120013000 left it (history fully append-only again).
--   * private.account_deletions is KEPT with its rows on purpose: accounts already deleted stay deleted (their Auth
--     ban, placeholder email and erased details are not undone; history values already "erased" stay erased; driver
--     records marked inactive stay inactive, an owner can turn them back on in Fleet), and the list of them must not
--     be lost. Re-applying the migration picks the table up again (create table if not exists).
begin;

create or replace function private.prevent_modification()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE'
     and current_setting('tlt.sample_purge', true) = 'on'
     and tg_table_name in ('quote_status_events', 'email_deliveries', 'documents', 'order_status_events',
                           'delivery_ticket_events', 'billing_reviews', 'portal_messages') then
    return old;
  end if;
  -- Demo timings: a history entry's time alone may move, in a demo, inside public.demo_speed_history() or
  -- public.demo_sample_timeline().
  if tg_op = 'UPDATE' and tg_table_name in ('delivery_ticket_events', 'order_status_events', 'quote_status_events')
     and private.demo_timing_allowed((to_jsonb(old) ->> 'company_id')::uuid)
     and (to_jsonb(new) - 'occurred_at') = (to_jsonb(old) - 'occurred_at') then
    return new;
  end if;
  if tg_op = 'UPDATE' and tg_table_name = 'email_deliveries'
     and private.demo_timing_allowed((to_jsonb(old) ->> 'company_id')::uuid)
     and (to_jsonb(new) - 'created_at') = (to_jsonb(old) - 'created_at') then
    return new;
  end if;
  raise exception '% rows are append-only and cannot be changed or deleted.', tg_table_name
    using errcode = '42501';
end;
$$;

drop trigger if exists z_no_deleted_account on public.company_memberships;
drop trigger if exists z_no_deleted_account on public.portal_accounts;
drop trigger if exists z_no_deleted_account on public.membership_invitations;

drop trigger if exists profiles_audit on public.profiles;
create trigger profiles_audit after update on public.profiles
  for each row execute function private.audit_row_change('user');

CREATE OR REPLACE FUNCTION public.account_unblock_allowed(p_user uuid, p_kind text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_company uuid := private.provision_staff(p_kind);
begin
  return coalesce((
    select e.action = 'account.sessions_blocked'
    from public.audit_events e
    where e.company_id = v_company and e.entity_type = 'account' and e.entity_id = p_user
      and e.action in ('account.sessions_blocked', 'account.sessions_unblocked')
    order by e.occurred_at desc, (e.action = 'account.sessions_unblocked') desc -- a tie counts as unblocked (the safe side)
    limit 1), false);
end;
$function$;

drop function if exists private.forbid_deleted_account_access();
drop function if exists public.my_account_deletion_finish();
drop function if exists public.delete_my_account(text);
drop function if exists public.my_account_deletion();
drop function if exists private.account_deletion_refusal(uuid);
drop function if exists private.account_session_fresh(uuid);
drop function if exists private.account_only_owner_of(uuid);
drop function if exists private.deleted_account_email(uuid);
drop function if exists private.account_history_erasure_ok(jsonb, jsonb);
drop function if exists private.account_erase_contact(jsonb);

commit;
