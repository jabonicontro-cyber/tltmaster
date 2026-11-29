-- =============================================================================
-- Owner walkthrough fixes (2026-11-29).
--
-- 1. Profit per load counts a ticket written in loads as that many loads (FINANCIAL ACCURACY). Before, one 12-load
--    ticket on one dispatch assignment was one "load": its revenue was 12 loads' worth while its time, fuel and fixed
--    cost per load were one trip's, so ORD-1036 showed $7,680 for one load at a 98% margin.
--    private.profit_load_rows (the 20261120026500 definition) gains `load_count`: per order line, the sum of its
--    tickets' quantities in the unit "load"; then the largest of those lines (two per-load lines on one trip, such as a
--    haul and a surcharge, are one trip, not two). At least 1; a load without load-unit tickets stays 1, as before.
--    What is multiplied by load_count depends on the order (security review 2026-11-29):
--      time  = planned hours x the truck and driver rates, x load_count only for a loads job. A truck-day order
--              (orders.job_type = 'truck_day') holds the truck for its whole slot, whose hours already cover every
--              trip, so the slot's hours count once (`time_loads` = 1).
--      fixed = the company's cost per load x load_count (every job)
--      fuel  = miles x price per gallon / miles per gallon, with miles x load_count only for straight-line miles of a
--              loads job (one trip's estimate repeated). GPS miles are what the truck drove over the whole slot and a
--              truck-day slot's straight-line miles are not one trip's, so neither is multiplied (`miles_loads` = 1).
--    `hours` and `miles` stay as read; `time_loads` and `miles_loads` say how many times each counts (the Profit page
--    shows "x 12"). Revenue and material were already the tickets' full quantity. public.profit_loads returns the new
--    columns; public.report_profit counts loads by load_count and hours by hours x time_loads. The costs.view check
--    (private.require_costs_view) and the one-year period check are unchanged.
-- 2. Demo material samples (public.demo_material_samples, the demo owner only; refused for every real company): a demo
--    whose orders carry no material (the hauling prospect demos) gets three fictional sample materials, a cost at each of
--    its quarries and plants (one that went up two days ago) and a markup, so Material costs, Markups, the cost-increase
--    warning and Profit by material show data. src/server/demo/samples.ts then adds one delivered and one open order
--    with that material through the normal order paths. Only while the demo has none of these sample materials.
-- Reversible: supabase/rollbacks/20261120027200_owner_walk_fixes.down.sql
-- =============================================================================

-- 1. Profit per load -----------------------------------------------------------------------------------------------
drop function if exists public.profit_loads(date, date);
drop function private.profit_load_rows(uuid, date, date);
create function private.profit_load_rows(p_company uuid, p_from date, p_to date)
returns table (
  key uuid, load_id uuid, assignment_id uuid, delivered_on date, order_id uuid, order_number text, customer_id uuid,
  customer_name text, truck_id uuid, truck_unit text, hired boolean, driver_id uuid, driver_name text, material_id uuid,
  materials text, tickets integer, load_count numeric, time_loads numeric, miles_loads numeric, revenue_cents bigint, material_cost_cents bigint, hours numeric, time_cost_cents bigint,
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
                                                      (t.delivered_at at time zone v_tz)::date) m) end as material_cents,
           -- A ticket written in loads counts as that many loads (owner walkthrough 2026-11-29).
           case when t.unit_code = 'load' and t.quantity > 0 then t.quantity end as load_qty,
           t.order_line_id as olid
      from public.delivery_tickets t
      left join public.order_lines l on l.id = t.order_line_id and l.company_id = p_company
      left join public.orders o on o.id = t.order_id and o.company_id = p_company
     where t.company_id = p_company and t.status = 'accepted'
       and (t.delivered_at at time zone v_tz)::date between p_from and p_to
  ), per_line as (
    -- Loads per order line of a load: two per-load lines on one trip count once (the largest line, below).
    select pl.k, max(pl.q) as q from (
      select tk.k, sum(tk.load_qty) as q from tk where tk.load_qty is not null group by tk.k, tk.olid
    ) pl group by pl.k
  ), loads as (
    select tk.k, min(tk.lid::text)::uuid as lid, min(tk.aid::text)::uuid as aid, min(tk.oid::text)::uuid as oid,
           min(tk.tid::text)::uuid as tid, min(tk.did::text)::uuid as did, min(tk.day) as day,
           case when count(distinct tk.mid) = 1 then min(tk.mid::text)::uuid end as mid,
           array_remove(array_agg(distinct tk.mid), null) as mids,
           count(*)::integer as n, greatest(1, coalesce((select pl.q from per_line pl where pl.k = tk.k), 0))::numeric as nloads, sum(tk.value_cents)::bigint as revenue, bool_or(tk.value_cents is null) as unpriced,
           sum(tk.material_cents)::bigint as material, bool_or(tk.material_cents is null) as material_missing
      from tk group by tk.k
  ), base as (
    select l.*, a.starts_at, a.ends_at, coalesce(a.truck_id, l.tid) as truck, coalesce(a.driver_id, l.did) as driver,
           round(extract(epoch from (a.ends_at - a.starts_at)) / 3600.0, 2) as hrs,
           o.order_number as onum, o.customer_id as cid, o.pickup_location_id as pit, o.site_id, o.site_label,
           coalesce(o.job_type, 'loads') = 'truck_day' as truck_day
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
  ), factored as (
    -- How many times the trip's hours and miles count (see the header): only a loads job repeats them per load.
    select f.*,
           case when f.truck_day then 1::numeric else f.nloads end as tl,
           case when f.truck_day or f.mi_source is distinct from 'straight' then 1::numeric else f.nloads end as ml
      from fueled f
  ), costed as (
    select f.*,
           case when v_has_rates and not coalesce(f.is_hired, false) and f.hrs is not null and f.hrs > 0
                then round(f.hrs * f.tl * (coalesce(r.truck_hour_cents, 0) + coalesce(r.driver_hour_cents, 0)))::bigint end as time_cost,
           case when v_has_rates and not coalesce(f.is_hired, false) then round(coalesce(r.per_load_cents, 0) * f.nloads)::bigint end as fixed,
           case when coalesce(f.is_hired, false) then null else private.fuel_cost_cents(f.mi * f.ml, f.fpm, f.tmpg) end as fuel,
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
      from factored f
  )
  select c.k, c.lid, c.aid, c.day, c.oid, c.onum, c.cid, c.cname, c.truck, c.unit_number, coalesce(c.is_hired, false), c.driver,
         c.dname, c.mid, c.mnames, c.n, trim_scale(c.nloads), trim_scale(c.tl), trim_scale(c.ml), c.revenue, case when c.material_missing then null else c.material end, c.hrs, c.time_cost,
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


create function public.profit_loads(p_from date, p_to date)
returns table (
  key uuid, load_id uuid, assignment_id uuid, delivered_on date, order_id uuid, order_number text, customer_id uuid,
  customer_name text, truck_id uuid, truck_unit text, hired boolean, driver_id uuid, driver_name text, material_id uuid,
  materials text, tickets integer, load_count numeric, time_loads numeric, miles_loads numeric, revenue_cents bigint, material_cost_cents bigint, hours numeric, time_cost_cents bigint,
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

-- The profit summary (Reports, most profitable customers, the what-if planner, quote pricing help): as 20261120025410,
-- with loads counted by load_count (a 12-load ticket is 12 loads, so cost per load divides by 12) and hours by
-- time_loads (a truck-day slot's hours once).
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
    'loads', (select coalesce(trim_scale(sum(load_count)), 0) from rows),
    'loads_costed', (select coalesce(trim_scale(sum(load_count)), 0) from complete),
    'loads_without_price', (select coalesce(trim_scale(sum(load_count)), 0) from rows where 'revenue' = any (missing)),
    'loads_with_unpriced_tickets', (select coalesce(trim_scale(sum(load_count)), 0) from rows where 'unpriced_ticket' = any (missing)),
    'loads_without_hours', (select coalesce(trim_scale(sum(load_count)), 0) from rows where 'hours' = any (missing)),
    'loads_without_material_cost', (select coalesce(trim_scale(sum(load_count)), 0) from rows where 'material_cost' = any (missing)),
    'loads_without_fuel', (select coalesce(trim_scale(sum(load_count)), 0) from rows where missing && array['miles', 'fuel_price', 'mpg']),
    'loads_hired', (select coalesce(trim_scale(sum(load_count)), 0) from rows where hired),
    'revenue_cents', (select coalesce(sum(revenue_cents), 0) from complete),
    'material_cost_cents', (select coalesce(sum(material_cost_cents), 0) from complete),
    'time_cost_cents', (select coalesce(sum(time_cost_cents), 0) from complete),
    'fixed_cents', (select coalesce(sum(fixed_cents), 0) from complete),
    'fuel_cents', (select coalesce(sum(fuel_cents), 0) from complete),
    'cost_cents', (select coalesce(sum(revenue_cents - profit_cents), 0) from complete),
    'hours', (select coalesce(trim_scale(sum(hours * time_loads)), 0) from complete),
    'by_customer', coalesce((select jsonb_agg(x order by x.profit_cents desc) from (
        select coalesce(k.customer_name, 'Unknown customer') as name, trim_scale(sum(k.load_count)) as loads, sum(k.revenue_cents) as revenue_cents,
               sum(k.revenue_cents - k.profit_cents) as cost_cents, sum(k.profit_cents) as profit_cents
          from complete k group by k.customer_name order by sum(k.profit_cents) desc limit 15) x), '[]'),
    'by_truck', coalesce((select jsonb_agg(x order by x.profit_cents desc) from (
        select coalesce(k.truck_unit, 'No truck') as name, trim_scale(sum(k.load_count)) as loads, sum(k.revenue_cents) as revenue_cents,
               sum(k.revenue_cents - k.profit_cents) as cost_cents, sum(k.profit_cents) as profit_cents, trim_scale(sum(k.hours * k.time_loads)) as hours
          from complete k group by k.truck_unit order by sum(k.profit_cents) desc limit 15) x), '[]'))
  into v_out;
  return v_out;
end;
$$;

revoke all on function public.profit_loads(date, date), public.report_profit(date, date) from public, anon;
grant execute on function public.profit_loads(date, date), public.report_profit(date, date) to authenticated;

-- 2. Demo material samples ------------------------------------------------------------------------------------------
create or replace function public.demo_material_samples()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo uuid := private.demo_owner_company();
  v_today date;
  v_added integer := 0;
  v_pits uuid[];
  v_mat uuid;
  v_first uuid;
  m record;
  i integer;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  v_today := private.business_today(v_demo);
  -- Demos whose orders carry materials have FIN1's samples (public.demo_cost_samples); a demo that has these sample
  -- materials already gets nothing twice; a demo without tons has no unit for them.
  if exists (select 1 from public.order_lines l where l.company_id = v_demo and l.material_id is not null
              and not exists (select 1 from public.materials x where x.id = l.material_id and x.company_id = v_demo and x.is_sample))
     or exists (select 1 from public.materials x where x.company_id = v_demo and lower(x.name) = lower('Crushed limestone 3/4 in (sample)'))
     or not exists (select 1 from public.units_of_measure u where u.company_id = v_demo and u.code = 'ton') then
    return 0;
  end if;

  select coalesce(array_agg(p.id order by p.name), '{}') into v_pits
    from (select id, name from public.company_locations
           where company_id = v_demo and active and kind in ('quarry', 'plant') order by name limit 3) p;

  for m in
    select * from (values
      (1, 'Crushed limestone 3/4 in (sample)', 'Fictional sample material: clean crushed stone for bases and drainage.', 1150),
      (2, 'Washed concrete sand (sample)', 'Fictional sample material: washed sand for concrete and bedding.', 925),
      (3, 'Pea gravel 3/8 in (sample)', 'Fictional sample material: rounded gravel for landscaping and drainage.', 1375)
    ) as t(pos, name, description, cost)
  loop
    v_mat := null;
    select id into v_mat from public.materials where company_id = v_demo and lower(name) = lower(m.name);
    if v_mat is null then
      insert into public.materials (company_id, name, description, default_unit_code, taxable_default, is_sample)
      values (v_demo, m.name, m.description, 'ton', true, true) returning id into v_mat;
      v_added := v_added + 1;
    end if;
    if m.pos = 1 then v_first := v_mat; end if;
    if not exists (select 1 from public.material_costs c where c.company_id = v_demo and c.material_id = v_mat) then
      if cardinality(v_pits) = 0 then
        insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
        values (v_demo, v_mat, null, 'ton', m.cost, v_today - 365, 'Sample cost (fictional)', auth.uid());
        v_added := v_added + 1;
      else
        -- A little dearer at each further pit, so the pits differ.
        for i in 1 .. cardinality(v_pits) loop
          insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
          values (v_demo, v_mat, v_pits[i], 'ton', m.cost + (i - 1) * 60, v_today - 365, 'Sample cost at this pit (fictional)', auth.uid());
          v_added := v_added + 1;
        end loop;
      end if;
      -- The limestone went up two days ago (at its first pit), so an open order priced before shows the warning.
      if m.pos = 1 then
        insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
        values (v_demo, v_mat, case when cardinality(v_pits) > 0 then v_pits[1] end, 'ton', m.cost + 185, v_today - 2,
                'Sample cost increase (fictional)', auth.uid());
        v_added := v_added + 1;
      end if;
    end if;
  end loop;

  -- Markups: delivered prices carry the haul, so 80% on the limestone; a company default (60%) only when there is none.
  if not exists (select 1 from public.markup_entries e where e.company_id = v_demo and e.material_id is null and e.customer_id is null) then
    insert into public.markup_entries (company_id, material_id, customer_id, markup_bp, entered_by) values (v_demo, null, null, 6000, auth.uid());
    v_added := v_added + 1;
  end if;
  if v_first is not null and not exists (select 1 from public.markup_entries e where e.company_id = v_demo and e.material_id = v_first) then
    insert into public.markup_entries (company_id, material_id, customer_id, markup_bp, entered_by) values (v_demo, v_first, null, 8000, auth.uid());
    v_added := v_added + 1;
  end if;
  return v_added;
end;
$$;
revoke all on function public.demo_material_samples() from public, anon;
grant execute on function public.demo_material_samples() to authenticated;

notify pgrst, 'reload schema';

do $$
begin
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'private' and p.proname = 'profit_load_rows'
                    and 'load_count' = any (p.proargnames) and 'search_path=""' = any (p.proconfig)) then
    raise exception 'profit_load_rows was not replaced';
  end if;
end;
$$;
