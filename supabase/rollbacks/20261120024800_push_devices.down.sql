-- Rollback of 20261120024800_push_devices: no more lock-screen notifications. Removes the trigger on
-- public.comm_notifications first (notices keep being created in the app exactly as before), then the functions, then
-- the outbox, the deliveries and the registered phones. Nothing else refers to these tables, so nothing is left behind.
begin;
drop trigger if exists push_from_notification on public.comm_notifications;
drop function if exists public.push_claim(integer, text[]);
drop function if exists public.push_report(jsonb);
drop function if exists public.push_housekeeping();
drop function if exists public.push_register_device(text, text);
drop function if exists public.push_unregister_device(text);
drop function if exists private.push_release_holds();
drop function if exists private.push_from_notification();
drop function if exists private.push_queue_deliveries(uuid);
drop function if exists private.push_time_label(uuid, uuid);
drop table if exists private.push_deliveries;
drop table if exists private.push_outbox;
drop table if exists public.push_devices;
commit;
