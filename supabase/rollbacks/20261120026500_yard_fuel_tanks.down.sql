-- Rollback of 20261120026500_yard_fuel_tanks (FUEL3): yard tanks, deliveries, fills, readings and the tank check.
-- The yard records are removed with their tables (their history stays in the audit log). Fuel price and miles per gallon
-- go back to receipts only (the definitions of 20261120025400), the read-only open entry points to those of
-- 20261120025710, and "Download all your data" to the sheets of 20261120025430. Fuel receipts are not touched. A demo's
-- "Sample: back to receipts and yard tank" fuel price entry stays (it means "use the receipts", which still works).
begin;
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
notify pgrst, 'reload schema';
commit;
