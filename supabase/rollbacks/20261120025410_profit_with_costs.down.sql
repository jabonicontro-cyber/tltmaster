-- Rollback of 20261120025410_profit_with_costs (FIN1): profit per load without material and fuel. report_profit returns
-- to its definition of 20261120023100 (billing.view, truck and driver time and the fixed cost per load only); the
-- per-load list and the helpers go. Run after 025420's rollback and before 025400's.
begin;
drop function if exists public.profit_loads(date, date);
drop function if exists private.profit_load_rows(uuid, date, date);
drop function if exists private.straight_miles(numeric, numeric, numeric, numeric);

-- As in 20261120023100_tickets_without_dispatch.sql:
create or replace function public.report_profit(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_company uuid := private.require_company();
  v_tz text;
  r public.company_cost_rates%rowtype;
  v_has_rates boolean;
  v_out jsonb;
begin
  perform private.require_permission('billing.view');
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'Choose a period of up to one year.' using errcode = '22023';
  end if;
  v_tz := private.business_timezone(v_company);
  select * into r from public.company_cost_rates where company_id = v_company;
  v_has_rates := found and (r.truck_hour_cents is not null or r.driver_hour_cents is not null or r.per_load_cents is not null);

  with tickets as (
    -- A ticket entered without dispatch (MOD1) is its own load: grouped by its load, with no truck time to cost.
    select coalesce(t.assignment_id, t.load_id) as assignment_id, t.order_id, t.truck_id,
           case when t.unit_code = l.unit_code and l.calc_method = 'per_unit' and l.unit_rate_cents > 0
                then round(t.quantity * l.unit_rate_cents)::bigint end as value_cents
      from public.delivery_tickets t
      left join public.order_lines l on l.id = t.order_line_id and l.company_id = v_company
     where t.company_id = v_company and t.status = 'accepted'
       and (t.delivered_at at time zone v_tz)::date between p_from and p_to
  ), loads as (
    select tk.assignment_id, min(tk.order_id::text)::uuid as order_id, min(tk.truck_id::text)::uuid as truck_id,
           sum(tk.value_cents) as revenue_cents, bool_or(tk.value_cents is null) as has_unpriced,
           round(extract(epoch from (a.ends_at - a.starts_at)) / 3600.0, 2) as hours
      from tickets tk
      left join public.dispatch_assignments a on a.id = tk.assignment_id and a.company_id = v_company
     group by tk.assignment_id, a.starts_at, a.ends_at
  ), costed as (
    select l.*, o.customer_id,
           case when v_has_rates and l.hours is not null and l.hours > 0
                then round(l.hours * (coalesce(r.truck_hour_cents, 0) + coalesce(r.driver_hour_cents, 0)) + coalesce(r.per_load_cents, 0))::bigint end as cost_cents
      from loads l
      left join public.orders o on o.id = l.order_id and o.company_id = v_company
  ), complete as (
    select * from costed where revenue_cents is not null and cost_cents is not null
  )
  select jsonb_build_object(
    'from', p_from, 'to', p_to, 'has_rates', v_has_rates,
    'rates', case when v_has_rates then jsonb_build_object('truck_hour_cents', r.truck_hour_cents, 'driver_hour_cents', r.driver_hour_cents, 'per_load_cents', r.per_load_cents) end,
    'loads', (select count(*) from costed),
    'loads_costed', (select count(*) from complete),
    'loads_without_price', (select count(*) from costed where revenue_cents is null),
    'loads_with_unpriced_tickets', (select count(*) from costed where has_unpriced and revenue_cents is not null),
    'loads_without_hours', (select count(*) from costed where hours is null or hours <= 0),
    'revenue_cents', (select coalesce(sum(revenue_cents), 0) from complete),
    'cost_cents', (select coalesce(sum(cost_cents), 0) from complete),
    'hours', (select coalesce(sum(hours), 0) from complete),
    'by_customer', coalesce((select jsonb_agg(x order by x.profit_cents desc) from (
        select coalesce(c.name, 'Unknown customer') as name, count(*) as loads, sum(k.revenue_cents) as revenue_cents, sum(k.cost_cents) as cost_cents,
               sum(k.revenue_cents) - sum(k.cost_cents) as profit_cents
          from complete k left join public.customers c on c.id = k.customer_id and c.company_id = v_company
         group by c.name order by sum(k.revenue_cents) - sum(k.cost_cents) desc limit 15) x), '[]'),
    'by_truck', coalesce((select jsonb_agg(x order by x.profit_cents desc) from (
        select coalesce(tr.unit_number, 'No truck') as name, count(*) as loads, sum(k.revenue_cents) as revenue_cents, sum(k.cost_cents) as cost_cents,
               sum(k.revenue_cents) - sum(k.cost_cents) as profit_cents, sum(k.hours) as hours
          from complete k left join public.trucks tr on tr.id = k.truck_id and tr.company_id = v_company
         group by tr.unit_number order by sum(k.revenue_cents) - sum(k.cost_cents) desc limit 15) x), '[]'))
  into v_out;
  return v_out;
end;
$function$;
revoke all on function public.report_profit(date, date) from public, anon;
grant execute on function public.report_profit(date, date) to authenticated;
notify pgrst, 'reload schema';
commit;
