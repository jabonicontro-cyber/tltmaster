-- Rollback of 20261120026600_close_out (EOD1). Run with psql -v ON_ERROR_STOP=1 -1 -f.
-- Removes the end-of-day close-out: closed days, carry-overs, the close-out times, the reminders and their alert type
-- (with the reminder alerts and their in-app notices), and restores the end-of-day summary as 20261120004200 defined
-- it. Loads, tickets, trucks and reports are not changed (the checklist only read them). The close-out records are
-- lost: export them first (select * from public.close_outs; select * from public.close_out_carries) to keep them.
begin;

drop function if exists public.close_out_state(date, uuid);
drop function if exists public.close_out_carry(uuid, date, text, text);
drop function if exists public.close_out_close(uuid, date);
drop function if exists public.close_out_glance();
drop function if exists public.save_close_out_settings(time, time);
drop function if exists public.close_out_remind_cron();
drop function if exists public.close_out_remind_check();
drop function if exists private.close_out_remind(uuid);
drop function if exists private.close_out_scope(uuid, date);
drop function if exists private.close_out_list(uuid, uuid, date);
drop function if exists private.close_out_items(uuid, uuid, date);
drop function if exists private.close_out_unclosed(uuid, date);
drop function if exists private.close_out_person(uuid, uuid);
drop function if exists private.close_out_bases(uuid);
drop function if exists private.close_out_allowed();
drop function if exists private.close_out_times(uuid);
drop function if exists private.close_out_started();

-- The restrictive base policies go with their tables; dropped first so a partial earlier rollback leaves nothing behind.
do $$
begin
  if to_regclass('public.close_out_carries') is not null then
    drop policy if exists close_out_carries_base_access on public.close_out_carries;
  end if;
  if to_regclass('public.close_outs') is not null then
    drop policy if exists close_outs_base_access on public.close_outs;
  end if;
end;
$$;
drop table if exists public.close_out_carries;
drop table if exists public.close_outs;
drop table if exists public.close_out_settings;
drop table if exists private.close_out_reminders;
drop table if exists private.close_out_install;

-- The reminder alerts (recipients, acknowledgments and events go with them), their notices and the type.
delete from public.comm_notifications n
 using public.alerts a
 where a.event_type = 'dispatch.day_not_closed' and n.company_id = a.company_id and n.source_id = a.id;
delete from public.alerts where event_type = 'dispatch.day_not_closed';
delete from public.comm_alert_settings where event_type = 'dispatch.day_not_closed';
delete from public.alert_event_types where code = 'dispatch.day_not_closed';

-- End-of-day summary (B97) as 20261120004200 defined it.
create or replace function private.daily_summary(p_company uuid, p_day date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with today_loads as (
    select l.id, l.end_time from public.order_loads l where l.company_id = p_company and l.load_date = p_day and l.status <> 'canceled'
  ), tomorrow_loads as (
    select l.id from public.order_loads l where l.company_id = p_company and l.load_date = p_day + 1 and l.status <> 'canceled'
  ), ticketed as (
    select distinct t.load_id from public.delivery_tickets t
     where t.company_id = p_company and t.status in ('submitted', 'needs_review', 'accepted') and t.load_id in (select id from today_loads)
  ), assigned as (
    select distinct a.load_id from public.dispatch_assignments a where a.company_id = p_company and a.status = 'active'
  )
  select jsonb_build_object(
    'day', p_day,
    'loads', (select count(*) from today_loads),
    'delivered', (select count(*) from ticketed),
    'without_truck', (select count(*) from today_loads tl where tl.id not in (select load_id from assigned)),
    'missing_tickets', (select count(*) from today_loads tl where tl.id in (select load_id from assigned) and tl.id not in (select load_id from ticketed)),
    'to_review', (select count(*) from public.delivery_tickets t where t.company_id = p_company and t.status in ('submitted', 'needs_review')),
    'trucks_down', (select count(*) from public.trucks tr where tr.company_id = p_company and tr.active and tr.service_status = 'out_of_service'),
    'open_reports', (select count(*) from public.field_reports fr where fr.company_id = p_company and fr.status = 'open'),
    'tomorrow_loads', (select count(*) from tomorrow_loads),
    'tomorrow_without_truck', (select count(*) from tomorrow_loads tl where tl.id not in (select load_id from assigned))
  );
$$;
revoke all on function private.daily_summary(uuid, date) from public, anon, authenticated;

notify pgrst, 'reload schema';

do $$
begin
  if to_regclass('public.close_outs') is not null or to_regprocedure('public.close_out_state(date, uuid)') is not null
     or exists (select 1 from public.alert_event_types where code = 'dispatch.day_not_closed')
     or pg_get_functiondef('private.daily_summary(uuid, date)'::regprocedure) like '%close_out%' then
    raise exception 'The close-out is still installed; nothing was rolled back.';
  end if;
end;
$$;

commit;
