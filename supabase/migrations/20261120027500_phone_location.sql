-- =============================================================================
-- Phone location for drivers (PHONE1, owner decisions 2026-11-30, GPS1 rules of 2026-11-28).
--
-- Goal: drivers spend as little time on their phones as possible. While a load is active and the driver turned it on,
-- the phone (Taviron open on screen; a web page gets no location in the background) records Arrived / Left at the pit
-- (the order's pickup location) and the job site by itself, and sends its position to dispatch.
--
--   * Consent (driver_location_consents): the driver agrees once (or says no); nothing works differently without it.
--     Written only through driver_location_set (their own driver record), in the history (location.consent).
--   * Automatic Arrived / Left (load_stop_auto): goes through public.load_stop_mark_at, the function the phone already
--     uses for taps sent later, so every check is the same (own load, order of events, time limits). It also checks
--     consent, that the load is today's, that the place has coordinates and that the position is inside the area
--     (private.location_area_radius_m(), 300 m) for Arrived or outside it for Left. The row says how it was recorded
--     (arrived_how / departed_how = 'location'); in the history as wait_time.automatic.
--   * The driver corrects an automatic time (load_stop_auto_undo): today, any time, Left before Arrived, never a stop
--     whose detention the office decided. The cleared Arrived is kept (declined_arrived_at): load_stop_mark_at then
--     refuses an Arrived earlier than it (a tap is always now, so it is later anyway). It is then 'declined' and the phone does not record it again by itself; a
--     tap still records it. Any other change of an automatic time (Undo within 10 minutes, the office's correction)
--     also turns it to 'declined' (trigger private.stop_time_how).
--   * Positions (driver_position_record) go into the one truck position table, public.vehicle_positions, with source
--     'phone' and the driver, load and accuracy: only with consent, only for the driver's own active load today, only
--     from the first arrival of the day until the last delivery is done (GPS1: "from the first arrival at the pit to
--     the last delivery of the working day, never off duty"). Positions from a demo company are not stored. Phone
--     positions are read with dispatch.view only (fleet.view alone keeps seeing provider and hand-entered positions).
--     Profit miles still use provider feed positions only.
--   * Retention (GPS1: 90 days, then only daily mile totals): public.driver_positions_rollup (service role) adds each
--     driver's daily miles per truck (driver_daily_miles) for days older than 90 days and returns each company's
--     cut-off; the scheduled job (/api/cron/comm-housekeeping, src/server/location/retention.ts) then removes phone
--     positions older than that cut-off through the service role. No row is removed by this migration.
--   * driver_location_plan: what the phone needs (consent, today's loads, area coordinates, stop times).
-- Additive. Reversible: supabase/rollbacks/20261120027500_phone_location.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- The area around a place, and the distance in metres
-- -----------------------------------------------------------------------------
-- The same value as AREA_RADIUS_M in src/lib/driver/location.ts (tests/db/phone-location.test.ts checks both).
create or replace function private.location_area_radius_m()
returns integer language sql immutable set search_path = '' as $$ select 300 $$;
revoke all on function private.location_area_radius_m() from public, anon, authenticated;

-- A phone fix less precise than this is not used for an area (LOCATION_MAX_ACCURACY_M in the same file).
create or replace function private.location_max_accuracy_m()
returns integer language sql immutable set search_path = '' as $$ select 100 $$;
revoke all on function private.location_max_accuracy_m() from public, anon, authenticated;

create or replace function private.distance_m(p_lat1 numeric, p_lng1 numeric, p_lat2 numeric, p_lng2 numeric)
returns numeric language sql immutable set search_path = '' as $$
  select private.straight_miles(p_lat1, p_lng1, p_lat2, p_lng2) * 1609.344
$$;
revoke all on function private.distance_m(numeric, numeric, numeric, numeric) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- How a stop time was recorded
-- -----------------------------------------------------------------------------
alter table public.load_stop_times
  add column arrived_how text check (arrived_how in ('location', 'declined')),
  add column departed_how text check (departed_how in ('location', 'declined')),
  -- The automatic Arrived the driver took back (or that was cleared another way): a later Arrived sent from the phone
  -- may not be earlier than it (load_stop_mark_at), so a wait cannot be made longer by taking an arrival back.
  add column declined_arrived_at timestamptz;

-- A time recorded by the phone's location that is changed or cleared another way (Undo, the office's correction, the
-- driver's own correction) is no longer automatic: 'declined', so the phone does not record it again by itself.
create or replace function private.stop_time_how()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.arrived_at is distinct from old.arrived_at and new.arrived_how is not distinct from old.arrived_how and old.arrived_how is not null then
    new.arrived_how := 'declined';
  end if;
  if new.arrived_at is null and old.arrived_at is not null and old.arrived_how = 'location' then
    new.declined_arrived_at := greatest(old.arrived_at, coalesce(old.declined_arrived_at, old.arrived_at));
  end if;
  if new.departed_at is distinct from old.departed_at and new.departed_how is not distinct from old.departed_how and old.departed_how is not null then
    new.departed_how := 'declined';
  end if;
  return new;
end;
$$;
revoke all on function private.stop_time_how() from public, anon, authenticated;
create trigger stop_time_how before update on public.load_stop_times
  for each row execute function private.stop_time_how();

-- -----------------------------------------------------------------------------
-- Consent
-- -----------------------------------------------------------------------------
create table public.driver_location_consents (
  company_id  uuid not null references public.companies (id),
  driver_id   uuid not null,
  sharing     boolean not null,
  decided_by  uuid default auth.uid() references auth.users (id) on delete set null,
  decided_at  timestamptz not null default now(),
  primary key (company_id, driver_id),
  foreign key (company_id, driver_id) references public.drivers (company_id, id) on delete cascade
);
create trigger a_company_guard before update of company_id on public.driver_location_consents
  for each row execute function private.forbid_company_change();
alter table public.driver_location_consents enable row level security;
revoke all on public.driver_location_consents from anon, authenticated;
grant select on public.driver_location_consents to authenticated;
create policy driver_location_consents_read on public.driver_location_consents for select to authenticated
  using (company_id = (select private.current_company_id())
         and (driver_id = (select private.my_driver_id()) or (select private.has_permission('dispatch.view'))));

-- The signed-in driver turns location on or off for themselves.
create or replace function public.driver_location_set(p_sharing boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_d public.drivers%rowtype := private.portal_driver();
begin
  if p_sharing is null then
    raise exception 'Choose on or off.' using errcode = '22023';
  end if;
  insert into public.driver_location_consents (company_id, driver_id, sharing)
  values (v_d.company_id, v_d.id, p_sharing)
  on conflict (company_id, driver_id) do update set sharing = excluded.sharing, decided_by = auth.uid(), decided_at = now();
  perform private.log_event('location.consent', 'driver', v_d.id,
    case when p_sharing then 'Phone location turned on by the driver' else 'Phone location turned off by the driver' end,
    jsonb_build_object('sharing', p_sharing));
end;
$$;
revoke all on function public.driver_location_set(boolean) from public, anon;
grant execute on function public.driver_location_set(boolean) to authenticated;

create or replace function private.location_sharing(p_company uuid, p_driver uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select c.sharing from public.driver_location_consents c where c.company_id = p_company and c.driver_id = p_driver), false)
$$;
revoke all on function private.location_sharing(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Areas and the working window
-- -----------------------------------------------------------------------------
-- The pit (the order's pickup location) and the job site (the order's saved site, or the one saved site of that
-- customer with the same name, as Profit and the Route Planner find it) of a load, with their coordinates.
create or replace function private.load_areas(p_company uuid, p_load uuid)
returns table (pickup_name text, pickup_lat numeric, pickup_lng numeric, site_name text, site_lat numeric, site_lng numeric)
language sql
stable
security definer
set search_path = ''
as $$
  select pl.name, pl.latitude, pl.longitude,
         coalesce(nullif(o.site_label, ''), nullif(o.site_line1, ''), 'Job site'), cs.latitude, cs.longitude
    from public.order_loads l
    join public.orders o on o.id = l.order_id and o.company_id = l.company_id
    left join public.company_locations pl on pl.id = o.pickup_location_id and pl.company_id = o.company_id
    left join lateral (
      select s.latitude, s.longitude from public.customer_sites s
       where s.company_id = o.company_id and s.id = o.site_id
      union all
      select min(s.latitude), min(s.longitude) from public.customer_sites s
       where o.site_id is null and s.company_id = o.company_id and s.customer_id = o.customer_id
         and s.label = o.site_label and o.site_label <> ''
      having count(*) = 1
    ) cs on true
   where l.id = p_load and l.company_id = p_company
$$;
revoke all on function private.load_areas(uuid, uuid) from public, anon, authenticated;

-- Off duty: the driver's latest hours record of the last 24 hours (driver_hours, hand-entered or from a provider feed)
-- says off duty. Then the phone's location is not used at all (GPS1: never off duty).
create or replace function private.location_off_duty(p_company uuid, p_driver uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select h.duty_status = 'off_duty' from public.driver_hours h
                    where h.company_id = p_company and h.driver_id = p_driver and h.as_of >= now() - interval '24 hours'
                    order by h.as_of desc, h.id desc limit 1), false)
$$;
revoke all on function private.location_off_duty(uuid, uuid) from public, anon, authenticated;

-- The driver's working window today: open from their first arrival anywhere today until every load of today is done
-- (Left at its last stop, a ticket sent, or a truck-day released), and never while off duty. first_arrival is null
-- before the first arrival.
create or replace function private.location_window(p_company uuid, p_driver uuid)
returns table (first_arrival timestamptz, open boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with loads as (
    select l.id, o.job_type, l.released_at,
           coalesce((select 'stop:' || s.id::text from public.order_stops s
                      where s.order_id = o.id and s.company_id = o.company_id and s.removed_at is null
                      order by s.seq desc limit 1), 'site') as final_stop
      from public.dispatch_assignments a
      join public.order_loads l on l.id = a.load_id and l.company_id = a.company_id
      join public.orders o on o.id = l.order_id and o.company_id = l.company_id
     where a.company_id = p_company and a.driver_id = p_driver and a.status = 'active' and l.status = 'planned'
       and l.load_date = private.business_today(p_company)
  ), fa as (
    select min(st.arrived_at) as at from public.load_stop_times st
     where st.company_id = p_company and st.load_id in (select id from loads) and st.arrived_at is not null
  )
  select f.at,
         f.at is not null and not private.location_off_duty(p_company, p_driver) and exists (
           select 1 from loads x
            where case when x.job_type = 'truck_day' then x.released_at is null
                       else not exists (select 1 from public.load_stop_times st
                                         where st.company_id = p_company and st.load_id = x.id and st.stop = x.final_stop and st.departed_at is not null)
                        and not exists (select 1 from public.delivery_tickets t
                                         where t.company_id = p_company and t.load_id = x.id and t.status::text not in ('voided', 'superseded'))
                  end)
    from fa f
$$;
revoke all on function private.location_window(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Automatic Arrived / Left
-- -----------------------------------------------------------------------------
-- Recorded by the phone when it is inside the area (Arrived) or has left it (Left), at the time the phone saw it.
-- Returns 'recorded', or 'kept' when the time was already recorded or the driver declined the automatic one.
create or replace function public.load_stop_auto(p_load uuid, p_stop text, p_event text, p_at timestamptz,
                                                 p_lat numeric, p_lng numeric, p_accuracy numeric)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  r       record;
  v_area  record;
  v_row   public.load_stop_times%rowtype;
  v_lat   numeric;
  v_lng   numeric;
  v_dist  numeric;
  v_date  date;
begin
  if p_stop not in ('pickup', 'site') or p_event not in ('arrive', 'depart') then
    raise exception 'Only the pit and the job site are recorded from the phone''s location.' using errcode = '22023';
  end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180
     or p_accuracy is null or p_accuracy < 0 or p_accuracy > private.location_max_accuracy_m() then
    raise exception 'The phone''s location is not precise enough.' using errcode = '22023';
  end if;
  select * into r from private.stop_time_writer(p_load);
  if not r.own then
    raise exception 'Only the driver on this load records it from the phone''s location.' using errcode = '42501';
  end if;
  if not private.location_sharing(r.company_id, private.my_driver_id()) then
    raise exception 'Location is off. Turn it on in My Day, or tap Arrived and Left.' using errcode = '42501';
  end if;
  if private.location_off_duty(r.company_id, private.my_driver_id()) then
    raise exception 'You are off duty, so your phone''s location is not used.' using errcode = '42501';
  end if;
  select l.load_date into v_date from public.order_loads l where l.id = p_load and l.company_id = r.company_id;
  if v_date is distinct from private.business_today(r.company_id) then
    raise exception 'Only today''s loads are recorded from the phone''s location.' using errcode = '22023';
  end if;
  select * into v_area from private.load_areas(r.company_id, p_load);
  v_lat := case when p_stop = 'pickup' then v_area.pickup_lat else v_area.site_lat end;
  v_lng := case when p_stop = 'pickup' then v_area.pickup_lng else v_area.site_lng end;
  if v_lat is null or v_lng is null then
    raise exception 'This place has no map location yet, so tap Arrived and Left.' using errcode = 'P0002';
  end if;
  v_dist := private.distance_m(v_lat, v_lng, p_lat, p_lng);
  if p_event = 'arrive' and v_dist > private.location_area_radius_m() + least(p_accuracy, private.location_max_accuracy_m()) then
    raise exception 'The phone is not at this place.' using errcode = '22023';
  end if;
  if p_event = 'depart' and v_dist < private.location_area_radius_m() then
    raise exception 'The phone is still at this place.' using errcode = '22023';
  end if;

  select * into v_row from public.load_stop_times where load_id = p_load and stop = p_stop and company_id = r.company_id;
  if (p_event = 'arrive' and (v_row.arrived_at is not null or v_row.arrived_how = 'declined'))
     or (p_event = 'depart' and (v_row.departed_at is not null or v_row.departed_how = 'declined')) then
    return 'kept';
  end if;

  -- The same function as a tap sent later from the phone: every check of a tap applies.
  perform public.load_stop_mark_at(p_load, p_stop, p_event, p_at);
  if p_event = 'arrive' then
    update public.load_stop_times set arrived_how = 'location'
     where load_id = p_load and stop = p_stop and company_id = r.company_id and arrived_at = p_at;
  else
    update public.load_stop_times set departed_how = 'location'
     where load_id = p_load and stop = p_stop and company_id = r.company_id and departed_at = p_at;
  end if;
  perform private.log_event('wait_time.automatic', 'order', r.order_id,
    format('%s %s recorded from the driver''s phone location', case when p_event = 'arrive' then 'Arrived at' else 'Left' end,
           case when p_stop = 'pickup' then coalesce(v_area.pickup_name, 'the pickup') else coalesce(v_area.site_name, 'the job site') end),
    jsonb_build_object('load_id', p_load, 'stop', p_stop, 'event', p_event, 'at', p_at, 'distance_m', round(v_dist), 'accuracy_m', round(p_accuracy)));
  return 'recorded';
end;
$$;
revoke all on function public.load_stop_auto(uuid, text, text, timestamptz, numeric, numeric, numeric) from public, anon;
grant execute on function public.load_stop_auto(uuid, text, text, timestamptz, numeric, numeric, numeric) to authenticated;

-- The driver takes back an automatic Arrived or Left that is wrong: their own load, today, Left before Arrived, never
-- a stop whose detention was decided. The time is cleared and the phone does not record it again by itself.
create or replace function public.load_stop_auto_undo(p_load uuid, p_stop text, p_event text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r      record;
  v_row  public.load_stop_times%rowtype;
  v_at   timestamptz;
begin
  if p_stop not in ('pickup', 'site') or p_event not in ('arrive', 'depart') then
    raise exception 'Choose the stop and whether you arrived or left.' using errcode = '22023';
  end if;
  select * into r from private.stop_time_writer(p_load);
  if not r.own then
    raise exception 'Only the driver on this load can take back an automatic time. Correct the times on the wait-times report instead.' using errcode = '42501';
  end if;
  select * into v_row from public.load_stop_times where load_id = p_load and stop = p_stop and company_id = r.company_id for update;
  if not found then
    raise exception 'There is nothing to take back on this stop.' using errcode = 'P0002';
  end if;
  if p_event = 'arrive' then
    if v_row.arrived_at is null or v_row.arrived_how is distinct from 'location' then
      raise exception 'Arrived was not recorded automatically here.' using errcode = '22023';
    end if;
    if v_row.departed_at is not null then
      raise exception 'Take back Left first.' using errcode = '22023';
    end if;
    v_at := v_row.arrived_at;
  else
    if v_row.departed_at is null or v_row.departed_how is distinct from 'location' then
      raise exception 'Left was not recorded automatically here.' using errcode = '22023';
    end if;
    if v_row.detention_status is not null then
      raise exception 'The office already decided detention for this stop. Ask the office to correct the time.' using errcode = '22023';
    end if;
    v_at := v_row.departed_at;
  end if;
  if (v_at at time zone private.business_timezone(r.company_id))::date <> private.business_today(r.company_id) then
    raise exception 'Only today''s times can be taken back. Ask the office to correct the time.' using errcode = '22023';
  end if;
  if p_event = 'arrive' then
    update public.load_stop_times set arrived_at = null, arrived_how = 'declined', location_id = null,
           declined_arrived_at = greatest(v_at, coalesce(declined_arrived_at, v_at)), entered_by = auth.uid(), updated_at = now() where id = v_row.id;
  else
    update public.load_stop_times set departed_at = null, departed_how = 'declined', entered_by = auth.uid(), updated_at = now() where id = v_row.id;
  end if;
  perform private.log_event('wait_time.undone', 'order', r.order_id,
    format('Automatic %s %s taken back by the driver', case when p_event = 'arrive' then 'Arrived' else 'Left' end,
           case when p_stop = 'pickup' then 'pickup' else 'job site' end),
    jsonb_build_object('load_id', p_load, 'stop', p_stop, 'event', p_event, 'recorded_at', v_at, 'automatic', true));
end;
$$;
revoke all on function public.load_stop_auto_undo(uuid, text, text) from public, anon;
grant execute on function public.load_stop_auto_undo(uuid, text, text) to authenticated;

-- A tap sent later from the phone (20261120008000), with one more rule: after an automatic Arrived was taken back
-- (declined_arrived_at), a later Arrived may not be earlier than it, so taking an arrival back never lengthens a wait.
CREATE OR REPLACE FUNCTION public.load_stop_mark_at(p_load uuid, p_stop text, p_event text, p_at timestamp with time zone)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  r record;
  v_stop uuid;
  v_row public.load_stop_times;
begin
  if (p_stop not in ('pickup', 'site') and p_stop !~ '^stop:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') or p_event not in ('arrive', 'depart') then
    raise exception 'Choose the stop and whether you arrived or left.' using errcode = '22023';
  end if;
  if p_at is null or p_at > now() + interval '2 minutes' or p_at < now() - interval '16 hours' then
    raise exception 'That time is too old to record from the phone; tell the office.' using errcode = '22023';
  end if;
  select * into r from private.stop_time_writer(p_load);
  v_stop := private.order_stop_for(r.order_id, p_stop);
  select * into v_row from public.load_stop_times where load_id = p_load and stop = p_stop;
  if p_event = 'depart' and v_row.arrived_at is null then
    raise exception 'Tap Arrived first.' using errcode = '22023';
  end if;
  if p_event = 'depart' and p_at < v_row.arrived_at then
    raise exception 'Left cannot be before Arrived.' using errcode = '22023';
  end if;
  -- PHONE1: after an automatic Arrived was taken back, a later Arrived may not be earlier than it.
  if p_event = 'arrive' and v_row.arrived_at is null and v_row.declined_arrived_at is not null and p_at < v_row.declined_arrived_at then
    raise exception 'Arrived cannot be earlier than the automatic arrival you took back. Ask the office to correct the time.' using errcode = '22023';
  end if;
  insert into public.load_stop_times (company_id, load_id, order_id, order_stop_id, stop, arrived_at, departed_at, source)
  values (r.company_id, p_load, r.order_id, v_stop, p_stop, case when p_event = 'arrive' then p_at end,
          null, case when r.own then 'driver' else 'office' end)
  on conflict (load_id, stop) do update set
    arrived_at = coalesce(public.load_stop_times.arrived_at, excluded.arrived_at),
    departed_at = case when p_event = 'depart' then coalesce(public.load_stop_times.departed_at, p_at) else public.load_stop_times.departed_at end,
    entered_by = auth.uid(), updated_at = now();
end;
$function$;

-- -----------------------------------------------------------------------------
-- Positions from the driver's phone: the one truck position table
-- -----------------------------------------------------------------------------
alter table public.vehicle_positions drop constraint vehicle_positions_source_check;
alter table public.vehicle_positions add constraint vehicle_positions_source_check check (source in ('manual', 'feed', 'demo', 'phone'));
alter table public.vehicle_positions
  add column driver_id uuid,
  add column load_id uuid,
  add column accuracy_m smallint check (accuracy_m is null or accuracy_m between 0 and 5000),
  add constraint vehicle_positions_driver_fk foreign key (company_id, driver_id) references public.drivers (company_id, id) on delete cascade,
  add constraint vehicle_positions_phone_check check (source <> 'phone' or driver_id is not null);
create unique index vehicle_positions_phone_once on public.vehicle_positions (driver_id, recorded_at) where source = 'phone';
create index vehicle_positions_phone_age on public.vehicle_positions (company_id, recorded_at) where source = 'phone';

-- Phone positions are read with dispatch.view (GPS1); fleet.view alone keeps provider and hand-entered positions.
drop policy vehicle_positions_read on public.vehicle_positions;
create policy vehicle_positions_read on public.vehicle_positions for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('dispatch.view'))
              or (source <> 'phone' and (select private.has_permission('fleet.view')))));

-- A batch of the phone's positions: [{at, lat, lng, accuracy, speed}] (speed in metres per second, optional), at most
-- 60. Stored only with consent, for the driver's own load of today (with its truck), inside the working window, at
-- most 30 minutes old; others are skipped. A repeated point is kept once. Returns how many were stored; a demo
-- company stores none.
create or replace function public.driver_position_record(p_load uuid, p_points jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_d      public.drivers%rowtype := private.portal_driver();
  v_truck  uuid;
  v_win    record;
  v_n      integer;
begin
  if p_points is null or jsonb_typeof(p_points) <> 'array' or jsonb_array_length(p_points) > 60 then
    raise exception 'Send at most 60 positions at a time.' using errcode = '22023';
  end if;
  if not private.location_sharing(v_d.company_id, v_d.id) then
    raise exception 'Location is off.' using errcode = '42501';
  end if;
  select a.truck_id into v_truck
    from public.dispatch_assignments a
    join public.order_loads l on l.id = a.load_id and l.company_id = a.company_id
   where a.company_id = v_d.company_id and a.driver_id = v_d.id and a.status = 'active' and a.load_id = p_load
     and l.status = 'planned' and l.load_date = private.business_today(v_d.company_id)
   limit 1;
  if not found then
    raise exception 'That load is not yours today.' using errcode = '42501';
  end if;
  if (select c.is_demo from public.companies c where c.id = v_d.company_id) or v_truck is null then
    return 0;
  end if;
  select * into v_win from private.location_window(v_d.company_id, v_d.id);
  if not coalesce(v_win.open, false) then
    return 0;
  end if;
  insert into public.vehicle_positions (company_id, truck_id, recorded_at, latitude, longitude, speed_mph, source, driver_id, load_id, accuracy_m, entered_by)
  select v_d.company_id, v_truck, p.at, p.lat, p.lng,
         case when p.speed is not null and p.speed between 0 and 67 then round(p.speed * 2.236936, 1) end,
         'phone', v_d.id, p_load, round(p.acc)::smallint, auth.uid()
    from (
      select (x ->> 'at')::timestamptz as at, (x ->> 'lat')::double precision as lat, (x ->> 'lng')::double precision as lng,
             (x ->> 'accuracy')::numeric as acc, nullif(x ->> 'speed', '')::numeric as speed
        from jsonb_array_elements(p_points) x
       where jsonb_typeof(x) = 'object'
    ) p
   where p.at is not null and p.lat between -90 and 90 and p.lng between -180 and 180 and not (p.lat = 0 and p.lng = 0)
     and p.acc between 0 and 5000
     and p.at >= greatest(v_win.first_arrival, now() - interval '30 minutes') and p.at <= now() + interval '2 minutes'
  on conflict (driver_id, recorded_at) where source = 'phone' do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function public.driver_position_record(uuid, jsonb) from public, anon;
grant execute on function public.driver_position_record(uuid, jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- After 90 days: only daily mile totals
-- -----------------------------------------------------------------------------
create table public.driver_daily_miles (
  company_id  uuid not null references public.companies (id),
  driver_id   uuid not null,
  truck_id    uuid not null,
  day         date not null,
  miles       numeric(8, 1) not null check (miles >= 0),
  points      integer not null check (points >= 0),
  created_at  timestamptz not null default now(),
  primary key (company_id, driver_id, truck_id, day),
  foreign key (company_id, driver_id) references public.drivers (company_id, id) on delete cascade,
  foreign key (company_id, truck_id) references public.trucks (company_id, id) on delete cascade
);
alter table public.driver_daily_miles enable row level security;
revoke all on public.driver_daily_miles from anon, authenticated;
grant select on public.driver_daily_miles to authenticated;
create policy driver_daily_miles_read on public.driver_daily_miles for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('dispatch.view')));

-- Service role (the scheduled job): adds the daily miles of every phone-position day older than 90 days (in each
-- company's time zone; a day already added is kept as it was) and returns each company's cut-off, before which the
-- job then removes the phone positions. Jumps faster than 90 mph between two points (a bad fix) are not counted.
create or replace function public.driver_positions_rollup()
returns table (company_id uuid, cutoff timestamptz, days integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
  v_cut timestamptz;
  v_n integer;
begin
  for c in select distinct vp.company_id as id from public.vehicle_positions vp where vp.source = 'phone' loop
    v_cut := ((private.business_today(c.id) - 90)::timestamp at time zone private.business_timezone(c.id));
    with pts as (
      select vp.driver_id, vp.truck_id, (vp.recorded_at at time zone private.business_timezone(c.id))::date as day,
             vp.recorded_at, vp.latitude, vp.longitude,
             lag(vp.latitude) over w as plat, lag(vp.longitude) over w as plng, lag(vp.recorded_at) over w as pat
        from public.vehicle_positions vp
       where vp.company_id = c.id and vp.source = 'phone' and vp.recorded_at < v_cut
      window w as (partition by vp.driver_id, vp.truck_id, (vp.recorded_at at time zone private.business_timezone(c.id))::date order by vp.recorded_at, vp.id)
    ), seg as (
      select p.driver_id, p.truck_id, p.day,
             case when p.plat is null then 0
                  else private.straight_miles(p.plat::numeric, p.plng::numeric, p.latitude::numeric, p.longitude::numeric) end as mi,
             extract(epoch from (p.recorded_at - p.pat)) / 3600.0 as hours
        from pts p
    )
    insert into public.driver_daily_miles (company_id, driver_id, truck_id, day, miles, points)
    select c.id, s.driver_id, s.truck_id, s.day,
           round(coalesce(sum(case when s.hours is null or s.hours <= 0 or s.mi / s.hours > 90 then 0 else s.mi end), 0), 1),
           count(*)
      from seg s
     group by s.driver_id, s.truck_id, s.day
    on conflict on constraint driver_daily_miles_pkey do nothing;
    get diagnostics v_n = row_count;
    company_id := c.id; cutoff := v_cut; days := v_n;
    return next;
  end loop;
end;
$$;
revoke all on function public.driver_positions_rollup() from public, anon, authenticated;
grant execute on function public.driver_positions_rollup() to service_role;

-- -----------------------------------------------------------------------------
-- What the phone needs
-- -----------------------------------------------------------------------------
-- The signed-in driver's consent, today's loads with the pit and job site areas and their stop times, and whether
-- positions are sent now (the working window). Only their own loads.
create or replace function public.driver_location_plan()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_d     public.drivers%rowtype := private.portal_driver();
  v_today date := private.business_today(v_d.company_id);
  v_win   record;
begin
  select * into v_win from private.location_window(v_d.company_id, v_d.id);
  return jsonb_build_object(
    'sharing', (select c.sharing from public.driver_location_consents c where c.company_id = v_d.company_id and c.driver_id = v_d.id),
    'store', not coalesce((select c.is_demo from public.companies c where c.id = v_d.company_id), false),
    'radius_m', private.location_area_radius_m(),
    'today', v_today,
    'timezone', private.business_timezone(v_d.company_id),
    'window_open', coalesce(v_win.open, false),
    'loads', coalesce((
      select jsonb_agg(jsonb_build_object(
               'load_id', l.id, 'assignment_id', a.id, 'order_number', o.order_number, 'load_number', l.load_number,
               'start_time', l.start_time, 'truck', t.unit_number, 'truck_day', o.job_type = 'truck_day',
               'released', l.released_at is not null,
               'has_stops', exists (select 1 from public.order_stops s where s.order_id = o.id and s.company_id = o.company_id and s.removed_at is null),
               'tickets', (select count(*) from public.delivery_tickets dt where dt.company_id = l.company_id and dt.load_id = l.id and dt.status::text not in ('voided', 'superseded')),
               'pickup', case when ar.pickup_name is not null then jsonb_build_object('name', ar.pickup_name, 'lat', ar.pickup_lat, 'lng', ar.pickup_lng) end,
               'site', jsonb_build_object('name', ar.site_name, 'lat', ar.site_lat, 'lng', ar.site_lng,
                                          'address', concat_ws(', ', nullif(o.site_line1, ''), nullif(o.site_city, ''))),
               'stops', coalesce((select jsonb_object_agg(st.stop, jsonb_build_object('arrived_at', st.arrived_at, 'departed_at', st.departed_at,
                                                                                        'arrived_how', st.arrived_how, 'departed_how', st.departed_how))
                                    from public.load_stop_times st
                                   where st.company_id = l.company_id and st.load_id = l.id and st.stop in ('pickup', 'site')), '{}'::jsonb))
             order by l.start_time, l.load_number)
        from public.dispatch_assignments a
        join public.order_loads l on l.id = a.load_id and l.company_id = a.company_id
        join public.orders o on o.id = l.order_id and o.company_id = l.company_id
        left join public.trucks t on t.id = a.truck_id and t.company_id = a.company_id
        cross join lateral private.load_areas(v_d.company_id, l.id) ar
       where a.company_id = v_d.company_id and a.driver_id = v_d.id and a.status = 'active'
         and l.status = 'planned' and l.load_date = v_today), '[]'::jsonb));
end;
$$;
revoke all on function public.driver_location_plan() from public, anon;
grant execute on function public.driver_location_plan() to authenticated;

-- -----------------------------------------------------------------------------
-- Read-only allowances (PAY1, 20261120025710): drivers keep the automatic times, and anyone can turn location off
-- -----------------------------------------------------------------------------
select private.billing_guard_attach();
create or replace function private.billing_open_path(p_path text)
returns text language sql immutable set search_path = '' as $$
  select case regexp_replace(coalesce(p_path, ''), '^.*/rpc/', '')
    when 'driver_submit_ticket' then 'drivers'
    when 'driver_record_ticket_location' then 'drivers'
    when 'driver_begin_ticket_photo' then 'drivers'
    when 'driver_confirm_ticket_photo' then 'drivers'
    when 'driver_pod_begin' then 'drivers'
    when 'ticket_mistake_report' then 'drivers'
    when 'ticket_mistake_photo_begin' then 'drivers'
    when 'driver_submit_field_report' then 'drivers'
    when 'inspection_submit' then 'drivers'
    when 'load_stop_mark' then 'drivers'
    when 'load_stop_mark_at' then 'drivers'
    when 'load_stop_undo' then 'drivers'
    when 'truck_day_release' then 'drivers'
    -- FUEL3 (20261120026500): "Filled from yard tank" on My Day and its meter photo.
    when 'yard_fuel_fill_record' then 'drivers'
    when 'yard_fuel_fill_photo_begin' then 'drivers'
    -- PHONE1 (20261120027500): automatic Arrived / Left, their correction, phone positions and the location switch.
    when 'load_stop_auto' then 'drivers'
    when 'load_stop_auto_undo' then 'drivers'
    when 'driver_position_record' then 'drivers'
    when 'driver_location_set' then 'drivers'
    -- Taking a truck off work (unassign, cancel a load) is not new work; each function still checks its own
    -- permission (security review 2026-11-28, decided on safety grounds).
    when 'cancel_assignment' then 'everyone'
    when 'cancel_order_load' then 'everyone'
    -- People must be able to talk and handle alerts: messages, read marks, acknowledging and resolving alerts.
    when 'comm_send_files' then 'everyone'
    when 'comm_mark_read' then 'everyone'
    when 'comm_alert_acknowledge' then 'everyone'
    when 'comm_alert_resolve' then 'everyone'
    when 'safety_report' then 'everyone'
    when 'comm_mark_notifications_read' then 'everyone'
    when 'push_register_device' then 'everyone'
    when 'push_unregister_device' then 'everyone'
    when 'data_export_record' then 'everyone'
    when 'delete_my_account' then 'everyone'
  end
  where coalesce(p_path, '') like '/rpc/%' or coalesce(p_path, '') like '%/rpc/%'
$$;
revoke all on function private.billing_open_path(text) from public, anon;
grant execute on function private.billing_open_path(text) to authenticated;
