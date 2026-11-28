-- Rollback of 20261120025900_two_step_reset.sql (not a migration; run by hand after a backup). Removes the two-step
-- reset functions and their two private tables (the reset history and open moves), and restores
-- public.mfa_record_event as defined in 20261120000900. The app then says "not available yet" for Move to a new phone
-- and the resets; nothing else changes. Security events and company history entries already written are kept.
begin;
drop function if exists public.mfa_reset_member_check(uuid);
drop function if exists public.mfa_reset_member_begin(uuid);
drop function if exists public.platform_mfa_reset_targets(uuid);
drop function if exists public.platform_mfa_reset_begin(uuid, uuid, text);
drop function if exists public.mfa_reset_finish(uuid, boolean, integer, text, text);
drop function if exists public.mfa_move_begin(uuid);
drop function if exists public.mfa_move_finish(uuid);
drop function if exists public.mfa_move_complete(uuid);
drop function if exists private.mfa_reset_refusal(uuid, uuid, boolean);
-- The guard on auth.mfa_factors (installed only where the database allowed it) and the outside-change report.
do $$ begin
  drop trigger if exists taviron_mfa_factor_guard on auth.mfa_factors;
exception when insufficient_privilege then null;
end $$;
drop function if exists private.mfa_factor_delete_guard();
drop function if exists public.mfa_remove_permit();
drop function if exists public.mfa_service_permit(uuid);
drop function if exists public.mfa_service_sync(uuid);
drop function if exists public.mfa_factor_change_ack();
-- public.mfa_policy back to its 20261120018000 definition (below) before its helpers go.

create or replace function public.mfa_record_event(p_event text)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $$
begin
  if auth.uid() is null or p_event not in ('mfa.enrolled', 'mfa.verified', 'mfa.removed', 'mfa.challenge_failed') then
    raise exception 'Not available.' using errcode = '42501';
  end if;
  if p_event = 'mfa.challenge_failed' then
    insert into private.mfa_attempts (user_id, ok) values (auth.uid(), false);
  end if;
  perform private.security_log(p_event, jsonb_build_object('aal', coalesce(auth.jwt() ->> 'aal', 'aal1')));
end;
$$;
revoke all on function public.mfa_record_event(text) from public, anon;
grant execute on function public.mfa_record_event(text) to authenticated;
-- Latest definition: 20261120008900. Adds 'money', the reason shown to the person (most specific first) and
-- 'recovery_ready'.
create or replace function public.mfa_policy()
returns jsonb language sql stable security definer set search_path = '' as $$
  with p as (
    select private.is_platform_staff() and private.platform_mfa_enforced() as platform,
           private.money_mfa_required() as money,
           coalesce((select s.require_mfa from public.company_settings s where s.company_id = private.current_company_id_any()), false) as current_company
  )
  select jsonb_build_object(
    'platform', p.platform,
    'money', p.money,
    'companies', coalesce((select jsonb_agg(c.name order by c.name)
                           from public.company_memberships m
                           join public.companies c on c.id = m.company_id and c.active
                           join public.company_settings s on s.company_id = c.id
                           where m.user_id = auth.uid() and m.active and s.require_mfa), '[]'::jsonb),
    'current_company', p.current_company,
    'reason', case
      when p.platform then 'Platform administrators must use two-step verification.'
      when p.money then 'Your access to invoices, payments or pay requires two-step verification.'
      when p.current_company then 'Your company requires two-step verification.'
    end,
    'enrolled', private.mfa_enrolled(),
    'recovery_codes', (select count(*) from private.mfa_recovery_codes r where r.user_id = auth.uid() and r.used_at is null),
    'recovery_ready', private.mfa_recovery_ready(),
    'recent_failures', (select count(*) from private.mfa_attempts a where a.user_id = auth.uid() and not a.ok and a.at > now() - interval '15 minutes'),
    'aal2', private.aal2())
  from p
$$;
revoke all on function public.mfa_policy() from public, anon;
grant execute on function public.mfa_policy() to authenticated;
drop function if exists private.mfa_factor_change_covered(uuid);
drop function if exists private.mfa_known_sync(uuid);
drop function if exists private.mfa_verified_ids(uuid);
drop table if exists private.mfa_known_factors;
drop table if exists private.mfa_remove_permits;
drop table if exists private.mfa_move_tickets;
drop table if exists private.mfa_resets;
commit;
