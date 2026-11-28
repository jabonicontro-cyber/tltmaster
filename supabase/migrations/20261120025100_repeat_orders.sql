-- =============================================================================
-- Repeat an order and standing jobs (master plan §12 RO1; owner decisions 2026-11-28, asked one at a time, each the
-- recommended option):
--   (1) "Repeat this order" copies customer, site, contacts, lines and instructions into a new DRAFT order for a chosen
--       date;
--   (2) rates are copied from the old order; when the price list now differs, the new order shows the existing
--       "Price to be checked" warning (financial review M1, 20261120016100), so billing waits for the office;
--   (3) the PO is left empty (the existing "PO required" warning, BL1, catches it);
--   (4) standing jobs: the office sets a pattern once; each week Taviron prepares next week's orders as drafts, listed on
--       the Command Center as "Standing jobs to confirm"; a person confirms them; nothing reaches dispatch or a driver
--       before that (dispatch only lists confirmed orders);
--   (5) drafts appear on Thursday (company time) for the following week; each company can change the day in Settings.
--
-- What it adds:
--   * orders.repeated_from_order_id (the order copied), orders.standing_job_id + standing_job_date (the pattern and the
--     day a prepared draft is for; one order per pattern per day, unique, never a second one).
--   * company_settings.standing_jobs_weekday (ISO 1 = Monday .. 7 = Sunday, default 4 = Thursday; settings.manage, the
--     existing column-level update rule and audit trigger of company_settings).
--   * public.standing_jobs: the pattern (name, the order its customer, site and lines come from, weekdays, loads per day
--     or trucks for the day with their start times, start date, optional end date, paused, skipped dates). Read with
--     orders.view; written only through public.save_standing_job (orders.create or orders.edit); audited.
--   * public.repeat_order(order, dates[]): one draft per date (1 to 14 dates, today or later, within a year), all or
--     none. Each draft goes through public.save_order_draft, the normal save path: its permission (orders.create or
--     orders.edit), credit hold, tax and price rules and totals all apply. Copied: customer, contact, site/address,
--     project name, job instructions, terms, lines (material or charge, description, unit, quantity, unit rate or
--     percent), job type. Never copied: the PO, internal notes, statuses, schedule, loads, assignments, tickets, billing
--     state, price checks. Tax follows the current company default and each material's or charge's current "taxable"
--     default (as for any new order).
--   * public.prepare_standing_jobs(): prepares the coming week's drafts for the caller's company, through the same
--     repeat path, as the person who runs it (orders.create or orders.edit). Called lazily by the app when someone who
--     can create orders opens the Command Center or the standing jobs pages, and by the demo samples. No scheduled job:
--     the normal save path needs a person (permissions, credit hold, price checks are theirs), and the plan allows two
--     daily jobs, both in use. Idempotent (a lock per company and the unique day index): a second run adds nothing.
--     Respects paused, start and end dates, skipped dates, the company's time zone and chosen weekday; never prepares a
--     day before today, never while Orders is switched off (MOD1) or during a Taviron support visit; a customer on
--     credit hold is not prepared (the pattern says why and it is tried again on the next run).
--
-- How existing objects change:
--   * public.save_order_draft: one condition added to its "override pricing" refusal: a rate that differs from the
--     price list is accepted without pricing.override when it is exactly the rate of a line on the order it was repeated
--     from (private.order_rates_copied). Patched from the installed definition; the anchor must appear exactly once.
--   * private.order_price_check_after_save: replaced (it only has this job). As before for typed prices; in addition a
--     copied line whose rate differs from today's price list or has no price-list rate (price_source 'override' or
--     'manual', copied from the source order), and a copied discount saved by someone without pricing.override, is
--     marked as a price to check, for everyone, so
--     the order shows "Price to be checked" and is not handed off or invoiced until someone with pricing.edit,
--     pricing.override or billing.manage confirms it (public.order_confirm_price, unchanged).
--
--   * public.demo_price_check_sample: drafts copied by Repeat or prepared from a standing job (which carry their own
--     checks) no longer count as the demo's price-check sample (one line, patched from the installed definition).
--
-- Security notes (financial data): no permission is widened for reading money; totals stay SEC7 (20261120024700).
-- The one relaxation, decision (2), lets someone who may create orders keep an earlier order's own rate without
-- pricing.override; that rate is always flagged and billing refuses the order until a person with pricing or billing
-- rights confirms it. The copy source is set only inside public.repeat_order / prepare_standing_jobs (a transaction-
-- local setting, as the tlt.* settings of earlier updates) or read from the order's own repeated_from_order_id, and
-- counts only while the order has the source's customer and the source is neither a draft nor canceled.
-- Security review 2026-11-28 (RO1): a source must be settled (private.repeat_source_problem: never a draft, a canceled
-- order or one with a price still to be checked; a pattern whose order stopped being settled is not prepared and says
-- why); copied prices without a price-list rate are flagged as well, for everyone; someone who sets prices saving a
-- repeated order never clears a pending check; truck-hours billing is copied, and a standing job's way of running
-- chosen, only with orders.edit; the dispatch base is the source's; the credit hold is the source's current customer's.
--
-- Additive (columns with defaults or nullable, one table, functions, one patched line). Works with the code before it
-- (which ignores the new columns and functions) and after it.
-- Reversible: supabase/rollbacks/20261120025100_repeat_orders.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The company's weekday for preparing next week's drafts
-- -----------------------------------------------------------------------------
alter table public.company_settings
  add column if not exists standing_jobs_weekday smallint not null default 4 check (standing_jobs_weekday between 1 and 7);
comment on column public.company_settings.standing_jobs_weekday is
  'Standing jobs (RO1): the weekday (ISO, 1 = Monday) from which the following week''s drafts are prepared, company time.';
grant update (standing_jobs_weekday) on public.company_settings to authenticated;

-- -----------------------------------------------------------------------------
-- 2. Standing jobs
-- -----------------------------------------------------------------------------
create table if not exists public.standing_jobs (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references public.companies (id),
  name             text not null check (length(trim(name)) between 1 and 120),
  -- The order whose customer, contact, site, instructions, terms and lines each prepared draft copies.
  source_order_id  uuid not null,
  customer_id      uuid not null,
  weekdays         smallint[] not null check (cardinality(weekdays) between 1 and 7 and weekdays <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]),
  job_type         text not null default 'loads' check (job_type in ('loads', 'truck_day')),
  loads_per_day    integer check (loads_per_day between 1 and 200),
  -- loads: the first load's start (optional, at most one); truck_day: one start per truck (1 to 50).
  start_times      time[] not null default '{}',
  start_date       date not null,
  end_date         date,
  paused           boolean not null default false,
  skipped_dates    date[] not null default '{}' check (cardinality(skipped_dates) <= 366),
  last_prepared_at timestamptz,
  last_problem     text not null default '' check (length(last_problem) <= 500),
  last_problem_at  timestamptz,
  edit_seq         integer not null default 1,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_by       uuid references auth.users (id) on delete set null,
  updated_at       timestamptz not null default now(),
  unique (company_id, id),
  foreign key (company_id, source_order_id) references public.orders (company_id, id),
  foreign key (company_id, customer_id) references public.customers (company_id, id),
  constraint standing_jobs_dates check (end_date is null or end_date >= start_date),
  constraint standing_jobs_plan check (
    (job_type = 'loads' and loads_per_day is not null and cardinality(start_times) <= 1)
    or (job_type = 'truck_day' and loads_per_day is null and cardinality(start_times) between 1 and 50))
);
comment on table public.standing_jobs is
  'Standing jobs (RO1): a weekly pattern; each week the coming week''s orders are prepared as drafts a person confirms.';

create index if not exists standing_jobs_company on public.standing_jobs (company_id, paused, start_date);
create index if not exists standing_jobs_source on public.standing_jobs (company_id, source_order_id);

alter table public.standing_jobs enable row level security;
revoke all on public.standing_jobs from anon, authenticated;
grant select on public.standing_jobs to authenticated;

drop policy if exists standing_jobs_read on public.standing_jobs;
create policy standing_jobs_read on public.standing_jobs for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('orders.view')));
-- Dispatch bases, as on orders: someone limited to some bases reads only the patterns whose order they may read.
drop policy if exists standing_jobs_base_access on public.standing_jobs;
create policy standing_jobs_base_access on public.standing_jobs as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or exists (select 1 from public.orders o where o.id = standing_jobs.source_order_id));

drop trigger if exists a_company_guard on public.standing_jobs;
create trigger a_company_guard before update on public.standing_jobs
  for each row execute function private.forbid_company_change();

-- -----------------------------------------------------------------------------
-- 3. Orders: where a draft came from
-- -----------------------------------------------------------------------------
alter table public.orders
  add column if not exists repeated_from_order_id uuid,
  add column if not exists standing_job_id uuid,
  add column if not exists standing_job_date date;

alter table public.orders drop constraint if exists orders_repeated_from_fk;
alter table public.orders add constraint orders_repeated_from_fk
  foreign key (company_id, repeated_from_order_id) references public.orders (company_id, id) on delete set null (repeated_from_order_id);
alter table public.orders drop constraint if exists orders_standing_job_fk;
alter table public.orders add constraint orders_standing_job_fk
  foreign key (company_id, standing_job_id) references public.standing_jobs (company_id, id) on delete set null (standing_job_id);
alter table public.orders drop constraint if exists orders_standing_job_pair;
alter table public.orders add constraint orders_standing_job_pair
  check (standing_job_id is null or standing_job_date is not null);

-- One order per pattern per day, whatever happens to it later (confirmed, skipped): a run never prepares a day twice.
create unique index if not exists orders_standing_job_day on public.orders (company_id, standing_job_id, standing_job_date)
  where standing_job_id is not null;

comment on column public.orders.repeated_from_order_id is 'Repeat an order (RO1): the order this draft copied (customer, site, lines, rates).';
comment on column public.orders.standing_job_id is 'Standing jobs (RO1): the pattern that prepared this draft; standing_job_date is its day.';

-- Orders are readable column by column (SEC7, 20261120024700): the new columns need their own grant.
grant select (repeated_from_order_id, standing_job_id, standing_job_date) on public.orders to authenticated;

-- -----------------------------------------------------------------------------
-- 4. Copied rates
-- -----------------------------------------------------------------------------
-- Why an order cannot be the source of a repeat or a standing job (NULL: it can). Only an order that went ahead, with
-- its prices settled: never a draft (its prices may still change), a canceled order, or one with a price still to be
-- checked (security review RO1, 2026-11-28: an unconfirmed typed price must never be carried into new orders).
create or replace function private.repeat_source_problem(p_order public.orders)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when p_order.status = 'draft' then format('Order %s is a draft. Confirm this order (and its prices) before repeating it.', p_order.order_number)
    when p_order.status = 'canceled' then format('Order %s is canceled. Repeat an order that went ahead.', p_order.order_number)
    when p_order.price_check_requested_at is not null and p_order.price_checked_at is null
      then format('Order %s has a price to be checked. Confirm this order (and its prices) before repeating it.', p_order.order_number)
  end;
$$;
revoke all on function private.repeat_source_problem(public.orders) from public, anon, authenticated;

-- The order an order's rates were copied from: its repeated_from_order_id, or, while public.repeat_order /
-- prepare_standing_jobs saves a new draft, the transaction-local tlt.repeat_source. Only an order of the same company
-- and the same customer, that is neither a draft nor canceled: a draft moved to another customer, or a source that is
-- not settled, never lends its rates. Called from definer functions only (not granted to anyone).
create or replace function private.order_copy_source(p_order uuid)
returns uuid
language sql
stable
set search_path = ''
as $$
  select s.id
    from public.orders o
    join public.orders s on s.company_id = o.company_id
                        and s.id = coalesce(o.repeated_from_order_id, nullif(current_setting('tlt.repeat_source', true), '')::uuid)
   where o.id = p_order
     and s.customer_id = o.customer_id
     and s.status not in ('draft', 'canceled');
$$;
revoke all on function private.order_copy_source(uuid) from public, anon, authenticated;

-- A line of an order is a copy of a line of the source order: the same item, unit and price (quantity may differ).
create or replace function private.order_line_copied(p_line public.order_lines, p_source uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_source is not null and exists (
    select 1 from public.order_lines s
     where s.order_id = p_source and s.company_id = p_line.company_id
       and s.kind = p_line.kind and s.calc_method = p_line.calc_method
       and s.material_id is not distinct from p_line.material_id and s.charge_item_id is not distinct from p_line.charge_item_id
       and s.unit_code is not distinct from p_line.unit_code
       and s.unit_rate_cents is not distinct from p_line.unit_rate_cents and s.percent_bp is not distinct from p_line.percent_bp);
$$;
revoke all on function private.order_line_copied(public.order_lines, uuid) from public, anon, authenticated;

-- Every line of the order that would need pricing.override (a rate that differs from the price list, or a discount) is
-- a copy of a line of the order it was repeated from (decision 2). Called from save_order_draft only.
create or replace function private.order_rates_copied(p_order uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  with src as (select private.order_copy_source(p_order) as id)
  select (select id from src) is not null and not exists (
    select 1 from public.order_lines l
     where l.order_id = p_order and (l.price_source = 'override' or l.kind = 'discount')
       and not private.order_line_copied(l, (select id from src)));
$$;
revoke all on function private.order_rates_copied(uuid) from public, anon, authenticated;

-- save_order_draft: the override refusal accepts copied rates (they are flagged below, after the lines are saved).
do $$
declare
  v_def  text := pg_get_functiondef('public.save_order_draft(jsonb)'::regprocedure);
  v_old  text := '  if v_needs_override and not private.has_permission(''pricing.override'') then';
  v_new  text := '  if v_needs_override and not private.has_permission(''pricing.override'') and not private.order_rates_copied(v_order.id) then';
begin
  if position('private.order_rates_copied(' in v_def) > 0 then
    return; -- already patched (re-run)
  end if;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'public.save_order_draft is not the version this migration expects (its line was not found exactly once).';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$$;

-- After the lines are saved (as 20261120016100), plus the copied rates of a repeated order. A copied line whose rate
-- differs from today's price list is marked for everyone, a copied discount for people without pricing.override. On a
-- repeated order the check is worked out on every save, so a rate set back to the price list clears it.
create or replace function private.order_price_check_after_save(p_order_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order  public.orders%rowtype;
  v_fp     text;
  v_lines  jsonb;
  v_pricer boolean := private.support_company() is null
                      and (private.has_permission('orders.edit') or private.has_permission('pricing.edit')
                           or private.has_permission('pricing.override') or private.has_permission('billing.manage'));
  v_source uuid := private.order_copy_source(p_order_id);
  v_from   text;
begin
  -- People who set prices are not flagged for what they type; a Taviron support visit is (it holds the owner's rights
  -- but never confirms prices, so a price it types waits for someone at the company).
  if v_pricer and v_source is null then
    return;
  end if;
  select * into v_order from public.orders where id = p_order_id and company_id = private.require_company() for update;
  if not found then
    return;
  end if;
  if not v_pricer then
    update public.order_lines set price_entered_by = auth.uid()
     where order_id = v_order.id and company_id = v_order.company_id and price_source = 'manual';
  end if;
  if v_source is not null then
    -- A copied rate off today's price list, a copied price without any price-list rate (it was typed on the earlier
    -- order), and a copied discount for people without pricing.override: all are checked again before billing.
    update public.order_lines l set price_entered_by = auth.uid()
     where l.order_id = v_order.id and l.company_id = v_order.company_id
       and (l.price_source in ('override', 'manual') or (l.kind = 'discount' and not private.has_permission('pricing.override')))
       and private.order_line_copied(l, v_source);
    select s.order_number into v_from from public.orders s where s.id = v_source;
  end if;

  v_fp := private.order_price_fingerprint(v_order.id, v_order.company_id);
  select jsonb_agg(jsonb_build_object('line_no', l.line_no, 'description', l.description, 'unit_code', l.unit_code,
                                      'unit_rate_cents', l.unit_rate_cents, 'percent_bp', l.percent_bp,
                                      'copied', v_source is not null and private.order_line_copied(l, v_source)) order by l.line_no)
    into v_lines
    from public.order_lines l
   where l.order_id = v_order.id and l.company_id = v_order.company_id and l.price_entered_by is not null;

  -- Someone who sets prices saving a repeated order only adds checks: a check already pending (a typed price of
  -- someone else's that this save re-entered without the mark) is never cleared or replaced here.
  if v_pricer and v_order.price_check_requested_at is not null and v_order.price_checked_at is null then
    return;
  end if;
  if v_fp is null then
    if v_pricer then
      return; -- as before for people who set prices: their own save never clears a check
    end if;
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
    format('%s: %s. Price to be checked before billing.', v_order.order_number,
           (select string_agg(case when (x ->> 'copied')::boolean
                                   then format('line %s keeps the rate of %s, which differs from today''s price list', x ->> 'line_no', coalesce(v_from, 'the earlier order'))
                                   else format('price typed on line %s without a price-list rate', x ->> 'line_no') end, '; ')
              from jsonb_array_elements(v_lines) x)),
    jsonb_build_object('lines', v_lines, 'copied_from', v_source));
end;
$$;
revoke all on function private.order_price_check_after_save(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 5. Repeat an order
-- -----------------------------------------------------------------------------
-- Who may start orders (as save_order_draft: orders.create or orders.edit), with Orders switched on (MOD1).
create or replace function private.require_order_repeat(p_company uuid)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not (private.has_permission('orders.create') or private.has_permission('orders.edit')) then
    raise exception 'Only someone who can create orders can repeat an order or set up a standing job.' using errcode = '42501';
  end if;
  if not private.module_on(p_company, 'orders') then
    raise exception 'Orders are switched off for this company (Settings, What you use).' using errcode = '22023';
  end if;
end;
$$;
revoke all on function private.require_order_repeat(uuid) from public, anon, authenticated;

-- The source order is one the person may read under the dispatch-base rule (as orders' restrictive policy): its base
-- is empty, one of theirs, or they are not limited to bases.
create or replace function private.order_base_ok(p_order public.orders)
returns boolean
language sql
stable
set search_path = ''
as $$
  select private.base_unrestricted() or p_order.base_id is null or p_order.base_id = any (coalesce(private.my_bases(), '{}'));
$$;
revoke all on function private.order_base_ok(public.orders) from public, anon, authenticated;

-- One new draft copying p_source for p_date, through public.save_order_draft. For a standing job, p_standing,
-- p_job_type and p_plan (its scheduling notes) are given. Called from repeat_order and prepare_standing_jobs only.
create or replace function private.repeat_order_core(p_source uuid, p_date date, p_standing uuid default null,
                                                     p_job_type text default null, p_plan text default '')
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_src     public.orders%rowtype;
  v_tax     integer;
  v_lines   jsonb;
  v_r       jsonb;
  v_new     public.orders%rowtype;
  v_type    text;
  v_job     text;
  v_check   boolean;
begin
  select * into v_src from public.orders where id = p_source and company_id = v_company;
  if not found or not private.order_base_ok(v_src) then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  if private.repeat_source_problem(v_src) is not null then
    raise exception '%', private.repeat_source_problem(v_src) using errcode = '22023';
  end if;
  select coalesce(s.default_tax_rate_bp, 0) into v_tax from public.company_settings s where s.company_id = v_company;
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', l.kind, 'calc_method', l.calc_method, 'material_id', l.material_id, 'charge_item_id', l.charge_item_id,
           'description', l.description, 'unit_code', l.unit_code, 'quantity', l.quantity, 'unit_rate_cents', l.unit_rate_cents,
           'percent_bp', l.percent_bp, 'taxable', coalesce(m.taxable_default, ci.taxable_default, false)) order by l.line_no), '[]'::jsonb)
    into v_lines
    from public.order_lines l
    left join public.materials m on m.id = l.material_id and m.company_id = l.company_id
    left join public.charge_items ci on ci.id = l.charge_item_id and ci.company_id = l.company_id
   where l.order_id = v_src.id and l.company_id = v_company;
  if jsonb_array_length(v_lines) = 0 then
    raise exception 'Order % has no lines to copy.', v_src.order_number using errcode = '22023';
  end if;

  perform set_config('tlt.repeat_source', v_src.id::text, true);
  begin
    v_r := public.save_order_draft(jsonb_build_object(
      'customer_id', v_src.customer_id,
      'order_date', private.business_today(v_company),
      'requested_date', p_date,
      'contact_id', v_src.contact_id, 'contact_name', v_src.contact_name, 'contact_email', v_src.contact_email, 'contact_phone', v_src.contact_phone,
      'site_id', v_src.site_id, 'site_label', v_src.site_label, 'site_line1', v_src.site_line1, 'site_line2', v_src.site_line2,
      'site_city', v_src.site_city, 'site_state', v_src.site_state, 'site_postal_code', v_src.site_postal_code,
      'project_name', v_src.project_name,
      'customer_po', '',
      'job_instructions', v_src.job_instructions,
      'internal_notes', '',
      'terms', v_src.terms,
      'tax_rate_bp', v_tax,
      'lines', v_lines));
  exception when others then
    perform set_config('tlt.repeat_source', '', true);
    raise;
  end;

  v_type := coalesce(p_job_type, v_src.job_type);
  update public.orders set
    repeated_from_order_id = v_src.id,
    standing_job_id   = p_standing,
    standing_job_date = case when p_standing is not null then p_date end,
    job_type          = v_type,
    -- Billing by truck-hours is set by someone who can change orders (set_order_job_type): copied only for them.
    truck_billing     = case when v_type = 'truck_day' and v_src.job_type = 'truck_day' and private.has_permission('orders.edit')
                             then v_src.truck_billing else 'tickets' end,
    -- The same dispatch base as the order copied (order_base_ok above: one the person may use).
    base_id           = v_src.base_id,
    scheduling_notes  = private.clean_text(coalesce(p_plan, ''), 2000, 'Scheduling notes')
  where id = (v_r ->> 'order_id')::uuid and company_id = v_company
  returning * into v_new;
  perform set_config('tlt.repeat_source', '', true);

  if p_standing is not null then
    select j.name into v_job from public.standing_jobs j where j.id = p_standing and j.company_id = v_company;
  end if;
  v_check := v_new.price_check_requested_at is not null and v_new.price_checked_at is null;
  perform private.log_event('order.repeated', 'order', v_new.id,
    case when p_standing is not null
         then format('%s prepared from standing job %s for %s (a draft to confirm), copied from %s', v_new.order_number, coalesce(v_job, ''), to_char(p_date, 'FMDy FMDD Mon YYYY'), v_src.order_number)
         else format('%s repeated from %s for %s (a draft to confirm)', v_new.order_number, v_src.order_number, to_char(p_date, 'FMDy FMDD Mon YYYY')) end,
    jsonb_build_object('source_order_id', v_src.id, 'source_order_number', v_src.order_number, 'date', p_date,
                       'standing_job_id', p_standing, 'price_check', v_check));
  return jsonb_build_object('order_id', v_new.id, 'order_number', v_new.order_number, 'date', p_date, 'price_check', v_check);
end;
$$;
revoke all on function private.repeat_order_core(uuid, date, uuid, text, text) from public, anon, authenticated;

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
revoke all on function public.repeat_order(uuid, date[]) from public, anon;
grant execute on function public.repeat_order(uuid, date[]) to authenticated;

-- -----------------------------------------------------------------------------
-- 6. Standing jobs: the pattern
-- -----------------------------------------------------------------------------
-- What dispatch reads on each draft (its scheduling notes): "3 loads a day, first at 7:00 AM" / "2 trucks at 6:00 AM,
-- 1 truck at 7:30 AM".
create or replace function private.standing_job_plan(p_job public.standing_jobs)
returns text
language sql
stable
set search_path = ''
as $$
  select 'Standing job ' || p_job.name || ': ' ||
    case when p_job.job_type = 'loads'
         then p_job.loads_per_day || case when p_job.loads_per_day = 1 then ' load' else ' loads' end || ' a day'
              || coalesce(', first at ' || to_char(p_job.start_times[1], 'FMHH12:MI AM'), '')
         else (select string_agg(n || case when n = 1 then ' truck at ' else ' trucks at ' end || to_char(t, 'FMHH12:MI AM'), ', ' order by t)
                 from (select t, count(*) n from unnest(p_job.start_times) t group by t) x)
    end || '.';
$$;
revoke all on function private.standing_job_plan(public.standing_jobs) from public, anon, authenticated;

create or replace function public.save_standing_job(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_company();
  v_id       uuid := nullif(p_payload ->> 'id', '')::uuid;
  v_old      public.standing_jobs%rowtype;
  v_new      public.standing_jobs%rowtype;
  v_src      public.orders%rowtype;
  v_name     text := private.clean_text(coalesce(p_payload ->> 'name', ''), 120, 'Name');
  v_days     smallint[];
  v_type     text := coalesce(nullif(p_payload ->> 'job_type', ''), 'loads');
  v_loads    integer;
  v_starts   time[];
  v_start    date;
  v_end      date;
  v_skips    date[];
  v_paused   boolean := coalesce((p_payload ->> 'paused')::boolean, false);
  v_changes  jsonb;
begin
  perform private.require_order_repeat(v_company);
  if length(trim(v_name)) = 0 then
    raise exception 'Give the standing job a name, for example "Weekly gravel to Riverside".' using errcode = '22023';
  end if;
  select * into v_src from public.orders where id = nullif(p_payload ->> 'source_order_id', '')::uuid and company_id = v_company;
  if not found or not private.order_base_ok(v_src) then
    raise exception 'Choose the order to copy each week.' using errcode = '22023';
  end if;
  if private.repeat_source_problem(v_src) is not null then
    raise exception '%', private.repeat_source_problem(v_src) using errcode = '22023';
  end if;
  -- How a job runs is set by someone who can change orders (set_order_job_type): without orders.edit a standing job
  -- runs as its order does (or as the pattern already did).
  if not private.has_permission('orders.edit') and v_type is distinct from v_src.job_type
     and v_type is distinct from (select j.job_type from public.standing_jobs j where j.id = v_id and j.company_id = v_company) then
    raise exception 'Order % runs as %. Someone who can change orders decides whether it runs another way.', v_src.order_number,
      case v_src.job_type when 'truck_day' then 'trucks for the day' else 'a set number of loads' end using errcode = '42501';
  end if;
  if not exists (select 1 from public.order_lines l where l.order_id = v_src.id and l.company_id = v_company) then
    raise exception 'Order % has no lines to copy.', v_src.order_number using errcode = '22023';
  end if;
  begin
    select array_agg(distinct d::smallint order by d::smallint) into v_days
      from jsonb_array_elements_text(coalesce(p_payload -> 'weekdays', '[]'::jsonb)) d;
    select array_agg(t::time order by t::time) into v_starts
      from jsonb_array_elements_text(coalesce(p_payload -> 'start_times', '[]'::jsonb)) t where t <> '';
    select array_agg(distinct d::date order by d::date) into v_skips
      from jsonb_array_elements_text(coalesce(p_payload -> 'skipped_dates', '[]'::jsonb)) d where d <> '';
    v_loads := nullif(p_payload ->> 'loads_per_day', '')::integer;
    v_start := nullif(p_payload ->> 'start_date', '')::date;
    v_end := nullif(p_payload ->> 'end_date', '')::date;
  exception when others then
    raise exception 'Check the days, times and dates of the standing job.' using errcode = '22023';
  end;
  if coalesce(cardinality(v_days), 0) = 0 or not (v_days <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]) then
    raise exception 'Choose the days of the week it runs.' using errcode = '22023';
  end if;
  if v_type not in ('loads', 'truck_day') then
    raise exception 'Choose a set number of loads or trucks for the day.' using errcode = '22023';
  end if;
  v_starts := coalesce(v_starts, '{}');
  if v_type = 'loads' then
    if v_loads is null or v_loads < 1 or v_loads > 200 then
      raise exception 'Enter the number of loads a day (1 to 200).' using errcode = '22023';
    end if;
    if cardinality(v_starts) > 1 then
      raise exception 'Enter one start time for the first load, or none.' using errcode = '22023';
    end if;
  else
    v_loads := null;
    if cardinality(v_starts) < 1 or cardinality(v_starts) > 50 then
      raise exception 'Enter a start time for each truck (1 to 50 trucks).' using errcode = '22023';
    end if;
  end if;
  if v_start is null or v_start < date '2000-01-01' or v_start > date '2099-12-31' then
    raise exception 'Choose the first day it runs.' using errcode = '22023';
  end if;
  if v_end is not null and (v_end < v_start or v_end > date '2099-12-31') then
    raise exception 'The last day must be on or after the first day.' using errcode = '22023';
  end if;
  v_skips := coalesce(v_skips, '{}');
  if cardinality(v_skips) > 366 or exists (select 1 from unnest(v_skips) d where d < date '2000-01-01' or d > date '2099-12-31') then
    raise exception 'Check the days to skip (at most 366, full dates).' using errcode = '22023';
  end if;

  if v_id is null then
    insert into public.standing_jobs (company_id, name, source_order_id, customer_id, weekdays, job_type, loads_per_day, start_times,
                                      start_date, end_date, paused, skipped_dates, created_by, updated_by)
    values (v_company, trim(v_name), v_src.id, v_src.customer_id, v_days, v_type, v_loads, v_starts, v_start, v_end, v_paused, v_skips,
            auth.uid(), auth.uid())
    returning * into v_new;
    perform private.log_event('standing_job.created', 'standing_job', v_new.id,
      format('Standing job %s set up from %s: %s', v_new.name, v_src.order_number, private.standing_job_plan(v_new)),
      jsonb_build_object('source_order_id', v_src.id, 'weekdays', v_days, 'start_date', v_start, 'end_date', v_end));
  else
    select * into v_old from public.standing_jobs where id = v_id and company_id = v_company for update;
    if not found then
      raise exception 'Standing job not found.' using errcode = 'P0002';
    end if;
    if (p_payload ->> 'expected_edit_seq') is not null and (p_payload ->> 'expected_edit_seq')::integer <> v_old.edit_seq then
      raise exception 'This standing job was changed by someone else while you were editing. Reload to see the latest version.' using errcode = 'PT409';
    end if;
    update public.standing_jobs set
      name = trim(v_name), source_order_id = v_src.id, customer_id = v_src.customer_id, weekdays = v_days, job_type = v_type,
      loads_per_day = v_loads, start_times = v_starts, start_date = v_start, end_date = v_end, paused = v_paused,
      skipped_dates = v_skips, edit_seq = edit_seq + 1, updated_by = auth.uid(), updated_at = now()
    where id = v_id
    returning * into v_new;
    v_changes := private.jsonb_changes(to_jsonb(v_old), to_jsonb(v_new),
      array['name', 'source_order_id', 'weekdays', 'job_type', 'loads_per_day', 'start_times', 'start_date', 'end_date', 'paused', 'skipped_dates']);
    perform private.log_event(
      case when v_old.paused is distinct from v_new.paused then case when v_new.paused then 'standing_job.paused' else 'standing_job.resumed' end
           else 'standing_job.updated' end,
      'standing_job', v_new.id,
      format('Standing job %s %s', v_new.name,
             case when v_old.paused is distinct from v_new.paused and v_new.paused then 'paused: no new drafts until it is resumed'
                  when v_old.paused is distinct from v_new.paused then 'resumed'
                  else 'changed' end),
      jsonb_build_object('changes', v_changes));
  end if;
  return jsonb_build_object('id', v_new.id, 'edit_seq', v_new.edit_seq);
end;
$$;
revoke all on function public.save_standing_job(jsonb) from public, anon;
grant execute on function public.save_standing_job(jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- 7. Preparing the coming week
-- -----------------------------------------------------------------------------
-- The Monday of the week the company's drafts are prepared for now: the week after the latest of the company's chosen
-- weekdays up to today (company time). Thursday 3 Dec .. Wednesday 9 Dec prepare the week of Monday 7 Dec.
create or replace function private.standing_week(p_company uuid)
returns date
language plpgsql
stable
set search_path = ''
as $$
declare
  v_today date := private.business_today(p_company);
  v_day   integer := coalesce((select s.standing_jobs_weekday from public.company_settings s where s.company_id = p_company), 4);
  v_last  date;
begin
  v_last := v_today - ((extract(isodow from v_today)::integer - v_day + 7) % 7);
  return v_last + (8 - extract(isodow from v_last)::integer);
end;
$$;
revoke all on function private.standing_week(uuid) from public, anon, authenticated;

-- The days of that week a pattern still needs a draft for: its weekdays, within its first and last day, not skipped,
-- today or later, not prepared before.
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
revoke all on function private.standing_job_days(public.standing_jobs, date, date) from public, anon, authenticated;

create or replace function public.prepare_standing_jobs()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_company();
  v_today    date;
  v_week     date;
  v_job      public.standing_jobs%rowtype;
  v_date     date;
  v_made     integer := 0;
  v_count    integer;
  v_problem  text;
  v_customer text;
  v_src      public.orders%rowtype;
begin
  if not (private.has_permission('orders.create') or private.has_permission('orders.edit')) then
    raise exception 'Only someone who can create orders prepares standing jobs.' using errcode = '42501';
  end if;
  if not private.module_on(v_company, 'orders') then
    return jsonb_build_object('prepared', 0, 'skipped', 'orders_off');
  end if;
  -- A Taviron support visit only looks: drafts are prepared by the company's own people.
  if private.support_company() is not null then
    return jsonb_build_object('prepared', 0, 'skipped', 'support_visit');
  end if;
  -- One run at a time per company; the unique day index is the second guard.
  perform pg_advisory_xact_lock(hashtextextended('tlt.standing_jobs:' || v_company::text, 0));
  v_today := private.business_today(v_company);
  v_week := private.standing_week(v_company);
  for v_job in
    select * from public.standing_jobs j
     where j.company_id = v_company and not j.paused and j.start_date <= v_week + 6 and (j.end_date is null or j.end_date >= v_week)
     order by j.created_at, j.id
  loop
    v_count := 0;
    v_problem := null;
    if not exists (select 1 from private.standing_job_days(v_job, v_week, v_today)) then
      continue;
    end if;
    -- The order copied, as it is now: it must still be a settled order (not a draft, not canceled, no price to be
    -- checked), and the credit hold is checked for its current customer.
    select * into v_src from public.orders o where o.id = v_job.source_order_id and o.company_id = v_company;
    if not found then
      v_problem := 'Not prepared: the order it copies cannot be found. Choose another order for this standing job.';
    elsif private.repeat_source_problem(v_src) is not null then
      v_problem := 'Not prepared: ' || private.repeat_source_problem(v_src);
    elsif exists (select 1 from private.credit_holds(v_company, array[v_src.customer_id])) then
      select c.name into v_customer from public.customers c where c.id = v_src.customer_id and c.company_id = v_company;
      v_problem := format('Not prepared: %s is on credit hold. Someone who can change orders decides whether to go ahead (a new order, or Repeat this order).', coalesce(v_customer, 'the customer'));
    else
      for v_date in select d from private.standing_job_days(v_job, v_week, v_today) d loop
        begin
          perform private.repeat_order_core(v_job.source_order_id, v_date, v_job.id, v_job.job_type, private.standing_job_plan(v_job));
          v_count := v_count + 1;
        exception when others then
          v_problem := left(format('Not prepared for %s: %s', to_char(v_date, 'FMDy FMDD Mon'), sqlerrm), 500);
        end;
      end loop;
    end if;
    v_made := v_made + v_count;
    if v_count > 0 then
      perform private.log_event('standing_job.prepared', 'standing_job', v_job.id,
        format('Standing job %s: %s draft %s prepared for the week of %s, to confirm', v_job.name, v_count,
               case when v_count = 1 then 'order' else 'orders' end, to_char(v_week, 'FMDD Mon YYYY')),
        jsonb_build_object('week', v_week, 'count', v_count));
    end if;
    if v_count > 0 or coalesce(v_problem, '') is distinct from v_job.last_problem then
      update public.standing_jobs set
        last_prepared_at = case when v_count > 0 then now() else last_prepared_at end,
        last_problem = coalesce(v_problem, ''),
        last_problem_at = case when v_problem is not null then now() end
      where id = v_job.id;
    end if;
  end loop;
  return jsonb_build_object('prepared', v_made, 'week', v_week);
end;
$$;
revoke all on function public.prepare_standing_jobs() from public, anon;
grant execute on function public.prepare_standing_jobs() to authenticated;

-- The demo's "Price to be checked" sample (20261120016100) is added once per demo, while no order has a check. Drafts
-- copied by Repeat or prepared from a standing job carry their own checks now and do not count (one line, patched from
-- the installed definition; the anchor must appear exactly once).
do $$
declare
  v_def text := pg_get_functiondef('public.demo_price_check_sample(uuid)'::regprocedure);
  v_old text := 'where company_id = v_demo and price_check_requested_at is not null) then';
  v_new text := 'where company_id = v_demo and price_check_requested_at is not null and repeated_from_order_id is null) then';
begin
  if position(v_new in v_def) > 0 then
    return; -- already patched (re-run)
  end if;
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'public.demo_price_check_sample is not the version this migration expects (its line was not found exactly once).';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$$;

-- -----------------------------------------------------------------------------
-- 8. Installed as expected
-- -----------------------------------------------------------------------------
do $$
begin
  if position('private.order_rates_copied(' in pg_get_functiondef('public.save_order_draft(jsonb)'::regprocedure)) = 0 then
    raise exception 'save_order_draft was not patched';
  end if;
  if position('private.order_price_check_after_save(' in pg_get_functiondef('public.save_order_draft(jsonb)'::regprocedure)) = 0 then
    raise exception 'save_order_draft no longer checks typed prices';
  end if;
  if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname in ('repeat_order', 'save_standing_job', 'prepare_standing_jobs')
         and p.prosecdef and 'search_path=""' = any (p.proconfig)) <> 3 then
    raise exception 'repeat order functions are not installed as expected';
  end if;
end;
$$;
