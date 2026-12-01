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

drop trigger if exists stop_time_how on public.load_stop_times;
drop function if exists private.stop_time_how();
alter table public.load_stop_times drop column if exists arrived_how, drop column if exists departed_how;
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
