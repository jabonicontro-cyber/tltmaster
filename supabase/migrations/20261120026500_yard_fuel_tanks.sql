-- =============================================================================
-- FUEL3: yard fuel tanks and bulk deliveries (owner decisions 2026-11-28, the recommended options; master plan §12).
--
-- 1. Tanks: the company records its own tanks (name, diesel or gasoline, capacity in gallons, optional location such
--    as its yard). fleet.edit adds and changes them; fleet.view reads them; drivers read the active ones (My Day).
-- 2. Deliveries in: date (and time when known), gallons, price per gallon OR total, supplier, invoice number and an
--    invoice photo. Entering them needs Costs and profit (costs.manage). Gallons are readable with fleet.view; the
--    dollars and the invoice photo are in public.yard_fuel_delivery_prices, readable only with costs.view (RLS).
-- 3. Fills out: the driver taps "Filled from yard tank" on My Day (tank, truck, gallons from the pump display, optional
--    odometer and meter photo), also offline (the phone's queue replays with the same submission key: one fill). A
--    driver records only for a truck they may fuel that day (private.fuel_writer: their own truck or a truck on their
--    load that day). The office (fleet.edit) adds, corrects and voids fills, with a reason, audited.
--
-- The tank's average cost per gallon (moving weighted average, private.yard_tank_recost):
--   Events in time order per tank: deliveries (at their delivered_at) and fills (at their filled_at); a delivery and a
--   fill at the same moment: the delivery first. Start: no fuel of known cost.
--     delivery: known gallons += delivered; known value += delivery total; average = value / known gallons
--     fill:     charged gallons x the average at that moment (rounded to the cent); known gallons -= gallons (never
--               below 0), the average stays the same. A fill before the tank's first delivery has no known cost.
--   Readings do not change the average (they are compared in the tank check). Each fill's charge is kept in
--   public.yard_fuel_fill_costs (costs.view only) and recalculated for the whole tank whenever a delivery or fill of
--   that tank is recorded, corrected or voided, so a late or corrected delivery re-prices the fills after it.
--
-- 4. Fuel cost and profit (FIN1, 20261120025400; replaced here, same signatures):
--   * Fuel type (owner decision 2026-11-28, FUEL3 Q1): each truck has one (trucks.fuel_type, diesel by default, or
--     gasoline) and each price is per fuel type. A receipt counts for its truck's fuel type (receipts carry no fuel type of
--     their own; every receipt names its truck, so none is left out); a yard fill counts for its tank's fuel type. Entered
--     prices are per fuel type (fuel_price_entries.fuel_type; existing entries are diesel).
--   * Price per gallon of a fuel type (private.fuel_price_at(company, day, fuel type), replacing the two-argument one): the
--     latest entered price of that type still wins. Otherwise the gallons-weighted average of the company's own receipts
--     for trucks of that type AND its yard-tank fills from tanks of that type with a known cost (their charge at the
--     tank's average cost), bought or pumped in the 14 days ending that day. source: 'receipts', 'yard' or
--     'receipts_yard'; the receipts column counts both kinds. None: not known, as before. Profit per load uses the price
--     of the load's truck's fuel type (private.profit_load_rows, the 20261120025410 definition with that one change).
--   * Miles per gallon (private.truck_mpg_at): a typed value still wins. Otherwise the truck's receipts and yard fills
--     in the 90 days ending that day, in time order: odometer readings come from receipts and fills that carry one;
--     miles = last reading - first reading; gallons = every receipt and fill after the first reading up to and
--     including the last reading (with or without an odometer: that fuel was burned between the readings). Needs two
--     readings, never backwards, more than 0 miles; otherwise not known (same reasons as before). source: 'receipts',
--     'yard' or 'receipts_yard'.
--   * fuel_cost_status also returns the yard fills of the 14 days ('yard': fills, gallons).
--   Profit per load (private.profit_load_rows, unchanged) uses both through those two functions.
-- 5. Weekly tank check: a reading (gallons, or a percent of the capacity converted to gallons) is compared with the
--    previous reading of that tank: expected = previous + delivered - pumped in between; gap = read - expected. The
--    gap is always shown. A company threshold (yard_fuel_settings.gap_gallons; none by default = only the number) puts
--    a gap larger than it (either direction) on "Fuel to check" (public.yard_fuel_to_check, costs.view) and the Command
--    Center. Nobody is accused: an owner (costs.manage) marks it OK or Needs follow-up with a note; a follow-up stays
--    open until it is marked OK.
-- 6. IFTA: not needed for Top Line (Indiana only). Fills keep truck, day and gallons, so bulk (tax-paid) gallons stay
--    queryable later.
--
-- Read-only after an unpaid Taviron bill (PAY1, 20261120025710): the guard is attached to the new tables; drivers keep
-- recording fills and their meter photo (yard_fuel_fill_record, yard_fuel_fill_photo_begin open for 'drivers'); every
-- other change here is refused while read-only. "Download all your data" gains the tank, delivery, fill and reading
-- sheets, and the delivery dollars only with Costs and profit.
-- Additive (new tables and functions; four functions replaced with the same signatures). Works with the code before and
-- after it. Reversible: supabase/rollbacks/20261120026500_yard_fuel_tanks.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table public.yard_fuel_tanks (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies (id),
  name              text not null check (length(trim(name)) between 1 and 80),
  fuel_type         text not null check (fuel_type in ('diesel', 'gasoline')),
  capacity_gallons  numeric(9,1) not null check (capacity_gallons > 0 and capacity_gallons <= 100000),
  location_id       uuid,
  active            boolean not null default true,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_by        uuid references auth.users (id) on delete set null,
  updated_at        timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, location_id) references public.company_locations (company_id, id)
);
comment on table public.yard_fuel_tanks is 'FUEL3: the company''s own fuel tanks (no money). fleet.view, drivers (active tanks), costs.view read.';
create unique index yard_fuel_tanks_name on public.yard_fuel_tanks (company_id, lower(trim(name))) where active;

create table public.yard_fuel_deliveries (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies (id),
  tank_id       uuid not null,
  delivered_on  date not null,
  delivered_at  timestamptz not null,
  gallons       numeric(9,1) not null check (gallons > 0 and gallons <= 100000),
  supplier      text not null default '' check (length(supplier) <= 120),
  invoice_ref   text not null default '' check (length(invoice_ref) <= 80),
  voided        boolean not null default false,
  void_reason   text not null default '' check (length(void_reason) <= 300),
  entered_by    uuid references auth.users (id) on delete set null,
  entered_at    timestamptz not null default clock_timestamp(),
  updated_by    uuid references auth.users (id) on delete set null,
  updated_at    timestamptz,
  unique (company_id, id),
  foreign key (company_id, tank_id) references public.yard_fuel_tanks (company_id, id)
);
comment on table public.yard_fuel_deliveries is 'FUEL3: bulk deliveries into a yard tank, gallons only (dollars in yard_fuel_delivery_prices). Written by costs.manage through functions.';
create index yard_fuel_deliveries_tank on public.yard_fuel_deliveries (company_id, tank_id, delivered_at);

-- The money of a delivery, one row per delivery (same id): Costs and profit only.
create table public.yard_fuel_delivery_prices (
  id                  uuid primary key,
  company_id          uuid not null references public.companies (id),
  total_cents         bigint not null check (total_cents > 0 and total_cents <= 100000000),
  price_mills         integer check (price_mills is null or price_mills between 1 and 100000),
  invoice_photo_path  text,
  invoice_photo_mime  text,
  foreign key (company_id, id) references public.yard_fuel_deliveries (company_id, id) on delete cascade
);
comment on table public.yard_fuel_delivery_prices is 'FUEL3: what a yard tank delivery cost (total; the per-gallon price when it was entered that way) and its invoice photo. Costs and profit only.';

create table public.yard_fuel_fills (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies (id),
  tank_id           uuid not null,
  truck_id          uuid not null,
  driver_id         uuid,
  filled_at         timestamptz not null,
  filled_on         date not null,
  gallons           numeric(7,1) not null check (gallons > 0 and gallons <= 1000),
  odometer          integer check (odometer is null or odometer between 0 and 9999999),
  meter_photo_path  text,
  meter_photo_mime  text,
  source            text not null check (source in ('my_day', 'office')),
  submission_key    uuid,
  voided            boolean not null default false,
  void_reason       text not null default '' check (length(void_reason) <= 300),
  entered_by        uuid references auth.users (id) on delete set null,
  entered_at        timestamptz not null default clock_timestamp(),
  corrected_by      uuid references auth.users (id) on delete set null,
  corrected_at      timestamptz,
  correction_note   text not null default '' check (length(correction_note) <= 300),
  unique (company_id, id),
  foreign key (company_id, tank_id) references public.yard_fuel_tanks (company_id, id),
  foreign key (company_id, truck_id) references public.trucks (company_id, id),
  foreign key (company_id, driver_id) references public.drivers (company_id, id)
);
comment on table public.yard_fuel_fills is 'FUEL3: fuel pumped from a yard tank into a truck (gallons, no money). Drivers on My Day (their own truck) and the office (fleet.edit) through functions.';
create unique index yard_fuel_fills_submission on public.yard_fuel_fills (company_id, submission_key) where submission_key is not null;
create index yard_fuel_fills_tank on public.yard_fuel_fills (company_id, tank_id, filled_at);
create index yard_fuel_fills_truck on public.yard_fuel_fills (company_id, truck_id, filled_on);

-- What each fill was charged at the tank's average cost (derived, recalculated per tank): Costs and profit only.
create table public.yard_fuel_fill_costs (
  id           uuid primary key,
  company_id   uuid not null references public.companies (id),
  avg_mills    integer,
  cost_cents   bigint,
  computed_at  timestamptz not null default clock_timestamp(),
  foreign key (company_id, id) references public.yard_fuel_fills (company_id, id) on delete cascade
);
comment on table public.yard_fuel_fill_costs is 'FUEL3: each fill charged at the tank''s moving average cost at that moment (null: before the tank''s first delivery). Costs and profit only.';

create table public.yard_fuel_readings (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id),
  tank_id      uuid not null,
  read_on      date not null,
  read_at      timestamptz not null,
  gallons      numeric(9,1) not null check (gallons >= 0 and gallons <= 100000),
  percent      numeric(5,1) check (percent is null or (percent >= 0 and percent <= 100)),
  note         text not null default '' check (length(note) <= 300),
  voided       boolean not null default false,
  void_reason  text not null default '' check (length(void_reason) <= 300),
  entered_by   uuid references auth.users (id) on delete set null,
  entered_at   timestamptz not null default clock_timestamp(),
  unique (company_id, id),
  foreign key (company_id, tank_id) references public.yard_fuel_tanks (company_id, id)
);
comment on table public.yard_fuel_readings is 'FUEL3: tank readings for the weekly tank check (gallons; percent when entered that way).';
create index yard_fuel_readings_tank on public.yard_fuel_readings (company_id, tank_id, read_at);

create table public.yard_fuel_settings (
  company_id   uuid primary key references public.companies (id),
  gap_gallons  numeric(8,1) check (gap_gallons is null or (gap_gallons > 0 and gap_gallons <= 100000)),
  updated_by   uuid references auth.users (id) on delete set null,
  updated_at   timestamptz not null default now()
);
comment on table public.yard_fuel_settings is 'FUEL3: the tank check threshold in gallons (null: none set, the gap is only shown).';

create table public.yard_fuel_check_reviews (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id),
  reading_id   uuid not null,
  status       text not null check (status in ('ok', 'follow_up')),
  note         text not null default '' check (length(note) <= 500),
  gap_gallons  numeric(9,1),
  reviewed_by  uuid references auth.users (id) on delete set null,
  reviewed_at  timestamptz not null default clock_timestamp(),
  foreign key (company_id, reading_id) references public.yard_fuel_readings (company_id, id)
);
comment on table public.yard_fuel_check_reviews is 'FUEL3: an owner''s decision on a tank check gap (OK or needs follow-up, with a note); the latest per reading counts. Costs and profit only.';
create index yard_fuel_check_reviews_reading on public.yard_fuel_check_reviews (company_id, reading_id, reviewed_at desc);

-- -----------------------------------------------------------------------------
-- Row rules: reads only (every write goes through the functions below)
-- -----------------------------------------------------------------------------
alter table public.yard_fuel_tanks enable row level security;
alter table public.yard_fuel_deliveries enable row level security;
alter table public.yard_fuel_delivery_prices enable row level security;
alter table public.yard_fuel_fills enable row level security;
alter table public.yard_fuel_fill_costs enable row level security;
alter table public.yard_fuel_readings enable row level security;
alter table public.yard_fuel_settings enable row level security;
alter table public.yard_fuel_check_reviews enable row level security;

create policy yard_fuel_tanks_read on public.yard_fuel_tanks for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('fleet.view')) or (select private.costs_ok())
              or (active and (select private.has_permission('driver.portal')))));
create policy yard_fuel_deliveries_read on public.yard_fuel_deliveries for select to authenticated
  using (company_id = (select private.current_company_id()) and ((select private.has_permission('fleet.view')) or (select private.costs_ok())));
create policy yard_fuel_delivery_prices_read on public.yard_fuel_delivery_prices for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));
create policy yard_fuel_fills_read on public.yard_fuel_fills for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('fleet.view')) or (select private.costs_ok()) or driver_id = (select private.my_driver_id())));
create policy yard_fuel_fill_costs_read on public.yard_fuel_fill_costs for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));
create policy yard_fuel_readings_read on public.yard_fuel_readings for select to authenticated
  using (company_id = (select private.current_company_id()) and ((select private.has_permission('fleet.view')) or (select private.costs_ok())));
create policy yard_fuel_settings_read on public.yard_fuel_settings for select to authenticated
  using (company_id = (select private.current_company_id()) and ((select private.has_permission('fleet.view')) or (select private.costs_ok())));
create policy yard_fuel_check_reviews_read on public.yard_fuel_check_reviews for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));

revoke all on public.yard_fuel_tanks, public.yard_fuel_deliveries, public.yard_fuel_delivery_prices, public.yard_fuel_fills,
  public.yard_fuel_fill_costs, public.yard_fuel_readings, public.yard_fuel_settings, public.yard_fuel_check_reviews from anon, authenticated;
grant select on public.yard_fuel_tanks, public.yard_fuel_deliveries, public.yard_fuel_delivery_prices, public.yard_fuel_fills,
  public.yard_fuel_fill_costs, public.yard_fuel_readings, public.yard_fuel_settings, public.yard_fuel_check_reviews to authenticated;

-- Fuel type per truck and per entered price (FUEL3 Q1). trucks is written column by column (fleet.edit, RLS): the new
-- column gets the same rights as the others.
alter table public.trucks add column if not exists fuel_type text not null default 'diesel';
alter table public.trucks add constraint trucks_fuel_type check (fuel_type in ('diesel', 'gasoline'));
grant select (fuel_type), insert (fuel_type), update (fuel_type) on public.trucks to authenticated;
alter table public.fuel_price_entries add column if not exists fuel_type text not null default 'diesel';
alter table public.fuel_price_entries add constraint fuel_price_entries_fuel_type check (fuel_type in ('diesel', 'gasoline'));
create index fuel_price_entries_type on public.fuel_price_entries (company_id, fuel_type, effective_from desc, entered_at desc);

-- The unpaid-bill read-only guard (PAY1) on the new company tables.
select private.billing_guard_attach();

-- -----------------------------------------------------------------------------
-- Internal: times, the tank's average cost, the tank check
-- -----------------------------------------------------------------------------
-- A day and an optional "HH:MM" in the company's time zone as a moment. Without a time: now when the day is today,
-- otherwise noon of that day.
create or replace function private.yard_fuel_moment(p_company uuid, p_day date, p_time text)
returns timestamptz
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz text := private.business_timezone(p_company);
  v_time text := nullif(trim(coalesce(p_time, '')), '');
begin
  if v_time is not null then
    if v_time !~ '^([01]?[0-9]|2[0-3]):[0-5][0-9]$' then
      raise exception 'Enter the time as hours and minutes, for example 14:30.' using errcode = '22023';
    end if;
    return (p_day + v_time::time) at time zone v_tz;
  end if;
  if p_day = private.business_today(p_company) then
    return now();
  end if;
  return (p_day + time '12:00') at time zone v_tz;
end;
$$;
revoke all on function private.yard_fuel_moment(uuid, date, text) from public, anon, authenticated;

-- The tank's moving weighted average cost (see the header). With p_write, each fill's charge is stored in
-- yard_fuel_fill_costs (voided fills: none). Returns the state after the last event: the average now (mills), the
-- gallons of known cost and their value (cents).
create or replace function private.yard_tank_recost(p_company uuid, p_tank uuid, p_write boolean default true)
returns table (avg_mills integer, known_gallons numeric, value_cents numeric)
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_known numeric := 0;
  v_value numeric := 0;
  v_avg numeric;          -- cents per gallon
begin
  if p_write then
    perform 1 from public.yard_fuel_tanks t where t.id = p_tank and t.company_id = p_company for update;
  end if;
  for r in
    select e.* from (
      select 'd'::text as k, d.delivered_at as at, 0 as ord, d.entered_at as entered, d.id, d.gallons::numeric as gallons, pr.total_cents
        from public.yard_fuel_deliveries d
        join public.yard_fuel_delivery_prices pr on pr.id = d.id and pr.company_id = d.company_id
       where d.company_id = p_company and d.tank_id = p_tank and not d.voided
      union all
      select 'f'::text, f.filled_at, 1, f.entered_at, f.id, f.gallons::numeric, null::bigint
        from public.yard_fuel_fills f
       where f.company_id = p_company and f.tank_id = p_tank and not f.voided
    ) e
    order by e.at, e.ord, e.entered, e.id
  loop
    if r.k = 'd' then
      v_known := v_known + r.gallons;
      v_value := v_value + r.total_cents;
      v_avg := v_value / v_known;
    else
      if p_write then
        insert into public.yard_fuel_fill_costs as c (id, company_id, avg_mills, cost_cents, computed_at)
        values (r.id, p_company, case when v_avg is not null then round(v_avg * 10)::integer end,
                case when v_avg is not null then round(r.gallons * v_avg)::bigint end, clock_timestamp())
        on conflict (id) do update set avg_mills = excluded.avg_mills, cost_cents = excluded.cost_cents, computed_at = excluded.computed_at
         where c.avg_mills is distinct from excluded.avg_mills or c.cost_cents is distinct from excluded.cost_cents;
      end if;
      v_known := greatest(0, v_known - r.gallons);
      v_value := case when v_avg is null then 0 else v_known * v_avg end;
    end if;
  end loop;
  if p_write then
    -- A voided fill (or one moved to another tank and voided there) charges nothing.
    update public.yard_fuel_fill_costs c set avg_mills = null, cost_cents = null, computed_at = clock_timestamp()
      from public.yard_fuel_fills f
     where f.id = c.id and f.company_id = p_company and c.company_id = p_company and f.voided
       and (c.avg_mills is not null or c.cost_cents is not null);
  end if;
  return query select case when v_avg is not null then round(v_avg * 10)::integer end, v_known, round(v_value);
end;
$$;
revoke all on function private.yard_tank_recost(uuid, uuid, boolean) from public, anon, authenticated;

-- Each reading of the company's tanks against the previous reading of the same tank (gallons only).
create or replace function private.yard_fuel_check_rows(p_company uuid)
returns table (reading_id uuid, tank_id uuid, read_at timestamptz, read_on date, gallons numeric, percent numeric, note text,
               prev_id uuid, prev_at timestamptz, prev_gallons numeric, delivered numeric, pumped numeric, expected numeric, gap numeric)
language sql
stable
security definer
set search_path = ''
as $$
  with r as (
    select x.id, x.tank_id, x.read_at, x.read_on, x.gallons, x.percent, x.note,
           lag(x.id) over w as prev_id, lag(x.read_at) over w as prev_at, lag(x.gallons) over w as prev_gallons
      from public.yard_fuel_readings x
     where x.company_id = p_company and not x.voided
    window w as (partition by x.tank_id order by x.read_at, x.entered_at, x.id)
  )
  select r.id, r.tank_id, r.read_at, r.read_on, r.gallons, r.percent, r.note, r.prev_id, r.prev_at, r.prev_gallons,
         d.g, f.g,
         case when r.prev_id is not null then r.prev_gallons + d.g - f.g end,
         case when r.prev_id is not null then r.gallons - (r.prev_gallons + d.g - f.g) end
    from r
    cross join lateral (
      select coalesce(sum(dd.gallons), 0)::numeric as g from public.yard_fuel_deliveries dd
       where dd.company_id = p_company and dd.tank_id = r.tank_id and not dd.voided and r.prev_at is not null
         and dd.delivered_at > r.prev_at and dd.delivered_at <= r.read_at) d
    cross join lateral (
      select coalesce(sum(ff.gallons), 0)::numeric as g from public.yard_fuel_fills ff
       where ff.company_id = p_company and ff.tank_id = r.tank_id and not ff.voided and r.prev_at is not null
         and ff.filled_at > r.prev_at and ff.filled_at <= r.read_at) f
$$;
revoke all on function private.yard_fuel_check_rows(uuid) from public, anon, authenticated;

-- The open "Fuel to check" items: gaps over the threshold whose latest review is not OK.
create or replace function private.yard_fuel_open_checks(p_company uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
    from private.yard_fuel_check_rows(p_company) c
    cross join (select s.gap_gallons from public.yard_fuel_settings s where s.company_id = p_company) t
   where c.gap is not null and t.gap_gallons is not null and abs(c.gap) > t.gap_gallons
     and coalesce((select v.status from public.yard_fuel_check_reviews v where v.company_id = p_company and v.reading_id = c.reading_id
                    order by v.reviewed_at desc, v.id desc limit 1), 'open') <> 'ok';
$$;
revoke all on function private.yard_fuel_open_checks(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Tanks (fleet.edit)
-- -----------------------------------------------------------------------------
create or replace function public.yard_fuel_tank_save(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_name text := trim(coalesce(p ->> 'name', ''));
  v_type text := coalesce(p ->> 'fuel_type', '');
  v_capacity numeric;
  v_location uuid := nullif(p ->> 'location_id', '')::uuid;
  v_active boolean := coalesce((p ->> 'active')::boolean, true);
  v_old public.yard_fuel_tanks%rowtype;
begin
  perform private.require_permission('fleet.edit');
  if length(v_name) < 1 or length(v_name) > 80 then
    raise exception 'Give the tank a name (up to 80 characters), for example "Diesel tank".' using errcode = '22023';
  end if;
  if v_type not in ('diesel', 'gasoline') then
    raise exception 'Choose diesel or gasoline.' using errcode = '22023';
  end if;
  begin
    v_capacity := (p ->> 'capacity_gallons')::numeric;
  exception when others then
    v_capacity := null;
  end;
  if v_capacity is null or v_capacity <= 0 or v_capacity > 100000 or v_capacity <> round(v_capacity, 1) then
    raise exception 'Enter the tank''s capacity in gallons, for example 4000.' using errcode = '22023';
  end if;
  if v_location is not null and not exists (select 1 from public.company_locations l where l.id = v_location and l.company_id = v_company) then
    raise exception 'Choose one of your locations.' using errcode = '22023';
  end if;
  if v_active and exists (select 1 from public.yard_fuel_tanks t where t.company_id = v_company and t.active and lower(trim(t.name)) = lower(v_name)
                          and t.id is distinct from v_id) then
    raise exception 'You already have a tank called "%". Choose another name.', v_name using errcode = '23505';
  end if;
  if v_id is null then
    insert into public.yard_fuel_tanks (company_id, name, fuel_type, capacity_gallons, location_id, active, created_by, updated_by)
    values (v_company, v_name, v_type, v_capacity, v_location, v_active, auth.uid(), auth.uid()) returning id into v_id;
    perform private.log_event('yard_fuel.tank.add', 'yard_fuel_tank', v_id, format('Yard tank added: %s (%s, %s gal)', v_name, v_type, v_capacity), '{}'::jsonb);
  else
    select * into v_old from public.yard_fuel_tanks t where t.id = v_id and t.company_id = v_company for update;
    if not found then
      raise exception 'Tank not found.' using errcode = 'P0002';
    end if;
    update public.yard_fuel_tanks set name = v_name, fuel_type = v_type, capacity_gallons = v_capacity, location_id = v_location,
           active = v_active, updated_by = auth.uid(), updated_at = now()
     where id = v_id;
    perform private.log_event('yard_fuel.tank.change', 'yard_fuel_tank', v_id, format('Yard tank changed: %s', v_name),
      jsonb_build_object('before', jsonb_build_object('name', v_old.name, 'fuel_type', v_old.fuel_type, 'capacity_gallons', v_old.capacity_gallons, 'active', v_old.active),
                         'after', jsonb_build_object('name', v_name, 'fuel_type', v_type, 'capacity_gallons', v_capacity, 'active', v_active)));
  end if;
  return v_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- Deliveries in (costs.manage; dollars audited as costs.* so only Costs and profit holders see them in the history)
-- -----------------------------------------------------------------------------
create or replace function public.yard_fuel_delivery_record(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_tank uuid := nullif(p ->> 'tank_id', '')::uuid;
  v_day date;
  v_at timestamptz;
  v_gallons numeric;
  v_mills integer;
  v_total bigint;
  v_old public.yard_fuel_deliveries%rowtype;
  v_old_total bigint;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_tank_name text;
  v_today date := private.business_today(v_company);
begin
  select t.name into v_tank_name from public.yard_fuel_tanks t where t.id = v_tank and t.company_id = v_company;
  if v_tank_name is null then
    raise exception 'Choose one of your yard tanks.' using errcode = '22023';
  end if;
  begin
    v_day := nullif(p ->> 'delivered_on', '')::date;
    v_gallons := (p ->> 'gallons')::numeric;
    v_mills := nullif(p ->> 'price_mills', '')::integer;
    v_total := nullif(p ->> 'total_cents', '')::bigint;
  exception when others then
    raise exception 'Check the date, gallons and price.' using errcode = '22023';
  end;
  if v_day is null or v_day > v_today or v_day < v_today - 366 then
    raise exception 'Enter the delivery date (up to a year back, not in the future).' using errcode = '22023';
  end if;
  if v_gallons is null or v_gallons <= 0 or v_gallons > 100000 or v_gallons <> round(v_gallons, 1) then
    raise exception 'Enter the gallons delivered, for example 3000 or 2875.5.' using errcode = '22023';
  end if;
  if (v_mills is null) = (v_total is null) then
    raise exception 'Enter either the price per gallon or the invoice total.' using errcode = '22023';
  end if;
  if v_mills is not null and (v_mills < 1 or v_mills > 100000) then
    raise exception 'Enter a price per gallon from $0.001 to $100.000.' using errcode = '22023';
  end if;
  v_total := coalesce(v_total, round(v_gallons * v_mills / 10.0)::bigint);
  if v_total < 1 or v_total > 100000000 then
    raise exception 'Enter an invoice total above $0 and up to $1,000,000.' using errcode = '22023';
  end if;
  v_at := private.yard_fuel_moment(v_company, v_day, p ->> 'time');
  if length(coalesce(p ->> 'supplier', '')) > 120 or length(coalesce(p ->> 'invoice_ref', '')) > 80 then
    raise exception 'Keep the supplier under 120 characters and the invoice number under 80.' using errcode = '22023';
  end if;

  if v_id is null then
    insert into public.yard_fuel_deliveries (company_id, tank_id, delivered_on, delivered_at, gallons, supplier, invoice_ref, entered_by)
    values (v_company, v_tank, v_day, v_at, v_gallons, trim(coalesce(p ->> 'supplier', '')), trim(coalesce(p ->> 'invoice_ref', '')), auth.uid())
    returning id into v_id;
    insert into public.yard_fuel_delivery_prices (id, company_id, total_cents, price_mills) values (v_id, v_company, v_total, v_mills);
    perform private.log_event('costs.yard_fuel.delivery', 'yard_fuel_delivery', v_id,
      format('Yard fuel delivered: %s gal into %s for $%s', v_gallons, v_tank_name, to_char(v_total / 100.0, 'FM999,999,990.00')),
      jsonb_build_object('tank_id', v_tank, 'gallons', v_gallons, 'total_cents', v_total, 'price_mills', v_mills, 'delivered_on', v_day));
  else
    select * into v_old from public.yard_fuel_deliveries d where d.id = v_id and d.company_id = v_company for update;
    if not found then
      raise exception 'Delivery not found.' using errcode = 'P0002';
    end if;
    if v_old.voided then
      raise exception 'This delivery was voided. Record it again instead.' using errcode = '22023';
    end if;
    if length(v_reason) < 3 or length(v_reason) > 300 then
      raise exception 'Say why the delivery is corrected.' using errcode = '22023';
    end if;
    select pr.total_cents into v_old_total from public.yard_fuel_delivery_prices pr where pr.id = v_id;
    update public.yard_fuel_deliveries set tank_id = v_tank, delivered_on = v_day, delivered_at = v_at, gallons = v_gallons,
           supplier = trim(coalesce(p ->> 'supplier', '')), invoice_ref = trim(coalesce(p ->> 'invoice_ref', '')),
           updated_by = auth.uid(), updated_at = now()
     where id = v_id;
    update public.yard_fuel_delivery_prices set total_cents = v_total, price_mills = v_mills where id = v_id;
    perform private.log_event('costs.yard_fuel.delivery.correct', 'yard_fuel_delivery', v_id,
      format('Yard fuel delivery corrected: %s', v_reason),
      jsonb_build_object('before', jsonb_build_object('tank_id', v_old.tank_id, 'gallons', v_old.gallons, 'delivered_on', v_old.delivered_on, 'total_cents', v_old_total),
                         'after', jsonb_build_object('tank_id', v_tank, 'gallons', v_gallons, 'delivered_on', v_day, 'total_cents', v_total), 'reason', v_reason));
    if v_old.tank_id <> v_tank then
      perform private.yard_tank_recost(v_company, v_old.tank_id);
    end if;
  end if;
  perform private.yard_tank_recost(v_company, v_tank);
  return v_id;
end;
$$;

create or replace function public.yard_fuel_delivery_void(p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_reason text := trim(coalesce(p_reason, ''));
  v_d public.yard_fuel_deliveries%rowtype;
begin
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Say why the delivery is voided.' using errcode = '22023';
  end if;
  select * into v_d from public.yard_fuel_deliveries d where d.id = p_id and d.company_id = v_company for update;
  if not found then
    raise exception 'Delivery not found.' using errcode = 'P0002';
  end if;
  if v_d.voided then
    return;
  end if;
  update public.yard_fuel_deliveries set voided = true, void_reason = v_reason, updated_by = auth.uid(), updated_at = now() where id = p_id;
  perform private.log_event('costs.yard_fuel.delivery.void', 'yard_fuel_delivery', p_id, format('Yard fuel delivery voided: %s', v_reason),
    jsonb_build_object('gallons', v_d.gallons, 'tank_id', v_d.tank_id));
  perform private.yard_tank_recost(v_company, v_d.tank_id);
end;
$$;

-- -----------------------------------------------------------------------------
-- Fills out: drivers (My Day, also offline) and the office (fleet.edit)
-- -----------------------------------------------------------------------------
create or replace function public.yard_fuel_fill_record(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_key uuid;
  v_tank uuid;
  v_truck uuid;
  v_at timestamptz;
  v_gallons numeric;
  v_odometer integer;
  v_office boolean := private.has_permission('fleet.edit');
  -- Only the office (fleet.edit) records an office fill; everyone else records from My Day, whatever the request says.
  v_my_day boolean := not private.has_permission('fleet.edit') or coalesce((p ->> 'my_day') = 'true', false);
  v_tz text := private.business_timezone(v_company);
  v_day date;
  v_driver uuid;
  v_id uuid;
  v_tank_row public.yard_fuel_tanks%rowtype;
  v_unit text;
begin
  begin
    v_key := nullif(p ->> 'submission_key', '')::uuid;
    v_tank := nullif(p ->> 'tank_id', '')::uuid;
    v_truck := nullif(p ->> 'truck_id', '')::uuid;
    -- The moment tapped (the phone), or a day and an optional time in the company's time zone (the office).
    v_at := coalesce(nullif(p ->> 'filled_at', '')::timestamptz,
                     case when nullif(p ->> 'filled_on', '') is not null then private.yard_fuel_moment(v_company, (p ->> 'filled_on')::date, p ->> 'time') end,
                     now());
    v_gallons := (p ->> 'gallons')::numeric;
    v_odometer := nullif(p ->> 'odometer', '')::integer;
  exception when others then
    raise exception 'Check the gallons and the odometer.' using errcode = '22023';
  end;
  -- While the company is read-only (an unpaid Taviron bill) only the drivers' entry point stays open: a fill is then
  -- always a My Day fill (the person's own truck that day, at most 48 hours back), never an office fill (security review
  -- 2026-11-29).
  if private.billing_read_only(v_company) then
    v_my_day := true;
  end if;
  -- The same tap or a replay from the phone's queue: the fill already recorded, once.
  if v_key is not null then
    select f.id into v_id from public.yard_fuel_fills f where f.company_id = v_company and f.submission_key = v_key and f.entered_by = auth.uid();
    if v_id is not null then
      return jsonb_build_object('fill_id', v_id, 'created', false);
    end if;
  end if;
  select * into v_tank_row from public.yard_fuel_tanks t where t.id = v_tank and t.company_id = v_company;
  if not found then
    raise exception 'Choose one of your yard tanks.' using errcode = '22023';
  end if;
  if not v_tank_row.active then
    raise exception 'The tank "%" is no longer in use. Choose another tank or tell the office.', v_tank_row.name using errcode = '22023';
  end if;
  if v_gallons is null or v_gallons <= 0 or v_gallons > 1000 or v_gallons <> round(v_gallons, 1) then
    raise exception 'Enter the gallons from the pump display, for example 84.6.' using errcode = '22023';
  end if;
  if v_odometer is not null and (v_odometer < 0 or v_odometer > 9999999) then
    raise exception 'Enter the odometer in whole miles.' using errcode = '22023';
  end if;
  if v_at > now() + interval '5 minutes' then
    raise exception 'The time of the fill cannot be in the future.' using errcode = '22023';
  end if;
  if v_my_day and v_at < now() - interval '48 hours' then
    raise exception 'A fill can be sent from the phone up to two days later. Tell the office the gallons instead.' using errcode = '22023';
  end if;
  if v_at < now() - interval '120 days' then
    raise exception 'A fill can be recorded up to 120 days back.' using errcode = '22023';
  end if;
  v_day := (v_at at time zone v_tz)::date;
  -- Who may record for this truck (B130): fleet.edit always; a driver for their own truck or a truck on their load that day.
  v_driver := private.fuel_writer(v_company, v_truck, v_day);
  if v_driver is null then
    if v_my_day then
      v_driver := private.my_driver_id();
    else
      v_driver := nullif(p ->> 'driver_id', '')::uuid;
      if v_driver is not null and not exists (select 1 from public.drivers d where d.id = v_driver and d.company_id = v_company) then
        raise exception 'Choose one of your drivers.' using errcode = '22023';
      end if;
    end if;
  end if;
  select t.unit_number into v_unit from public.trucks t where t.id = v_truck and t.company_id = v_company;
  insert into public.yard_fuel_fills (company_id, tank_id, truck_id, driver_id, filled_at, filled_on, gallons, odometer, source, submission_key, entered_by)
  values (v_company, v_tank, v_truck, v_driver, v_at, v_day, v_gallons, v_odometer, case when v_my_day then 'my_day' else 'office' end, v_key, auth.uid())
  on conflict (company_id, submission_key) where submission_key is not null do nothing
  returning id into v_id;
  if v_id is null then
    select f.id into v_id from public.yard_fuel_fills f where f.company_id = v_company and f.submission_key = v_key;
    return jsonb_build_object('fill_id', v_id, 'created', false);
  end if;
  perform private.yard_tank_recost(v_company, v_tank);
  perform private.log_event('yard_fuel.fill', 'yard_fuel_fill', v_id, format('Yard fuel: %s gal into truck %s from %s', v_gallons, v_unit, v_tank_row.name),
    jsonb_build_object('tank_id', v_tank, 'truck_id', v_truck, 'gallons', v_gallons, 'filled_on', v_day, 'source', case when v_my_day then 'my_day' else 'office' end));
  return jsonb_build_object('fill_id', v_id, 'created', true);
end;
$$;

create or replace function public.yard_fuel_fill_correct(p_id uuid, p jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_f public.yard_fuel_fills%rowtype;
  v_tank uuid;
  v_truck uuid;
  v_driver uuid;
  v_gallons numeric;
  v_odometer integer;
  v_at timestamptz;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
begin
  perform private.require_permission('fleet.edit');
  select * into v_f from public.yard_fuel_fills f where f.id = p_id and f.company_id = v_company for update;
  if not found then
    raise exception 'Fill not found.' using errcode = 'P0002';
  end if;
  if v_f.voided then
    raise exception 'This fill was voided. Record it again instead.' using errcode = '22023';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Say why the fill is corrected.' using errcode = '22023';
  end if;
  begin
    v_tank := coalesce(nullif(p ->> 'tank_id', '')::uuid, v_f.tank_id);
    v_truck := coalesce(nullif(p ->> 'truck_id', '')::uuid, v_f.truck_id);
    v_driver := case when p ? 'driver_id' then nullif(p ->> 'driver_id', '')::uuid else v_f.driver_id end;
    v_gallons := coalesce(nullif(p ->> 'gallons', '')::numeric, v_f.gallons);
    v_odometer := case when p ? 'odometer' then nullif(p ->> 'odometer', '')::integer else v_f.odometer end;
    v_at := coalesce(nullif(p ->> 'filled_at', '')::timestamptz, v_f.filled_at);
  exception when others then
    raise exception 'Check the gallons and the odometer.' using errcode = '22023';
  end;
  if not exists (select 1 from public.yard_fuel_tanks t where t.id = v_tank and t.company_id = v_company) then
    raise exception 'Choose one of your yard tanks.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.trucks t where t.id = v_truck and t.company_id = v_company) then
    raise exception 'Choose one of your trucks.' using errcode = '22023';
  end if;
  if v_driver is not null and not exists (select 1 from public.drivers d where d.id = v_driver and d.company_id = v_company) then
    raise exception 'Choose one of your drivers.' using errcode = '22023';
  end if;
  if v_gallons <= 0 or v_gallons > 1000 or v_gallons <> round(v_gallons, 1) then
    raise exception 'Enter the gallons from the pump display, for example 84.6.' using errcode = '22023';
  end if;
  if v_odometer is not null and (v_odometer < 0 or v_odometer > 9999999) then
    raise exception 'Enter the odometer in whole miles.' using errcode = '22023';
  end if;
  if v_at > now() + interval '5 minutes' or v_at < now() - interval '366 days' then
    raise exception 'Choose when the fill was made (within the last year).' using errcode = '22023';
  end if;
  update public.yard_fuel_fills set tank_id = v_tank, truck_id = v_truck, driver_id = v_driver, gallons = v_gallons, odometer = v_odometer,
         filled_at = v_at, filled_on = (v_at at time zone private.business_timezone(v_company))::date,
         corrected_by = auth.uid(), corrected_at = now(), correction_note = v_reason
   where id = p_id;
  perform private.log_event('yard_fuel.fill.correct', 'yard_fuel_fill', p_id, format('Yard fuel fill corrected: %s', v_reason),
    jsonb_build_object('before', jsonb_build_object('tank_id', v_f.tank_id, 'truck_id', v_f.truck_id, 'gallons', v_f.gallons, 'filled_at', v_f.filled_at, 'odometer', v_f.odometer),
                       'after', jsonb_build_object('tank_id', v_tank, 'truck_id', v_truck, 'gallons', v_gallons, 'filled_at', v_at, 'odometer', v_odometer), 'reason', v_reason));
  if v_f.tank_id <> v_tank then
    perform private.yard_tank_recost(v_company, v_f.tank_id);
  end if;
  perform private.yard_tank_recost(v_company, v_tank);
end;
$$;

create or replace function public.yard_fuel_fill_void(p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_reason text := trim(coalesce(p_reason, ''));
  v_f public.yard_fuel_fills%rowtype;
begin
  perform private.require_permission('fleet.edit');
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Say why the fill is voided.' using errcode = '22023';
  end if;
  select * into v_f from public.yard_fuel_fills f where f.id = p_id and f.company_id = v_company for update;
  if not found then
    raise exception 'Fill not found.' using errcode = 'P0002';
  end if;
  if v_f.voided then
    return;
  end if;
  update public.yard_fuel_fills set voided = true, void_reason = v_reason, corrected_by = auth.uid(), corrected_at = now() where id = p_id;
  perform private.log_event('yard_fuel.fill.void', 'yard_fuel_fill', p_id, format('Yard fuel fill voided: %s', v_reason),
    jsonb_build_object('gallons', v_f.gallons, 'tank_id', v_f.tank_id, 'truck_id', v_f.truck_id));
  perform private.yard_tank_recost(v_company, v_f.tank_id);
end;
$$;

-- -----------------------------------------------------------------------------
-- Photos (private field-report-photos bucket; the app stores the bytes with the service role at the reserved path)
-- -----------------------------------------------------------------------------
create or replace function public.yard_fuel_fill_photo_begin(p_fill uuid, p_mime text, p_size integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_f public.yard_fuel_fills%rowtype;
  v_path text;
begin
  select * into v_f from public.yard_fuel_fills f where f.id = p_fill and f.company_id = v_company for update;
  if not found or not (private.has_permission('fleet.edit') or (v_f.entered_by = auth.uid() and v_f.entered_at > now() - interval '24 hours')) then
    raise exception 'Fill not found.' using errcode = 'P0002';
  end if;
  -- While read-only: only the person who recorded the fill adds its photo (security review 2026-11-29).
  if private.billing_read_only(v_company) and v_f.entered_by is distinct from auth.uid() then
    raise exception 'Fill not found.' using errcode = 'P0002';
  end if;
  if p_mime is null or p_mime not in ('image/jpeg', 'image/png', 'image/webp') or p_size is null or p_size < 1 or p_size > 5242880 then
    raise exception 'Photos must be JPEG, PNG or WebP and at most 5 MB.' using errcode = '22023';
  end if;
  if v_f.meter_photo_path is not null then
    raise exception 'This fill already has its meter photo.' using errcode = '22023';
  end if;
  v_path := format('%s/yard-fuel/fills/%s.%s', v_company, gen_random_uuid(), case p_mime when 'image/png' then 'png' when 'image/webp' then 'webp' else 'jpg' end);
  update public.yard_fuel_fills set meter_photo_path = v_path, meter_photo_mime = p_mime where id = p_fill;
  return v_path;
end;
$$;

create or replace function public.yard_fuel_fill_photo_path(p_fill uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select f.meter_photo_path from public.yard_fuel_fills f
   where f.id = p_fill and f.company_id = private.require_company()
     and (private.has_permission('fleet.view') or private.costs_ok() or (f.driver_id is not null and f.driver_id = private.my_driver_id()));
$$;

create or replace function public.yard_fuel_delivery_photo_begin(p_delivery uuid, p_mime text, p_size integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_old text;
  v_path text;
begin
  select pr.invoice_photo_path into v_old from public.yard_fuel_delivery_prices pr where pr.id = p_delivery and pr.company_id = v_company for update;
  if not found then
    raise exception 'Delivery not found.' using errcode = 'P0002';
  end if;
  if p_mime is null or p_mime not in ('image/jpeg', 'image/png', 'image/webp') or p_size is null or p_size < 1 or p_size > 5242880 then
    raise exception 'Photos must be JPEG, PNG or WebP and at most 5 MB.' using errcode = '22023';
  end if;
  if v_old is not null then
    raise exception 'This delivery already has its invoice photo.' using errcode = '22023';
  end if;
  v_path := format('%s/yard-fuel/deliveries/%s.%s', v_company, gen_random_uuid(), case p_mime when 'image/png' then 'png' when 'image/webp' then 'webp' else 'jpg' end);
  update public.yard_fuel_delivery_prices set invoice_photo_path = v_path, invoice_photo_mime = p_mime where id = p_delivery;
  return v_path;
end;
$$;

create or replace function public.yard_fuel_delivery_photo_path(p_delivery uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select pr.invoice_photo_path from public.yard_fuel_delivery_prices pr
   where pr.id = p_delivery and pr.company_id = private.require_company() and private.costs_ok();
$$;

-- -----------------------------------------------------------------------------
-- The tank check (readings: fleet.edit or costs.manage; threshold and decisions: costs.manage)
-- -----------------------------------------------------------------------------
create or replace function public.yard_fuel_reading_record(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_tank public.yard_fuel_tanks%rowtype;
  v_day date;
  v_at timestamptz;
  v_gallons numeric;
  v_percent numeric;
  v_id uuid;
  v_today date := private.business_today(v_company);
begin
  if not (private.has_permission('fleet.edit') or (private.has_permission('costs.manage') and private.costs_ok() and private.support_company() is null)) then
    raise exception 'You do not have permission to perform this action (fleet.edit).' using errcode = '42501';
  end if;
  select * into v_tank from public.yard_fuel_tanks t where t.id = nullif(p ->> 'tank_id', '')::uuid and t.company_id = v_company;
  if not found then
    raise exception 'Choose one of your yard tanks.' using errcode = '22023';
  end if;
  begin
    v_day := coalesce(nullif(p ->> 'read_on', '')::date, v_today);
    v_gallons := nullif(p ->> 'gallons', '')::numeric;
    v_percent := nullif(p ->> 'percent', '')::numeric;
  exception when others then
    raise exception 'Enter the reading in gallons or as a percent of the tank.' using errcode = '22023';
  end;
  if (v_gallons is null) = (v_percent is null) then
    raise exception 'Enter the reading in gallons or as a percent of the tank.' using errcode = '22023';
  end if;
  if v_percent is not null then
    if v_percent < 0 or v_percent > 100 or v_percent <> round(v_percent, 1) then
      raise exception 'Enter a percent from 0 to 100.' using errcode = '22023';
    end if;
    v_gallons := round(v_tank.capacity_gallons * v_percent / 100, 1);
  end if;
  if v_gallons < 0 or v_gallons > v_tank.capacity_gallons or v_gallons <> round(v_gallons, 1) then
    raise exception 'Enter gallons from 0 to the tank''s capacity (% gal).', trim(to_char(v_tank.capacity_gallons, 'FM999,990.0')) using errcode = '22023';
  end if;
  if v_day > v_today or v_day < v_today - 120 then
    raise exception 'Enter the day of the reading (up to 120 days back, not in the future).' using errcode = '22023';
  end if;
  v_at := private.yard_fuel_moment(v_company, v_day, p ->> 'time');
  if v_at > now() + interval '5 minutes' then
    raise exception 'The reading cannot be in the future.' using errcode = '22023';
  end if;
  insert into public.yard_fuel_readings (company_id, tank_id, read_on, read_at, gallons, percent, note, entered_by)
  values (v_company, v_tank.id, v_day, v_at, v_gallons, v_percent, private.clean_text(p ->> 'note', 300, 'Note'), auth.uid())
  returning id into v_id;
  perform private.log_event('yard_fuel.reading', 'yard_fuel_reading', v_id, format('Tank reading: %s gal in %s', v_gallons, v_tank.name),
    jsonb_build_object('tank_id', v_tank.id, 'gallons', v_gallons, 'percent', v_percent));
  return v_id;
end;
$$;

create or replace function public.yard_fuel_reading_void(p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_reason text := trim(coalesce(p_reason, ''));
  v_r public.yard_fuel_readings%rowtype;
begin
  if not (private.has_permission('fleet.edit') or (private.has_permission('costs.manage') and private.costs_ok() and private.support_company() is null)) then
    raise exception 'You do not have permission to perform this action (fleet.edit).' using errcode = '42501';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Say why the reading is voided.' using errcode = '22023';
  end if;
  select * into v_r from public.yard_fuel_readings r where r.id = p_id and r.company_id = v_company for update;
  if not found then
    raise exception 'Reading not found.' using errcode = 'P0002';
  end if;
  if v_r.voided then
    return;
  end if;
  update public.yard_fuel_readings set voided = true, void_reason = v_reason where id = p_id;
  perform private.log_event('yard_fuel.reading.void', 'yard_fuel_reading', p_id, format('Tank reading voided: %s', v_reason), jsonb_build_object('gallons', v_r.gallons));
end;
$$;

create or replace function public.yard_fuel_set_gap_threshold(p_gallons numeric)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_prev numeric;
begin
  if p_gallons is not null and (p_gallons <= 0 or p_gallons > 100000 or p_gallons <> round(p_gallons, 1)) then
    raise exception 'Enter the gallons above which a gap goes to Fuel to check, or leave it empty to only show the gap.' using errcode = '22023';
  end if;
  select s.gap_gallons into v_prev from public.yard_fuel_settings s where s.company_id = v_company;
  insert into public.yard_fuel_settings as s (company_id, gap_gallons, updated_by, updated_at) values (v_company, p_gallons, auth.uid(), now())
  on conflict (company_id) do update set gap_gallons = excluded.gap_gallons, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  perform private.log_event('costs.yard_fuel.threshold', 'yard_fuel_settings', v_company,
    case when p_gallons is null then 'Tank check: no threshold (gaps are only shown)' else format('Tank check: gaps over %s gal go to Fuel to check', p_gallons) end,
    jsonb_build_object('gap_gallons', p_gallons, 'previous', v_prev));
end;
$$;

create or replace function public.yard_fuel_review(p_reading uuid, p_status text, p_note text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_note text := trim(coalesce(p_note, ''));
  v_gap numeric;
  v_found boolean;
  v_id uuid;
begin
  if p_status is null or p_status not in ('ok', 'follow_up') then
    raise exception 'Mark it OK or Needs follow-up.' using errcode = '22023';
  end if;
  if length(v_note) > 500 then
    raise exception 'Keep the note under 500 characters.' using errcode = '22023';
  end if;
  if p_status = 'follow_up' and length(v_note) < 3 then
    raise exception 'Add a note: what will be followed up.' using errcode = '22023';
  end if;
  select c.gap, true into v_gap, v_found from private.yard_fuel_check_rows(v_company) c where c.reading_id = p_reading;
  if not coalesce(v_found, false) then
    raise exception 'Reading not found.' using errcode = 'P0002';
  end if;
  if v_gap is null then
    raise exception 'This is the tank''s first reading: there is nothing to compare it with yet.' using errcode = '22023';
  end if;
  insert into public.yard_fuel_check_reviews (company_id, reading_id, status, note, gap_gallons, reviewed_by)
  values (v_company, p_reading, p_status, v_note, v_gap, auth.uid()) returning id into v_id;
  perform private.log_event('costs.yard_fuel.check', 'yard_fuel_reading', p_reading,
    format('Fuel to check: tank gap of %s gal marked %s', v_gap, case p_status when 'ok' then 'OK' else 'needs follow-up' end),
    jsonb_build_object('status', p_status, 'note', v_note, 'gap_gallons', v_gap));
  return v_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- Reading the yard (fleet.view or costs.view; dollars only with costs.view)
-- -----------------------------------------------------------------------------
create or replace function public.yard_fuel_status(p_days integer default 30)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_costs boolean := private.costs_ok();
  v_today date;
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 366);
  v_threshold numeric;
  v_tanks jsonb;
begin
  if not (private.has_permission('fleet.view') or v_costs) then
    raise exception 'You do not have permission to perform this action (fleet.view).' using errcode = '42501';
  end if;
  v_today := private.business_today(v_company);
  select s.gap_gallons into v_threshold from public.yard_fuel_settings s where s.company_id = v_company;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id, 'name', t.name, 'fuel_type', t.fuel_type, 'capacity_gallons', t.capacity_gallons, 'active', t.active,
           'location_id', t.location_id, 'location_name', l.name,
           'last_reading', case when lr.id is not null then jsonb_build_object('id', lr.id, 'gallons', lr.gallons, 'read_at', lr.read_at) end,
           'delivered_since', sd.g, 'pumped_since', sp.g,
           'estimate_gallons', case when lr.id is not null then greatest(0, lr.gallons + sd.g - sp.g) end,
           'pumped_period', pp.g, 'fills_period', pp.n,
           'avg_mills', case when v_costs then c.avg_mills end)
         order by t.active desc, t.name), '[]'::jsonb)
    into v_tanks
    from public.yard_fuel_tanks t
    left join public.company_locations l on l.id = t.location_id and l.company_id = v_company
    left join lateral (select r.id, r.gallons, r.read_at from public.yard_fuel_readings r
                        where r.company_id = v_company and r.tank_id = t.id and not r.voided order by r.read_at desc, r.entered_at desc limit 1) lr on true
    cross join lateral (select coalesce(sum(d.gallons), 0) g from public.yard_fuel_deliveries d
                         where d.company_id = v_company and d.tank_id = t.id and not d.voided and lr.read_at is not null and d.delivered_at > lr.read_at) sd
    cross join lateral (select coalesce(sum(f.gallons), 0) g from public.yard_fuel_fills f
                         where f.company_id = v_company and f.tank_id = t.id and not f.voided and lr.read_at is not null and f.filled_at > lr.read_at) sp
    cross join lateral (select coalesce(sum(f.gallons), 0) g, count(*) n from public.yard_fuel_fills f
                         where f.company_id = v_company and f.tank_id = t.id and not f.voided and f.filled_on > v_today - v_days) pp
    left join lateral (select x.avg_mills from private.yard_tank_recost(v_company, t.id, false) x where v_costs) c on true
   where t.company_id = v_company;
  return jsonb_build_object(
    'today', v_today, 'days', v_days, 'costs', v_costs, 'gap_gallons', v_threshold,
    'tanks', v_tanks,
    'trucks', coalesce((
      select jsonb_agg(jsonb_build_object('truck_id', x.truck_id, 'unit_number', x.unit_number, 'fills', x.n, 'gallons', x.g,
                                          'cost_cents', case when v_costs then x.cost end, 'unknown_cost_fills', case when v_costs then x.unknown end)
                       order by x.unit_number)
        from (select f.truck_id, tr.unit_number, count(*) n, sum(f.gallons) g, sum(fc.cost_cents) cost,
                     count(*) filter (where fc.cost_cents is null) unknown
                from public.yard_fuel_fills f
                join public.trucks tr on tr.id = f.truck_id and tr.company_id = v_company
                left join public.yard_fuel_fill_costs fc on fc.id = f.id and fc.company_id = v_company
               where f.company_id = v_company and not f.voided and f.filled_on > v_today - v_days
               group by f.truck_id, tr.unit_number) x), '[]'::jsonb),
    'checks', coalesce((
      select jsonb_agg(jsonb_build_object('reading_id', c.reading_id, 'tank_id', c.tank_id, 'read_at', c.read_at, 'gallons', c.gallons,
                                          'percent', c.percent, 'note', c.note, 'prev_at', c.prev_at, 'prev_gallons', c.prev_gallons,
                                          'delivered', c.delivered, 'pumped', c.pumped, 'expected', c.expected, 'gap', c.gap,
                                          'over', c.gap is not null and v_threshold is not null and abs(c.gap) > v_threshold)
                       order by c.read_at desc)
        from (select * from private.yard_fuel_check_rows(v_company) order by read_at desc limit 40) c), '[]'::jsonb));
end;
$$;

create or replace function public.yard_fuel_to_check()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_view();
  v_threshold numeric;
begin
  select s.gap_gallons into v_threshold from public.yard_fuel_settings s where s.company_id = v_company;
  return jsonb_build_object(
    'gap_gallons', v_threshold,
    'open', private.yard_fuel_open_checks(v_company),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'reading_id', c.reading_id, 'tank_id', c.tank_id, 'tank_name', t.name, 'read_at', c.read_at, 'gallons', c.gallons,
               'prev_at', c.prev_at, 'prev_gallons', c.prev_gallons, 'delivered', c.delivered, 'pumped', c.pumped,
               'expected', c.expected, 'gap', c.gap,
               'status', coalesce(v.status, 'open'), 'note', v.note, 'reviewed_at', v.reviewed_at, 'reviewed_by', v.reviewed_by)
             order by (coalesce(v.status, 'open') = 'ok'), c.read_at desc)
        from private.yard_fuel_check_rows(v_company) c
        join public.yard_fuel_tanks t on t.id = c.tank_id and t.company_id = v_company
        left join lateral (select r.status, r.note, r.reviewed_at, r.reviewed_by from public.yard_fuel_check_reviews r
                            where r.company_id = v_company and r.reading_id = c.reading_id order by r.reviewed_at desc, r.id desc limit 1) v on true
       where c.gap is not null and v_threshold is not null and abs(c.gap) > v_threshold
         and (coalesce(v.status, 'open') <> 'ok' or c.read_at > now() - interval '60 days')), '[]'::jsonb));
end;
$$;

-- Tanks in use without a reading for 7 days (or, for a tank added since, 7 days after it was added): the Command
-- Center's quiet reminder (normal priority), for fleet.edit or Costs and profit holders (owner default 2026-11-28, Q10).
create or replace function public.yard_fuel_checks_due()
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  if not (private.has_permission('fleet.edit') or private.costs_ok()) then
    raise exception 'You do not have permission to perform this action (fleet.edit).' using errcode = '42501';
  end if;
  return (select count(*)::integer from public.yard_fuel_tanks t
           where t.company_id = v_company and t.active
             and coalesce((select max(r.read_at) from public.yard_fuel_readings r where r.company_id = v_company and r.tank_id = t.id and not r.voided),
                          t.created_at) < now() - interval '7 days');
end;
$$;

-- -----------------------------------------------------------------------------
-- FIN1 fuel price and miles per gallon with yard-tank fills (same signatures as 20261120025400; see the header)
-- -----------------------------------------------------------------------------
drop function private.fuel_price_at(uuid, date);
create or replace function private.fuel_price_at(p_company uuid, p_on date, p_fuel_type text)
returns table (price_mills integer, source text, receipts integer, gallons numeric, entered_from date)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_type text := coalesce(p_fuel_type, 'diesel');
  v_entry public.fuel_price_entries%rowtype;
  v_rn integer;
  v_rg numeric;
  v_rc bigint;
  v_yn integer;
  v_yg numeric;
  v_yc bigint;
  v_gallons numeric;
begin
  select * into v_entry from public.fuel_price_entries e
   where e.company_id = p_company and e.fuel_type = v_type and e.effective_from <= p_on
   order by e.effective_from desc, e.entered_at desc, e.id desc limit 1;
  if found and v_entry.price_mills is not null then
    return query select v_entry.price_mills, 'entered'::text, 0, null::numeric, v_entry.effective_from;
    return;
  end if;
  -- Receipts count for their truck's fuel type.
  select count(*), coalesce(sum(f.gallons), 0), coalesce(sum(f.total_cents), 0) into v_rn, v_rg, v_rc
    from public.fuel_purchases f
    join public.trucks t on t.id = f.truck_id and t.company_id = p_company
   where f.company_id = p_company and t.fuel_type = v_type and not f.voided and f.total_cents > 0 and f.gallons > 0
     and f.purchased_on between p_on - 13 and p_on;
  -- Yard-tank fills count for their tank's fuel type, with a known cost (the tank's average cost when pumped).
  select count(*), coalesce(sum(y.gallons), 0), coalesce(sum(c.cost_cents), 0) into v_yn, v_yg, v_yc
    from public.yard_fuel_fills y
    join public.yard_fuel_tanks k on k.id = y.tank_id and k.company_id = p_company
    join public.yard_fuel_fill_costs c on c.id = y.id and c.company_id = p_company
   where y.company_id = p_company and k.fuel_type = v_type and not y.voided and c.cost_cents is not null and c.cost_cents > 0
     and y.filled_on between p_on - 13 and p_on;
  v_gallons := v_rg + v_yg;
  if v_rn + v_yn >= 1 and v_gallons > 0 then
    return query select round((v_rc + v_yc) * 10 / v_gallons)::integer,
                        (case when v_yn = 0 then 'receipts' when v_rn = 0 then 'yard' else 'receipts_yard' end)::text,
                        v_rn + v_yn, v_gallons, null::date;
    return;
  end if;
  return query select null::integer, 'unknown'::text, 0, null::numeric, null::date;
end;
$$;
revoke all on function private.fuel_price_at(uuid, date, text) from public, anon, authenticated;

-- Profit per load: 20261120025410's definition; only the fuel price now follows the truck's fuel type.
create or replace function private.profit_load_rows(p_company uuid, p_from date, p_to date)
returns table (
  key uuid, load_id uuid, assignment_id uuid, delivered_on date, order_id uuid, order_number text, customer_id uuid,
  customer_name text, truck_id uuid, truck_unit text, hired boolean, driver_id uuid, driver_name text, material_id uuid,
  materials text, tickets integer, revenue_cents bigint, material_cost_cents bigint, hours numeric, time_cost_cents bigint,
  fixed_cents bigint, miles numeric, miles_source text, miles_note text, fuel_price_mills integer, fuel_price_source text,
  mpg numeric, mpg_source text, fuel_cents bigint, profit_cents bigint, margin_bp integer, complete boolean, missing text[]
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz text := private.business_timezone(p_company);
  r public.company_cost_rates%rowtype;
  v_has_rates boolean;
  v_gps boolean;
  v_yard_lat numeric;
  v_yard_lng numeric;
begin
  select * into r from public.company_cost_rates c where c.company_id = p_company;
  v_has_rates := found and (r.truck_hour_cents is not null or r.driver_hour_cents is not null or r.per_load_cents is not null);
  v_gps := exists (select 1 from public.telematics_settings s where s.company_id = p_company and s.source = 'feed');
  select s.yard_latitude, s.yard_longitude into v_yard_lat, v_yard_lng from public.company_settings s where s.company_id = p_company;

  return query
  with tk as (
    select coalesce(t.assignment_id, t.load_id) as k, t.load_id as lid, t.assignment_id as aid, t.order_id as oid, t.truck_id as tid,
           t.driver_id as did, (t.delivered_at at time zone v_tz)::date as day, coalesce(t.material_id, l.material_id) as mid,
           case when t.unit_code = l.unit_code and l.calc_method = 'per_unit' and l.unit_rate_cents > 0
                then round(t.quantity * l.unit_rate_cents)::bigint end as value_cents,
           case when coalesce(t.material_id, l.material_id) is null then 0::bigint
                else (select round(t.quantity * m.cost_cents)::bigint
                        from private.material_cost_at(p_company, coalesce(t.material_id, l.material_id), t.unit_code, o.pickup_location_id,
                                                      (t.delivered_at at time zone v_tz)::date) m) end as material_cents
      from public.delivery_tickets t
      left join public.order_lines l on l.id = t.order_line_id and l.company_id = p_company
      left join public.orders o on o.id = t.order_id and o.company_id = p_company
     where t.company_id = p_company and t.status = 'accepted'
       and (t.delivered_at at time zone v_tz)::date between p_from and p_to
  ), loads as (
    select tk.k, min(tk.lid::text)::uuid as lid, min(tk.aid::text)::uuid as aid, min(tk.oid::text)::uuid as oid,
           min(tk.tid::text)::uuid as tid, min(tk.did::text)::uuid as did, min(tk.day) as day,
           case when count(distinct tk.mid) = 1 then min(tk.mid::text)::uuid end as mid,
           array_remove(array_agg(distinct tk.mid), null) as mids,
           count(*)::integer as n, sum(tk.value_cents)::bigint as revenue, bool_or(tk.value_cents is null) as unpriced,
           sum(tk.material_cents)::bigint as material, bool_or(tk.material_cents is null) as material_missing
      from tk group by tk.k
  ), base as (
    select l.*, a.starts_at, a.ends_at, coalesce(a.truck_id, l.tid) as truck, coalesce(a.driver_id, l.did) as driver,
           round(extract(epoch from (a.ends_at - a.starts_at)) / 3600.0, 2) as hrs,
           o.order_number as onum, o.customer_id as cid, o.pickup_location_id as pit, o.site_id, o.site_label
      from loads l
      left join public.dispatch_assignments a on a.id = l.k and a.company_id = p_company
      left join public.orders o on o.id = l.oid and o.company_id = p_company
  ), placed as (
    select b.*, tr.unit_number, tr.hauler_id is not null as is_hired, c.name as cname, d.name as dname,
           pl.latitude as pit_lat, pl.longitude as pit_lng, cs.latitude as site_lat, cs.longitude as site_lng,
           nx.next_lat, nx.next_lng, nx.has_next,
           (select string_agg(m.name, ', ' order by m.name) from public.materials m where m.company_id = p_company and m.id = any (b.mids)) as mnames
      from base b
      left join public.trucks tr on tr.id = b.truck and tr.company_id = p_company
      left join public.customers c on c.id = b.cid and c.company_id = p_company
      left join public.drivers d on d.id = b.driver and d.company_id = p_company
      left join public.company_locations pl on pl.id = b.pit and pl.company_id = p_company
      -- The job site: the order's saved site, or the one saved site of that customer with the same name (as the Route Planner).
      left join lateral (
        select s.latitude, s.longitude from public.customer_sites s
         where s.company_id = p_company and s.id = b.site_id
        union all
        select min(s.latitude), min(s.longitude) from public.customer_sites s
         where b.site_id is null and s.company_id = p_company and s.customer_id = b.cid and s.label = b.site_label and b.site_label <> ''
        having count(*) = 1
      ) cs on true
      left join lateral (
        select nl.latitude as next_lat, nl.longitude as next_lng, true as has_next
          from public.dispatch_assignments na
          join public.orders no2 on no2.id = na.order_id and no2.company_id = p_company
          left join public.company_locations nl on nl.id = no2.pickup_location_id and nl.company_id = p_company
         where b.starts_at is not null and na.company_id = p_company and na.truck_id = b.truck and na.status = 'active'
           and na.id <> b.k and na.starts_at > b.starts_at
           and (na.starts_at at time zone v_tz)::date = (b.starts_at at time zone v_tz)::date
         order by na.starts_at, na.id limit 1
      ) nx on true
  ), mileage as (
    select p.*,
           case when v_gps and p.starts_at is not null then (
             select case when count(*) >= 2 then sum(seg) end from (
               select private.straight_miles((lag(vp.latitude) over w)::numeric, (lag(vp.longitude) over w)::numeric, vp.latitude::numeric, vp.longitude::numeric) as seg
                 from public.vehicle_positions vp
                where vp.company_id = p_company and vp.truck_id = p.truck and vp.source = 'feed'
                  and vp.recorded_at between p.starts_at and p.ends_at
               window w as (order by vp.recorded_at, vp.id)) g) end as gps_miles,
           private.straight_miles(p.pit_lat, p.pit_lng, p.site_lat, p.site_lng) as leg1,
           case when coalesce(p.has_next, false) then private.straight_miles(p.site_lat, p.site_lng, p.next_lat, p.next_lng)
                else private.straight_miles(p.site_lat, p.site_lng, v_yard_lat, v_yard_lng) end as leg2
      from placed p
  ), fueled as (
    select m.*,
           case when m.gps_miles is not null then round(m.gps_miles, 1)
                when m.leg1 is not null and m.leg2 is not null then round(m.leg1 + m.leg2, 1) end as mi,
           case when m.gps_miles is not null then 'gps' when m.leg1 is not null and m.leg2 is not null then 'straight' end as mi_source,
           case when m.gps_miles is not null then 'gps'
                when m.starts_at is null or m.truck is null then 'no_truck'
                when m.pit is null then 'no_pickup_location'
                when m.pit_lat is null then 'pickup_not_located'
                when m.site_lat is null then 'site_not_located'
                when coalesce(m.has_next, false) and m.next_lat is null then 'next_pickup_not_located'
                when coalesce(m.has_next, false) then 'to_next_pickup'
                when v_yard_lat is null then 'yard_not_located'
                else 'back_to_yard' end as mi_note,
           fp.price_mills as fpm, fp.source as fps, tm.mpg as tmpg, tm.source as tms
      from mileage m
      -- FUEL3: the price of the truck's own fuel type (diesel when the load has no truck).
      left join lateral private.fuel_price_at(p_company, m.day,
        coalesce((select tf.fuel_type from public.trucks tf where tf.id = m.truck and tf.company_id = p_company), 'diesel')) fp on true
      left join lateral private.truck_mpg_at(p_company, m.truck, m.day) tm on m.truck is not null
  ), costed as (
    select f.*,
           case when v_has_rates and not coalesce(f.is_hired, false) and f.hrs is not null and f.hrs > 0
                then round(f.hrs * (coalesce(r.truck_hour_cents, 0) + coalesce(r.driver_hour_cents, 0)))::bigint end as time_cost,
           case when v_has_rates and not coalesce(f.is_hired, false) then coalesce(r.per_load_cents, 0)::bigint end as fixed,
           case when coalesce(f.is_hired, false) then null else private.fuel_cost_cents(f.mi, f.fpm, f.tmpg) end as fuel,
           array_remove(array[
             case when f.revenue is null then 'revenue' end,
             case when f.revenue is not null and f.unpriced then 'unpriced_ticket' end,
             case when f.material_missing then 'material_cost' end,
             case when coalesce(f.is_hired, false) then 'hired_truck' end,
             case when not coalesce(f.is_hired, false) and not v_has_rates then 'cost_rates' end,
             case when not coalesce(f.is_hired, false) and (f.hrs is null or f.hrs <= 0) then 'hours' end,
             case when not coalesce(f.is_hired, false) and f.mi is null then 'miles' end,
             case when not coalesce(f.is_hired, false) and f.fpm is null then 'fuel_price' end,
             case when not coalesce(f.is_hired, false) and f.truck is not null and f.tmpg is null then 'mpg' end
           ], null) as gaps
      from fueled f
  )
  select c.k, c.lid, c.aid, c.day, c.oid, c.onum, c.cid, c.cname, c.truck, c.unit_number, coalesce(c.is_hired, false), c.driver,
         c.dname, c.mid, c.mnames, c.n, c.revenue, case when c.material_missing then null else c.material end, c.hrs, c.time_cost,
         c.fixed, c.mi, c.mi_source, c.mi_note, c.fpm, c.fps, c.tmpg, c.tms, c.fuel,
         case when cardinality(c.gaps) = 0 then c.revenue - c.material - c.time_cost - c.fixed - c.fuel end,
         case when cardinality(c.gaps) = 0 and c.revenue > 0
              then round(((c.revenue - c.material - c.time_cost - c.fixed - c.fuel) * 10000)::numeric / c.revenue)::integer end,
         cardinality(c.gaps) = 0, c.gaps
    from costed c
   order by c.day, c.k;
end;
$$;
revoke all on function private.profit_load_rows(uuid, date, date) from public, anon, authenticated;

-- Entering a price, now per fuel type (diesel when not given, as before).
drop function public.set_fuel_price(integer, date, text);
create or replace function public.set_fuel_price(p_price_mills integer, p_effective_from date, p_note text default '', p_fuel_type text default 'diesel')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_today date := private.business_today(v_company);
  v_type text := coalesce(p_fuel_type, 'diesel');
  v_id uuid;
begin
  if v_type not in ('diesel', 'gasoline') then
    raise exception 'Choose diesel or gasoline.' using errcode = '22023';
  end if;
  if p_price_mills is not null and (p_price_mills < 1 or p_price_mills > 100000) then
    raise exception 'Enter a price per gallon from $0.001 to $100.000, or leave it empty to use your receipts.' using errcode = '22023';
  end if;
  if p_effective_from is null or p_effective_from < date '2000-01-01' or p_effective_from > v_today + 366 then
    raise exception 'Choose the date the price starts (up to a year ahead).' using errcode = '22023';
  end if;
  if length(coalesce(p_note, '')) > 300 then
    raise exception 'Keep the note under 300 characters.' using errcode = '22023';
  end if;
  insert into public.fuel_price_entries (company_id, price_mills, effective_from, note, entered_by, fuel_type)
  values (v_company, p_price_mills, p_effective_from, coalesce(trim(p_note), ''), auth.uid(), v_type) returning id into v_id;
  perform private.log_event('costs.fuel_price.set', 'fuel_price', v_id,
    case when p_price_mills is null then format('Fuel price (%s): your receipts'' and yard fills'' 14-day average from %s', v_type, to_char(p_effective_from, 'YYYY-MM-DD'))
         else format('Fuel price (%s): $%s per gallon from %s', v_type, to_char(p_price_mills / 1000.0, 'FM990.000'), to_char(p_effective_from, 'YYYY-MM-DD')) end,
    jsonb_build_object('price_mills', p_price_mills, 'effective_from', p_effective_from, 'fuel_type', v_type));
  return v_id;
end;
$$;
revoke all on function public.set_fuel_price(integer, date, text, text) from public, anon;
grant execute on function public.set_fuel_price(integer, date, text, text) to authenticated;

create or replace function private.truck_mpg_at(p_company uuid, p_truck uuid, p_on date)
returns table (mpg numeric, source text, miles numeric, gallons numeric, receipts integer, reason text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_typed numeric;
  v_found boolean;
  r record;
  v_n integer := 0;
  v_first integer;
  v_last integer;
  v_prev integer;
  v_gallons numeric := 0;
  v_pending numeric := 0;
  v_pending_yard boolean := false;
  v_backwards boolean := false;
  v_yard boolean := false;
  v_receipt boolean := false;
  v_source text;
begin
  select e.mpg into v_typed from public.truck_mpg_entries e
   where e.company_id = p_company and e.truck_id = p_truck order by e.entered_at desc, e.id desc limit 1;
  v_found := found;
  if v_found and v_typed is not null then
    return query select v_typed, 'typed'::text, null::numeric, null::numeric, 0, null::text;
    return;
  end if;
  for r in
    select e.* from (
      select f.purchased_on as day, f.created_at as at, f.odometer, f.gallons::numeric as gallons, false as yard, f.id
        from public.fuel_purchases f
       where f.company_id = p_company and f.truck_id = p_truck and not f.voided and f.purchased_on between p_on - 89 and p_on
      union all
      select y.filled_on, y.filled_at, y.odometer, y.gallons::numeric, true, y.id
        from public.yard_fuel_fills y
       where y.company_id = p_company and y.truck_id = p_truck and not y.voided and y.filled_on between p_on - 89 and p_on
    ) e
    order by e.day, e.at, e.id
  loop
    if r.odometer is not null then
      v_n := v_n + 1;
      if v_n = 1 then
        v_first := r.odometer;
        if r.yard then v_yard := true; else v_receipt := true; end if;
      else
        if r.odometer < v_prev then v_backwards := true; end if;
        -- The fuel added since the previous reading, this fill included, was burned over these miles.
        v_gallons := v_gallons + v_pending + r.gallons;
        if v_pending_yard or r.yard then v_yard := true; end if;
        if not r.yard then v_receipt := true; end if;
        v_pending := 0;
        v_pending_yard := false;
      end if;
      v_prev := r.odometer;
      v_last := r.odometer;
    elsif v_n >= 1 then
      v_pending := v_pending + r.gallons;
      if r.yard then v_pending_yard := true; end if;
    end if;
  end loop;
  v_source := case when v_yard and v_receipt then 'receipts_yard' when v_yard then 'yard' else 'receipts' end;
  if v_n < 2 then
    return query select null::numeric, 'unknown'::text, null::numeric, null::numeric, v_n, 'too_few_readings'::text;
  elsif v_backwards then
    return query select null::numeric, 'unknown'::text, null::numeric, null::numeric, v_n, 'odometer_backwards'::text;
  elsif v_last - v_first <= 0 or v_gallons <= 0 then
    return query select null::numeric, 'unknown'::text, (v_last - v_first)::numeric, v_gallons, v_n, 'no_miles'::text;
  else
    return query select round((v_last - v_first)::numeric / v_gallons, 2), v_source, (v_last - v_first)::numeric, v_gallons, v_n, null::text;
  end if;
end;
$$;
revoke all on function private.truck_mpg_at(uuid, uuid, date) from public, anon, authenticated;

create or replace function public.fuel_cost_status(p_on date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_view();
  v_on date := coalesce(p_on, private.business_today(v_company));
  v_prices jsonb := '{}'::jsonb;
  v_type text;
  v_price record;
begin
  foreach v_type in array array['diesel', 'gasoline'] loop
    select * into v_price from private.fuel_price_at(v_company, v_on, v_type);
    v_prices := v_prices || jsonb_build_object(v_type, jsonb_build_object(
      'price_mills', v_price.price_mills, 'source', v_price.source, 'receipts', v_price.receipts, 'gallons', v_price.gallons,
      'entered_from', v_price.entered_from,
      'trucks', (select count(*) from public.trucks t where t.company_id = v_company and t.active and t.hauler_id is null and t.fuel_type = v_type),
      'yard', (select jsonb_build_object('fills', count(*), 'gallons', coalesce(sum(y.gallons), 0))
                 from public.yard_fuel_fills y
                 join public.yard_fuel_tanks k on k.id = y.tank_id and k.company_id = v_company
                 join public.yard_fuel_fill_costs c on c.id = y.id and c.company_id = v_company
                where y.company_id = v_company and k.fuel_type = v_type and not y.voided and c.cost_cents > 0
                  and y.filled_on between v_on - 13 and v_on)));
  end loop;
  return jsonb_build_object(
    'on', v_on,
    -- 'price' (diesel) and 'yard' (both types) as before, for the code before FUEL3; 'prices' per fuel type.
    'price', v_prices -> 'diesel',
    'prices', v_prices,
    'yard', jsonb_build_object('fills', ((v_prices -> 'diesel' -> 'yard' ->> 'fills')::integer + (v_prices -> 'gasoline' -> 'yard' ->> 'fills')::integer),
                               'gallons', ((v_prices -> 'diesel' -> 'yard' ->> 'gallons')::numeric + (v_prices -> 'gasoline' -> 'yard' ->> 'gallons')::numeric)),
    'trucks', coalesce((
      select jsonb_agg(jsonb_build_object('truck_id', t.id, 'unit_number', t.unit_number, 'fuel_type', t.fuel_type, 'mpg', m.mpg, 'source', m.source,
                                          'miles', m.miles, 'gallons', m.gallons, 'receipts', m.receipts, 'reason', m.reason)
                       order by t.unit_number)
        from public.trucks t
        cross join lateral private.truck_mpg_at(v_company, t.id, v_on) m
       where t.company_id = v_company and t.active and t.hauler_id is null), '[]'::jsonb));
end;
$$;
revoke all on function public.fuel_cost_status(date) from public, anon;
grant execute on function public.fuel_cost_status(date) to authenticated;

-- -----------------------------------------------------------------------------
-- Read-only allowances (PAY1, 20261120025710): drivers keep recording fills and the meter photo
-- -----------------------------------------------------------------------------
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

-- -----------------------------------------------------------------------------
-- Download all your data (EX1, 20261120025430): the yard sheets; delivery dollars only with Costs and profit
-- -----------------------------------------------------------------------------
create or replace function private.data_export_tables()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array[
    'customers', 'customer_contacts', 'customer_sites', 'materials', 'charge_items', 'price_lists', 'price_list_entries',
    'quotes', 'quote_lines', 'orders', 'order_lines', 'order_stops', 'order_loads', 'dispatch_assignments',
    'delivery_tickets', 'ticket_attachments', 'order_documents', 'invoices', 'invoice_orders', 'invoice_payments',
    'customer_payments', 'ticket_payment_applications', 'trucks', 'trailers', 'drivers', 'driver_qualifications',
    'haulers', 'employees', 'company_memberships', 'work_orders', 'work_order_tasks', 'fuel_purchases',
    'time_off_requests', 'pto_ledger',
    -- FIN1 (20261120025300, 20261120025400): only with Costs and profit (private.data_export_cost_table).
    'material_costs', 'markup_entries', 'fuel_price_entries', 'truck_mpg_entries',
    -- FUEL3 (20261120026500): yard tanks; the delivery dollars only with Costs and profit.
    'yard_fuel_tanks', 'yard_fuel_deliveries', 'yard_fuel_fills', 'yard_fuel_readings', 'yard_fuel_delivery_prices'
  ]::text[]
$$;
revoke all on function private.data_export_tables() from public, anon, authenticated;

create or replace function private.data_export_cost_table(p_table text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_table = any (array['material_costs', 'markup_entries', 'fuel_price_entries', 'truck_mpg_entries', 'yard_fuel_delivery_prices']), false);
$$;
revoke all on function private.data_export_cost_table(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Demo sample (CLAUDE.md "Demo tenants stay in sync"; called from src/server/demo/samples.ts)
-- -----------------------------------------------------------------------------
-- public.demo_yard_fuel_samples(): the demo owner only (refused for every real company). Fictional:
--   * Once per demo (while it has no yard tank): "Diesel tank (sample)" 4,000 gal and, only when the demo has a gasoline
--     truck, "Gas tank (sample)" 500 gal at the demo's yard; two diesel deliveries and one gasoline delivery from "Sample Fuel Supply (fictional)" with
--     different prices (so the average moves), a weekly tank check threshold of 60 gal (only when the demo has none),
--     and an entry "back to receipts and yard tank" after the FIN1 sample fuel price (only when that sample price is
--     still the latest entry, so a price a prospect entered is never overridden).
--   * Every run (idempotent per day): fills for the demo's own active diesel trucks (two or three a day, weekdays; a
--     gasoline truck from the gas tank on Wednesdays) for each
--     of the last 19 days that has no sample fill yet, a sample delivery when the diesel tank would run low, and a
--     weekly reading (every 7 days) that matches the records within a few gallons; the first sample week has one
--     reading 140 gal short (one item on Fuel to check, for the owner to mark OK or follow up).
create or replace function public.demo_yard_fuel_samples()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo uuid := private.demo_owner_company();
  v_today date;
  v_tz text;
  v_added integer := 0;
  v_yard uuid;
  v_diesel uuid;
  v_gas uuid;
  v_first boolean := false;
  v_day date;
  v_trucks uuid[];
  v_n integer;
  v_i integer;
  v_truck uuid;
  v_driver uuid;
  v_gal numeric;
  v_level numeric;
  v_last_read date;
  v_short boolean;
  v_entry public.fuel_price_entries%rowtype;
  v_gas_trucks uuid[];
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  v_today := private.business_today(v_demo);
  v_tz := private.business_timezone(v_demo);
  -- Diesel fills go to diesel trucks only; a gas tank only when the demo has a gasoline truck (FUEL3 Q1).
  select array_agg(t.id order by t.unit_number) into v_trucks
    from public.trucks t where t.company_id = v_demo and t.active and t.hauler_id is null and t.fuel_type = 'diesel';
  select array_agg(t.id order by t.unit_number) into v_gas_trucks
    from public.trucks t where t.company_id = v_demo and t.active and t.hauler_id is null and t.fuel_type = 'gasoline';
  v_n := coalesce(array_length(v_trucks, 1), 0);
  if v_n = 0 then
    return 0;
  end if;

  if not exists (select 1 from public.yard_fuel_tanks where company_id = v_demo) then
    v_first := true;
    select l.id into v_yard from public.company_locations l where l.company_id = v_demo and l.active and l.kind = 'yard' order by l.name limit 1;
    insert into public.yard_fuel_tanks (company_id, name, fuel_type, capacity_gallons, location_id, created_by, updated_by)
    values (v_demo, 'Diesel tank (sample)', 'diesel', 4000, v_yard, auth.uid(), auth.uid()) returning id into v_diesel;
    v_added := v_added + 1;
    if v_gas_trucks is not null then
      insert into public.yard_fuel_tanks (company_id, name, fuel_type, capacity_gallons, location_id, created_by, updated_by)
      values (v_demo, 'Gas tank (sample)', 'gasoline', 500, v_yard, auth.uid(), auth.uid()) returning id into v_gas;
      v_added := v_added + 1;
    end if;
    -- Deliveries before the first fills: different prices, so the average moves.
    insert into public.yard_fuel_deliveries (id, company_id, tank_id, delivered_on, delivered_at, gallons, supplier, invoice_ref, entered_by)
    values (gen_random_uuid(), v_demo, v_diesel, v_today - 20, ((v_today - 20) + time '06:30') at time zone v_tz, 2800, 'Sample Fuel Supply (fictional)', 'SFS-1041', auth.uid());
    if v_gas is not null then
      insert into public.yard_fuel_deliveries (id, company_id, tank_id, delivered_on, delivered_at, gallons, supplier, invoice_ref, entered_by)
      values (gen_random_uuid(), v_demo, v_gas, v_today - 20, ((v_today - 20) + time '06:45') at time zone v_tz, 400, 'Sample Fuel Supply (fictional)', 'SFS-1042', auth.uid());
    end if;
    insert into public.yard_fuel_delivery_prices (id, company_id, total_cents, price_mills)
    select d.id, v_demo, round(d.gallons * case when d.tank_id = v_diesel then 3412 else 3059 end / 10.0)::bigint,
           case when d.tank_id = v_diesel then 3412 else 3059 end
      from public.yard_fuel_deliveries d where d.company_id = v_demo;
    insert into public.yard_fuel_deliveries (id, company_id, tank_id, delivered_on, delivered_at, gallons, supplier, invoice_ref, entered_by)
    values (gen_random_uuid(), v_demo, v_diesel, v_today - 11, ((v_today - 11) + time '13:15') at time zone v_tz, 1200, 'Sample Fuel Supply (fictional)', 'SFS-1077', auth.uid());
    insert into public.yard_fuel_delivery_prices (id, company_id, total_cents, price_mills)
    select d.id, v_demo, 423600, null from public.yard_fuel_deliveries d
     where d.company_id = v_demo and d.invoice_ref = 'SFS-1077';  -- entered as a total: $4,236.00 ($3.530 a gallon)
    v_added := v_added + 3;
    -- Readings of the starting level, the morning of the first delivery.
    insert into public.yard_fuel_readings (company_id, tank_id, read_on, read_at, gallons, note, entered_by)
    values (v_demo, v_diesel, v_today - 20, ((v_today - 20) + time '06:00') at time zone v_tz, 600, 'Sample reading (fictional)', auth.uid());
    v_added := v_added + 1;
    if v_gas is not null then
      insert into public.yard_fuel_readings (company_id, tank_id, read_on, read_at, gallons, note, entered_by)
      values (v_demo, v_gas, v_today - 20, ((v_today - 20) + time '06:00') at time zone v_tz, 60, 'Sample reading (fictional)', auth.uid());
      v_added := v_added + 1;
    end if;
    if not exists (select 1 from public.yard_fuel_settings where company_id = v_demo) then
      insert into public.yard_fuel_settings (company_id, gap_gallons, updated_by) values (v_demo, 60, auth.uid());
      v_added := v_added + 1;
    end if;
    -- FIN1's sample fuel price (20261120025420) is an entered price, which would hide the yard fills: when it is still the
    -- latest entry, the price goes back to receipts and yard-tank fills from 14 days ago (a prospect's own price stays).
    select * into v_entry from public.fuel_price_entries e where e.company_id = v_demo
     order by e.effective_from desc, e.entered_at desc, e.id desc limit 1;
    if found and v_entry.note = 'Sample price (fictional)' then
      insert into public.fuel_price_entries (company_id, price_mills, effective_from, note, entered_by)
      values (v_demo, null, v_today - 14, 'Sample: back to receipts and yard tank (fictional)', auth.uid());
      v_added := v_added + 1;
    end if;
  else
    select t.id into v_diesel from public.yard_fuel_tanks t where t.company_id = v_demo and t.name = 'Diesel tank (sample)' order by t.created_at limit 1;
    select t.id into v_gas from public.yard_fuel_tanks t where t.company_id = v_demo and t.name = 'Gas tank (sample)' order by t.created_at limit 1;
    if v_diesel is null then
      return 0; -- the demo's tanks were changed by hand: nothing is added
    end if;
  end if;

  -- Fills for each of the last 19 days (weekdays, from the first sample delivery) without a sample fill yet, two or three
  -- trucks a day.
  for v_day in select g::date from generate_series(v_today - 19, v_today - 1, interval '1 day') g loop
    continue when extract(isodow from v_day) > 5;
    continue when v_day < (select min(d.delivered_on) from public.yard_fuel_deliveries d where d.company_id = v_demo and d.tank_id = v_diesel);
    continue when exists (select 1 from public.yard_fuel_fills f where f.company_id = v_demo and f.tank_id in (v_diesel, v_gas) and f.filled_on = v_day);
    -- A delivery when the diesel tank would run low (estimated from the latest reading and the records since).
    select r.gallons + coalesce((select sum(d.gallons) from public.yard_fuel_deliveries d where d.company_id = v_demo and d.tank_id = v_diesel and not d.voided and d.delivered_at > r.read_at), 0)
                     - coalesce((select sum(f.gallons) from public.yard_fuel_fills f where f.company_id = v_demo and f.tank_id = v_diesel and not f.voided and f.filled_at > r.read_at), 0)
      into v_level
      from public.yard_fuel_readings r where r.company_id = v_demo and r.tank_id = v_diesel and not r.voided order by r.read_at desc limit 1;
    if coalesce(v_level, 0) < 900 then
      insert into public.yard_fuel_deliveries (company_id, tank_id, delivered_on, delivered_at, gallons, supplier, invoice_ref, entered_by)
      values (v_demo, v_diesel, v_day, (v_day + time '05:30') at time zone v_tz, 2500, 'Sample Fuel Supply (fictional)', 'SFS-' || to_char(v_day, 'MMDD'), auth.uid())
      returning id into v_truck;
      insert into public.yard_fuel_delivery_prices (id, company_id, total_cents, price_mills)
      values (v_truck, v_demo, round(2500 * (3350 + (extract(doy from v_day)::integer % 7) * 20) / 10.0)::bigint, 3350 + (extract(doy from v_day)::integer % 7) * 20);
      v_added := v_added + 1;
    end if;
    for v_i in 0 .. least(v_n, 3) - 1 loop
      v_truck := v_trucks[1 + ((extract(doy from v_day)::integer + v_i) % v_n)];
      select d.id into v_driver from public.drivers d where d.company_id = v_demo and d.primary_truck_id = v_truck and d.active order by d.name limit 1;
      v_gal := 62 + ((extract(doy from v_day)::integer * 7 + v_i * 13) % 48);
      insert into public.yard_fuel_fills (company_id, tank_id, truck_id, driver_id, filled_at, filled_on, gallons, source, entered_by)
      values (v_demo, v_diesel, v_truck, v_driver, (v_day + time '06:10' + make_interval(mins => v_i * 9)) at time zone v_tz, v_day, v_gal,
              case when v_driver is null then 'office' else 'my_day' end, auth.uid());
      v_added := v_added + 1;
    end loop;
    -- A gasoline truck fills from the gas tank on Wednesdays.
    if v_gas is not null and extract(isodow from v_day) = 3 then
      v_truck := v_gas_trucks[1];
      select d.id into v_driver from public.drivers d where d.company_id = v_demo and d.primary_truck_id = v_truck and d.active order by d.name limit 1;
      insert into public.yard_fuel_fills (company_id, tank_id, truck_id, driver_id, filled_at, filled_on, gallons, source, entered_by)
      values (v_demo, v_gas, v_truck, v_driver, (v_day + time '07:05') at time zone v_tz, v_day, 24.5, case when v_driver is null then 'office' else 'my_day' end, auth.uid());
      v_added := v_added + 1;
    end if;
  end loop;

  -- A weekly reading of each sample tank, 7 days after its latest one, matching the records within a few gallons; the
  -- first sample week of the diesel tank reads 140 gal short (one item on Fuel to check).
  foreach v_truck in array array_remove(array[v_diesel, v_gas], null) loop
    loop
      select max(r.read_on) into v_last_read from public.yard_fuel_readings r where r.company_id = v_demo and r.tank_id = v_truck and not r.voided;
      exit when v_last_read is null or v_last_read + 7 > v_today - 1;
      v_day := v_last_read + 7;
      select r.gallons + coalesce((select sum(d.gallons) from public.yard_fuel_deliveries d where d.company_id = v_demo and d.tank_id = v_truck and not d.voided and d.delivered_at > r.read_at and d.delivered_at <= (v_day + time '17:00') at time zone v_tz), 0)
                       - coalesce((select sum(f.gallons) from public.yard_fuel_fills f where f.company_id = v_demo and f.tank_id = v_truck and not f.voided and f.filled_at > r.read_at and f.filled_at <= (v_day + time '17:00') at time zone v_tz), 0)
        into v_level
        from public.yard_fuel_readings r where r.company_id = v_demo and r.tank_id = v_truck and not r.voided order by r.read_at desc limit 1;
      v_short := v_truck = v_diesel and (select count(*) from public.yard_fuel_readings r where r.company_id = v_demo and r.tank_id = v_truck) = 1;
      insert into public.yard_fuel_readings (company_id, tank_id, read_on, read_at, gallons, note, entered_by)
      values (v_demo, v_truck, v_day, (v_day + time '17:00') at time zone v_tz,
              greatest(0, least((select t.capacity_gallons from public.yard_fuel_tanks t where t.id = v_truck), round(v_level - case when v_short then 140 else 4 end, 1))),
              'Sample reading (fictional)', auth.uid());
      v_added := v_added + 1;
    end loop;
  end loop;

  perform private.yard_tank_recost(v_demo, v_diesel);
  if v_gas is not null then
    perform private.yard_tank_recost(v_demo, v_gas);
  end if;
  return v_added;
end;
$$;

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------
revoke all on function public.yard_fuel_tank_save(jsonb), public.yard_fuel_delivery_record(jsonb), public.yard_fuel_delivery_void(uuid, text),
  public.yard_fuel_fill_record(jsonb), public.yard_fuel_fill_correct(uuid, jsonb), public.yard_fuel_fill_void(uuid, text),
  public.yard_fuel_fill_photo_begin(uuid, text, integer), public.yard_fuel_fill_photo_path(uuid),
  public.yard_fuel_delivery_photo_begin(uuid, text, integer), public.yard_fuel_delivery_photo_path(uuid),
  public.yard_fuel_reading_record(jsonb), public.yard_fuel_reading_void(uuid, text), public.yard_fuel_set_gap_threshold(numeric),
  public.yard_fuel_review(uuid, text, text), public.yard_fuel_status(integer), public.yard_fuel_to_check(),
  public.yard_fuel_checks_due(), public.demo_yard_fuel_samples() from public, anon;
grant execute on function public.yard_fuel_tank_save(jsonb), public.yard_fuel_delivery_record(jsonb), public.yard_fuel_delivery_void(uuid, text),
  public.yard_fuel_fill_record(jsonb), public.yard_fuel_fill_correct(uuid, jsonb), public.yard_fuel_fill_void(uuid, text),
  public.yard_fuel_fill_photo_begin(uuid, text, integer), public.yard_fuel_fill_photo_path(uuid),
  public.yard_fuel_delivery_photo_begin(uuid, text, integer), public.yard_fuel_delivery_photo_path(uuid),
  public.yard_fuel_reading_record(jsonb), public.yard_fuel_reading_void(uuid, text), public.yard_fuel_set_gap_threshold(numeric),
  public.yard_fuel_review(uuid, text, text), public.yard_fuel_status(integer), public.yard_fuel_to_check(),
  public.yard_fuel_checks_due(), public.demo_yard_fuel_samples() to authenticated;

notify pgrst, 'reload schema';

-- -----------------------------------------------------------------------------
-- Verification
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['yard_fuel_tanks', 'yard_fuel_deliveries', 'yard_fuel_delivery_prices', 'yard_fuel_fills', 'yard_fuel_fill_costs',
                           'yard_fuel_readings', 'yard_fuel_settings', 'yard_fuel_check_reviews'] loop
    if has_table_privilege('anon', 'public.' || t, 'select') or has_table_privilege('authenticated', 'public.' || t, 'insert')
       or has_table_privilege('authenticated', 'public.' || t, 'update') or has_table_privilege('authenticated', 'public.' || t, 'delete') then
      raise exception 'Yard fuel table % has write or anonymous access.', t;
    end if;
    if not exists (select 1 from pg_trigger g where g.tgrelid = ('public.' || t)::regclass and g.tgname = 'a_billing_read_only') then
      raise exception 'Yard fuel table % has no read-only guard.', t;
    end if;
  end loop;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and (p.proname like 'yard_fuel%' or p.proname like 'yard_tank%' or p.proname = 'demo_yard_fuel_samples')
      and p.prosecdef and not coalesce(p.proconfig, '{}') @> array['search_path=""'])
  then
    raise exception 'A yard fuel function does not pin search_path.';
  end if;
end;
$$;
