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
drop table if exists private.mfa_move_tickets;
drop table if exists private.mfa_resets;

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
commit;
