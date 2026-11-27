-- =============================================================================
-- "Delete my account" (APP1, owner decision 2026-11-27; Apple App Store guideline 5.1.1(v)).
--
-- A person deletes their own Taviron account from My profile. Their sign-in is closed and their own details are
-- erased; the work records their companies must keep (tickets, inspections, hours, messages they sent, audit history)
-- stay with each company under their name; every company's owners are told in the app. A company's only owner hands
-- ownership to someone else first. Wording to be reviewed by the lawyer (January).
--
-- The Auth user is never hard-deleted: 24 foreign keys to auth.users cascade (profiles, customer activities, CRM
-- opportunities and tasks, help requests, security events …) and 247 set the "by whom" to null, so a delete would
-- remove or anonymise company records. Instead the app server closes the sign-in with the Auth admin API after this
-- function succeeds (authenticator factors and passkeys removed, email replaced by a non-routable placeholder so the
-- address can sign up fresh later, a random password, personal metadata cleared, a permanent ban, every session
-- signed out) and public.my_account_deletion_finish() checks that the Auth record really is closed.
--
--   * private.account_deletions: one row per deleted account (name kept on records, companies, when the sign-in was
--     confirmed closed). No grants: read by these functions and by operators only.
--   * public.my_account_deletion(): what the page shows. The caller's own account only (auth.uid()).
--   * public.delete_my_account(p_confirm): the data part, in one transaction, own account only. Refused during a
--     Taviron support visit, for the Taviron team (an active private.platform_admins row), for any membership of a
--     demo company, for a sign-in that is also a customer portal account, for a company's only owner, without the
--     typed word DELETE, without a sign-in in the last 5 minutes (the app asks for the password again) and below
--     two-step verification for anyone who has an authenticator. Erases the person's own details (phone, display
--     name, photo, email on the profile, preferences, accessibility, notification settings, presence, their own
--     notifications, recovery codes, open sign-in QR codes, pending invitations, push devices when that table
--     exists), ends every membership, writes one audit event per company ("<name> deleted their account") and tells
--     each company's owners in the app. Idempotent: a repeat returns the earlier result.
--   * public.my_account_deletion_finish(): stamps sign_in_closed_at once auth.users shows the ban, the placeholder
--     email and no authenticator factors.
--   * private.forbid_deleted_account_access(): a deleted account can never be given access again (membership turned
--     back on or added, portal account activated, invitation sent); account_unblock_allowed answers false for it.
--   * The profile audit trigger skips the erasure itself, so the audit history does not keep a copy of the erased
--     phone and email; the deletion is audited explicitly instead.
-- Additive (a table, functions, triggers; one trigger gains a WHEN condition; account_unblock_allowed gains one check).
-- Works with the code before and after it. Reversible: supabase/rollbacks/20261120024900_delete_my_account.down.sql
-- =============================================================================

create table if not exists private.account_deletions (
  user_id            uuid primary key references auth.users (id) on delete cascade,
  name               text not null default '',
  companies          uuid[] not null default '{}',
  deleted_at         timestamptz not null default now(),
  sign_in_closed_at  timestamptz
);
revoke all on private.account_deletions from public, anon, authenticated;

/** The non-routable address that replaces a deleted account's email (RFC 2606 reserves .invalid). */
create or replace function private.deleted_account_email(p_user uuid)
returns text language sql immutable set search_path = '' as $$
  select 'deleted-' || p_user::text || '@deleted.invalid'
$$;
revoke all on function private.deleted_account_email(uuid) from public, anon, authenticated;

/**
 * Why the caller may not delete their account, or null when they may. Codes: support_visit, platform_team, demo,
 * portal, only_owner. Internal; the public functions below call it for auth.uid() only.
 */
create or replace function private.account_deletion_refusal(p_user uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if private.support_company() is not null then return 'support_visit'; end if;
  if exists (select 1 from private.platform_admins a where a.user_id = p_user and a.revoked_at is null) then return 'platform_team'; end if;
  if exists (select 1 from public.company_memberships m join public.companies c on c.id = m.company_id
             where m.user_id = p_user and m.active and c.is_demo) then return 'demo'; end if;
  if exists (select 1 from public.portal_accounts a where a.user_id = p_user and a.status in ('invited', 'active')) then return 'portal'; end if;
  if exists (select 1 from private.account_only_owner_of(p_user)) then return 'only_owner'; end if;
  return null;
end;
$$;

/** Active companies where p_user is the only active owner (no other active owner who has not deleted their account). */
create or replace function private.account_only_owner_of(p_user uuid)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.company_id
  from public.company_memberships m
  join public.companies c on c.id = m.company_id and c.active
  where m.user_id = p_user and m.active and m.role = 'owner'
    and (m.access_ends_at is null or m.access_ends_at > now())
    and not exists (
      select 1 from public.company_memberships o
      where o.company_id = m.company_id and o.user_id <> p_user and o.active and o.role = 'owner'
        and (o.access_ends_at is null or o.access_ends_at > now())
        and not exists (select 1 from private.account_deletions d where d.user_id = o.user_id))
$$;
revoke all on function private.account_only_owner_of(uuid) from public, anon, authenticated;
revoke all on function private.account_deletion_refusal(uuid) from public, anon, authenticated;

/** What "Delete my account" shows: the caller's own state only. */
create or replace function public.my_account_deletion()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_deleted private.account_deletions%rowtype;
  v_signed timestamptz;
begin
  if v_user is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  select * into v_deleted from private.account_deletions where user_id = v_user;
  if found then
    return jsonb_build_object('state', 'deleted', 'sign_in_closed', v_deleted.sign_in_closed_at is not null);
  end if;
  select u.last_sign_in_at into v_signed from auth.users u where u.id = v_user;
  return jsonb_build_object(
    'state', 'active',
    'refusal', private.account_deletion_refusal(v_user),
    'signed_in_recently', coalesce(v_signed >= now() - interval '5 minutes', false),
    'needs_two_step', exists (select 1 from auth.mfa_factors f where f.user_id = v_user and f.status = 'verified') and not private.aal2(),
    'companies', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', c.name, 'role', m.role,
               'only_owner', m.company_id in (select private.account_only_owner_of(v_user)))
             order by c.name)
      from public.company_memberships m join public.companies c on c.id = m.company_id
      where m.user_id = v_user and m.active and c.active), '[]'::jsonb));
end;
$$;
revoke all on function public.my_account_deletion() from public, anon;
grant execute on function public.my_account_deletion() to authenticated;

/** The data part of "Delete my account", in one transaction. Own account only: the person is auth.uid(). */
create or replace function public.delete_my_account(p_confirm text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_refusal text;
  v_signed timestamptz;
  v_name text;
  v_active uuid[];
  v_all uuid[];
  v_company uuid;
  v_owner uuid;
  v_notified integer := 0;
begin
  if v_user is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if exists (select 1 from private.account_deletions where user_id = v_user) then
    return jsonb_build_object('already', true);
  end if;
  if upper(trim(coalesce(p_confirm, ''))) <> 'DELETE' then
    raise exception 'Type DELETE to confirm.' using errcode = '22023';
  end if;

  -- Lock the owner memberships of the caller's companies first, so two owners of one company deleting at the same
  -- moment cannot both pass the only-owner check.
  perform 1 from public.company_memberships o
  where o.role = 'owner' and o.company_id in (select m.company_id from public.company_memberships m where m.user_id = v_user)
  order by o.company_id, o.user_id
  for update;

  v_refusal := private.account_deletion_refusal(v_user);
  if v_refusal = 'support_visit' then
    raise exception 'A Taviron support visit cannot delete an account. Only the person can delete their own account.' using errcode = '42501';
  elsif v_refusal = 'platform_team' then
    raise exception 'Ask another Taviron Admin to remove your Taviron access first.' using errcode = '42501';
  elsif v_refusal = 'demo' then
    raise exception 'Not available in a demo.' using errcode = '42501';
  elsif v_refusal = 'portal' then
    raise exception 'This sign-in is also used for a customer portal. Ask the company that invited you to remove your portal access first.' using errcode = '42501';
  elsif v_refusal = 'only_owner' then
    raise exception 'You are the only owner of %. Make someone else an owner first (People → Sign-ins & roles), then delete your account.',
      (select string_agg(c.name, ', ' order by c.name) from public.companies c where c.id in (select private.account_only_owner_of(v_user)))
      using errcode = '42501';
  end if;

  if exists (select 1 from auth.mfa_factors f where f.user_id = v_user and f.status = 'verified') and not private.aal2() then
    raise exception 'Verify with your authenticator app first.' using errcode = '42501';
  end if;
  select u.last_sign_in_at into v_signed from auth.users u where u.id = v_user;
  if v_signed is null or v_signed < now() - interval '5 minutes' then
    raise exception 'Enter your password again to delete your account.' using errcode = '42501';
  end if;

  select coalesce(nullif(trim(p.full_name), ''), nullif(trim(p.display_name), ''), 'A person') into v_name
  from public.profiles p where p.id = v_user;
  v_name := coalesce(v_name, 'A person');
  select coalesce(array_agg(distinct m.company_id) filter (where m.active), '{}'), coalesce(array_agg(distinct m.company_id), '{}')
    into v_active, v_all
  from public.company_memberships m where m.user_id = v_user;

  -- Every company access ends (the records keep pointing at this person, so they stay under their name).
  update public.company_memberships set active = false where user_id = v_user and active;
  update public.membership_invitations set status = 'declined', decided_at = now() where user_id = v_user and status = 'pending';
  update private.signin_qr_codes set closed_at = now(), outcome = 'cancelled' where user_id = v_user and closed_at is null;

  -- The person's own details. The profile audit trigger is skipped for this one update, so the audit history keeps
  -- no copy of the erased phone and email; the name on record (full_name) stays with the company records.
  perform set_config('tlt.account_deletion', 'on', true);
  update public.profiles
     set email = private.deleted_account_email(v_user), display_name = '', phone = '', photo_updated_at = null, active_company_id = null
   where id = v_user;
  perform set_config('tlt.account_deletion', '', true);
  delete from private.profile_photos where user_id = v_user;
  delete from public.user_preferences where user_id = v_user;
  delete from public.user_accessibility where user_id = v_user;
  delete from public.comm_preferences where user_id = v_user;
  delete from public.user_presence where user_id = v_user;
  delete from public.comm_notifications where user_id = v_user;
  delete from private.mfa_recovery_codes where user_id = v_user;
  delete from private.mfa_recovery_confirmations where user_id = v_user;
  delete from private.mfa_attempts where user_id = v_user;
  -- Push devices (APP1, migration 20261120024800, built in parallel): removed when that table is installed.
  if to_regclass('public.push_devices') is not null and exists (
       select 1 from information_schema.columns where table_schema = 'public' and table_name = 'push_devices' and column_name = 'user_id') then
    execute 'delete from public.push_devices where user_id = $1' using v_user;
  end if;

  insert into private.account_deletions (user_id, name, companies) values (v_user, v_name, v_all);
  insert into private.security_events (user_id, event, detail) values (v_user, 'account.deleted', jsonb_build_object('companies', cardinality(v_all)));

  foreach v_company in array v_all loop
    insert into public.audit_events (company_id, actor_id, action, entity_type, entity_id, summary, details)
    values (v_company, v_user, 'account.deleted', 'account', v_user, v_name || ' deleted their account',
            jsonb_build_object('records_kept', true));
  end loop;

  foreach v_company in array v_active loop
    for v_owner in
      select m.user_id from public.company_memberships m
      where m.company_id = v_company and m.active and m.role = 'owner' and m.user_id <> v_user
        and not exists (select 1 from private.account_deletions d where d.user_id = m.user_id)
    loop
      perform private.comm_notify(v_company, v_owner, 'membership',
        v_name || ' deleted their Taviron account. Their work records stay with the company.', '/employees?view=access');
      v_notified := v_notified + 1;
    end loop;
  end loop;

  return jsonb_build_object('already', false, 'companies', cardinality(v_all), 'owners_notified', v_notified);
end;
$$;
revoke all on function public.delete_my_account(text) from public, anon;
grant execute on function public.delete_my_account(text) to authenticated;

/**
 * After the app server closed the sign-in with the Auth admin API: confirms it from auth.users itself (a ban of at
 * least 50 years, the placeholder email, no authenticator factor) and records it. Own account only. Returns whether
 * the sign-in is confirmed closed.
 */
create or replace function public.my_account_deletion_finish()
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_closed boolean;
begin
  if v_user is null or not exists (select 1 from private.account_deletions where user_id = v_user) then return false; end if;
  select u.banned_until is not null and u.banned_until > now() + interval '50 years'
         and u.email = private.deleted_account_email(v_user)
         and not exists (select 1 from auth.mfa_factors f where f.user_id = v_user)
    into v_closed
  from auth.users u where u.id = v_user;
  if coalesce(v_closed, false) then
    update private.account_deletions set sign_in_closed_at = coalesce(sign_in_closed_at, now()) where user_id = v_user;
  end if;
  return coalesce(v_closed, false);
end;
$$;
revoke all on function public.my_account_deletion_finish() from public, anon;
grant execute on function public.my_account_deletion_finish() to authenticated;

/** A deleted account can never be given access again: no membership turned on, no portal access, no invitation. */
create or replace function private.forbid_deleted_account_access()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.user_id is not null and exists (select 1 from private.account_deletions d where d.user_id = new.user_id) then
    raise exception 'This person deleted their Taviron account. It cannot be given access again; they can sign up again with a new account.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function private.forbid_deleted_account_access() from public, anon, authenticated;

drop trigger if exists z_no_deleted_account on public.company_memberships;
create trigger z_no_deleted_account before insert or update on public.company_memberships
  for each row when (new.active) execute function private.forbid_deleted_account_access();
drop trigger if exists z_no_deleted_account on public.portal_accounts;
create trigger z_no_deleted_account before insert or update on public.portal_accounts
  for each row when (new.status in ('invited', 'active')) execute function private.forbid_deleted_account_access();
drop trigger if exists z_no_deleted_account on public.membership_invitations;
create trigger z_no_deleted_account before insert or update on public.membership_invitations
  for each row when (new.status = 'pending') execute function private.forbid_deleted_account_access();

-- The erasure itself is not copied into the audit history (the deletion is audited explicitly above).
drop trigger if exists profiles_audit on public.profiles;
create trigger profiles_audit after update on public.profiles
  for each row when (current_setting('tlt.account_deletion', true) is distinct from 'on')
  execute function private.audit_row_change('user');

-- A company never lifts the ban on a deleted account (unchanged otherwise).
create or replace function public.account_unblock_allowed(p_user uuid, p_kind text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.provision_staff(p_kind);
begin
  if exists (select 1 from private.account_deletions d where d.user_id = p_user) then return false; end if;
  return coalesce((
    select e.action = 'account.sessions_blocked'
    from public.audit_events e
    where e.company_id = v_company and e.entity_type = 'account' and e.entity_id = p_user
      and e.action in ('account.sessions_blocked', 'account.sessions_unblocked')
    order by e.occurred_at desc, (e.action = 'account.sessions_unblocked') desc -- a tie counts as unblocked (the safe side)
    limit 1), false);
end;
$$;
