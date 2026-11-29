-- My own shifts (mobile polish 2026-11-29, master plan §12 MOB1): My Day shows the driver's own shift today and
-- tomorrow. It used schedule_range, which works out every person's days in the company and was then filtered in the
-- app: about 13 seconds per My Day on a company with 720 people. my_schedule_range returns the same rows as
-- schedule_range, for the caller's own employee record only: the same company check, the same people (active or on
-- leave), the same visibility rule (private.can_see_schedule) and the same shift rules (private.shift_on). Nobody else's
-- shifts are read. Only adds a function; nothing is changed or removed. Rollback:
-- supabase/rollbacks/20261120026800_my_schedule.down.sql.

create or replace function public.my_schedule_range(p_from date, p_days integer)
returns table (employee_id uuid, full_name text, department text, work_date date, status text,
               start_time time, end_time time, overnight boolean, break_minutes integer, source text, reason text,
               start_at timestamptz, end_at timestamptz, driver_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_user uuid := auth.uid();
begin
  if p_from is null or p_days is null or p_days not between 1 and 42 then
    raise exception 'Choose up to 42 days.' using errcode = '22023';
  end if;
  if v_user is null then
    return;
  end if;
  return query
    select e.id, e.full_name, e.department, d::date, s.status, s.start_time, s.end_time,
           coalesce(s.end_time <= s.start_time, false), s.break_minutes, s.source, s.reason,
           s.start_at, s.end_at, e.driver_id
    from public.employees e
    cross join generate_series(p_from, p_from + (p_days - 1), interval '1 day') d
    cross join lateral private.shift_on(v_company, e.id, d::date) s
    where e.company_id = v_company and e.user_id = v_user and e.status in ('active', 'on_leave')
      and private.can_see_schedule(v_company, e.id)
    order by e.full_name, d;
end;
$$;
revoke all on function public.my_schedule_range(date, integer) from public, anon;
grant execute on function public.my_schedule_range(date, integer) to authenticated;
