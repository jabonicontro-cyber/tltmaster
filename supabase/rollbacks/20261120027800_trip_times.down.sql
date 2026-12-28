-- Rollback of 20261120027800_trip_times.sql (CYC1): learned trip times and running-late notes.
-- Removes the setting, the notes and the check's throttle, the functions and the trigger on recorded stop times. Recorded
-- Arrived / Left times stay (they belong to wait times, B111). Alerts already raised stay in the alert history; the alert
-- type is kept while any alert uses it.
begin;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select cron.unschedule('trip-late-check') where exists (select 1 from cron.job where jobname = 'trip-late-check')$q$;
  end if;
end;
$$;
drop trigger if exists trip_late_on_stop on public.load_stop_times;
drop function if exists public.demo_trip_time_samples(text);
drop function if exists public.trip_time_save_settings(integer);
drop function if exists public.trip_late_check_all();
drop function if exists public.trip_late_check();
drop function if exists private.trip_late_on_stop();
drop function if exists private.trip_late_sweep(uuid, boolean);
drop function if exists private.trip_running(uuid);
drop function if exists public.trip_estimates(uuid[]);
drop function if exists public.trip_times();
drop function if exists private.trip_pairs(uuid, boolean);
drop function if exists private.trip_part_samples(uuid, boolean);
drop function if exists private.trip_legs(uuid, timestamptz, boolean);
drop function if exists private.trip_minutes_label(integer);
drop function if exists private.trip_site_key(uuid, text, text, text);
drop table if exists public.trip_late_runs;
drop table if exists public.trip_late_notes;
drop table if exists public.trip_time_settings;
delete from public.comm_alert_settings where event_type = 'dispatch.running_late';
delete from public.alert_event_types t where t.code = 'dispatch.running_late'
  and not exists (select 1 from public.alerts a where a.event_type = t.code);
commit;
