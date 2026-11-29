-- Rollback of 20261120026500_yard_fuel_tanks (FUEL3): yard tanks, deliveries, fills, readings and the tank check.
-- The yard records are removed with their tables (their history stays in the audit log). Fuel price and miles per gallon
-- go back to receipts only and one company price (the definitions of 20261120025400 and 20261120025410; the trucks'
-- and entered prices' fuel type columns are removed), the read-only open entry points to those of
-- 20261120025710, and "Download all your data" to the sheets of 20261120025430. Fuel receipts are not touched. A demo's
-- "Sample: back to receipts and yard tank" fuel price entry stays (it means "use the receipts", which still works).
begin;
drop function if exists public.yard_fuel_checks_due();
drop function if exists private.fuel_price_at(uuid, date, text);
drop function if exists public.set_fuel_price(integer, date, text, text);
drop function if exists public.demo_yard_fuel_samples();
drop function if exists public.yard_fuel_to_check();
drop function if exists public.yard_fuel_status(integer);
drop function if exists public.yard_fuel_review(uuid, text, text);
drop function if exists public.yard_fuel_set_gap_threshold(numeric);
drop function if exists public.yard_fuel_reading_void(uuid, text);
drop function if exists public.yard_fuel_reading_record(jsonb);
drop function if exists public.yard_fuel_delivery_photo_path(uuid);
drop function if exists public.yard_fuel_delivery_photo_begin(uuid, text, integer);
drop function if exists public.yard_fuel_fill_photo_path(uuid);
drop function if exists public.yard_fuel_fill_photo_begin(uuid, text, integer);
drop function if exists public.yard_fuel_fill_void(uuid, text);
drop function if exists public.yard_fuel_fill_correct(uuid, jsonb);
drop function if exists public.yard_fuel_fill_record(jsonb);
drop function if exists public.yard_fuel_delivery_void(uuid, text);
drop function if exists public.yard_fuel_delivery_record(jsonb);
drop function if exists public.yard_fuel_tank_save(jsonb);
drop function if exists private.yard_fuel_open_checks(uuid);
drop function if exists private.yard_fuel_check_rows(uuid);
drop function if exists private.yard_tank_recost(uuid, uuid, boolean);
drop function if exists private.yard_fuel_moment(uuid, date, text);

-- FIN1 fuel price, miles per gallon and status, as in 20261120025400.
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
revoke all on function public.set_fuel_price(integer, date, text) from public, anon;
grant execute on function public.set_fuel_price(integer, date, text) to authenticated;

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
revoke all on function public.fuel_cost_status(date) from public, anon;
grant execute on function public.fuel_cost_status(date) to authenticated;

-- Profit per load, as in 20261120025410 (the company fuel price).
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
      left join lateral private.fuel_price_at(p_company, m.day) fp on true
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

-- Read-only open entry points, as in 20261120025710.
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

-- Download all your data, as in 20261120025430.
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
    'material_costs', 'markup_entries', 'fuel_price_entries', 'truck_mpg_entries'
  ]::text[]
$$;
revoke all on function private.data_export_tables() from public, anon, authenticated;

create or replace function private.data_export_cost_table(p_table text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_table = any (array['material_costs', 'markup_entries', 'fuel_price_entries', 'truck_mpg_entries']), false);
$$;
revoke all on function private.data_export_cost_table(text) from public, anon, authenticated;

drop table if exists public.yard_fuel_check_reviews;
drop table if exists public.yard_fuel_settings;
drop table if exists public.yard_fuel_readings;
drop table if exists public.yard_fuel_fill_costs;
drop table if exists public.yard_fuel_fills;
drop table if exists public.yard_fuel_delivery_prices;
drop table if exists public.yard_fuel_deliveries;
drop table if exists public.yard_fuel_tanks;
alter table public.fuel_price_entries drop column if exists fuel_type;
alter table public.trucks drop column if exists fuel_type;
notify pgrst, 'reload schema';
commit;
