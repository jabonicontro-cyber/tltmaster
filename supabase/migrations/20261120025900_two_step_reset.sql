-- =============================================================================
-- Two-step reset (MFA2, owner decisions 2026-11-28; master plan §12 MFA2).
--
--   1. Move to a new phone (self-service, Profile → Security). The person proves it is them again (password, and a
--      current authenticator code or an unused recovery code), sets up the new authenticator, and only once the new
--      one is verified are the old ones removed. Never without a verified factor. A move "ticket"
--      (private.mfa_move_tickets) ties the new factor to that fresh proof: public.mfa_move_begin() refuses unless the
--      password was entered in the last 5 minutes and either an authenticator code was verified in this session (the
--      token's amr) or one of the person's recovery codes was used in the last 5 minutes. Failures count towards the same limit as wrong codes (5 per 15 minutes).
--      Recovery codes stay valid. Recorded as mfa.moved.
--   2. Owners reset an employee who lost their phone and their codes (public.mfa_reset_member_begin): a real owner of
--      the current company (never a Taviron support visit: that becomes a support request in the app, kind
--      'signin.mfa_reset'), in a verified (aal2) session, with the password and authenticator code entered again in
--      the last 5 minutes (private.require_fresh_reauth). Refused for the owner's own account, another owner, any
--      Taviron team member, a person who is not in this company, and a person who also belongs to another company
--      (their sign-in is shared with that company). At most 10 resets per company per hour.
--   3. Taviron resets an owner (public.platform_mfa_reset_begin): Admin level only (private.require_platform_admin:
--      Support is refused), fresh password and code, a required note of how identity was checked. Never the Admin's
--      own account or any Taviron team member. In the platform log and the company's history.
--   In both resets the app removes the factors with the Auth admin API, then public.mfa_reset_finish() ends the
--   person's sessions (refresh tokens; an access token already issued lasts until it expires), removes their lost
--   recovery codes (new ones are made at the next setup), leaves them an in-app notice and records the email outcome.
--   A demo company: only demo-only logins (no membership in a real company), and the app never emails from a demo.
--
-- Additive: two new private tables and new functions; public.mfa_record_event gains two event names. No existing
-- table, column or row changes. Rollback: supabase/rollbacks/20261120025900_two_step_reset.down.sql
-- =============================================================================

create table private.mfa_resets (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users (id) on delete cascade,
  company_id      uuid references public.companies (id) on delete set null,
  actor_id        uuid references auth.users (id) on delete set null,
  by_platform     boolean not null default false,
  note            text not null default '' check (length(note) <= 300),
  status          text not null default 'started' check (status in ('started', 'done', 'failed')),
  factors_removed integer not null default 0 check (factors_removed >= 0),
  signed_out      boolean not null default false,
  email_status    text not null default 'pending' check (email_status in ('pending', 'sent', 'test', 'not_sent')),
  email_note      text not null default '' check (length(email_note) <= 200),
  created_at      timestamptz not null default now(),
  finished_at     timestamptz
);
create index mfa_resets_company on private.mfa_resets (company_id, created_at desc);
create index mfa_resets_user on private.mfa_resets (user_id, created_at desc);
alter table private.mfa_resets enable row level security;
revoke all on private.mfa_resets from public, anon, authenticated;

create table private.mfa_move_tickets (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  factor_id  uuid not null,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes'
);
alter table private.mfa_move_tickets enable row level security;
revoke all on private.mfa_move_tickets from public, anon, authenticated;

-- -----------------------------------------------------------------------------------------------------------------
-- Who may be reset. Null when allowed, else the reason in plain words. p_platform: the Taviron Admin path (owners
-- only); otherwise the owner path (anyone in the company except owners).
-- -----------------------------------------------------------------------------------------------------------------
create or replace function private.mfa_reset_refusal(p_company uuid, p_user uuid, p_platform boolean)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
  v_role public.app_role;
  v_demo boolean;
begin
  if p_user is null or p_company is null then
    return 'Person not found.';
  end if;
  if p_user = auth.uid() then
    return case when p_platform then 'You cannot reset your own two-step verification here.'
                else 'You cannot reset your own two-step verification here. Use Move to a new phone in My profile, or a recovery code.' end;
  end if;
  select m.role into v_role from public.company_memberships m where m.company_id = p_company and m.user_id = p_user;
  if not found then
    return 'Person not found.';
  end if;
  if exists (select 1 from private.platform_admins a where a.user_id = p_user and a.revoked_at is null) then
    return 'This person is on the Taviron team. Their two-step verification cannot be reset here.';
  end if;
  select c.is_demo into v_demo from public.companies c where c.id = p_company;
  if p_platform then
    if v_role is distinct from 'owner' then
      return 'Taviron resets owners only. The company''s owner resets everyone else.';
    end if;
  else
    if v_role = 'owner' then
      return 'Another owner''s two-step verification cannot be reset by an owner. Ask Taviron to reset it after checking who they are.';
    end if;
    if exists (select 1 from public.company_memberships m where m.user_id = p_user and m.company_id <> p_company and m.active) then
      return 'This person also signs in to another company, so their sign-in is not only yours to reset. Ask Taviron.';
    end if;
  end if;
  if coalesce(v_demo, false) and exists (
    select 1 from public.company_memberships m join public.companies c on c.id = m.company_id
    where m.user_id = p_user and not c.is_demo) then
    return 'In a demo company, only demo sign-ins can be reset. This sign-in also belongs to a real company.';
  end if;
  return null;
end;
$$;
revoke all on function private.mfa_reset_refusal(uuid, uuid, boolean) from public, anon, authenticated;

-- For the owner's screen: may this person be reset, and have they set it up? (Owners, and Taviron support during a
-- visit, which acts as the owner and is then sent to a request.) Nothing changes.
create or replace function public.mfa_reset_member_check(p_user uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_company uuid := private.require_company();
  v_reason text;
begin
  if private.current_app_role() is distinct from 'owner' then
    raise exception 'Only an owner can reset two-step verification.' using errcode = '42501';
  end if;
  v_reason := private.mfa_reset_refusal(v_company, p_user, false);
  return jsonb_build_object(
    'allowed', v_reason is null,
    'reason', v_reason,
    'set_up', exists (select 1 from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified')
              and exists (select 1 from public.company_memberships m where m.company_id = v_company and m.user_id = p_user));
end;
$$;

-- Owner: start a reset (checks everything, records who and whom). The app then removes the factors and calls finish.
create or replace function public.mfa_reset_member_begin(p_user uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_company();
  v_reason text;
  v_id uuid;
  v_name text;
begin
  if not private.is_real_owner() then
    raise exception 'Only an owner of the company can reset two-step verification.' using errcode = '42501';
  end if;
  if not private.aal2() then
    raise exception 'Verify with your authenticator app first.' using errcode = '42501';
  end if;
  perform private.require_fresh_reauth();
  v_reason := private.mfa_reset_refusal(v_company, p_user, false);
  if v_reason is not null then
    raise exception '%', v_reason using errcode = '42501';
  end if;
  if (select count(*) from private.mfa_resets r where r.company_id = v_company and not r.by_platform and r.created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Too many resets in the last hour. Wait and try again.' using errcode = 'P0001';
  end if;
  v_name := private.staff_name(p_user);
  insert into private.mfa_resets (user_id, company_id, actor_id) values (p_user, v_company, auth.uid()) returning id into v_id;
  perform private.log_event('security.mfa_reset', 'user', p_user,
    format('Two-step verification reset for %s', v_name), jsonb_build_object('reset', v_id, 'user', p_user));
  return jsonb_build_object('reset', v_id, 'name', v_name,
    'email', (select u.email from auth.users u where u.id = p_user),
    'company', (select c.name from public.companies c where c.id = v_company),
    'demo', (select c.is_demo from public.companies c where c.id = v_company));
end;
$$;

-- Taviron Admin: the owners of a company and whether each can be reset (console).
create or replace function public.platform_mfa_reset_targets(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_platform_admin();
  return coalesce((select jsonb_agg(jsonb_build_object(
      'user_id', m.user_id,
      'name', private.staff_name(m.user_id),
      'email', (select u.email from auth.users u where u.id = m.user_id),
      'active', m.active,
      'set_up', exists (select 1 from auth.mfa_factors f where f.user_id = m.user_id and f.status = 'verified'),
      'refusal', private.mfa_reset_refusal(p_company, m.user_id, true)) order by m.created_at)
    from public.company_memberships m
    where m.company_id = p_company and m.role = 'owner'), '[]'::jsonb);
end;
$$;

-- Taviron Admin: start resetting an owner after an identity check (note required).
create or replace function public.platform_mfa_reset_begin(p_company uuid, p_user uuid, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_note text := left(trim(coalesce(p_note, '')), 300);
  v_reason text;
  v_id uuid;
  v_name text;
begin
  perform private.require_platform_admin();
  perform private.require_fresh_reauth();
  if length(v_note) < 5 then
    raise exception 'Write how you checked who they are (at least a few words).' using errcode = '22023';
  end if;
  if not exists (select 1 from public.companies c where c.id = p_company) then
    raise exception 'Company not found.' using errcode = 'P0002';
  end if;
  v_reason := private.mfa_reset_refusal(p_company, p_user, true);
  if v_reason is not null then
    raise exception '%', v_reason using errcode = '42501';
  end if;
  v_name := private.staff_name(p_user);
  insert into private.mfa_resets (user_id, company_id, actor_id, by_platform, note)
  values (p_user, p_company, auth.uid(), true, v_note) returning id into v_id;
  perform private.platform_log('mfa_reset', 'company', p_company::text,
    format('Reset two-step verification for owner %s', v_name), jsonb_build_object('reset', v_id, 'user', p_user, 'identity_check', v_note));
  perform private.support_audit(p_company, 'security.mfa_reset',
    format('Taviron reset two-step verification for %s after checking who they are', v_name), jsonb_build_object('reset', v_id, 'user', p_user, 'by', 'taviron'));
  return jsonb_build_object('reset', v_id, 'name', v_name,
    'email', (select u.email from auth.users u where u.id = p_user),
    'company', (select c.name from public.companies c where c.id = p_company),
    'demo', (select c.is_demo from public.companies c where c.id = p_company));
end;
$$;

-- The person who started a reset, within 15 minutes: how it ended. On success the person's sessions end, their lost
-- recovery codes are removed and they get an in-app notice. Returns whether the sessions could be ended.
create or replace function public.mfa_reset_finish(p_reset uuid, p_ok boolean, p_removed integer, p_email_status text, p_email_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r private.mfa_resets;
  v_signed_out boolean := false;
  v_by text;
begin
  select * into r from private.mfa_resets x
   where x.id = p_reset and x.actor_id = auth.uid() and x.status = 'started' and x.created_at > now() - interval '15 minutes'
   for update;
  if r.id is null then
    raise exception 'This reset is no longer open.' using errcode = 'P0001';
  end if;
  if not coalesce(p_ok, false) then
    update private.mfa_resets set status = 'failed', finished_at = now(), factors_removed = greatest(coalesce(p_removed, 0), 0),
      email_status = 'not_sent', email_note = 'Not sent: the reset did not finish.' where id = r.id;
    insert into public.audit_events (company_id, actor_id, action, entity_type, entity_id, summary, details)
    values (r.company_id, auth.uid(), 'security.mfa_reset_failed', 'user', r.user_id,
            format('Two-step verification reset for %s did not finish', private.staff_name(r.user_id)), jsonb_build_object('reset', r.id));
    return jsonb_build_object('signed_out', false);
  end if;
  -- End every session of the person (their refresh tokens go with them). Where the database may not do this, the
  -- reset still counts and says so.
  begin
    delete from auth.sessions s where s.user_id = r.user_id;
    v_signed_out := true;
  exception when insufficient_privilege then
    v_signed_out := false;
  end;
  -- They lost their codes with the phone: new ones are made at the next setup.
  delete from private.mfa_recovery_codes c where c.user_id = r.user_id;
  delete from private.mfa_recovery_confirmations k where k.user_id = r.user_id;
  delete from private.mfa_move_tickets t where t.user_id = r.user_id;
  v_by := case when r.by_platform then 'taviron' else 'owner' end;
  insert into private.security_events (user_id, event, detail) values (r.user_id, 'mfa.reset', jsonb_build_object('by', v_by, 'reset', r.id));
  if r.company_id is not null and exists (select 1 from public.company_memberships m where m.company_id = r.company_id and m.user_id = r.user_id) then
    insert into public.comm_notifications (company_id, user_id, category, title, link)
    values (r.company_id, r.user_id, 'membership',
      case when r.by_platform then 'Taviron reset your two-step verification. Set up your authenticator app again the next time you sign in.'
           else format('%s reset your two-step verification. Set up your authenticator app again the next time you sign in.', private.staff_name(r.actor_id)) end,
      '/profile');
  end if;
  update private.mfa_resets set status = 'done', finished_at = now(), factors_removed = greatest(coalesce(p_removed, 0), 0), signed_out = v_signed_out,
    email_status = case when p_email_status in ('sent', 'test', 'not_sent') then p_email_status else 'not_sent' end,
    email_note = left(coalesce(p_email_note, ''), 200)
   where id = r.id;
  return jsonb_build_object('signed_out', v_signed_out);
end;
$$;

-- -----------------------------------------------------------------------------------------------------------------
-- Move to a new phone (self-service)
-- -----------------------------------------------------------------------------------------------------------------

-- After the fresh proof (password, and an authenticator code or a recovery code, in the last 5 minutes): tie the new,
-- not yet verified authenticator to this move for 15 minutes.
create or replace function public.mfa_move_begin(p_factor uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_signed timestamptz;
begin
  if auth.uid() is null or not private.aal2() then
    raise exception 'Verify with your authenticator app first.' using errcode = '42501';
  end if;
  select u.last_sign_in_at into v_signed from auth.users u where u.id = auth.uid();
  -- The password: a fresh sign-in with it (the app checks it with a separate, non-persisting client). The second
  -- proof: an authenticator code verified in THIS session in the last 5 minutes (the token's amr), or one of the
  -- person's recovery codes used in the last 5 minutes.
  if v_signed is null or v_signed < now() - interval '5 minutes'
     or not (exists (select 1 from jsonb_array_elements(case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end) e
                     where e ->> 'method' in ('totp', 'phone') and (e ->> 'timestamp') ~ '^\d{1,12}$'
                       and to_timestamp((e ->> 'timestamp')::bigint) >= now() - interval '5 minutes')
             or exists (select 1 from private.mfa_recovery_codes r where r.user_id = auth.uid() and r.used_at >= now() - interval '5 minutes')) then
    raise exception 'Enter your password and a code again to do this.' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified') then
    raise exception 'Two-step verification is not set up yet. Set it up instead.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.mfa_factors f where f.id = p_factor and f.user_id = auth.uid() and f.status = 'unverified' and f.factor_type = 'totp') then
    raise exception 'Start the new phone setup again.' using errcode = 'P0001';
  end if;
  insert into private.mfa_move_tickets (user_id, factor_id, started_at, expires_at) values (auth.uid(), p_factor, now(), now() + interval '15 minutes')
  on conflict (user_id) do update set factor_id = excluded.factor_id, started_at = excluded.started_at, expires_at = excluded.expires_at;
  perform private.security_log('mfa.move_started', '{}'::jsonb);
end;
$$;

-- The new authenticator is verified: the factors to remove (every other one of the caller). Nothing is removed here.
create or replace function public.mfa_move_finish(p_factor uuid)
returns uuid[] language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not private.aal2() then
    raise exception 'Verify with your authenticator app first.' using errcode = '42501';
  end if;
  if not exists (select 1 from private.mfa_move_tickets t where t.user_id = auth.uid() and t.factor_id = p_factor and t.expires_at > now()) then
    raise exception 'This move to a new phone expired. Start again.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.mfa_factors f where f.id = p_factor and f.user_id = auth.uid() and f.status = 'verified') then
    raise exception 'The new authenticator is not verified yet.' using errcode = 'P0001';
  end if;
  return coalesce((select array_agg(f.id) from auth.mfa_factors f where f.user_id = auth.uid() and f.id <> p_factor), '{}'::uuid[]);
end;
$$;

-- The old factors were removed: close the move and record it. Refused while another verified factor remains.
create or replace function public.mfa_move_complete(p_factor uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not exists (select 1 from private.mfa_move_tickets t where t.user_id = auth.uid() and t.factor_id = p_factor) then
    raise exception 'This move to a new phone is not open.' using errcode = 'P0001';
  end if;
  if exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.id <> p_factor and f.status = 'verified') then
    raise exception 'The old phone is still set up.' using errcode = 'P0001';
  end if;
  delete from private.mfa_move_tickets t where t.user_id = auth.uid();
  perform private.security_log('mfa.moved', '{}'::jsonb);
end;
$$;

-- Latest definition: 20261120000900. Adds 'mfa.move_failed' (a wrong password or code while moving to a new phone,
-- counted like a wrong code).
create or replace function public.mfa_record_event(p_event text)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $$
begin
  if auth.uid() is null or p_event not in ('mfa.enrolled', 'mfa.verified', 'mfa.removed', 'mfa.challenge_failed', 'mfa.move_failed') then
    raise exception 'Not available.' using errcode = '42501';
  end if;
  if p_event in ('mfa.challenge_failed', 'mfa.move_failed') then
    insert into private.mfa_attempts (user_id, ok) values (auth.uid(), false);
  end if;
  perform private.security_log(p_event, jsonb_build_object('aal', coalesce(auth.jwt() ->> 'aal', 'aal1')));
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['public.mfa_reset_member_check(uuid)', 'public.mfa_reset_member_begin(uuid)',
                           'public.platform_mfa_reset_targets(uuid)', 'public.platform_mfa_reset_begin(uuid, uuid, text)',
                           'public.mfa_reset_finish(uuid, boolean, integer, text, text)', 'public.mfa_move_begin(uuid)',
                           'public.mfa_move_finish(uuid)', 'public.mfa_move_complete(uuid)', 'public.mfa_record_event(text)']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
