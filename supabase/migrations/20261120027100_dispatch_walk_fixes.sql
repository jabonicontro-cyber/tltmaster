-- Dispatcher walkthrough fixes (2026-11-29). Additive: one new function, one new private helper and one patched line.
-- Rollback: supabase/rollbacks/20261120027100_dispatch_walk_fixes.down.sql.
--
-- 1. Standing jobs: the draft's quantity follows the pattern (owner walkthrough, ORD-1029 to ORD-1032: "3 loads a day"
--    made drafts billing the source order's "2 Loads"). For a standing job that runs as a number of loads a day, each
--    per-unit line copied from the order (not a discount) gets:
--      * unit "load": the loads a day;
--      * another unit: loads a day x the per-load quantity, when every planned load of the copied order has the same
--        planned quantity in that unit (the per-load quantity is known);
--      * otherwise the copied quantity, unchanged (nothing is guessed; the draft is checked before it is confirmed).
--    Truck-for-the-day jobs and Repeat this order copy quantities as before. Prices are never changed.
-- 2. public.move_order_to_day: "Move to another day" on an order. The order's schedule and its planned loads move
--    together by the same number of days, in one step: the normal update_order_schedule and save_order_load run inside
--    it (their permissions, checks, closed days and assignment re-checks), so either everything moves or nothing does.
--    Loads with a live delivery ticket are never moved (the order is refused, saying which).

-- -----------------------------------------------------------------------------
-- 1. The quantity of a line copied for a standing job
-- -----------------------------------------------------------------------------
create or replace function private.standing_line_quantity(p_standing uuid, p_line public.order_lines)
returns numeric
language sql
stable
set search_path = ''
as $$
  select case
    when p_standing is null or p_line.calc_method <> 'per_unit' or p_line.kind = 'discount' then p_line.quantity
    else coalesce((
      select case
               when p_line.unit_code = 'load' then j.loads_per_day::numeric
               else j.loads_per_day * (
                 select min(ol.planned_quantity)
                   from public.order_loads ol
                  where ol.order_id = p_line.order_id and ol.company_id = p_line.company_id and ol.status = 'planned'
                    and ol.unit_code = p_line.unit_code and ol.planned_quantity is not null
                 having count(distinct ol.planned_quantity) = 1
                    and count(*) = (select count(*) from public.order_loads x
                                     where x.order_id = p_line.order_id and x.company_id = p_line.company_id and x.status = 'planned'))
             end
        from public.standing_jobs j
       where j.id = p_standing and j.company_id = p_line.company_id and j.job_type = 'loads' and j.loads_per_day is not null
    ), p_line.quantity)
  end
$$;
revoke all on function private.standing_line_quantity(uuid, public.order_lines) from public, anon, authenticated;

-- repeat_order_core copies each line's quantity; for a standing job it now asks standing_line_quantity (one line,
-- patched from the installed definition; the anchor must appear exactly once).
do $$
declare
  v_def text := pg_get_functiondef('private.repeat_order_core(uuid, date, uuid, text, text)'::regprocedure);
  v_old text := '''unit_code'', l.unit_code, ''quantity'', l.quantity, ''unit_rate_cents''';
  v_new text := '''unit_code'', l.unit_code, ''quantity'', private.standing_line_quantity(p_standing, l), ''unit_rate_cents''';
begin
  if position(v_new in v_def) > 0 then
    return; -- already patched (re-run)
  end if;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'private.repeat_order_core is not the version this migration expects (its line was not found exactly once).';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. Move an order (its schedule and its loads) to another day
-- -----------------------------------------------------------------------------
create or replace function public.move_order_to_day(p_order_id uuid, p_date date, p_expected_edit_seq integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_order   public.orders%rowtype;
  v_shift   integer;
  v_load    public.order_loads%rowtype;
  v_moved   integer := 0;
  v_tickets text;
  v_seq     integer;
begin
  perform private.require_permission('orders.schedule');
  perform private.require_permission('dispatch.edit');
  v_company := private.require_company();
  select * into v_order from public.orders where id = p_order_id and company_id = v_company for update;
  if not found or not private.order_base_ok(v_order) then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  if p_date is null then
    raise exception 'Choose the day to move it to.' using errcode = '22023';
  end if;
  if v_order.scheduled_start is null then
    raise exception 'Order % has no scheduled day yet. Schedule it first.', v_order.order_number using errcode = '22023';
  end if;
  if p_date < private.business_today(v_company) then
    raise exception 'Choose today or a later day.' using errcode = '22023';
  end if;
  v_shift := p_date - v_order.scheduled_start;
  if v_shift = 0 then
    return jsonb_build_object('order_id', v_order.id, 'moved', 0, 'changed', false, 'edit_seq', v_order.edit_seq);
  end if;
  select string_agg('load ' || l.load_number, ', ' order by l.load_number) into v_tickets
    from public.order_loads l
   where l.order_id = v_order.id and l.company_id = v_company and l.status = 'planned'
     and exists (select 1 from public.delivery_tickets t where t.load_id = l.id and t.company_id = v_company and t.status not in ('voided', 'superseded'));
  if v_tickets is not null then
    raise exception 'Order % cannot move: % already % a delivery ticket and stays on its day. Move the other loads one at a time on the board.',
      v_order.order_number, v_tickets, case when position(',' in v_tickets) > 0 then 'have' else 'has' end using errcode = '22023';
  end if;

  -- The schedule first (its checks, the edit sequence and closed days), then each planned load by the same number of
  -- days (save_order_load: closed days, the order's dates, and the assignment re-checked at the new time).
  v_seq := (public.update_order_schedule(v_order.id, p_expected_edit_seq, jsonb_build_object(
    'scheduled_start', p_date,
    'scheduled_end', case when v_order.scheduled_end is null then null else v_order.scheduled_end + v_shift end,
    'window_start', v_order.window_start, 'window_end', v_order.window_end,
    'scheduling_notes', v_order.scheduling_notes)) ->> 'edit_seq')::integer;
  for v_load in
    select * from public.order_loads where order_id = v_order.id and company_id = v_company and status = 'planned' order by load_date, load_number
  loop
    perform public.save_order_load(jsonb_build_object(
      'load_id', v_load.id, 'load_date', v_load.load_date + v_shift,
      'start_time', to_char(v_load.start_time, 'HH24:MI'), 'end_time', to_char(v_load.end_time, 'HH24:MI'),
      'planned_quantity', v_load.planned_quantity, 'unit_code', v_load.unit_code, 'notes', v_load.notes));
    v_moved := v_moved + 1;
  end loop;
  perform private.log_event('order.moved_day', 'order', v_order.id,
    format('%s moved from %s to %s with %s planned %s', v_order.order_number, to_char(v_order.scheduled_start, 'FMDy Mon FMDD'),
           to_char(p_date, 'FMDy Mon FMDD'), v_moved, case when v_moved = 1 then 'load' else 'loads' end),
    jsonb_build_object('from', v_order.scheduled_start, 'to', p_date, 'loads', v_moved));
  return jsonb_build_object('order_id', v_order.id, 'moved', v_moved, 'changed', true, 'date', p_date,
                            'edit_seq', (select o.edit_seq from public.orders o where o.id = v_order.id));
end;
$$;
revoke all on function public.move_order_to_day(uuid, date, integer) from public, anon;
grant execute on function public.move_order_to_day(uuid, date, integer) to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Installed as expected
-- -----------------------------------------------------------------------------
do $$
begin
  if position('private.standing_line_quantity(p_standing, l)' in pg_get_functiondef('private.repeat_order_core(uuid, date, uuid, text, text)'::regprocedure)) = 0 then
    raise exception 'repeat_order_core was not patched';
  end if;
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'move_order_to_day' and p.prosecdef and 'search_path=""' = any (p.proconfig)) then
    raise exception 'move_order_to_day is not installed as expected';
  end if;
end;
$$;
