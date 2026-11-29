-- Rollback of 20261120026800_my_schedule.sql (not a migration; run by hand after a backup). Removes
-- public.my_schedule_range. The app then reads My Day's own shift through schedule_range again (src/server/data/
-- schedules.ts getMyShifts falls back when the function is missing); nothing else changes and no data is touched.
begin;
drop function if exists public.my_schedule_range(date, integer);
commit;
