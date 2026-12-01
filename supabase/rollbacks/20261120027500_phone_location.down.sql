-- Rollback of 20261120027500_phone_location (PHONE1): phone location for drivers.
-- Removes the consent table, the daily mile totals, the phone positions (source 'phone' rows of vehicle_positions and
-- the columns added for them), the automatic Arrived / Left functions and how a stop time was recorded. Recorded stop
-- times stay (an automatic time stays as a plain recorded time; their history stays in the audit log). The truck
-- position read rule and the read-only open entry points go back to those of 20261120004900 and 20261120026500.
begin;
drop function if exists public.driver_location_plan();
drop function if exists public.driver_positions_rollup();
drop function if exists public.driver_position_record(uuid, jsonb);
drop function if exists public.load_stop_auto_undo(uuid, text, text);
drop function if exists public.load_stop_auto(uuid, text, text, timestamptz, numeric, numeric, numeric);
drop function if exists private.location_window(uuid, uuid);
drop function if exists private.location_off_duty(uuid, uuid);
drop function if exists private.load_areas(uuid, uuid);
drop function if exists private.location_sharing(uuid, uuid);
drop function if exists public.driver_location_set(boolean);
drop table if exists public.driver_daily_miles;
drop table if exists public.driver_location_consents;

drop policy if exists vehicle_positions_read on public.vehicle_positions;
create policy vehicle_positions_read on public.vehicle_positions for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('dispatch.view')) or (select private.has_permission('fleet.view'))));
delete from public.vehicle_positions where source = 'phone';
drop index if exists public.vehicle_positions_phone_once;
drop index if exists public.vehicle_positions_phone_age;
alter table public.vehicle_positions drop constraint if exists vehicle_positions_phone_check;
alter table public.vehicle_positions drop constraint if exists vehicle_positions_driver_fk;
alter table public.vehicle_positions drop column if exists accuracy_m, drop column if exists load_id, drop column if exists driver_id;
alter table public.vehicle_positions drop constraint vehicle_positions_source_check;
alter table public.vehicle_positions add constraint vehicle_positions_source_check check (source in ('manual', 'feed', 'demo'));

-- load_stop_mark_at as in 20261120008000 (before the column it reads is removed).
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
  insert into public.load_stop_times (company_id, load_id, order_id, order_stop_id, stop, arrived_at, departed_at, source)
  values (r.company_id, p_load, r.order_id, v_stop, p_stop, case when p_event = 'arrive' then p_at end,
          null, case when r.own then 'driver' else 'office' end)
  on conflict (load_id, stop) do update set
    arrived_at = coalesce(public.load_stop_times.arrived_at, excluded.arrived_at),
    departed_at = case when p_event = 'depart' then coalesce(public.load_stop_times.departed_at, p_at) else public.load_stop_times.departed_at end,
    entered_by = auth.uid(), updated_at = now();
end;
$function$;

drop trigger if exists stop_time_how on public.load_stop_times;
drop function if exists private.stop_time_how();
alter table public.load_stop_times drop column if exists arrived_how, drop column if exists departed_how, drop column if exists declined_arrived_at;
drop function if exists private.distance_m(numeric, numeric, numeric, numeric);
drop function if exists private.location_max_accuracy_m();
drop function if exists private.location_area_radius_m();

-- The read-only open entry points of 20261120026500.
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
commit;
