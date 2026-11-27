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
--     Taviron support visit, for the Taviron team (an active private.platform_admins row), while working inside a demo
--     company for a person who also has a real company (they switch to it first; owner decision 15: a sign-in that has
--     only demos can delete itself; role previews are refused by the app server, which is the only place they exist),
--     for a sign-in that is also a customer portal account,
--     for a real company's only owner, without the typed word DELETE, unless THIS session proved who it is in the
--     last 5 minutes (private.account_session_fresh: the session's own sign-in methods in its token, never
--     auth.users.last_sign_in_at, which any sign-in anywhere refreshes; an account with a password needs its password
--     or its own authenticator code, not a QR code, link or passkey alone; the app asks for one of them again on the
--     page) and below two-step verification for anyone who has an authenticator. Erases the person's own details
--     (phone, display name, photo, email on the profile, accessibility, recovery codes, open sign-in QR codes, push
--     devices when that table exists; in real companies their preferences, notification settings, presence, own
--     notifications and pending invitations), ends every membership (demo memberships too), marks the
--     person's driver records inactive in each real company (owner decision 10: the same change as Fleet's "Mark
--     inactive"; history kept; an owner can turn it back on), blanks the person's earlier phone and email values in
--     the change history of real companies (owner decision 13: "erased"; the events stay), writes one audit event per
--     real company
--     ("<name> deleted their account") and tells each real company's owners in the app (owner decision 16: where the
--     driver record became inactive, the notice also says how many upcoming loads are still assigned to it and links
--     to the Dispatch board on the first of those days; nothing is reassigned). Demo companies (owner decisions 14
--     and 15): only the membership ends (the person's own notifications, settings, invitations and history there stay
--     too; the sign-in is closed anyway); their sample data, history and owners are not touched, and a demo left
--     without an owner is noted in the Taviron team's log for staff to give it a new owner. Idempotent: a repeat
--     returns the earlier result.
--   * private.account_erase_contact(details): the change-history details with the person's phone and email values
--     replaced by "erased". private.account_history_erasure_ok(old, new) lets public.audit_events (append-only) take
--     exactly that one change, for a deleted account's own profile events, during its deletion; nothing else.
--   * public.my_account_deletion_finish(): stamps sign_in_closed_at once auth.users shows the ban, the placeholder
--     email and no authenticator factors.
--   * private.forbid_deleted_account_access(): a deleted account can never be given access again (membership turned
--     back on or added, portal account activated, invitation sent); account_unblock_allowed answers false for it.
--   * The profile audit trigger skips the erasure itself, so the audit history does not keep a copy of the erased
--     phone and email; the deletion is audited explicitly instead.
-- Additive (a table, functions, triggers; one trigger gains a WHEN condition; account_unblock_allowed gains one check;
-- private.prevent_modification gains one narrow exception for the history erasure above).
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
 * Change-history details with the person's phone and email values replaced by "erased" (owner decision 13). A profile
 * change records {"phone": {"from": …, "to": …}}; a value that is present (not empty) becomes "erased", an empty one
 * stays empty, every other key is kept as it is. Idempotent.
 */
create or replace function private.account_erase_contact(p_details jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_out jsonb := p_details;
  v_key text;
  v_val jsonb;
  v_side text;
begin
  if p_details is null or jsonb_typeof(p_details) <> 'object' then return p_details; end if;
  foreach v_key in array array['phone', 'email'] loop
    v_val := v_out -> v_key;
    continue when v_val is null;
    if jsonb_typeof(v_val) = 'object' then
      foreach v_side in array array['from', 'to'] loop
        if jsonb_typeof(v_val -> v_side) = 'string' and (v_val ->> v_side) <> '' then
          v_val := jsonb_set(v_val, array[v_side], '"erased"'::jsonb);
        end if;
      end loop;
      v_out := jsonb_set(v_out, array[v_key], v_val);
    elsif jsonb_typeof(v_val) = 'string' and (v_out ->> v_key) <> '' then
      v_out := jsonb_set(v_out, array[v_key], '"erased"'::jsonb);
    end if;
  end loop;
  return v_out;
end;
$$;
revoke all on function private.account_erase_contact(jsonb) from public, anon, authenticated;

/**
 * The one change public.audit_events (append-only) accepts: during a deletion (tlt.account_erasure names the person),
 * a profile event of that deleted account (entity user = that person) whose details become exactly
 * private.account_erase_contact of the old ones, every other column unchanged.
 */
create or replace function private.account_history_erasure_ok(p_old jsonb, p_new jsonb)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user text := nullif(current_setting('tlt.account_erasure', true), '');
begin
  if v_user is null or p_old ->> 'entity_type' is distinct from 'user' or p_old ->> 'entity_id' is distinct from v_user then
    return false;
  end if;
  if not exists (select 1 from private.account_deletions d where d.user_id::text = v_user) then return false; end if;
  -- Never a demo company's history (owner decisions 14 and 15).
  if exists (select 1 from public.companies c where c.id::text = p_old ->> 'company_id' and c.is_demo) then return false; end if;
  return (p_new - 'details') = (p_old - 'details')
     and (p_new -> 'details') = private.account_erase_contact(p_old -> 'details');
end;
$$;
revoke all on function private.account_history_erasure_ok(jsonb, jsonb) from public, anon, authenticated;

-- History stays append-only (unchanged from 20261120013000) apart from that one erasure.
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
  -- Delete my account (owner decision 13): a deleted person's earlier phone and email in their profile events become
  -- "erased"; the events stay.
  if tg_op = 'UPDATE' and tg_table_name = 'audit_events' then
    if private.account_history_erasure_ok(to_jsonb(old), to_jsonb(new)) then
      return new;
    end if;
  end if;
  raise exception '% rows are append-only and cannot be changed or deleted.', tg_table_name
    using errcode = '42501';
end;
$$;

/**
 * Why the caller may not delete their account, or null when they may. Codes: support_visit, platform_team, demo,
 * portal, only_owner. Internal; the public functions below call it for auth.uid() only. "demo": the person is working
 * inside a demo company right now and also has a real company (owner decisions 14 and 15): they switch to their own
 * company first. A sign-in whose only companies are demos may delete itself (owner decision 15; Apple's reviewer tests
 * with a demo login); a demo membership alone never refuses. Role previews are cookies on the app server, not
 * database state: the app refuses them before calling here.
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
  if exists (select 1 from public.companies c where c.id = private.current_company_id() and c.is_demo)
     and exists (select 1 from public.company_memberships m join public.companies r on r.id = m.company_id
                 where m.user_id = p_user and m.active and r.active and not r.is_demo) then
    return 'demo';
  end if;
  if exists (select 1 from public.portal_accounts a where a.user_id = p_user and a.status in ('invited', 'active')) then return 'portal'; end if;
  if exists (select 1 from private.account_only_owner_of(p_user)) then return 'only_owner'; end if;
  return null;
end;
$$;

/**
 * Active real companies where p_user is the only active owner (no other active owner who has not deleted their
 * account). A demo company never counts: Taviron staff give a demo left without an owner a new one (decision 14).
 */
create or replace function private.account_only_owner_of(p_user uuid)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.company_id
  from public.company_memberships m
  join public.companies c on c.id = m.company_id and c.active and not c.is_demo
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

/**
 * Whether THIS session proved who it is in the last 5 minutes (security review L1). Reads only the caller's own token
 * (auth.jwt() -> 'amr': each sign-in method of this session with its time), never auth.users.last_sign_in_at, which
 * any sign-in by the person anywhere refreshes (someone with users.manage scanning the person's sign-in QR code, for
 * example). For an account with a password, only the password or the account's own authenticator code (totp) counts;
 * a fresh QR code, email link or passkey sign-in alone does not. An account without a password (QR, passkey) counts
 * any method of this session. Not security definer: called only from the definer functions below (it reads
 * auth.users with their rights); not granted to anyone.
 */
create or replace function private.account_session_fresh(p_user uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from jsonb_array_elements(case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end) e
    where jsonb_typeof(e -> 'timestamp') = 'number'
      and to_timestamp((e ->> 'timestamp')::double precision) between now() - interval '5 minutes' and now() + interval '1 minute'
      and (e ->> 'method' in ('password', 'totp')
           or not exists (select 1 from auth.users u where u.id = p_user and coalesce(u.encrypted_password, '') <> '')))
$$;
revoke all on function private.account_session_fresh(uuid) from public, anon, authenticated;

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
begin
  if v_user is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  select * into v_deleted from private.account_deletions where user_id = v_user;
  if found then
    return jsonb_build_object('state', 'deleted', 'sign_in_closed', v_deleted.sign_in_closed_at is not null);
  end if;
  return jsonb_build_object(
    'state', 'active',
    'refusal', private.account_deletion_refusal(v_user),
    -- This session proved who it is in the last 5 minutes (private.account_session_fresh).
    'signed_in_recently', private.account_session_fresh(v_user),
    'has_password', exists (select 1 from auth.users u where u.id = v_user and coalesce(u.encrypted_password, '') <> ''),
    'has_authenticator', exists (select 1 from auth.mfa_factors f where f.user_id = v_user and f.status = 'verified' and f.factor_type = 'totp'),
    'has_two_step', exists (select 1 from auth.mfa_factors f where f.user_id = v_user and f.status = 'verified'),
    'needs_two_step', exists (select 1 from auth.mfa_factors f where f.user_id = v_user and f.status = 'verified') and not private.aal2(),
    'companies', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', c.name, 'role', m.role, 'demo', c.is_demo,
               'only_owner', m.company_id in (select private.account_only_owner_of(v_user)))
             order by c.is_demo, c.name)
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
  v_name text;
  v_active uuid[];
  v_all uuid[];
  v_demos uuid[];
  v_drivers_off uuid[];
  v_company uuid;
  v_owner uuid;
  v_notified integer := 0;
  v_erased integer := 0;
  v_upcoming integer;
  v_upcoming_all integer := 0;
  v_first date;
  v_loads text;
  v_rest text;
  v_notice text;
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
  -- This session, not any sign-in anywhere (security review L1).
  if not private.account_session_fresh(v_user) then
    raise exception '%', case
      when exists (select 1 from auth.mfa_factors f where f.user_id = v_user and f.status = 'verified' and f.factor_type = 'totp')
        then 'Enter a code from your authenticator app again to delete your account.'
      when exists (select 1 from auth.users u where u.id = v_user and coalesce(u.encrypted_password, '') <> '')
        then 'Enter your password again to delete your account.'
      else 'Sign in again, then delete your account within 5 minutes.' end
      using errcode = '42501';
  end if;

  select coalesce(nullif(trim(p.full_name), ''), nullif(trim(p.display_name), ''), 'A person') into v_name
  from public.profiles p where p.id = v_user;
  v_name := coalesce(v_name, 'A person');
  -- Real companies (v_active: access now, v_all: ever) and demo companies (v_demos: access now) apart: in a demo only the
  -- membership ends (owner decision 14).
  select coalesce(array_agg(distinct m.company_id) filter (where m.active and not c.is_demo), '{}'),
         coalesce(array_agg(distinct m.company_id) filter (where not c.is_demo), '{}'),
         coalesce(array_agg(distinct m.company_id) filter (where m.active and c.is_demo), '{}')
    into v_active, v_all, v_demos
  from public.company_memberships m join public.companies c on c.id = m.company_id
  where m.user_id = v_user;

  -- Every company access ends, demo memberships included (the records keep pointing at this person, so they stay under
  -- their name).
  update public.company_memberships set active = false where user_id = v_user and active;

  -- The person's driver records in real companies become inactive (owner decision 10), exactly as Fleet's "Mark
  -- inactive" does it (the same update, so the same triggers: the driver's change history, People kept in step as
  -- for any deactivation). Nothing else about the record changes; earlier and planned assignments stay as they are,
  -- as with any deactivation, and an owner can turn the record back on in Fleet. Demo drivers are sample data and stay.
  with off as (
    update public.drivers d set active = false
      from public.companies c
     where c.id = d.company_id and not c.is_demo and d.user_id = v_user and d.active
    returning d.company_id)
  select coalesce(array_agg(distinct off.company_id), '{}') into v_drivers_off from off;
  v_all := array(select distinct x from unnest(v_all || v_drivers_off) x);
  v_active := array(select distinct x from unnest(v_active || v_drivers_off) x);
  -- In real companies only: in a demo nothing changes but the membership (owner decisions 14 and 15).
  update public.membership_invitations i set status = 'declined', decided_at = now()
   where i.user_id = v_user and i.status = 'pending'
     and not exists (select 1 from public.companies c where c.id = i.company_id and c.is_demo);
  update private.signin_qr_codes set closed_at = now(), outcome = 'cancelled' where user_id = v_user and closed_at is null;

  -- The person's own details. The profile audit trigger is skipped for this one update, so the audit history keeps
  -- no copy of the erased phone and email; the name on record (full_name) stays with the company records.
  perform set_config('tlt.account_deletion', 'on', true);
  update public.profiles
     set email = private.deleted_account_email(v_user), display_name = '', phone = '', photo_updated_at = null, active_company_id = null
   where id = v_user;
  perform set_config('tlt.account_deletion', '', true);
  delete from private.profile_photos where user_id = v_user;
  -- Company-scoped settings and notices: real companies only; a demo's stay as they are (owner decisions 14 and 15).
  delete from public.user_preferences x where x.user_id = v_user
     and not exists (select 1 from public.companies c where c.id = x.company_id and c.is_demo);
  delete from public.user_accessibility where user_id = v_user;
  delete from public.comm_preferences x where x.user_id = v_user
     and not exists (select 1 from public.companies c where c.id = x.company_id and c.is_demo);
  delete from public.user_presence x where x.user_id = v_user
     and not exists (select 1 from public.companies c where c.id = x.company_id and c.is_demo);
  delete from public.comm_notifications x where x.user_id = v_user
     and not exists (select 1 from public.companies c where c.id = x.company_id and c.is_demo);
  delete from private.mfa_recovery_codes where user_id = v_user;
  delete from private.mfa_recovery_confirmations where user_id = v_user;
  delete from private.mfa_attempts where user_id = v_user;
  -- Push devices (APP1, migration 20261120024800, built in parallel): removed when that table is installed.
  if to_regclass('public.push_devices') is not null and exists (
       select 1 from information_schema.columns where table_schema = 'public' and table_name = 'push_devices' and column_name = 'user_id') then
    execute 'delete from public.push_devices where user_id = $1' using v_user;
  end if;

  insert into private.account_deletions (user_id, name, companies) values (v_user, v_name, v_all || v_demos);
  insert into private.security_events (user_id, event, detail)
  values (v_user, 'account.deleted', jsonb_build_object('companies', cardinality(v_all), 'demos', cardinality(v_demos)));

  -- Earlier phone and email values in the person's own profile events become "erased" (owner decision 13), in every
  -- real company; the events stay. Only events about this person's profile (entity user = this person), never anyone
  -- else's. A demo's history stays as it is (owner decisions 14 and 15).
  perform set_config('tlt.account_erasure', v_user::text, true);
  update public.audit_events e set details = private.account_erase_contact(e.details)
   where e.entity_type = 'user' and e.entity_id = v_user and (e.details ? 'phone' or e.details ? 'email')
     and e.details is distinct from private.account_erase_contact(e.details)
     and not exists (select 1 from public.companies c where c.id = e.company_id and c.is_demo);
  get diagnostics v_erased = row_count;
  perform set_config('tlt.account_erasure', '', true);

  foreach v_company in array v_all loop
    insert into public.audit_events (company_id, actor_id, action, entity_type, entity_id, summary, details)
    values (v_company, v_user, 'account.deleted', 'account', v_user, v_name || ' deleted their account',
            jsonb_build_object('records_kept', true, 'driver_inactive', v_company = any (v_drivers_off)));
  end loop;

  foreach v_company in array v_active loop
    -- Owner decision 16: where the driver record became inactive, the upcoming loads still assigned to it in this
    -- company (today onward on the company's business day; the load not canceled, not released, not delivered on a
    -- live ticket, its order not completed or canceled). Counted only; nothing is reassigned.
    v_upcoming := 0;
    v_first := null;
    if v_company = any (v_drivers_off) then
      select count(distinct l.id)::int, min(l.load_date) into v_upcoming, v_first
      from public.drivers d
      join public.dispatch_assignments a on a.company_id = d.company_id and a.driver_id = d.id and a.status = 'active'
      join public.order_loads l on l.id = a.load_id and l.company_id = a.company_id
      join public.orders o on o.id = l.order_id and o.company_id = l.company_id
      where d.company_id = v_company and d.user_id = v_user
        and l.status = 'planned' and l.released_at is null
        and l.load_date >= private.business_today(v_company)
        and o.status not in ('completed', 'canceled')
        and not (o.job_type = 'loads' and exists (
          select 1 from public.delivery_tickets t
          where t.company_id = l.company_id and t.load_id = l.id and t.status in ('submitted', 'needs_review', 'accepted')));
    end if;
    v_upcoming_all := v_upcoming_all + coalesce(v_upcoming, 0);
    v_loads := case when v_upcoming = 1 then '1 upcoming load is still assigned to them: reassign it on the Dispatch board. '
                    when v_upcoming > 1 then v_upcoming || ' upcoming loads are still assigned to them: reassign them on the Dispatch board. '
                    else '' end;
    -- A notice title holds 200 characters (private.comm_notify). The loads sentence is what the owner must act on, so
    -- it always fits: "Their work records stay with the company." is left out when it does not fit, then the name is
    -- shortened.
    v_rest := ' deleted their Taviron account. '
      || case when v_company = any (v_drivers_off) then 'Their driver record is now inactive. ' else '' end
      || v_loads;
    v_notice := v_name || v_rest || 'Their work records stay with the company.';
    if length(v_notice) > 200 then
      v_rest := rtrim(v_rest);
      v_notice := case when length(v_name || v_rest) <= 200 then v_name || v_rest
                       else rtrim(left(v_name, 199 - length(v_rest))) || '…' || v_rest end;
    end if;
    for v_owner in
      select m.user_id from public.company_memberships m
      where m.company_id = v_company and m.active and m.role = 'owner' and m.user_id <> v_user
        and not exists (select 1 from private.account_deletions d where d.user_id = m.user_id)
    loop
      perform private.comm_notify(v_company, v_owner, 'membership', v_notice,
        case when v_upcoming > 0 then '/dispatch?date=' || v_first::text else '/employees?view=access' end);
      v_notified := v_notified + 1;
    end loop;
  end loop;

  -- Demo companies (owner decisions 14 and 15, a demo-only sign-in included): nothing in the demo changes (no event,
  -- no notice). The Taviron team's log says the membership
  -- ended, and when the demo has no owner left, that staff give it a new one.
  foreach v_company in array v_demos loop
    perform private.platform_log('demo_member_deleted_account', 'company', v_company::text,
      case when exists (select 1 from public.company_memberships m where m.company_id = v_company and m.active and m.role = 'owner')
           then 'A member deleted their Taviron account; their demo access ended.'
           else 'The demo''s only owner deleted their Taviron account: the demo has no owner now. Give it a new owner.' end,
      jsonb_build_object('no_owner', not exists (select 1 from public.company_memberships m
                                                 where m.company_id = v_company and m.active and m.role = 'owner')));
  end loop;

  return jsonb_build_object('already', false, 'companies', cardinality(v_all), 'demos', cardinality(v_demos),
                            'owners_notified', v_notified, 'drivers_inactive', cardinality(v_drivers_off),
                            'history_erased', v_erased, 'upcoming_loads', v_upcoming_all);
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
