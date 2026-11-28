-- =============================================================================
-- Fuel cost (FIN1 decision 5, owner 2026-11-28).
--
-- Owner: "fuel price: average price per gallon from the company's own fuel receipts over the last 14 days by default,
-- or an entered price (latest wins); miles per gallon per truck from receipts and odometer readings or typed in; not
-- enough data = 'fuel cost not known', never guessed."
--
-- Price per gallon on a day (private.fuel_price_at), in mills (a tenth of a cent, as pumps show $3.459):
--   * The latest entered price whose from-date is on or before the day (fuel_price_entries). An entry without a price
--     means "use the receipts again from this date".
--   * Otherwise the receipts: total dollars / total gallons of the company's own receipts bought in the 14 days ending
--     that day (that day and the 13 before), not voided and with a total above $0 (gallons-weighted average), rounded
--     to the nearest mill. The minimum is one such receipt; with none the price is not known.
-- Miles per gallon of a truck (private.truck_mpg_at):
--   * The latest typed value for the truck (truck_mpg_entries); an entry without a value goes back to the receipts.
--   * Otherwise its own receipts with an odometer reading in the 90 days ending that day, not voided, in date order:
--     (last reading - first reading) / gallons bought after the first fill (the first fill's gallons were burned before
--     the first reading). Needs at least two such receipts, readings that never go backwards and more than 0 miles;
--     otherwise not known (and why). Truck readings without a fill-up (truck_readings) are not used: they cannot be
--     tied to the gallons burned.
-- Fuel cost of a trip (private.fuel_cost_cents): miles x price per gallon / miles per gallon, rounded to the cent. No
-- padding factor, no assumed price or economy.
--
--   public.set_fuel_price(mills, from, note) / set_truck_mpg(truck, mpg)   costs.manage, no support visit, audited
--   public.fuel_cost_status(on)        costs.view: today's price and each active own truck's miles per gallon (hired trucks
--                                      burn their hauler's fuel), with sources
-- Reversible: supabase/rollbacks/20261120025400_fuel_costs.down.sql
-- =============================================================================

create table public.fuel_price_entries (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies (id),
  price_mills     integer check (price_mills is null or price_mills between 1 and 100000),
  effective_from  date not null,
  note            text not null default '' check (length(note) <= 300),
  entered_by      uuid references auth.users (id) on delete set null,
  entered_at      timestamptz not null default clock_timestamp()
);
comment on table public.fuel_price_entries is
  'FIN1: entered fuel prices (mills per gallon) from a date; an entry without a price returns to the 14-day receipts average. Costs and profit only.';
create index fuel_price_entries_lookup on public.fuel_price_entries (company_id, effective_from desc, entered_at desc);
alter table public.fuel_price_entries enable row level security;
create policy fuel_price_entries_read on public.fuel_price_entries for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));
revoke all on public.fuel_price_entries from anon, authenticated;
grant select on public.fuel_price_entries to authenticated;

create table public.truck_mpg_entries (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id),
  truck_id     uuid not null,
  mpg          numeric(5,2) check (mpg is null or (mpg > 0 and mpg <= 100)),
  entered_by   uuid references auth.users (id) on delete set null,
  entered_at   timestamptz not null default clock_timestamp(),
  foreign key (company_id, truck_id) references public.trucks (company_id, id)
);
comment on table public.truck_mpg_entries is
  'FIN1: typed miles per gallon per truck (latest wins); an entry without a value returns to the receipts and odometer. Costs and profit only.';
create index truck_mpg_entries_lookup on public.truck_mpg_entries (company_id, truck_id, entered_at desc);
alter table public.truck_mpg_entries enable row level security;
create policy truck_mpg_entries_read on public.truck_mpg_entries for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));
revoke all on public.truck_mpg_entries from anon, authenticated;
grant select on public.truck_mpg_entries to authenticated;

-- -----------------------------------------------------------------------------
-- Calculation (internal)
-- -----------------------------------------------------------------------------
create or replace function private.fuel_price_at(p_company uuid, p_on date)
returns table (price_mills integer, source text, receipts integer, gallons numeric, entered_from date)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_entry public.fuel_price_entries%rowtype;
  v_n integer;
  v_gallons numeric;
  v_cents bigint;
begin
  select * into v_entry from public.fuel_price_entries e
   where e.company_id = p_company and e.effective_from <= p_on
   order by e.effective_from desc, e.entered_at desc, e.id desc limit 1;
  if found and v_entry.price_mills is not null then
    return query select v_entry.price_mills, 'entered'::text, 0, null::numeric, v_entry.effective_from;
    return;
  end if;
  select count(*), sum(f.gallons), sum(f.total_cents) into v_n, v_gallons, v_cents
    from public.fuel_purchases f
   where f.company_id = p_company and not f.voided and f.total_cents > 0 and f.gallons > 0
     and f.purchased_on between p_on - 13 and p_on;
  if v_n >= 1 and v_gallons > 0 then
    return query select round(v_cents * 10 / v_gallons)::integer, 'receipts'::text, v_n, v_gallons, null::date;
    return;
  end if;
  return query select null::integer, 'unknown'::text, 0, null::numeric, null::date;
end;
$$;
revoke all on function private.fuel_price_at(uuid, date) from public, anon, authenticated;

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
  v_backwards boolean := false;
begin
  select e.mpg into v_typed from public.truck_mpg_entries e
   where e.company_id = p_company and e.truck_id = p_truck order by e.entered_at desc, e.id desc limit 1;
  v_found := found;
  if v_found and v_typed is not null then
    return query select v_typed, 'typed'::text, null::numeric, null::numeric, 0, null::text;
    return;
  end if;
  for r in
    select f.odometer, f.gallons from public.fuel_purchases f
     where f.company_id = p_company and f.truck_id = p_truck and not f.voided and f.odometer is not null
       and f.purchased_on between p_on - 89 and p_on
     order by f.purchased_on, f.created_at, f.id
  loop
    v_n := v_n + 1;
    if v_n = 1 then
      v_first := r.odometer;
    else
      if r.odometer < v_prev then v_backwards := true; end if;
      v_gallons := v_gallons + r.gallons;
    end if;
    v_prev := r.odometer;
    v_last := r.odometer;
  end loop;
  if v_n < 2 then
    return query select null::numeric, 'unknown'::text, null::numeric, null::numeric, v_n, 'too_few_readings'::text;
  elsif v_backwards then
    return query select null::numeric, 'unknown'::text, null::numeric, null::numeric, v_n, 'odometer_backwards'::text;
  elsif v_last - v_first <= 0 or v_gallons <= 0 then
    return query select null::numeric, 'unknown'::text, (v_last - v_first)::numeric, v_gallons, v_n, 'no_miles'::text;
  else
    return query select round((v_last - v_first)::numeric / v_gallons, 2), 'receipts'::text, (v_last - v_first)::numeric, v_gallons, v_n, null::text;
  end if;
end;
$$;
revoke all on function private.truck_mpg_at(uuid, uuid, date) from public, anon, authenticated;

create or replace function private.fuel_cost_cents(p_miles numeric, p_price_mills integer, p_mpg numeric)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case when p_miles is null or p_price_mills is null or p_mpg is null or p_mpg <= 0 or p_miles < 0 then null
              else round(p_miles * p_price_mills / 10.0 / p_mpg)::bigint end;
$$;
revoke all on function private.fuel_cost_cents(numeric, integer, numeric) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Entering a price or miles per gallon (costs.manage)
-- -----------------------------------------------------------------------------
create or replace function public.set_fuel_price(p_price_mills integer, p_effective_from date, p_note text default '')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_today date := private.business_today(v_company);
  v_id uuid;
begin
  if p_price_mills is not null and (p_price_mills < 1 or p_price_mills > 100000) then
    raise exception 'Enter a price per gallon from $0.001 to $100.000, or leave it empty to use your receipts.' using errcode = '22023';
  end if;
  if p_effective_from is null or p_effective_from < date '2000-01-01' or p_effective_from > v_today + 366 then
    raise exception 'Choose the date the price starts (up to a year ahead).' using errcode = '22023';
  end if;
  if length(coalesce(p_note, '')) > 300 then
    raise exception 'Keep the note under 300 characters.' using errcode = '22023';
  end if;
  insert into public.fuel_price_entries (company_id, price_mills, effective_from, note, entered_by)
  values (v_company, p_price_mills, p_effective_from, coalesce(trim(p_note), ''), auth.uid()) returning id into v_id;
  perform private.log_event('costs.fuel_price.set', 'fuel_price', v_id,
    case when p_price_mills is null then format('Fuel price: your receipts'' 14-day average from %s', to_char(p_effective_from, 'YYYY-MM-DD'))
         else format('Fuel price: $%s per gallon from %s', to_char(p_price_mills / 1000.0, 'FM990.000'), to_char(p_effective_from, 'YYYY-MM-DD')) end,
    jsonb_build_object('price_mills', p_price_mills, 'effective_from', p_effective_from));
  return v_id;
end;
$$;

create or replace function public.set_truck_mpg(p_truck uuid, p_mpg numeric)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_unit text;
  v_prev numeric;
  v_id uuid;
begin
  select unit_number into v_unit from public.trucks where id = p_truck and company_id = v_company;
  if v_unit is null then
    raise exception 'Choose one of your trucks.' using errcode = '22023';
  end if;
  if p_mpg is not null and (p_mpg <= 0 or p_mpg > 100 or p_mpg <> round(p_mpg, 2)) then
    raise exception 'Enter miles per gallon above 0 and up to 100 (two decimals at most), or leave it empty to use receipts.' using errcode = '22023';
  end if;
  select e.mpg into v_prev from public.truck_mpg_entries e where e.company_id = v_company and e.truck_id = p_truck
   order by e.entered_at desc, e.id desc limit 1;
  if v_prev is not distinct from p_mpg then
    return null;
  end if;
  insert into public.truck_mpg_entries (company_id, truck_id, mpg, entered_by) values (v_company, p_truck, p_mpg, auth.uid()) returning id into v_id;
  perform private.log_event('costs.truck_mpg.set', 'truck_mpg', p_truck,
    case when p_mpg is null then format('Truck %s: miles per gallon from receipts', v_unit)
         else format('Truck %s: %s miles per gallon (typed)', v_unit, trim(to_char(p_mpg, 'FM990.0#'))) end,
    jsonb_build_object('truck_id', p_truck, 'mpg', p_mpg, 'previous', v_prev));
  return v_id;
end;
$$;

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
  v_price record;
begin
  select * into v_price from private.fuel_price_at(v_company, v_on);
  return jsonb_build_object(
    'on', v_on,
    'price', jsonb_build_object('price_mills', v_price.price_mills, 'source', v_price.source, 'receipts', v_price.receipts,
                                'gallons', v_price.gallons, 'entered_from', v_price.entered_from),
    'trucks', coalesce((
      select jsonb_agg(jsonb_build_object('truck_id', t.id, 'unit_number', t.unit_number, 'mpg', m.mpg, 'source', m.source,
                                          'miles', m.miles, 'gallons', m.gallons, 'receipts', m.receipts, 'reason', m.reason)
                       order by t.unit_number)
        from public.trucks t
        cross join lateral private.truck_mpg_at(v_company, t.id, v_on) m
       where t.company_id = v_company and t.active and t.hauler_id is null), '[]'::jsonb));
end;
$$;

revoke all on function public.set_fuel_price(integer, date, text), public.set_truck_mpg(uuid, numeric), public.fuel_cost_status(date) from public, anon;
grant execute on function public.set_fuel_price(integer, date, text), public.set_truck_mpg(uuid, numeric), public.fuel_cost_status(date) to authenticated;

notify pgrst, 'reload schema';

do $$
begin
  if private.fuel_cost_cents(100, 3890, 6.5) <> 5985 or private.fuel_cost_cents(10, 3459, 0) is not null then
    raise exception 'fuel_cost_cents does not compute as documented';
  end if;
end;
$$;
