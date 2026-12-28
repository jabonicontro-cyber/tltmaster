-- =============================================================================
-- Learned trip times per pit and job site (CYC1, owner decisions 2026-12-28).
--
-- Taviron learns how long a round trip really takes from each pit (the pickup location) to each job site, in four
-- parts, from the Arrived / Left times drivers already record on My Day (load_stop_times, B111; tapped, sent later or
-- recorded by the phone) and the load's truck (dispatch_assignments). Nothing new is tapped and nothing new is tracked:
--   * load       = Left the pickup - Arrived at the pickup
--   * drive_out  = Arrived at the site - Left the pickup
--   * unload     = Left the site - Arrived at the site
--   * drive_back = the same truck's next Arrived at the same pickup - Left the site (within 6 hours)
-- The pit is the pickup stop's recorded location, else the order's pickup (orders.pickup_location_id). The job site is
-- the order's saved site, else its typed address. Orders run as trucks for the day (one load row for many trips) and
-- freight stops are not learned from.
--
-- Rules (owner 2026-12-28): the last 90 days, at most the 50 most recent times per part; a part over 6 hours, under one
-- minute or with a tap missing is left out; the typical time is the median; a part is used only after at least 5 real
-- trips for that pit and site (below that it is null: "not enough trips yet", never an invented time). The round trip
-- is the sum of the four typical parts, only when all four have 5 trips. Everything is an estimate and is labelled so.
--
-- Running-late notes (owner 2026-12-28): when a truck is longer than usual + the company's setting (default 30 minutes,
-- 10 to 180, Settings -> Dispatch rules, settings.manage, audited) in the part it is in now, dispatch (dispatch.edit) gets
-- one quiet note through the alert system (dispatch.running_late, informational; a company may raise it to Action
-- required, never Critical). One note per load and part, never repeated (trip_late_notes); it is resolved when that part
-- ends. The check runs while people use Dispatch, the Command Center and Communications (throttled to every 2 minutes per
-- company), and every 5 minutes when pg_cron is installed. Nothing here assigns, moves, blocks or changes a load.
--
-- Reads: dispatch.view, limited to the orders of the caller's bases. Additive. Reversible:
-- supabase/rollbacks/20261120027800_trip_times.down.sql
-- =============================================================================

create table public.trip_time_settings (
  company_id    uuid primary key default private.current_company_id() references public.companies (id),
  late_minutes  integer not null default 30 check (late_minutes between 10 and 180),
  updated_by    uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at    timestamptz not null default now()
);

create table public.trip_late_notes (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies (id),
  load_id        uuid not null,
  part           text not null check (part in ('load', 'drive_out', 'unload', 'drive_back')),
  title          text not null check (length(title) <= 200),
  started_at     timestamptz not null,
  usual_minutes  integer not null,
  trips          integer not null,
  minutes_over   integer not null,
  alert_id       uuid,
  raised_at      timestamptz not null default now(),
  cleared_at     timestamptz,
  unique (load_id, part),
  foreign key (company_id, load_id) references public.order_loads (company_id, id) on delete cascade
);
create index trip_late_notes_open on public.trip_late_notes (company_id) where cleared_at is null;

create table public.trip_late_runs (
  company_id  uuid primary key references public.companies (id) on delete cascade,
  ran_at      timestamptz not null default now()
);

create trigger trip_time_settings_audit after insert or update or delete on public.trip_time_settings
  for each row execute function private.audit_row_change('trip_time_settings');
create trigger a_company_guard before update of company_id on public.trip_time_settings for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.trip_late_notes for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.trip_late_runs for each row execute function private.forbid_company_change();

alter table public.trip_time_settings enable row level security;
alter table public.trip_late_notes enable row level security;
alter table public.trip_late_runs enable row level security;
revoke all on public.trip_time_settings, public.trip_late_notes, public.trip_late_runs from anon, authenticated;
grant select on public.trip_time_settings, public.trip_late_notes, public.trip_late_runs to authenticated;
grant all on public.trip_time_settings, public.trip_late_notes, public.trip_late_runs to service_role;

create policy trip_time_settings_read on public.trip_time_settings for select to authenticated
  using (company_id = (select private.current_company_id()));
create policy trip_late_notes_read on public.trip_late_notes for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('dispatch.view')));
-- Dispatch bases: a dispatcher limited to some bases reads only the notes of loads they may see (order_loads is
-- itself limited to the orders of the caller's bases, order_loads_base_access); the same pattern as the load tables.
create policy trip_late_notes_base_access on public.trip_late_notes as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or exists (select 1 from public.order_loads l where l.id = load_id));
create policy trip_late_runs_read on public.trip_late_runs for select to authenticated
  using (company_id = (select private.current_company_id()));

insert into public.alert_event_types (code, category, label, min_priority, default_priority, default_ack_scope, default_escalation_minutes)
values ('dispatch.running_late', 'dispatch', 'A truck is taking longer than usual on a trip', 'informational', 'informational', 'any', 60)
on conflict (code) do nothing;

-- -----------------------------------------------------------------------------
-- Learning
-- -----------------------------------------------------------------------------

/** The job site's key: the saved site, else the typed address (lower case); null when the order has neither. */
create or replace function private.trip_site_key(p_site uuid, p_label text, p_line1 text, p_city text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_site is not null then p_site::text
    when nullif(btrim(coalesce(nullif(btrim(p_line1), ''), p_label, '')), '') is null then null
    else 'addr:' || lower(btrim(coalesce(nullif(btrim(p_line1), ''), p_label))) || '|' || lower(btrim(coalesce(p_city, '')))
  end
$$;

/** "35 min", "1 h", "1 h 40 min". */
create or replace function private.trip_minutes_label(p integer)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when p is null then '' when p < 60 then p || ' min'
              when p % 60 = 0 then (p / 60) || ' h' else (p / 60) || ' h ' || (p % 60) || ' min' end
$$;

/**
 * Each load's recorded pickup and site times with its pit, job site and truck (the company's regular loads; canceled
 * loads, trucks-for-the-day orders and freight stops left out). p_visible: only orders of the caller's bases.
 */
create or replace function private.trip_legs(p_company uuid, p_since timestamptz, p_visible boolean)
returns table (load_id uuid, order_id uuid, load_date date, starts_at timestamptz, truck_id uuid, pit_id uuid,
               site_key text, site_name text, pa timestamptz, pd timestamptz, sa timestamptz, sd timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select l.id, l.order_id, l.load_date, l.starts_at, a.truck_id,
         coalesce(p.location_id, o.pickup_location_id),
         private.trip_site_key(o.site_id, o.site_label, o.site_line1, o.site_city),
         nullif(concat_ws(', ', nullif(btrim(coalesce(cs.label, '')), ''), nullif(btrim(coalesce(nullif(o.site_label, ''), o.site_line1, '')), ''),
                          nullif(btrim(coalesce(o.site_city, '')), '')), ''),
         p.arrived_at, p.departed_at, s.arrived_at, s.departed_at
  from public.order_loads l
  join public.orders o on o.id = l.order_id and o.company_id = l.company_id
  left join public.customer_sites cs on cs.id = o.site_id and cs.company_id = o.company_id
  join public.load_stop_times p on p.load_id = l.id and p.stop = 'pickup'
  left join public.load_stop_times s on s.load_id = l.id and s.stop = 'site'
  left join lateral (select x.truck_id from public.dispatch_assignments x
                     where x.load_id = l.id and x.status = 'active' order by x.created_at desc limit 1) a on true
  where l.company_id = p_company and l.status <> 'canceled' and o.job_type = 'loads'
    and p.arrived_at >= p_since
    and (not p_visible or private.order_base_ok(o))
$$;

/** Every usable part time of the period: one row per load and part (outliers and missing taps left out). */
create or replace function private.trip_part_samples(p_company uuid, p_visible boolean)
returns table (load_id uuid, pit_id uuid, site_key text, site_name text, part text, minutes numeric, at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with legs as (
    select g.*, lead(g.pa) over w as next_pa, lead(g.pit_id) over w as next_pit
    from private.trip_legs(p_company, now() - interval '90 days', p_visible) g
    window w as (partition by g.truck_id order by g.pa)
  )
  select g.load_id, g.pit_id, g.site_key, g.site_name, v.part, v.minutes, g.pa
  from legs g
  cross join lateral (values
    ('load', extract(epoch from g.pd - g.pa) / 60),
    ('drive_out', extract(epoch from g.sa - g.pd) / 60),
    ('unload', extract(epoch from g.sd - g.sa) / 60),
    ('drive_back', case when g.truck_id is not null and g.next_pit = g.pit_id and g.next_pa > g.sd
                             and g.next_pa <= g.sd + interval '6 hours' then extract(epoch from g.next_pa - g.sd) / 60 end)
  ) v(part, minutes)
  where g.pit_id is not null and g.site_key is not null and v.minutes is not null and v.minutes >= 1 and v.minutes <= 360
$$;

/**
 * Typical times per pit and job site: per part the number of trips and the median of the 50 most recent (null under 5
 * trips), and the round trip when all four parts have 5 trips.
 */
create or replace function private.trip_pairs(p_company uuid, p_visible boolean)
returns table (pit_id uuid, pit_name text, site_key text, site_name text, trips integer,
               load_trips integer, load_minutes integer, drive_out_trips integer, drive_out_minutes integer,
               unload_trips integer, unload_minutes integer, drive_back_trips integer, drive_back_minutes integer,
               round_trip_minutes integer, round_trip_trips integer, last_trip_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with s as (
    select x.*, row_number() over (partition by x.pit_id, x.site_key, x.part order by x.at desc) as rn
    from private.trip_part_samples(p_company, p_visible) x
  ), parts as (
    select s.pit_id, s.site_key, s.part, count(*)::int as n,
           round(percentile_cont(0.5) within group (order by s.minutes))::int as med
    from s where s.rn <= 50 group by s.pit_id, s.site_key, s.part
  ), pairs as (
    select s.pit_id, s.site_key, count(distinct s.load_id)::int as trips, max(s.at) as last_at,
           (array_agg(s.site_name order by s.at desc) filter (where s.site_name is not null))[1] as site_name
    from s group by s.pit_id, s.site_key
  ), wide as (
    select p.pit_id, p.site_key, p.site_name, p.trips, p.last_at,
           coalesce(max(x.n) filter (where x.part = 'load'), 0) as ln, max(x.med) filter (where x.part = 'load' and x.n >= 5) as lm,
           coalesce(max(x.n) filter (where x.part = 'drive_out'), 0) as dn, max(x.med) filter (where x.part = 'drive_out' and x.n >= 5) as dm,
           coalesce(max(x.n) filter (where x.part = 'unload'), 0) as un, max(x.med) filter (where x.part = 'unload' and x.n >= 5) as um,
           coalesce(max(x.n) filter (where x.part = 'drive_back'), 0) as bn, max(x.med) filter (where x.part = 'drive_back' and x.n >= 5) as bm
    from pairs p left join parts x on x.pit_id = p.pit_id and x.site_key = p.site_key
    group by p.pit_id, p.site_key, p.site_name, p.trips, p.last_at
  )
  select w.pit_id, c.name, w.site_key, w.site_name, w.trips, w.ln, w.lm, w.dn, w.dm, w.un, w.um, w.bn, w.bm,
         case when w.lm is not null and w.dm is not null and w.um is not null and w.bm is not null then w.lm + w.dm + w.um + w.bm end,
         case when w.lm is not null and w.dm is not null and w.um is not null and w.bm is not null then least(w.ln, w.dn, w.un, w.bn) end,
         w.last_at
  from wide w join public.company_locations c on c.id = w.pit_id and c.company_id = p_company
$$;

/** Reports -> Trip times: every pit and job site with recorded trips (dispatch.view; the caller's bases). */
create or replace function public.trip_times()
returns table (pit_id uuid, pit_name text, site_key text, site_name text, trips integer,
               load_trips integer, load_minutes integer, drive_out_trips integer, drive_out_minutes integer,
               unload_trips integer, unload_minutes integer, drive_back_trips integer, drive_back_minutes integer,
               round_trip_minutes integer, round_trip_trips integer, last_trip_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('dispatch.view');
  return query select * from private.trip_pairs(v_company, true) t order by t.trips desc, t.pit_name, t.site_name;
end;
$$;

/**
 * The learned times for these orders (the board, Plan the day, the order page): the order's pit (its pickup, else the
 * pit its loads last recorded) and job site, with that pair's typical times. An order without a pit or site, or whose
 * pair has no trips, has its row with nulls. dispatch.view; only orders of the caller's company and bases; at most 500.
 */
create or replace function public.trip_estimates(p_orders uuid[])
returns table (order_id uuid, pit_id uuid, pit_name text, site_key text, site_name text, trips integer,
               load_trips integer, load_minutes integer, drive_out_trips integer, drive_out_minutes integer,
               unload_trips integer, unload_minutes integer, drive_back_trips integer, drive_back_minutes integer,
               round_trip_minutes integer, round_trip_trips integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('dispatch.view');
  if coalesce(cardinality(p_orders), 0) > 500 then
    raise exception 'Ask for at most 500 orders at a time.' using errcode = '22023';
  end if;
  return query
  with o as (
    select x.id,
           coalesce(x.pickup_location_id, (select t.location_id from public.load_stop_times t
                                           where t.order_id = x.id and t.stop = 'pickup' and t.location_id is not null
                                           order by t.arrived_at desc nulls last limit 1)) as pit,
           private.trip_site_key(x.site_id, x.site_label, x.site_line1, x.site_city) as site
    from public.orders x
    where x.company_id = v_company and x.id = any (coalesce(p_orders, '{}')) and private.order_base_ok(x)
  ), pr as (
    select * from private.trip_pairs(v_company, true)
  )
  select o.id, o.pit, coalesce(pr.pit_name, c.name), o.site, pr.site_name, coalesce(pr.trips, 0),
         coalesce(pr.load_trips, 0), pr.load_minutes, coalesce(pr.drive_out_trips, 0), pr.drive_out_minutes,
         coalesce(pr.unload_trips, 0), pr.unload_minutes, coalesce(pr.drive_back_trips, 0), pr.drive_back_minutes,
         pr.round_trip_minutes, pr.round_trip_trips
  from o
  left join pr on pr.pit_id = o.pit and pr.site_key = o.site
  left join public.company_locations c on c.id = o.pit and c.company_id = v_company;
end;
$$;

-- -----------------------------------------------------------------------------
-- Running-late notes
-- -----------------------------------------------------------------------------

/**
 * The part each of today's trips is in right now (started in the last 6 hours): loading (arrived at the pickup, not
 * left), driving out (left the pickup, not at the site), unloading (at the site, not left) or driving back (left the
 * site, the same truck's next load today loads at the same pit and the truck has not arrived at a pickup since).
 */
create or replace function private.trip_running(p_company uuid)
returns table (load_id uuid, order_id uuid, load_date date, truck_id uuid, pit_id uuid, site_key text, site_name text,
               part text, started_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with g as (
    select * from private.trip_legs(p_company, now() - interval '18 hours', false) x
    where x.load_date >= private.company_today(p_company) - 1
  )
  select g.load_id, g.order_id, g.load_date, g.truck_id, g.pit_id, g.site_key, g.site_name, v.part, v.at
  from g
  cross join lateral (values
    ('load', case when g.pa is not null and g.pd is null then g.pa end),
    ('drive_out', case when g.pd is not null and g.sa is null then g.pd end),
    ('unload', case when g.sa is not null and g.sd is null then g.sa end),
    ('drive_back', case when g.sd is not null and g.truck_id is not null
      and exists (select 1 from public.dispatch_assignments a2
                  join public.order_loads l2 on l2.id = a2.load_id and l2.company_id = a2.company_id
                  join public.orders o2 on o2.id = l2.order_id and o2.company_id = l2.company_id
                  where a2.company_id = p_company and a2.truck_id = g.truck_id and a2.status = 'active'
                    and l2.status <> 'canceled' and l2.load_date = g.load_date and l2.starts_at > g.starts_at
                    and o2.pickup_location_id = g.pit_id)
      and not exists (select 1 from public.load_stop_times p2
                      join public.dispatch_assignments a3 on a3.load_id = p2.load_id and a3.status = 'active'
                      where p2.company_id = p_company and a3.truck_id = g.truck_id and p2.stop = 'pickup' and p2.arrived_at > g.sd)
      then g.sd end)
  ) v(part, at)
  where v.at is not null and v.at > now() - interval '6 hours' and g.pit_id is not null and g.site_key is not null
$$;

/**
 * Clear the notes whose part has ended (always) and, with p_raise, add one note per load and part that is now longer
 * than usual + the company's setting. Returns the number of notes added.
 */
create or replace function private.trip_late_sweep(p_company uuid, p_raise boolean)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_late integer := coalesce((select s.late_minutes from public.trip_time_settings s where s.company_id = p_company), 30);
  v_running text[];
  v_pol public.comm_alert_settings%rowtype;
  v_priority text;
  n record;
  r record;
  v_id uuid;
  v_alert uuid;
  v_over integer;
  v_title text;
  v_added integer := 0;
begin
  select coalesce(array_agg(x.load_id::text || ':' || x.part), '{}') into v_running from private.trip_running(p_company) x;
  for n in select * from public.trip_late_notes t where t.company_id = p_company and t.cleared_at is null loop
    if not (n.load_id::text || ':' || n.part = any (v_running)) then
      update public.trip_late_notes set cleared_at = now() where id = n.id;
      perform private.comm_resolve_alert(p_company, 'dispatch.running_late', n.load_id::text || ':' || n.part, 'That part of the trip ended.');
    end if;
  end loop;
  if not p_raise or cardinality(v_running) = 0 then
    return 0;
  end if;
  v_pol := private.alert_policy(p_company, 'dispatch.running_late');
  -- A quiet note: the company may make it Action required, never Critical (owner 2026-12-28).
  v_priority := case when v_pol.default_priority = 'critical' then 'action_required' else v_pol.default_priority end;
  for r in
    select x.*, p.pit_name,
           case x.part when 'load' then p.load_minutes when 'drive_out' then p.drive_out_minutes
                       when 'unload' then p.unload_minutes else p.drive_back_minutes end as usual,
           case x.part when 'load' then p.load_trips when 'drive_out' then p.drive_out_trips
                       when 'unload' then p.unload_trips else p.drive_back_trips end as n,
           (extract(epoch from now() - x.started_at) / 60)::int as elapsed,
           o.order_number, l.load_number, t.unit_number
    from private.trip_running(p_company) x
    join private.trip_pairs(p_company, false) p on p.pit_id = x.pit_id and p.site_key = x.site_key
    join public.orders o on o.id = x.order_id
    join public.order_loads l on l.id = x.load_id
    left join public.trucks t on t.id = x.truck_id
  loop
    continue when r.usual is null or r.elapsed <= r.usual + v_late;
    v_over := r.elapsed - r.usual;
    v_title := left(case r.part
      when 'load' then 'Loading at ' || coalesce(r.pit_name, 'the pit')
      when 'drive_out' then 'Driving out to ' || coalesce(r.site_name, 'the job site')
      when 'unload' then 'Unloading at ' || coalesce(r.site_name, 'the job site')
      else 'Driving back to ' || coalesce(r.pit_name, 'the pit') end
      || ': ' || private.trip_minutes_label(v_over) || ' longer than usual', 200);
    insert into public.trip_late_notes (company_id, load_id, part, title, started_at, usual_minutes, trips, minutes_over)
    values (p_company, r.load_id, r.part, v_title, r.started_at, r.usual, r.n, v_over)
    on conflict (load_id, part) do nothing
    returning id into v_id;
    continue when v_id is null; -- this part already had its note: never repeated
    v_alert := private.comm_raise_alert(p_company, 'dispatch.running_late', r.load_id::text || ':' || r.part, 'load', r.load_id,
      v_title,
      format('%s, order %s load %s. Usually %s (estimate from %s trips); %s so far. A note only: nothing was changed.',
             coalesce('Truck ' || r.unit_number, 'No truck recorded'), r.order_number, r.load_number,
             private.trip_minutes_label(r.usual), r.n, private.trip_minutes_label(r.elapsed)),
      '/dispatch?date=' || r.load_date || '&load=' || r.load_id,
      private.alert_users_with(p_company, array['dispatch.edit']), v_priority);
    update public.trip_late_notes set alert_id = v_alert where id = v_id;
    v_added := v_added + 1;
  end loop;
  return v_added;
end;
$$;

/**
 * Run the running-late check for the caller's company (dispatch.view), at most every 2 minutes. Skipped while the
 * company is read-only for an unpaid Taviron bill. Returns the number of notes added.
 */
create or replace function public.trip_late_check()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_last timestamptz;
begin
  perform private.require_permission('dispatch.view');
  if private.billing_read_only(v_company) then
    return 0;
  end if;
  perform pg_advisory_xact_lock(hashtext('trip_late_check:' || v_company::text));
  select ran_at into v_last from public.trip_late_runs where company_id = v_company;
  if v_last is not null and v_last > now() - interval '2 minutes' then
    return 0;
  end if;
  insert into public.trip_late_runs (company_id, ran_at) values (v_company, now())
  on conflict (company_id) do update set ran_at = now();
  return private.trip_late_sweep(v_company, true);
end;
$$;

/** Service role / scheduler: the check for every active company; one company's failure never stops the others. */
create or replace function public.trip_late_check_all()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_added integer := 0;
  v_failed jsonb := '[]'::jsonb;
begin
  for r in select c.id from public.companies c where c.active and not private.billing_read_only(c.id) loop
    begin
      v_added := v_added + private.trip_late_sweep(r.id, true);
      insert into public.trip_late_runs (company_id, ran_at) values (r.id, now())
      on conflict (company_id) do update set ran_at = now();
    exception when others then
      v_failed := v_failed || jsonb_build_object('company_id', r.id, 'error', left(sqlerrm, 200));
    end;
  end loop;
  return jsonb_build_object('added', v_added, 'failed', v_failed);
end;
$$;

-- A recorded time that ends a part clears its note at once (a driver's tap, the phone, the office). Never stops the tap:
-- a failure here is only logged.
create or replace function private.trip_late_on_stop()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.trip_late_notes t where t.company_id = new.company_id and t.cleared_at is null) then
    begin
      perform private.trip_late_sweep(new.company_id, false);
    exception when others then
      raise warning 'trip_late_on_stop: %', sqlerrm;
    end;
  end if;
  return null;
end;
$$;
create trigger trip_late_on_stop after insert or update of arrived_at, departed_at on public.load_stop_times
  for each row execute function private.trip_late_on_stop();

-- pg_cron (when installed): every 5 minutes. Installing the extension is an owner action.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select cron.schedule('trip-late-check', '*/5 * * * *', 'select public.trip_late_check_all()')$q$;
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- Setting
-- -----------------------------------------------------------------------------
create or replace function public.trip_time_save_settings(p_late_minutes integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('settings.manage');
  if p_late_minutes is null or p_late_minutes not between 10 and 180 then
    raise exception 'Choose 10 to 180 minutes.' using errcode = '22023';
  end if;
  insert into public.trip_time_settings (company_id, late_minutes) values (v_company, p_late_minutes)
  on conflict (company_id) do update set late_minutes = excluded.late_minutes, updated_by = auth.uid(), updated_at = now();
  perform private.log_event('trip_times.settings', 'company', v_company,
    format('Running-late notes: %s minutes past the usual time', p_late_minutes), jsonb_build_object('late_minutes', p_late_minutes));
end;
$$;

-- -----------------------------------------------------------------------------
-- Demo sample (demo companies only, their owner)
-- -----------------------------------------------------------------------------
/**
 * Recorded times for the demo's sample trip history (orders whose instructions are p_note, made by
 * src/server/demo/samples.ts through the normal order, dispatch and ticket paths): each truck's loads of a day run one
 * after another from 06:30, with realistic times per pair, one part over 6 hours and one missing tap (both left out by
 * the learning). And the sample load of today (notes = p_note) is at its job site longer than usual, so dispatch sees a
 * running-late note. Fictional; only loads without recorded times get them, so a second run adds nothing.
 */
create or replace function public.demo_trip_time_samples(p_note text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo uuid := private.demo_owner_company();
  v_tz text;
  v_today date;
  r record;
  v_t timestamptz;
  v_prev text := '';
  v_lm integer; v_dm integer; v_um integer; v_bm integer;
  v_pair integer;
  i integer := 0;
  v_added integer := 0;
  v_usual integer;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  if coalesce(btrim(p_note), '') = '' or p_note not like 'Demo:%' then
    raise exception 'Name the sample note.' using errcode = '22023';
  end if;
  v_tz := private.business_timezone(v_demo);
  v_today := private.company_today(v_demo);
  -- Past days: the history, truck by truck and day by day.
  for r in
    select l.id, l.order_id, l.load_date, a.truck_id, o.pickup_location_id as pit,
           dense_rank() over (order by o.order_number) as pair,
           row_number() over (partition by o.order_number order by l.load_date, l.starts_at) as k
    from public.order_loads l
    join public.orders o on o.id = l.order_id and o.company_id = l.company_id
    join public.dispatch_assignments a on a.load_id = l.id and a.status = 'active'
    where l.company_id = v_demo and o.job_instructions = p_note and l.load_date < v_today and l.status <> 'canceled'
    order by a.truck_id, l.load_date, l.starts_at
  loop
    if v_prev <> r.truck_id::text || r.load_date::text then
      v_prev := r.truck_id::text || r.load_date::text;
      v_t := (r.load_date + time '06:30') at time zone v_tz;
    end if;
    v_pair := r.pair;
    -- Fictional times per pair, varying a little from trip to trip.
    v_lm := case v_pair when 1 then 12 when 2 then 18 else 15 end + (i % 3) * 2;
    v_dm := case v_pair when 1 then 28 when 2 then 41 else 33 end + (i % 4) * 2;
    v_um := case v_pair when 1 then 14 when 2 then 22 else 18 end + (i % 3) * 3;
    v_bm := case v_pair when 1 then 24 when 2 then 36 else 30 end + (i % 4);
    -- On the first pair, one Left at the site tapped 7 hours late (over 6 hours) and one never tapped: neither unload is
    -- learned from.
    if v_pair = 1 and r.k = 2 then v_um := 420; end if;
    if not exists (select 1 from public.load_stop_times t where t.load_id = r.id) then
      insert into public.load_stop_times (company_id, load_id, order_id, stop, location_id, arrived_at, departed_at, source, entered_by)
      values (v_demo, r.id, r.order_id, 'pickup', r.pit, v_t, v_t + make_interval(mins => v_lm), 'demo', null),
             (v_demo, r.id, r.order_id, 'site', null, v_t + make_interval(mins => v_lm + v_dm),
              -- One site departure was never tapped: that unload is not learned from.
              case when v_pair = 1 and r.k = 6 then null else v_t + make_interval(mins => v_lm + v_dm + v_um) end, 'demo', null)
      on conflict (load_id, stop) do nothing;
      v_added := v_added + 1;
    end if;
    v_t := v_t + make_interval(mins => v_lm + v_dm + least(v_um, 60) + v_bm);
    i := i + 1;
  end loop;
  -- Today: the sample load is unloading longer than usual (usual + 35 minutes, past the default 30).
  for r in
    select l.id, l.order_id, o.pickup_location_id as pit, o.site_id, o.site_label, o.site_line1, o.site_city
    from public.order_loads l
    join public.orders o on o.id = l.order_id and o.company_id = l.company_id
    where l.company_id = v_demo and l.notes = p_note and l.load_date = v_today and l.status <> 'canceled'
      and not exists (select 1 from public.load_stop_times t where t.load_id = l.id)
  loop
    select p.unload_minutes into v_usual from private.trip_pairs(v_demo, false) p
    where p.pit_id = r.pit and p.site_key = private.trip_site_key(r.site_id, r.site_label, r.site_line1, r.site_city);
    v_usual := coalesce(v_usual, 20) + 35;
    insert into public.load_stop_times (company_id, load_id, order_id, stop, location_id, arrived_at, departed_at, source, entered_by)
    values (v_demo, r.id, r.order_id, 'pickup', r.pit, now() - make_interval(mins => v_usual + 45), now() - make_interval(mins => v_usual + 30), 'demo', null),
           (v_demo, r.id, r.order_id, 'site', null, now() - make_interval(mins => v_usual), null, 'demo', null)
    on conflict (load_id, stop) do nothing;
    v_added := v_added + 1;
  end loop;
  return v_added;
end;
$$;

revoke all on function private.trip_site_key(uuid, text, text, text), private.trip_minutes_label(integer),
  private.trip_legs(uuid, timestamptz, boolean), private.trip_part_samples(uuid, boolean), private.trip_pairs(uuid, boolean),
  private.trip_running(uuid), private.trip_late_sweep(uuid, boolean), private.trip_late_on_stop() from public, anon, authenticated;
revoke all on function public.trip_times(), public.trip_estimates(uuid[]), public.trip_late_check(), public.trip_late_check_all(),
  public.trip_time_save_settings(integer), public.demo_trip_time_samples(text) from public, anon;
grant execute on function public.trip_times(), public.trip_estimates(uuid[]), public.trip_late_check(),
  public.trip_time_save_settings(integer), public.demo_trip_time_samples(text) to authenticated;
revoke execute on function public.trip_late_check_all() from authenticated;
grant execute on function public.trip_late_check_all() to service_role;

select private.billing_guard_attach();
