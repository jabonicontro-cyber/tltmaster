-- =============================================================================
-- Lock-screen notifications for the Taviron store app (master plan APP1, owner decisions 2026-11-27).
--
-- A push is one more way to deliver an in-app notice that already exists (public.comm_notifications, created by
-- private.comm_notify from Communications and from the dispatch notice triggers 20261114000500, 20261120011400,
-- 20261120024600). It is never a second notification system: nothing here decides who is told about what.
--
-- What is pushed (v1, owner 2026-11-27):
--   * the dispatch updates My Day shows: a new load, its date or time changed, its truck changed, a stop added, and an
--     assignment canceled (owner decision 11, 2026-11-27: "Assignment canceled: Tue Dec 2, 6:00 AM");
--   * critical alerts addressed to the person;
--   * messages to the person from dispatch (the author holds dispatch.view in that company).
-- What the lock screen shows: only the kind of update and the time ("Load changed: Tue Dec 2, 6:00 AM",
-- "New message from dispatch"). The outbox stores only a kind, a time label, a count and a deep-link path, each
-- checked by a constraint, so a customer name, an address, message text or an id cannot be stored in it at all. The
-- path is a fixed list (My Day, My jobs, Communications, one conversation or one alert); the conversation and alert
-- ids in it are never shown, they only open the right screen after unlock and sign-in.
--
-- Safety: while a driver is on an active delivery (private.comm_work_status), and during their quiet hours, a push is
-- held, as Communications holds message notices; once the delivery is over (and quiet hours have ended) the person gets
-- ONE catch-up push ("3 updates waiting"), not each one. A held notice already read in the app is not counted. The
-- company setting "delivery_notifications = notice" turns the hold off, as it does for messages. Critical alerts are
-- never held (Communications rule: critical ignores mutes, quiet hours and the delivery hold).
--
-- Tables:
--   * public.push_devices    one row per phone token, owned by one sign-in (not by a company: a person's phone).
--                            Row-level security: a person reads only their own rows, and never the token column.
--                            Written only through push_register_device / push_unregister_device.
--   * private.push_outbox    one row per notice to push (unique per person and notice: an alert or a message pushes
--                            at most once per person, a resolution or priority change of the same alert never again).
--   * private.push_deliveries one row per outbox row and phone (primary key): a notice reaches a phone at most once.
--                            A send whose result never came back is not repeated (at most once, never twice).
-- iPhones are sent to directly through Apple (APNs), Android phones through Firebase (FCM) (owner 2026-11-27).
-- Sending (src/server/push/) runs with the service role only: public.push_claim, public.push_report and
-- public.push_housekeeping cannot be called by signed-in people.
--
-- Demo companies (companies.is_demo) never queue or send a push (intentional difference, DEMO_TENANTS §2). Taviron
-- support visits never register a phone and never receive a company's pushes (they are not memberships).
--
-- Additive: new tables, functions and one trigger on public.comm_notifications. Works with the code before and after
-- it. Nothing is sent until the owner adds Apple's push key (iPhone) or the Firebase service account (Android)
-- (docs/COMPANION_APP.md §7a).
-- Reversible: supabase/rollbacks/20261120024800_push_devices.down.sql
-- =============================================================================

create table public.push_devices (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users (id) on delete cascade,
  token           text not null unique check (length(token) between 32 and 1024 and token ~ '^[A-Za-z0-9_:.-]+$'),
  platform        text not null check (platform in ('ios', 'android')),
  created_at      timestamptz not null default clock_timestamp(),
  last_seen_at    timestamptz not null default clock_timestamp(),
  disabled_at     timestamptz,
  disabled_reason text check (disabled_reason in ('signed_out', 'unregistered', 'replaced')),
  check ((disabled_at is null) = (disabled_reason is null))
);
create index push_devices_user_idx on public.push_devices (user_id) where disabled_at is null;

alter table public.push_devices enable row level security;
revoke all on public.push_devices from public, anon, authenticated;
-- Never the token: the phone already has it and nobody else needs it.
grant select (id, user_id, platform, created_at, last_seen_at, disabled_at, disabled_reason) on public.push_devices to authenticated;
grant all on public.push_devices to service_role;
create policy push_devices_own on public.push_devices for select to authenticated using (user_id = (select auth.uid()));

-- Kinds a push can be. The words for each are fixed in src/lib/push.ts.
create table private.push_outbox (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies (id),
  user_id         uuid not null,
  notification_id uuid references public.comm_notifications (id) on delete cascade,
  dedupe_key      text not null check (dedupe_key ~ '^(alert|msg|catchup):[0-9a-f-]{36}$'),
  kind            text not null check (kind in ('load_new', 'load_changed', 'truck_changed', 'stop_added', 'load_canceled', 'message', 'critical', 'catch_up')),
  -- "Tue Dec 2, 6:00 AM" or "Tue Dec 2", or nothing. No other text can be stored.
  time_label      text not null default '' check (time_label = '' or time_label ~ '^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12][0-9]|3[01])(, ([1-9]|1[0-2]):[0-5][0-9] (AM|PM))?$'),
  item_count      integer not null default 1 check (item_count between 1 and 999),
  path            text not null check (path ~ '^/(driver|maintenance/my-jobs|communications|communications/(c|alerts)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
  critical        boolean not null default false,
  state           text not null default 'queued' check (state in ('queued', 'held', 'superseded', 'expired')),
  hold_reason     text check (hold_reason in ('active_delivery', 'quiet_hours')),
  hold_until      timestamptz,
  created_at      timestamptz not null default clock_timestamp(),
  released_at     timestamptz,
  check ((state = 'held') = (hold_reason is not null)),
  check (kind <> 'catch_up' or notification_id is null),
  unique (company_id, user_id, dedupe_key),
  foreign key (company_id, user_id) references public.company_memberships (company_id, user_id) on delete cascade
);
create index push_outbox_held_idx on private.push_outbox (company_id, user_id) where state = 'held';
create index push_outbox_created_idx on private.push_outbox (created_at);

create table private.push_deliveries (
  outbox_id       uuid not null references private.push_outbox (id) on delete cascade,
  device_id       uuid not null references public.push_devices (id) on delete cascade,
  id              uuid not null unique default gen_random_uuid(),
  status          text not null default 'pending' check (status in ('pending', 'sending', 'retry', 'sent', 'failed', 'canceled', 'expired')),
  attempts        integer not null default 0,
  next_attempt_at timestamptz not null default clock_timestamp(),
  lease_until     timestamptz,
  last_error      text check (last_error ~ '^[A-Z_]{1,40}$'),
  created_at      timestamptz not null default clock_timestamp(),
  finished_at     timestamptz,
  primary key (outbox_id, device_id)
);
create index push_deliveries_due_idx on private.push_deliveries (next_attempt_at) where status in ('pending', 'retry');
create index push_deliveries_device_idx on private.push_deliveries (device_id) where status in ('pending', 'retry', 'sending');

alter table private.push_outbox enable row level security;
alter table private.push_deliveries enable row level security;
revoke all on private.push_outbox, private.push_deliveries from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Registering a phone (the signed-in person, from the native app)
-- -----------------------------------------------------------------------------

/**
 * Register this phone's push token for the signed-in person (or refresh it). A token that belonged to another sign-in
 * (a shared phone, someone else signed in before) moves to this person: anything still waiting for the earlier person on
 * that phone is canceled, so it never shows on the new person's lock screen. At most 10 active phones per person; the
 * longest unused one is retired. Refused for a Taviron support visit and without an active membership.
 */
create or replace function public.push_register_device(p_token text, p_platform text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user  uuid := auth.uid();
  v_token text := trim(coalesce(p_token, ''));
  v_prev  public.push_devices%rowtype;
  v_id    uuid;
begin
  if v_user is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if private.support_company() is not null then
    raise exception 'Taviron support cannot turn on notifications for a company.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.company_memberships m where m.user_id = v_user and m.active
                 and (m.access_ends_at is null or m.access_ends_at > now())) then
    raise exception 'Notifications need an active sign-in with a company.' using errcode = '42501';
  end if;
  if p_platform is null or p_platform not in ('ios', 'android') then
    raise exception 'Unknown phone type.' using errcode = '22023';
  end if;
  -- An iPhone gives Apple's device token (hex); an Android phone a Firebase registration token.
  if length(v_token) not between 32 and 1024 or v_token !~ '^[A-Za-z0-9_:.-]+$'
     or (p_platform = 'ios' and v_token !~ '^[0-9a-fA-F]{64,200}$') then
    raise exception 'This phone did not give a valid notification token.' using errcode = '22023';
  end if;

  select * into v_prev from public.push_devices where token = v_token for update;
  if found and v_prev.user_id <> v_user then
    update private.push_deliveries set status = 'canceled', finished_at = clock_timestamp()
     where device_id = v_prev.id and status in ('pending', 'retry');
    update public.push_devices set user_id = v_user, platform = p_platform, created_at = clock_timestamp(),
      last_seen_at = clock_timestamp(), disabled_at = null, disabled_reason = null
     where id = v_prev.id;
    v_id := v_prev.id;
  elsif found then
    update public.push_devices set platform = p_platform, last_seen_at = clock_timestamp(), disabled_at = null, disabled_reason = null
     where id = v_prev.id;
    v_id := v_prev.id;
  else
    insert into public.push_devices (user_id, token, platform) values (v_user, v_token, p_platform)
    on conflict (token) do nothing
    returning id into v_id;
    if v_id is null then
      raise exception 'Try again.' using errcode = '40001';
    end if;
  end if;

  -- Ten phones at most: the longest unused ones beyond that are retired.
  with extra as (
    select id from public.push_devices where user_id = v_user and disabled_at is null
     order by last_seen_at desc offset 10)
  update public.push_devices d set disabled_at = clock_timestamp(), disabled_reason = 'replaced'
    from extra where d.id = extra.id;
  update private.push_deliveries x set status = 'canceled', finished_at = clock_timestamp()
    from public.push_devices d
   where d.id = x.device_id and d.user_id = v_user and d.disabled_at is not null and x.status in ('pending', 'retry');
  -- Retired phones are not kept for ever: at most 10 turned-off rows per person (their deliveries go with them).
  delete from public.push_devices d
   where d.user_id = v_user and d.disabled_at is not null
     and d.id not in (select k.id from public.push_devices k where k.user_id = v_user and k.disabled_at is not null
                       order by k.disabled_at desc limit 10);

  return jsonb_build_object('device', v_id);
end;
$$;

/** Stop pushes to this phone for the signed-in person (sign-out). Another person's token is left alone. */
create or replace function public.push_unregister_device(p_token text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  update public.push_devices set disabled_at = coalesce(disabled_at, clock_timestamp()), disabled_reason = coalesce(disabled_reason, 'signed_out')
   where token = trim(coalesce(p_token, '')) and user_id = auth.uid()
  returning id into v_id;
  if v_id is null then return false; end if;
  update private.push_deliveries set status = 'canceled', finished_at = clock_timestamp()
   where device_id = v_id and status in ('pending', 'retry');
  return true;
end;
$$;

-- -----------------------------------------------------------------------------
-- From a notice to the outbox (the single source: public.comm_notifications)
-- -----------------------------------------------------------------------------

/** "Tue Dec 2, 6:00 AM": a load's day and start time, the only detail a dispatch push carries. */
create or replace function private.push_time_label(p_company uuid, p_load uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select to_char(l.load_date, 'Dy Mon FMDD') || ', ' || to_char(l.start_time, 'FMHH12:MI AM')
                     from public.order_loads l where l.id = p_load and l.company_id = p_company), '')
$$;

/** Queue the notice's delivery to each active phone of its person. */
create or replace function private.push_queue_deliveries(p_outbox uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  insert into private.push_deliveries (outbox_id, device_id)
  select o.id, d.id from private.push_outbox o
  join public.push_devices d on d.user_id = o.user_id and d.disabled_at is null
  where o.id = p_outbox and o.state = 'queued'
  on conflict (outbox_id, device_id) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

/**
 * AFTER INSERT on public.comm_notifications: decide whether this notice is one of the kinds pushed in v1 and queue it,
 * or hold it (active delivery, quiet hours). Never stops the notice itself: any failure here is logged as a warning and
 * the notice is kept. Acts on the notice's own company and person only.
 */
create or replace function private.push_from_notification()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alert  public.alerts%rowtype;
  v_kind   text;
  v_label  text := '';
  v_path   text;
  v_key    text;
  v_hold   text;
  v_until  timestamptz;
  v_id     uuid;
begin
  -- Nobody to push to: most notices stop here.
  if not exists (select 1 from public.push_devices d where d.user_id = new.user_id and d.disabled_at is null) then
    return null;
  end if;
  -- Demo companies never queue or send anything (DEMO_TENANTS §2).
  if exists (select 1 from public.companies c where c.id = new.company_id and (c.is_demo or not c.active)) then
    return null;
  end if;
  if not exists (select 1 from public.company_memberships m where m.company_id = new.company_id and m.user_id = new.user_id and m.active
                 and (m.access_ends_at is null or m.access_ends_at > now())) then
    return null;
  end if;

  begin
    if new.category = 'alert' and new.source_id is not null then
      select * into v_alert from public.alerts a where a.id = new.source_id and a.company_id = new.company_id;
      if not found then return null; end if;
      v_key := 'alert:' || v_alert.id;
      if new.critical then
        v_kind := 'critical';
        v_path := '/communications/alerts/' || v_alert.id;
      else
        v_kind := case v_alert.event_type
          when 'dispatch.assignment_new' then 'load_new'
          when 'dispatch.assignment_changed' then 'load_changed'
          when 'dispatch.assignment_truck' then 'truck_changed'
          when 'dispatch.stop_added' then 'stop_added'
          -- "Your assignment on … was canceled" (20261105000300, 20261120011400; silent for a truck-only swap).
          when 'dispatch.assignment_canceled' then 'load_canceled' end;
        if v_kind is null then return null; end if;
        -- Only the notice that announces the update; a later priority change or resolution of it is not news on a lock screen.
        if exists (select 1 from public.alert_events e where e.alert_id = v_alert.id and e.company_id = new.company_id
                   and e.kind in ('priority_changed', 'resolved')) then
          return null;
        end if;
        v_path := '/driver';
        if v_alert.entity_type = 'load' and v_alert.entity_id is not null then
          v_label := private.push_time_label(new.company_id, v_alert.entity_id);
        end if;
      end if;
    elsif new.category in ('direct', 'group', 'channel') and new.source_id is not null then
      -- Messages from dispatch only: the author holds dispatch.view in this company.
      if not exists (
        select 1 from public.messages g
        join public.company_memberships m on m.company_id = g.company_id and m.user_id = g.author_id and m.active
        join public.role_permissions rp on rp.company_id = m.company_id and rp.role = m.role and rp.permission = 'dispatch.view'
        where g.id = new.source_id and g.company_id = new.company_id and g.author_id <> new.user_id) then
        return null;
      end if;
      v_kind := case when new.critical then 'critical' else 'message' end;
      v_key := 'msg:' || new.source_id;
      v_path := case when new.conversation_id is not null then '/communications/c/' || new.conversation_id else '/communications' end;
    else
      return null;
    end if;

    -- The same hold as the in-app notice, extended to dispatch updates while driving. Critical is never held.
    if not new.critical then
      if new.state = 'deferred' then
        v_hold := new.deferred_reason;
        v_until := new.release_at;
      elsif private.comm_work_status(new.company_id, new.user_id) = 'active_delivery'
            and (private.comm_settings_of(new.company_id)).delivery_notifications = 'defer' then
        v_hold := 'active_delivery';
      end if;
    end if;

    insert into private.push_outbox (company_id, user_id, notification_id, dedupe_key, kind, time_label, path, critical, state, hold_reason, hold_until)
    values (new.company_id, new.user_id, new.id, v_key, v_kind, coalesce(v_label, ''), v_path, new.critical,
            case when v_hold is null then 'queued' else 'held' end, v_hold, v_until)
    on conflict (company_id, user_id, dedupe_key) do nothing
    returning id into v_id;
    if v_id is not null and v_hold is null then
      perform private.push_queue_deliveries(v_id);
    end if;
  exception when others then
    raise warning 'push: notice % was not queued (%)', new.id, sqlstate;
  end;
  return null;
end;
$$;

drop trigger if exists push_from_notification on public.comm_notifications;
create trigger push_from_notification after insert on public.comm_notifications
  for each row execute function private.push_from_notification();

-- -----------------------------------------------------------------------------
-- Catch-up after a hold, and housekeeping
-- -----------------------------------------------------------------------------

/**
 * Held pushes whose hold is over become ONE catch-up push per person and company ("3 updates waiting"); notices the
 * person already read in the app (or released there as a catch-up) are not counted, and with none left nothing is sent.
 * Rows are locked (skip locked), so two senders never release the same hold twice. Holds older than a day expire.
 */
create or replace function private.push_release_holds()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  r       record;
  v_n     integer := 0;
  v_count integer;
  v_kinds text[];
  v_id    uuid;
begin
  update private.push_outbox set state = 'expired', hold_reason = null, released_at = clock_timestamp()
   where state = 'held' and created_at < clock_timestamp() - interval '24 hours';

  for r in select distinct o.company_id, o.user_id from private.push_outbox o where o.state = 'held' loop
    continue when exists (select 1 from private.push_outbox o where o.company_id = r.company_id and o.user_id = r.user_id
                           and o.state = 'held' and o.hold_reason = 'quiet_hours' and coalesce(o.hold_until, '-infinity') > now());
    continue when exists (select 1 from private.push_outbox o where o.company_id = r.company_id and o.user_id = r.user_id
                           and o.state = 'held' and o.hold_reason = 'active_delivery')
              and private.comm_work_status(r.company_id, r.user_id) = 'active_delivery';
    with mine as (
      select o.id from private.push_outbox o where o.company_id = r.company_id and o.user_id = r.user_id and o.state = 'held'
      for update skip locked),
    done as (
      update private.push_outbox o set state = 'superseded', hold_reason = null, released_at = clock_timestamp()
        from mine where o.id = mine.id
      returning o.notification_id, o.kind)
    select count(*) filter (where n.id is not null and n.read_at is null and n.state <> 'superseded'),
           array_agg(distinct done.kind)
      into v_count, v_kinds
      from done left join public.comm_notifications n on n.id = done.notification_id;
    continue when coalesce(v_count, 0) = 0;
    v_id := gen_random_uuid();
    insert into private.push_outbox (id, company_id, user_id, dedupe_key, kind, item_count, path)
    values (v_id, r.company_id, r.user_id, 'catchup:' || v_id, 'catch_up', least(v_count, 999),
            case when v_kinds <@ array['message']::text[] then '/communications' else '/driver' end);
    v_n := v_n + private.push_queue_deliveries(v_id);
  end loop;
  return v_n;
end;
$$;

/** Retention and stale work: sends nothing. Waiting deliveries older than 6 hours are not news any more. */
create or replace function public.push_housekeeping()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_stale integer;
  v_lost integer;
  v_old integer;
begin
  -- A send whose result never came back is not repeated: at most once per phone.
  update private.push_deliveries set status = 'failed', last_error = 'NO_REPORT', lease_until = null, finished_at = clock_timestamp()
   where status = 'sending' and lease_until < clock_timestamp();
  get diagnostics v_lost = row_count;
  update private.push_deliveries x set status = 'expired', finished_at = clock_timestamp()
    from private.push_outbox o
   where o.id = x.outbox_id and x.status in ('pending', 'retry') and o.created_at < clock_timestamp() - interval '6 hours';
  get diagnostics v_stale = row_count;
  delete from private.push_outbox where created_at < clock_timestamp() - interval '30 days';
  -- Phones turned off more than 30 days ago (signed out, replaced, token dead) are removed with their deliveries.
  delete from public.push_devices where disabled_at < clock_timestamp() - interval '30 days';
  get diagnostics v_old = row_count;
  return jsonb_build_object('lost', v_lost, 'expired', v_stale, 'removed', v_old);
end;
$$;

-- -----------------------------------------------------------------------------
-- Sending (the server's service role only)
-- -----------------------------------------------------------------------------

/**
 * Release finished holds, then claim up to p_limit due deliveries (skip locked) for two minutes, for the phone types
 * whose keys the server has (p_platforms: 'ios' through Apple, 'android' through Firebase). Returns what the
 * sender needs: the phone token and the kind, time label, count and path. Deliveries whose phone was turned off, moved
 * to another person, whose membership ended or whose company became a demo are canceled instead.
 */
create or replace function public.push_claim(p_limit integer default 100, p_platforms text[] default array['ios', 'android'])
returns table (delivery_id uuid, token text, platform text, kind text, time_label text, item_count integer, path text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.push_release_holds();
  perform public.push_housekeeping();
  update private.push_deliveries x set status = 'canceled', finished_at = clock_timestamp()
    from private.push_outbox o, public.push_devices d
   where o.id = x.outbox_id and d.id = x.device_id and x.status in ('pending', 'retry')
     and (d.disabled_at is not null or d.user_id <> o.user_id
          or not exists (select 1 from public.company_memberships m where m.company_id = o.company_id and m.user_id = o.user_id and m.active
                         and (m.access_ends_at is null or m.access_ends_at > now()))
          or exists (select 1 from public.companies c where c.id = o.company_id and (c.is_demo or not c.active)));
  return query
  with due as (
    select x.id from private.push_deliveries x
     join public.push_devices d on d.id = x.device_id
     where x.status in ('pending', 'retry') and x.next_attempt_at <= clock_timestamp()
       and d.platform = any (coalesce(p_platforms, '{}'::text[]))
     order by x.next_attempt_at, x.created_at
     limit greatest(least(coalesce(p_limit, 100), 500), 0)
     for update of x skip locked)
  update private.push_deliveries x set status = 'sending', attempts = x.attempts + 1, lease_until = clock_timestamp() + interval '2 minutes'
    from due, private.push_outbox o, public.push_devices d
   where x.id = due.id and o.id = x.outbox_id and d.id = x.device_id
  returning x.id, d.token, d.platform, o.kind, o.time_label, o.item_count, o.path;
end;
$$;

/**
 * Record what the push service said: [{ "id": <delivery>, "outcome": "sent" | "retry" | "failed" | "unregistered",
 * "error": "UNREGISTERED" }]. "unregistered" turns that phone off (the token is dead). A retry waits 30 s, 1, 2, 4 min;
 * the fifth failure is final. Only deliveries still being sent are changed, so a late or repeated report changes nothing.
 */
create or replace function public.push_report(p_results jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  r      jsonb;
  v_n    integer := 0;
  v_dev  uuid;
  v_err  text;
  v_out  text;
  v_tries integer;
begin
  if jsonb_typeof(p_results) <> 'array' then raise exception 'A list of results is needed.' using errcode = '22023'; end if;
  for r in select * from jsonb_array_elements(p_results) loop
    continue when coalesce(r ->> 'id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
    v_out := r ->> 'outcome';
    v_err := upper(coalesce(r ->> 'error', ''));
    if v_err !~ '^[A-Z_]{1,40}$' then v_err := null; end if;
    select device_id, attempts into v_dev, v_tries from private.push_deliveries
     where id = (r ->> 'id')::uuid and status = 'sending' for update;
    continue when not found;
    if v_out = 'sent' then
      update private.push_deliveries set status = 'sent', lease_until = null, last_error = null, finished_at = clock_timestamp() where id = (r ->> 'id')::uuid;
    elsif v_out = 'retry' and v_tries < 5 then
      update private.push_deliveries set status = 'retry', lease_until = null, last_error = v_err,
        next_attempt_at = clock_timestamp() + make_interval(secs => 30 * power(2, v_tries - 1)) where id = (r ->> 'id')::uuid;
    elsif v_out = 'unregistered' then
      update private.push_deliveries set status = 'failed', lease_until = null, last_error = coalesce(v_err, 'UNREGISTERED'), finished_at = clock_timestamp() where id = (r ->> 'id')::uuid;
      update public.push_devices set disabled_at = coalesce(disabled_at, clock_timestamp()), disabled_reason = coalesce(disabled_reason, 'unregistered') where id = v_dev;
      update private.push_deliveries set status = 'canceled', finished_at = clock_timestamp() where device_id = v_dev and status in ('pending', 'retry');
    else
      update private.push_deliveries set status = 'failed', lease_until = null, last_error = coalesce(v_err, 'FAILED'), finished_at = clock_timestamp() where id = (r ->> 'id')::uuid;
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

-- Rights: people register and unregister their own phone; only the server's service role sends.
revoke all on function public.push_register_device(text, text), public.push_unregister_device(text) from public, anon;
grant execute on function public.push_register_device(text, text), public.push_unregister_device(text) to authenticated;
revoke all on function public.push_claim(integer, text[]), public.push_report(jsonb), public.push_housekeeping() from public, anon, authenticated;
grant execute on function public.push_claim(integer, text[]), public.push_report(jsonb), public.push_housekeeping() to service_role;
revoke all on function private.push_time_label(uuid, uuid), private.push_queue_deliveries(uuid), private.push_from_notification(),
  private.push_release_holds() from public, anon, authenticated;
