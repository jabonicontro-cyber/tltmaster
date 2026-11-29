-- Rollback of 20261120026200_closed_days (CD1). Run with psql -v ON_ERROR_STOP=1 -1 -f.
-- Removes closed days, kept days and the "Schedule on closed days" permission; scheduling is no longer refused on any
-- day; standing jobs, Repeat this order and portal booking work as before 20261120026200 (their earlier definitions,
-- from 20261120025100 and 20261120005500); the Command Center loses "Scheduled on a closed day" (other additions to its
-- functions stay). Loads, orders and assignments are not changed. The closed days themselves are lost: export them first
-- (select * from public.closed_days; select * from public.closed_day_keeps) if they should be kept.
begin;

-- Command Center: the kind out of each function, by pattern (stops if a pattern is not found exactly once).
do $$
declare
  r record;
  v_def text;
  v_new text;
begin
  for r in select * from (values
      ('private.operational_exceptions_all(uuid)'::regprocedure,
       E'\\n\\n  -- Scheduled on a closed day \\(CD1, 20261120026200\\).*?left join public\\.customers c on c\\.id = o\\.customer_id and c\\.company_id = o\\.company_id;\\n(end;\\s*\\$function\\$)',
       E'\n\\1'),
      ('private.visible_exception_kinds()'::regprocedure, E', ''closed_day_work''\\]\\) k', E']) k'),
      ('public.exception_assignee_options()'::regprocedure, E', ''closed_day_work''\\]\\) kind', E']) kind'),
      ('private.exception_visible(text)'::regprocedure, E'\\n    when ''closed_day_work'' +then private.has_permission\\(''dispatch.view''\\) or private.has_permission\\(''orders.view''\\)', ''),
      ('private.exception_resolve_permission(text)'::regprocedure, E'\\n    when ''closed_day_work'' +then ''dispatch.edit''', '')) as t(fn, pattern, replacement)
  loop
    v_def := pg_get_functiondef(r.fn);
    if (select count(*) from regexp_matches(v_def, r.pattern, 'g')) <> 1 then
      raise exception 'The text of % is not as expected; nothing was rolled back.', r.fn;
    end if;
    v_new := regexp_replace(v_def, r.pattern, r.replacement);
    if v_new like '%closed_day_work%' then
      raise exception 'The closed-day kind is still in %; nothing was rolled back.', r.fn;
    end if;
    execute v_new;
  end loop;
end;
$$;

update public.exception_assignments set ended_at = now() where exception_key like 'closed_day_work:%' and ended_at is null;
delete from public.exception_dismissals where exception_key like 'closed_day_work:%';

-- Triggers
drop trigger if exists order_loads_closed_day on public.order_loads;
drop trigger if exists orders_schedule_closed_day on public.orders;
drop trigger if exists dispatch_assignments_closed_day on public.dispatch_assignments;
drop trigger if exists booking_requests_closed_day on public.booking_requests;

-- Earlier definitions (20261120025100).
create or replace function public.repeat_order(p_order_id uuid, p_dates date[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_today   date;
  v_dates   date[];
  v_date    date;
  v_out     jsonb := '[]'::jsonb;
begin
  perform private.require_order_repeat(v_company);
  if not exists (select 1 from public.orders o where o.id = p_order_id and o.company_id = v_company) then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  v_today := private.business_today(v_company);
  select array_agg(distinct d order by d) into v_dates from unnest(coalesce(p_dates, '{}')) d where d is not null;
  if coalesce(cardinality(v_dates), 0) = 0 then
    raise exception 'Choose a date for the new order.' using errcode = '22023';
  end if;
  if cardinality(v_dates) > 14 then
    raise exception 'Choose at most 14 dates at once.' using errcode = '22023';
  end if;
  if v_dates[1] < v_today then
    raise exception 'The date % has passed. Choose today or a later date.', to_char(v_dates[1], 'FMDy FMDD Mon YYYY') using errcode = '22023';
  end if;
  if v_dates[cardinality(v_dates)] > v_today + 366 then
    raise exception 'Choose dates within a year from today.' using errcode = '22023';
  end if;
  foreach v_date in array v_dates loop
    v_out := v_out || jsonb_build_array(private.repeat_order_core(p_order_id, v_date));
  end loop;
  return jsonb_build_object('orders', v_out);
end;
$$;

create or replace function private.standing_job_days(p_job public.standing_jobs, p_week date, p_today date)
returns setof date
language sql
stable
set search_path = ''
as $$
  select x.d
    from (select p_week + i as d from generate_series(0, 6) i) x
   where extract(isodow from x.d)::smallint = any (p_job.weekdays)
     and x.d >= p_job.start_date and (p_job.end_date is null or x.d <= p_job.end_date)
     and x.d >= p_today
     and not (x.d = any (p_job.skipped_dates))
     and not exists (select 1 from public.orders o where o.company_id = p_job.company_id and o.standing_job_id = p_job.id and o.standing_job_date = x.d)
   order by 1;
$$;

-- Earlier definition (20261120005500).
create or replace function public.portal_booking_state(p_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.portal_accounts%rowtype := private.portal_me(p_slug);
  s public.booking_settings%rowtype;
  v_today date;
begin
  select * into s from public.booking_settings where company_id = v.company_id;
  if not found or not s.enabled then
    return jsonb_build_object('enabled', false);
  end if;
  v_today := private.company_today(v.company_id);
  return jsonb_build_object(
    'enabled', true,
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('day', d::date,
               'open', coalesce(c.loads, 0) > private.booking_used(v.company_id, d::date)) order by d)
      from generate_series(v_today + s.min_days_ahead, v_today + s.horizon_days, interval '1 day') d
      left join public.booking_capacity c on c.company_id = v.company_id and c.day = d::date), '[]'::jsonb),
    'requests', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'day', r.day, 'loads', r.loads, 'material', r.material,
               'time_window', r.time_window, 'notes', r.notes, 'status', r.status, 'decision_note', r.decision_note,
               'site', cs.label, 'order_id', r.order_id, 'order_number', o.order_number, 'created_at', r.created_at)
             order by r.day desc, r.created_at desc)
      from public.booking_requests r
      left join public.customer_sites cs on cs.id = r.site_id
      left join public.orders o on o.id = r.order_id
      where r.company_id = v.company_id and r.customer_id = v.customer_id and r.created_at > now() - interval '120 days'), '[]'::jsonb));
end;
$$;

-- New functions
drop function if exists public.demo_closed_day_sample();
drop function if exists public.repeat_order_closed_day(uuid, date[], text);
drop function if exists public.keep_closed_day(uuid, date, text);
drop function if exists public.closed_day_remove(uuid);
drop function if exists public.closed_days_add(jsonb, uuid);
drop function if exists public.closed_day_suggestions(integer);
drop function if exists public.closed_day_affected(date, uuid);
drop function if exists private.closed_day_booking_check();
drop function if exists private.closed_day_assignment_check();
drop function if exists private.closed_day_order_check();
drop function if exists private.closed_day_load_check();
drop function if exists private.us_holidays(integer);
drop function if exists private.nth_weekday(integer, integer, integer, integer);
drop function if exists private.closed_day_work(uuid);
drop function if exists private.work_on_day(uuid, date, uuid);
drop function if exists private.closed_day_guard(uuid, uuid, uuid, date);
drop function if exists private.closed_day_message(text, date);
drop function if exists private.closed_day_name(uuid, uuid, date);

-- Tables (their history entries in audit_events stay).
drop table if exists public.closed_day_keeps;
drop table if exists public.closed_days;

-- The permission
delete from public.role_permissions where permission = 'dispatch.closed_days';
delete from public.role_permission_defaults where permission = 'dispatch.closed_days';
delete from public.permissions where code = 'dispatch.closed_days';

notify pgrst, 'reload schema';

commit;
