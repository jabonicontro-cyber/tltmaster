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

-- Turning two-step off from My profile: a short permit for that removal (public.mfa_remove_permit).
create table private.mfa_remove_permits (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  expires_at timestamptz not null
);
alter table private.mfa_remove_permits enable row level security;
revoke all on private.mfa_remove_permits from public, anon, authenticated;

-- The verified factors as Taviron's own flows last left them (sorted ids), to notice changes made elsewhere.
create table private.mfa_known_factors (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  factor_ids uuid[] not null default '{}',
  updated_at timestamptz not null default now()
);
alter table private.mfa_known_factors enable row level security;
revoke all on private.mfa_known_factors from public, anon, authenticated;

create or replace function private.mfa_verified_ids(p_user uuid)
returns uuid[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(f.id order by f.id), '{}'::uuid[]) from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified'
$$;
revoke all on function private.mfa_verified_ids(uuid) from public, anon, authenticated;

create or replace function private.mfa_known_sync(p_user uuid)
returns void language sql security definer set search_path = '' as $$
  insert into private.mfa_known_factors (user_id, factor_ids, updated_at) values (p_user, private.mfa_verified_ids(p_user), now())
  on conflict (user_id) do update set factor_ids = excluded.factor_ids, updated_at = excluded.updated_at;
$$;
revoke all on function private.mfa_known_sync(uuid) from public, anon, authenticated;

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
    -- Any membership elsewhere (active or not: access can be turned back on there), or a customer portal sign-in of
    -- another company (a portal account can be the same Auth user as an employee).
    if exists (select 1 from public.company_memberships m where m.user_id = p_user and m.company_id <> p_company)
       or exists (select 1 from public.portal_accounts a where a.user_id = p_user and a.company_id <> p_company and a.status <> 'revoked') then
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
  perform private.mfa_known_sync(r.user_id);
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
  v_session_started timestamptz;
begin
  if auth.uid() is null or not private.aal2() then
    raise exception 'Verify with your authenticator app first.' using errcode = '42501';
  end if;
  select u.last_sign_in_at into v_signed from auth.users u where u.id = auth.uid();
  select s.created_at into v_session_started from auth.sessions s
   where s.user_id = auth.uid() and s.id::text = coalesce(auth.jwt() ->> 'session_id', '');
  -- Tied to this move (security review 2026-11-28): the password was checked (a fresh sign-in with it, through the
  -- app's separate, non-persisting client) after THIS session started and in the last 5 minutes; then the second
  -- proof came at or after that password check: an authenticator code verified in THIS session (the token's amr), or
  -- one of the person's recovery codes used.
  if v_signed is null or v_session_started is null or v_signed <= v_session_started or v_signed < now() - interval '5 minutes'
     or not (exists (select 1 from jsonb_array_elements(case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end) e
                     where e ->> 'method' in ('totp', 'phone') and (e ->> 'timestamp') ~ '^\d{1,12}$'
                       and to_timestamp((e ->> 'timestamp')::bigint) >= date_trunc('second', v_signed))
             or exists (select 1 from private.mfa_recovery_codes r where r.user_id = auth.uid() and r.used_at >= v_signed)) then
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
  perform private.mfa_known_sync(auth.uid());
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
  -- Set up or removed through the app: the factors as they are now are the known ones.
  if p_event in ('mfa.enrolled', 'mfa.removed') then
    perform private.mfa_known_sync(auth.uid());
  end if;
  perform private.security_log(p_event, jsonb_build_object('aal', coalesce(auth.jwt() ->> 'aal', 'aal1')));
end;
$$;

-- -----------------------------------------------------------------------------------------------------------------
-- Factors removed or added outside Taviron's own flows (security review 2026-11-28, MEDIUM): someone holding a
-- verified session could otherwise use Supabase Auth's own API to set up their own authenticator and remove the
-- person's. (a) A guard on auth.mfa_factors refuses removing a verified factor unless one of Taviron's flows covers it.
-- (b) Whatever happens to (a), every change to the verified factors that no flow recorded is reported to the person.
-- -----------------------------------------------------------------------------------------------------------------

-- Is a change to this person's factors covered by one of Taviron's flows right now?
create or replace function private.mfa_factor_change_covered(p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from private.mfa_resets r where r.user_id = p_user and r.status = 'started' and r.created_at > now() - interval '15 minutes')
      or exists (select 1 from private.mfa_move_tickets t where t.user_id = p_user and t.expires_at > now())
      or exists (select 1 from private.mfa_recovery_codes c where c.user_id = p_user and c.used_at > now() - interval '5 minutes')
      or exists (select 1 from private.mfa_remove_permits p where p.user_id = p_user and p.expires_at > now())
      or exists (select 1 from private.account_deletions d where d.user_id = p_user)
$$;
revoke all on function private.mfa_factor_change_covered(uuid) from public, anon, authenticated;

-- (a) Removing a verified factor: only when a flow covers it (or the whole account is being deleted).
create or replace function private.mfa_factor_delete_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.status::text <> 'verified' then return old; end if;
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return old; end if;
  if old.factor_type::text = 'totp' and exists (select 1 from private.mfa_move_tickets t join auth.mfa_factors f on f.id = t.factor_id and f.status = 'verified'
                                                  where t.user_id = old.user_id and t.factor_id <> old.id and t.expires_at > now()) then
    return old;
  end if;
  if exists (select 1 from private.mfa_resets r where r.user_id = old.user_id and r.status = 'started' and r.created_at > now() - interval '15 minutes')
     or exists (select 1 from private.mfa_recovery_codes c where c.user_id = old.user_id and c.used_at > now() - interval '5 minutes')
     or exists (select 1 from private.mfa_remove_permits p where p.user_id = old.user_id and p.expires_at > now())
     or exists (select 1 from private.account_deletions d where d.user_id = old.user_id) then
    return old;
  end if;
  raise exception 'Two-step verification can only be removed from Taviron (Move to a new phone, a recovery code, or a reset).' using errcode = '42501';
end;
$$;
revoke all on function private.mfa_factor_delete_guard() from public, anon, authenticated;

-- Hosted Supabase may not allow a trigger on an Auth table; then (b) still reports every change.
do $$
begin
  drop trigger if exists taviron_mfa_factor_guard on auth.mfa_factors;
  create trigger taviron_mfa_factor_guard before delete on auth.mfa_factors
    for each row execute function private.mfa_factor_delete_guard();
exception when insufficient_privilege then
  raise notice 'auth.mfa_factors guard not installed (no privilege); outside changes are still reported.';
end $$;

-- Turning two-step off from My profile (removeAuthenticator): a 2-minute permit, only from a verified session whose
-- password was checked after it started and in the last 5 minutes, and only while nothing requires two-step.
create or replace function public.mfa_remove_permit()
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_signed timestamptz;
  v_session_started timestamptz;
begin
  if auth.uid() is null or not private.aal2() then
    raise exception 'Verify with your authenticator app first.' using errcode = '42501';
  end if;
  if (public.mfa_policy() ->> 'reason') is not null then
    raise exception 'Two-step verification is required for your account.' using errcode = '42501';
  end if;
  select u.last_sign_in_at into v_signed from auth.users u where u.id = auth.uid();
  select s.created_at into v_session_started from auth.sessions s
   where s.user_id = auth.uid() and s.id::text = coalesce(auth.jwt() ->> 'session_id', '');
  if v_signed is null or v_session_started is null or v_signed <= v_session_started or v_signed < now() - interval '5 minutes' then
    raise exception 'Enter your password again to do this.' using errcode = '42501';
  end if;
  insert into private.mfa_remove_permits (user_id, expires_at) values (auth.uid(), now() + interval '2 minutes')
  on conflict (user_id) do update set expires_at = excluded.expires_at;
end;
$$;

-- Operators' scripts and the local test setup (service role only): remove factors of a sign-in on purpose, and record
-- the factors as known afterwards.
create or replace function public.mfa_service_permit(p_user uuid)
returns void language sql security definer set search_path = '' as $$
  insert into private.mfa_remove_permits (user_id, expires_at) values (p_user, now() + interval '2 minutes')
  on conflict (user_id) do update set expires_at = excluded.expires_at;
$$;
create or replace function public.mfa_service_sync(p_user uuid)
returns void language sql security definer set search_path = '' as $$
  select private.mfa_known_sync(p_user);
$$;
revoke all on function public.mfa_service_permit(uuid) from public, anon, authenticated;
revoke all on function public.mfa_service_sync(uuid) from public, anon, authenticated;
grant execute on function public.mfa_service_permit(uuid) to service_role;
grant execute on function public.mfa_service_sync(uuid) to service_role;

-- (b) The caller's verified factors changed without a flow recording it: record it, tell the person in Taviron (the
-- app also emails them where email is set up), and take the factors as they are now as known. Returns what the app
-- needs to email, or {changed: false}. Called by the app only when mfa_policy reports 'factors_changed'.
create or replace function public.mfa_factor_change_ack()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_known uuid[];
  v_now uuid[];
  v_company uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  select k.factor_ids into v_known from private.mfa_known_factors k where k.user_id = auth.uid() for update;
  v_now := private.mfa_verified_ids(auth.uid());
  if not found then
    perform private.mfa_known_sync(auth.uid());
    return jsonb_build_object('changed', false);
  end if;
  if v_known = v_now or private.mfa_factor_change_covered(auth.uid()) then
    return jsonb_build_object('changed', false);
  end if;
  perform private.mfa_known_sync(auth.uid());
  insert into private.security_events (user_id, event, detail)
  values (auth.uid(), 'mfa.changed_outside', jsonb_build_object('added', (select count(*) from unnest(v_now) x where x <> all (v_known)),
                                                                 'removed', (select count(*) from unnest(v_known) x where x <> all (v_now))));
  v_company := coalesce(private.current_company_id(), private.current_company_id_any());
  if v_company is not null and exists (select 1 from public.company_memberships m where m.company_id = v_company and m.user_id = auth.uid()) then
    insert into public.comm_notifications (company_id, user_id, category, title, link, critical)
    values (v_company, auth.uid(), 'membership',
            'Your two-step verification was changed outside Taviron. If it was not you, change your password now and tell your company''s owner.',
            '/profile', true);
  end if;
  return jsonb_build_object('changed', true,
    'email', (select u.email from auth.users u where u.id = auth.uid()),
    'name', private.staff_name(auth.uid()),
    'demo', coalesce((select c.is_demo from public.companies c where c.id = v_company), false));
end;
$$;

-- Latest definition: 20261120018000. Adds 'factors_changed' (the verified factors differ from the known ones and no
-- flow covers it) and 'factors_unrecorded' (none recorded yet); the app then calls mfa_factor_change_ack once.
create or replace function public.mfa_policy()
returns jsonb language sql stable security definer set search_path = '' as $$
  with p as (
    select private.is_platform_staff() and private.platform_mfa_enforced() as platform,
           private.money_mfa_required() as money,
           coalesce((select s.require_mfa from public.company_settings s where s.company_id = private.current_company_id_any()), false) as current_company
  ), k as (
    select (select x.factor_ids from private.mfa_known_factors x where x.user_id = auth.uid()) as known,
           private.mfa_verified_ids(auth.uid()) as now_ids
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
    'aal2', private.aal2(),
    'factors_unrecorded', k.known is null,
    'factors_changed', k.known is not null and k.known <> k.now_ids and not private.mfa_factor_change_covered(auth.uid()))
  from p, k
$$;

do $$
declare f text;
begin
  foreach f in array array['public.mfa_reset_member_check(uuid)', 'public.mfa_reset_member_begin(uuid)',
                           'public.platform_mfa_reset_targets(uuid)', 'public.platform_mfa_reset_begin(uuid, uuid, text)',
                           'public.mfa_reset_finish(uuid, boolean, integer, text, text)', 'public.mfa_move_begin(uuid)',
                           'public.mfa_move_finish(uuid)', 'public.mfa_move_complete(uuid)', 'public.mfa_record_event(text)',
                           'public.mfa_remove_permit()', 'public.mfa_factor_change_ack()', 'public.mfa_policy()']
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
