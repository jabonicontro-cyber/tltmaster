-- Rollback of 20261120024900_delete_my_account (APP1 "Delete my account"). Run with psql -v ON_ERROR_STOP=1 -1 -f.
--   * The functions go; the app then answers "Delete my account is not available yet" and deletes nothing.
--   * The guards against giving a deleted account access again go, and the profile audit trigger and
--     account_unblock_allowed are restored exactly as before.
--   * private.account_deletions is KEPT with its rows on purpose: accounts already deleted stay deleted (their Auth
--     ban, placeholder email and erased details are not undone), and the list of them must not be lost. Re-applying
--     the migration picks the table up again (create table if not exists).
begin;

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
drop function if exists private.account_only_owner_of(uuid);
drop function if exists private.deleted_account_email(uuid);

commit;
