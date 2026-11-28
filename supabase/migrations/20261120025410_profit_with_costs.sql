-- =============================================================================
-- Profit per load with material and fuel (FIN1 decisions 6 and 7, owner 2026-11-28). Fixes a gap in B104
-- (20261120004400): profit did not subtract what the material cost.
--
-- Per delivered load (accepted tickets delivered in the period, by the company's time zone; a load is its dispatch
-- assignment, or its own load for a ticket entered without dispatch, as before):
--   revenue        accepted ticket quantity x the order line's agreed per-unit rate                       actual
--   material cost  ticket quantity x the material cost in effect on the delivery day at the order's pickup
--                  location (20261120025300); a ticket without a material costs nothing to buy; a material
--                  without an entered cost leaves the load "material cost not entered"                     actual
--   truck and driver time   planned hours (assignment start to end) x the cost rates                      estimated
--   fixed cost per load     the company's own figure                                                       estimated
--   fuel           miles x price per gallon / miles per gallon (20261120025400)                            estimated
--   miles          the best source, labelled: GPS miles from a connected provider (positions from the feed
--                  while the truck was on the load); otherwise straight-line pickup -> job site -> the truck's
--                  next pickup that day, or back to the yard after its last load ("estimated, straight-line").
--                  Road miles: the Route Planner computes them on screen and stores none yet, so they are not a
--                  source here until it does. No padding factor.
--   profit = revenue - material - time - fixed - fuel; margin = profit / revenue.
-- Missing data is never guessed: a load with any part missing is "incomplete", lists what is missing, has no profit,
-- and is left out of the totals (counted apart). Loads on a hired truck are incomplete ("hired truck"): the hauler's
-- pay is not part of this report yet.
--
--   private.straight_miles(...)        great-circle miles (3958.8-mile earth radius, as src/lib/routing/route.ts)
--   private.profit_load_rows(company, from, to)   one row per load (internal)
--   public.profit_loads(from, to)      costs.view; the caller's company; read in pages (allRows) by the app
--   public.report_profit(from, to)     replaced: costs.view (was billing.view); the same summary keys plus the new
--                                      parts; totals over complete loads only
-- Reversible: supabase/rollbacks/20261120025410_profit_with_costs.down.sql (restores report_profit from 20261120023100)
-- =============================================================================

create or replace function private.straight_miles(p_lat1 numeric, p_lng1 numeric, p_lat2 numeric, p_lng2 numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case when p_lat1 is null or p_lng1 is null or p_lat2 is null or p_lng2 is null then null else
    (2 * 3958.8 * asin(least(1, sqrt(
       power(sin(radians((p_lat2 - p_lat1)::double precision) / 2), 2)
       + cos(radians(p_lat1::double precision)) * cos(radians(p_lat2::double precision)) * power(sin(radians((p_lng2 - p_lng1)::double precision) / 2), 2)))))::numeric
  end;
$$;
revoke all on function private.straight_miles(numeric, numeric, numeric, numeric) from public, anon, authenticated;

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

create or replace function public.profit_loads(p_from date, p_to date)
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
  v_company uuid := private.require_costs_view();
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'Choose a period of up to one year.' using errcode = '22023';
  end if;
  return query select * from private.profit_load_rows(v_company, p_from, p_to);
end;
$$;

-- The profit summary (Reports, most profitable customers, the what-if planner, quote pricing help): the same keys as
-- before, now over complete loads only (material and fuel included), plus the new parts and the reasons loads are left out.
create or replace function public.report_profit(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_view();
  r public.company_cost_rates%rowtype;
  v_has_rates boolean;
  v_out jsonb;
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'Choose a period of up to one year.' using errcode = '22023';
  end if;
  select * into r from public.company_cost_rates where company_id = v_company;
  v_has_rates := found and (r.truck_hour_cents is not null or r.driver_hour_cents is not null or r.per_load_cents is not null);

  with rows as (select * from private.profit_load_rows(v_company, p_from, p_to)),
       complete as (select * from rows where complete)
  select jsonb_build_object(
    'from', p_from, 'to', p_to, 'has_rates', v_has_rates,
    'rates', case when v_has_rates then jsonb_build_object('truck_hour_cents', r.truck_hour_cents, 'driver_hour_cents', r.driver_hour_cents, 'per_load_cents', r.per_load_cents) end,
    'loads', (select count(*) from rows),
    'loads_costed', (select count(*) from complete),
    'loads_without_price', (select count(*) from rows where 'revenue' = any (missing)),
    'loads_with_unpriced_tickets', (select count(*) from rows where 'unpriced_ticket' = any (missing)),
    'loads_without_hours', (select count(*) from rows where 'hours' = any (missing)),
    'loads_without_material_cost', (select count(*) from rows where 'material_cost' = any (missing)),
    'loads_without_fuel', (select count(*) from rows where missing && array['miles', 'fuel_price', 'mpg']),
    'loads_hired', (select count(*) from rows where hired),
    'revenue_cents', (select coalesce(sum(revenue_cents), 0) from complete),
    'material_cost_cents', (select coalesce(sum(material_cost_cents), 0) from complete),
    'time_cost_cents', (select coalesce(sum(time_cost_cents), 0) from complete),
    'fixed_cents', (select coalesce(sum(fixed_cents), 0) from complete),
    'fuel_cents', (select coalesce(sum(fuel_cents), 0) from complete),
    'cost_cents', (select coalesce(sum(revenue_cents - profit_cents), 0) from complete),
    'hours', (select coalesce(sum(hours), 0) from complete),
    'by_customer', coalesce((select jsonb_agg(x order by x.profit_cents desc) from (
        select coalesce(k.customer_name, 'Unknown customer') as name, count(*) as loads, sum(k.revenue_cents) as revenue_cents,
               sum(k.revenue_cents - k.profit_cents) as cost_cents, sum(k.profit_cents) as profit_cents
          from complete k group by k.customer_name order by sum(k.profit_cents) desc limit 15) x), '[]'),
    'by_truck', coalesce((select jsonb_agg(x order by x.profit_cents desc) from (
        select coalesce(k.truck_unit, 'No truck') as name, count(*) as loads, sum(k.revenue_cents) as revenue_cents,
               sum(k.revenue_cents - k.profit_cents) as cost_cents, sum(k.profit_cents) as profit_cents, sum(k.hours) as hours
          from complete k group by k.truck_unit order by sum(k.profit_cents) desc limit 15) x), '[]'))
  into v_out;
  return v_out;
end;
$$;

revoke all on function public.profit_loads(date, date), public.report_profit(date, date) from public, anon;
grant execute on function public.profit_loads(date, date), public.report_profit(date, date) to authenticated;

notify pgrst, 'reload schema';

do $$
begin
  -- About 69 miles between 1 degree of latitude.
  if abs(private.straight_miles(40, -88, 41, -88) - 69.09) > 0.05 then
    raise exception 'straight_miles is not the great-circle distance';
  end if;
end;
$$;
