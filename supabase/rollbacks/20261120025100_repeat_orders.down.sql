-- Rollback of 20261120025100_repeat_orders (RO1). Run with psql -v ON_ERROR_STOP=1 -1 -f.
--   * public.save_order_draft: the added condition is taken out again (a rate that differs from the price list needs
--     pricing.override, as before).
--   * private.order_price_check_after_save: the 20261120016100 definition (typed prices only).
--   * The repeat and standing-job functions, the standing_jobs table (the patterns go), the three order columns and the
--     company setting go. Draft orders already prepared stay as ordinary drafts (their link to the pattern and to the
--     order they copied is lost; both are also in the audit log, which stays). A copied rate already flagged stays
--     flagged until someone confirms it.
begin;

do $$
declare
  v_def text := pg_get_functiondef('public.save_order_draft(jsonb)'::regprocedure);
  v_new text := '  if v_needs_override and not private.has_permission(''pricing.override'') and not private.order_rates_copied(v_order.id) then';
  v_old text := '  if v_needs_override and not private.has_permission(''pricing.override'') then';
begin
  if position(v_new in v_def) = 0 then
    -- Not patched (already rolled back). If the helper is still called some other way, removing it below would break
    -- every order save: stop instead.
    if position('private.order_rates_copied(' in v_def) > 0 then
      raise exception 'public.save_order_draft calls private.order_rates_copied in a form this rollback does not know; nothing was rolled back.';
    end if;
    return;
  end if;
  execute replace(v_def, v_new, v_old);
  if position('private.order_rates_copied(' in pg_get_functiondef('public.save_order_draft(jsonb)'::regprocedure)) > 0 then
    raise exception 'public.save_order_draft still calls private.order_rates_copied; nothing was rolled back.';
  end if;
end;
$$;

-- demo_price_check_sample: the line from 20261120016100 again (before the column it reads goes).
do $$
declare
  v_def text := pg_get_functiondef('public.demo_price_check_sample(uuid)'::regprocedure);
  v_new text := 'where company_id = v_demo and price_check_requested_at is not null and repeated_from_order_id is null) then';
  v_old text := 'where company_id = v_demo and price_check_requested_at is not null) then';
begin
  if position(v_new in v_def) = 0 then
    if position('repeated_from_order_id' in v_def) > 0 then
      raise exception 'public.demo_price_check_sample reads repeated_from_order_id in a form this rollback does not know; nothing was rolled back.';
    end if;
    return;
  end if;
  execute replace(v_def, v_new, v_old);
end;
$$;

create or replace function private.order_price_check_after_save(p_order_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_fp    text;
  v_lines jsonb;
begin
  -- People who set prices are not flagged; a Taviron support visit is (it holds the owner's rights but never confirms
  -- prices, so a price it types waits for someone at the company).
  if private.support_company() is null
     and (private.has_permission('orders.edit') or private.has_permission('pricing.edit')
          or private.has_permission('pricing.override') or private.has_permission('billing.manage')) then
    return;
  end if;
  select * into v_order from public.orders where id = p_order_id and company_id = private.require_company() for update;
  if not found then
    return;
  end if;
  update public.order_lines set price_entered_by = auth.uid()
   where order_id = v_order.id and company_id = v_order.company_id and price_source = 'manual';

  v_fp := private.order_price_fingerprint(v_order.id, v_order.company_id);
  select jsonb_agg(jsonb_build_object('line_no', l.line_no, 'description', l.description, 'unit_code', l.unit_code,
                                      'unit_rate_cents', l.unit_rate_cents, 'percent_bp', l.percent_bp) order by l.line_no)
    into v_lines
    from public.order_lines l
   where l.order_id = v_order.id and l.company_id = v_order.company_id and l.price_entered_by is not null;

  if v_fp is null then
    if v_order.price_check_requested_at is not null then
      update public.orders set price_check_requested_at = null, price_check_requested_by = null, price_check_fingerprint = null,
                               price_checked_at = null, price_checked_by = null, price_check_note = ''
       where id = v_order.id;
      perform private.log_event('order.price_check_cleared', 'order', v_order.id,
        format('%s: no typed price left to check', v_order.order_number), '{}'::jsonb);
    end if;
    return;
  end if;
  if v_order.price_check_fingerprint is not distinct from v_fp and v_order.price_check_requested_at is not null then
    return; -- the same typed prices: an earlier confirmation (or request) still stands
  end if;
  update public.orders set price_check_requested_at = now(), price_check_requested_by = auth.uid(), price_check_fingerprint = v_fp,
                           price_checked_at = null, price_checked_by = null, price_check_note = ''
   where id = v_order.id;
  perform private.log_event('order.price_check_requested', 'order', v_order.id,
    format('%s: price typed on %s without a price-list rate. Price to be checked before billing.', v_order.order_number,
           case when jsonb_array_length(v_lines) = 1 then 'line ' || (v_lines -> 0 ->> 'line_no')
                else 'lines ' || (select string_agg(x ->> 'line_no', ', ') from jsonb_array_elements(v_lines) x) end),
    jsonb_build_object('lines', v_lines));
end;
$$;

revoke all on function private.order_price_check_after_save(uuid) from public, anon, authenticated;

drop function if exists public.prepare_standing_jobs();
drop function if exists public.save_standing_job(jsonb);
drop function if exists public.repeat_order(uuid, date[]);
drop function if exists private.standing_job_days(public.standing_jobs, date, date);
drop function if exists private.standing_week(uuid);
drop function if exists private.standing_job_plan(public.standing_jobs);
drop function if exists private.repeat_order_core(uuid, date, uuid, text, text);
drop function if exists private.order_base_ok(public.orders);
drop function if exists private.repeat_source_problem(public.orders);
drop function if exists private.require_order_repeat(uuid);
drop function if exists private.order_rates_copied(uuid);
drop function if exists private.order_line_copied(public.order_lines, uuid);
drop function if exists private.order_copy_source(uuid);

drop index if exists public.orders_standing_job_day;
alter table public.orders drop constraint if exists orders_standing_job_pair;
alter table public.orders drop constraint if exists orders_standing_job_fk;
alter table public.orders drop constraint if exists orders_repeated_from_fk;
alter table public.orders drop column if exists standing_job_date, drop column if exists standing_job_id, drop column if exists repeated_from_order_id;

drop table if exists public.standing_jobs;

alter table public.company_settings drop column if exists standing_jobs_weekday;

commit;
