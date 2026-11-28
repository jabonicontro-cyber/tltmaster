-- =============================================================================
-- Material costs and markups (FIN1 decisions 2-4, owner 2026-11-28).
--
--   (2) Material cost per unit, per material, per pit or supplier (a company location), with a from-date history: a past
--       load uses the cost in effect on its date, a new quote today's. A cost can also be entered for every pickup
--       location at once (location empty); a location's own cost comes first.
--   (3) Markup %: a company default, per material, and optionally per customer. The quote fills cost + markup as the
--       material price, to the cent; the price stays editable; below cost or below markup warns but still saves.
--   (4) Cost-increase warnings: the quote/order editor, Repeat order and standing jobs (RO1, through cost_warnings) and
--       the Command Center ("Open orders below your markup after a cost increase"). Nothing is repriced automatically.
--
-- Tables (read with costs.view only; written only through the functions below, by costs.manage):
--   material_costs   one row per material, location (or every location), unit and from-date; a correction removes the
--                    entry (kept, with who, when and why) and adds a new one, so the history stays visible.
--   markup_entries   append-only: the latest entry per scope (company default / material / customer / customer +
--                    material) is the markup in force; an empty markup removes that level.
--
-- The calculated price (private.calc_price_cents): cost in cents x (10000 + markup in basis points) / 10000, rounded to
-- the nearest cent with halves rounded up (costs and markups are never negative). Examples: $12.34 at 25% = $15.425 ->
-- $15.43; $10.00 at 12.5% = $11.25 exactly; $0.01 at 50% = $0.015 -> $0.02. The same rule as src/lib/costs/calc.ts
-- (tests/unit/costs-calc.test.ts and tests/db/costs.test.ts check both).
--
-- Which cost applies (private.material_cost_at): the entry with the latest from-date on or before the day, for the
-- material in the line's unit, at the pickup location; without a pickup location's own entry, the every-location entry.
-- Without a pickup location (a quote has none): the every-location entry, or the only location that has a cost; when
-- several locations have different entries nothing is calculated ("choose where it is picked up").
-- Which markup applies (private.markup_at): customer + material, then customer, then material, then the company default.
-- No markup at all: no calculated price (nothing is assumed).
--
-- Functions and who may call them:
--   public.set_material_cost / remove_material_cost / set_markup   costs.manage (with costs.view), no support visit;
--                                                                   audited (costs.material_cost.*, costs.markup.*)
--   public.material_prices(lines)   quotes.edit, orders.create or orders.edit (and costs.view): the calculated price and
--                                    a "calculated" flag only, never the cost or markup behind it; without costs.view only
--                                    for today or a later day
--   public.cost_warnings(lines)     with costs.view: cost, markup, margin, cost then and now per line (below cost, below
--                                    markup, cost increase since the rate was set); for people who make quotes or orders
--                                    without costs.view only "price to be checked" (below cost + markup, never below cost
--                                    alone), for today or a later day. The reusable check for RO1.
--   public.orders_below_markup(limit)  costs.view: open orders whose material rate, set before a cost increase, is now
--                                    below cost + markup (the Command Center item), newest orders first; the caller's bases only.
-- Reversible: supabase/rollbacks/20261120025300_material_costs_markups.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
create table public.material_costs (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies (id),
  material_id     uuid not null,
  location_id     uuid,
  unit_code       text not null,
  cost_cents      integer not null check (cost_cents between 0 and 10000000),
  effective_from  date not null,
  note            text not null default '' check (length(note) <= 300),
  entered_by      uuid references auth.users (id) on delete set null,
  entered_at      timestamptz not null default now(),
  removed_at      timestamptz,
  removed_by      uuid references auth.users (id) on delete set null,
  removed_reason  text not null default '' check (length(removed_reason) <= 300),
  foreign key (company_id, material_id) references public.materials (company_id, id),
  foreign key (company_id, location_id) references public.company_locations (company_id, id),
  foreign key (company_id, unit_code) references public.units_of_measure (company_id, code),
  check (removed_at is not null or removed_reason = '')
);
comment on table public.material_costs is
  'FIN1: what a material costs the company per unit at a pickup location (location empty = every location), from a date. Costs and profit only.';
create unique index material_costs_one_per_day on public.material_costs
  (company_id, material_id, coalesce(location_id, '00000000-0000-0000-0000-000000000000'::uuid), unit_code, effective_from)
  where removed_at is null;
create index material_costs_lookup on public.material_costs (company_id, material_id, unit_code, effective_from desc) where removed_at is null;
alter table public.material_costs enable row level security;
create policy material_costs_read on public.material_costs for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));
revoke all on public.material_costs from anon, authenticated;
grant select on public.material_costs to authenticated;

create table public.markup_entries (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id),
  material_id  uuid,
  customer_id  uuid,
  markup_bp    integer check (markup_bp is null or markup_bp between 0 and 100000),
  entered_by   uuid references auth.users (id) on delete set null,
  entered_at   timestamptz not null default clock_timestamp(),
  foreign key (company_id, material_id) references public.materials (company_id, id),
  foreign key (company_id, customer_id) references public.customers (company_id, id)
);
comment on table public.markup_entries is
  'FIN1: markup history. The latest entry per scope (company default, material, customer, customer + material) is in force; an empty markup removes that level. Costs and profit only.';
create index markup_entries_scope on public.markup_entries (company_id, material_id, customer_id, entered_at desc);
alter table public.markup_entries enable row level security;
create policy markup_entries_read on public.markup_entries for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));
revoke all on public.markup_entries from anon, authenticated;
grant select on public.markup_entries to authenticated;

-- -----------------------------------------------------------------------------
-- 2. Calculation helpers (internal)
-- -----------------------------------------------------------------------------
create or replace function private.calc_price_cents(p_cost_cents bigint, p_markup_bp integer)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case when p_cost_cents is null or p_markup_bp is null or p_cost_cents < 0 or p_markup_bp < 0 then null
              else (p_cost_cents * (10000 + p_markup_bp) + 5000) / 10000 end;
$$;
revoke all on function private.calc_price_cents(bigint, integer) from public, anon, authenticated;

-- Margin on the price in basis points ((rate - cost) / rate), rounded half away from zero; null without a rate.
create or replace function private.margin_bp(p_rate_cents bigint, p_cost_cents bigint)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when p_rate_cents is null or p_cost_cents is null or p_rate_cents <= 0 then null
              else round(((p_rate_cents - p_cost_cents) * 10000)::numeric / p_rate_cents)::integer end;
$$;
revoke all on function private.margin_bp(bigint, bigint) from public, anon, authenticated;

-- The cost of a material per unit on a day (see the header). basis: 'pit' (the location's own entry), 'all_pits'
-- (the every-location entry), 'only_pit' (no location given, one location has a cost), 'choose_pit' (no location given,
-- several have different costs: cost null), 'missing' (no entry: cost null).
create or replace function private.material_cost_at(p_company uuid, p_material uuid, p_unit text, p_location uuid, p_on date)
returns table (cost_cents integer, location_id uuid, effective_from date, basis text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  v_n integer;
begin
  if p_company is null or p_material is null or p_unit is null or p_on is null then
    return query select null::integer, null::uuid, null::date, 'missing'::text;
    return;
  end if;
  if p_location is not null then
    select c.cost_cents, c.location_id, c.effective_from into r
      from public.material_costs c
     where c.company_id = p_company and c.material_id = p_material and c.unit_code = p_unit and c.location_id = p_location
       and c.removed_at is null and c.effective_from <= p_on
     order by c.effective_from desc limit 1;
    if found then
      return query select r.cost_cents, r.location_id, r.effective_from, 'pit'::text;
      return;
    end if;
  end if;
  select c.cost_cents, c.location_id, c.effective_from into r
    from public.material_costs c
   where c.company_id = p_company and c.material_id = p_material and c.unit_code = p_unit and c.location_id is null
     and c.removed_at is null and c.effective_from <= p_on
   order by c.effective_from desc limit 1;
  if found then
    return query select r.cost_cents, null::uuid, r.effective_from, 'all_pits'::text;
    return;
  end if;
  if p_location is null then
    -- No location given and no every-location cost: the only location with a cost in effect, if there is just one.
    select count(distinct c.location_id) into v_n
      from public.material_costs c
     where c.company_id = p_company and c.material_id = p_material and c.unit_code = p_unit and c.location_id is not null
       and c.removed_at is null and c.effective_from <= p_on;
    if v_n = 1 then
      select c.cost_cents, c.location_id, c.effective_from into r
        from public.material_costs c
       where c.company_id = p_company and c.material_id = p_material and c.unit_code = p_unit and c.location_id is not null
         and c.removed_at is null and c.effective_from <= p_on
       order by c.effective_from desc limit 1;
      return query select r.cost_cents, r.location_id, r.effective_from, 'only_pit'::text;
      return;
    elsif v_n > 1 then
      return query select null::integer, null::uuid, null::date, 'choose_pit'::text;
      return;
    end if;
  end if;
  return query select null::integer, null::uuid, null::date, 'missing'::text;
end;
$$;
revoke all on function private.material_cost_at(uuid, uuid, text, uuid, date) from public, anon, authenticated;

-- The markup in force for a material and customer: the most specific level that has one. scope: 'customer_material',
-- 'customer', 'material', 'company'; no row when none is set.
create or replace function private.markup_at(p_company uuid, p_material uuid, p_customer uuid)
returns table (markup_bp integer, scope text)
language sql
stable
security definer
set search_path = ''
as $$
  with latest as (
    select distinct on (e.material_id, e.customer_id) e.material_id, e.customer_id, e.markup_bp
      from public.markup_entries e
     where e.company_id = p_company
       and (e.material_id is null or e.material_id = p_material)
       and (e.customer_id is null or e.customer_id = p_customer)
     order by e.material_id, e.customer_id, e.entered_at desc, e.id desc
  )
  select l.markup_bp,
         case when l.customer_id is not null and l.material_id is not null then 'customer_material'
              when l.customer_id is not null then 'customer'
              when l.material_id is not null then 'material' else 'company' end
    from latest l
   where l.markup_bp is not null
   order by (l.customer_id is not null) desc, (l.material_id is not null) desc
   limit 1;
$$;
revoke all on function private.markup_at(uuid, uuid, uuid) from public, anon, authenticated;

-- One line's full check (internal; callers decide what the person may see). The line: material_id, unit_code,
-- unit_rate_cents (optional), rate_date (when the rate was set; optional), customer_id, pickup_location_id, on (the day
-- the price is for; default today in the company's time zone).
create or replace function private.cost_line_check(p_company uuid, p_line jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_material uuid;
  v_unit text := nullif(p_line ->> 'unit_code', '');
  v_customer uuid;
  v_location uuid;
  v_on date;
  v_rate_date date;
  v_rate bigint;
  v_cost integer;
  v_basis text;
  v_cost_location uuid;
  v_cost_from date;
  v_then integer;
  v_markup integer;
  v_scope text;
  v_price bigint;
  v_increase bigint;
begin
  begin
    v_material := nullif(p_line ->> 'material_id', '')::uuid;
    v_customer := nullif(p_line ->> 'customer_id', '')::uuid;
    v_location := nullif(p_line ->> 'pickup_location_id', '')::uuid;
    v_on := coalesce(nullif(p_line ->> 'on', '')::date, private.business_today(p_company));
    v_rate_date := nullif(p_line ->> 'rate_date', '')::date;
    v_rate := nullif(p_line ->> 'unit_rate_cents', '')::bigint;
  exception when others then
    raise exception 'A line to check is not valid.' using errcode = '22023';
  end;
  if v_rate is not null and (v_rate < 0 or v_rate > 100000000) then
    raise exception 'A line to check has a rate out of range.' using errcode = '22023';
  end if;
  -- A customer or location of another company never counts.
  if v_customer is not null and not exists (select 1 from public.customers c where c.id = v_customer and c.company_id = p_company) then
    v_customer := null;
  end if;
  if v_location is not null and not exists (select 1 from public.company_locations l where l.id = v_location and l.company_id = p_company) then
    v_location := null;
  end if;

  select m.cost_cents, m.basis, m.location_id, m.effective_from into v_cost, v_basis, v_cost_location, v_cost_from
    from private.material_cost_at(p_company, v_material, v_unit, v_location, v_on) m;
  select k.markup_bp, k.scope into v_markup, v_scope from private.markup_at(p_company, v_material, v_customer) k;
  v_price := private.calc_price_cents(v_cost, v_markup);
  if v_rate_date is not null and v_rate_date < v_on then
    select m.cost_cents into v_then from private.material_cost_at(p_company, v_material, v_unit, v_location, v_rate_date) m;
  end if;
  v_increase := case when v_then is not null and v_cost is not null and v_cost > v_then then v_cost - v_then end;

  return jsonb_build_object(
    'key', p_line ->> 'key',
    'cost_cents', v_cost,
    'cost_basis', v_basis,
    'cost_location_id', v_cost_location,
    'cost_from', v_cost_from,
    'markup_bp', v_markup,
    'markup_scope', v_scope,
    'price_cents', v_price,
    'rate_cents', v_rate,
    'margin_bp', private.margin_bp(v_rate, v_cost::bigint),
    'below_cost', v_rate is not null and v_cost is not null and v_rate < v_cost,
    'below_markup', v_rate is not null and v_price is not null and v_rate < v_price,
    'rate_date', v_rate_date,
    'cost_then_cents', v_then,
    'increase_cents', v_increase,
    'cost_increase', v_increase is not null and v_rate is not null and v_price is not null and v_rate < v_price);
end;
$$;
revoke all on function private.cost_line_check(uuid, jsonb) from public, anon, authenticated;

-- A yyyy-mm-dd day from a caller's line, or null when it is not one (never an error).
create or replace function private.safe_date(p_text text)
returns date
language plpgsql
immutable
set search_path = ''
as $$
begin
  return p_text::date;
exception when others then
  return null;
end;
$$;
revoke all on function private.safe_date(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Prices and warnings for the editor, RO1 and the Command Center
-- -----------------------------------------------------------------------------
create or replace function private.cost_lines(p_lines jsonb)
returns setof jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) > 200 then
    raise exception 'Send up to 200 lines to check.' using errcode = '22023';
  end if;
  return query select x from jsonb_array_elements(p_lines) x where jsonb_typeof(x) = 'object' and length(coalesce(x ->> 'key', '')) <= 60;
end;
$$;
revoke all on function private.cost_lines(jsonb) from public, anon, authenticated;

create or replace function public.material_prices(p_lines jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_full boolean := private.costs_ok();
  v_today date := private.business_today(v_company);
  v_out jsonb := '[]'::jsonb;
  v_line jsonb;
  v_check jsonb;
begin
  if not (private.has_permission('quotes.edit') or private.has_permission('orders.create') or private.has_permission('orders.edit')
          or private.has_permission('costs.view')) then
    raise exception 'You do not have permission to perform this action (quotes.edit).' using errcode = '42501';
  end if;
  for v_line in select * from private.cost_lines(p_lines) loop
    -- Without Costs and profit the price is today's or later (security review L1): a past date would show past prices,
    -- which with the markup unchanged trace the cost history.
    if not v_full then
      v_line := v_line || jsonb_build_object('on', greatest(coalesce(private.safe_date(v_line ->> 'on'), v_today), v_today));
    end if;
    v_check := private.cost_line_check(v_company, v_line - 'rate_date' - 'unit_rate_cents');
    -- The price only: never the cost, the markup or where they come from.
    v_out := v_out || jsonb_build_array(jsonb_build_object('key', v_line ->> 'key', 'price_cents', v_check -> 'price_cents',
                                                           'calculated', (v_check ->> 'price_cents') is not null));
  end loop;
  return v_out;
end;
$$;

create or replace function public.cost_warnings(p_lines jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_full boolean := private.costs_ok();
  v_today date := private.business_today(v_company);
  v_out jsonb := '[]'::jsonb;
  v_line jsonb;
  v_check jsonb;
begin
  if not v_full and not (private.has_permission('quotes.edit') or private.has_permission('orders.create') or private.has_permission('orders.edit')) then
    raise exception 'You do not have permission to perform this action (costs.view).' using errcode = '42501';
  end if;
  for v_line in select * from private.cost_lines(p_lines) loop
    if not v_full then
      v_line := v_line || jsonb_build_object('on', greatest(coalesce(private.safe_date(v_line ->> 'on'), v_today), v_today));
    end if;
    v_check := private.cost_line_check(v_company, v_line);
    if v_full then
      v_out := v_out || jsonb_build_array(v_check);
    else
      -- Without Costs and profit: "price to be checked" only, meaning below cost + markup (a cost increase included).
      -- Never "below cost" on its own (security review H1): without a markup it would reveal the exact cost to anyone
      -- sweeping rates; with one, the calculated price is what they already see.
      v_out := v_out || jsonb_build_array(jsonb_build_object('key', v_line ->> 'key',
        'price_to_check', coalesce((v_check ->> 'below_markup')::boolean, false)));
    end if;
  end loop;
  return v_out;
end;
$$;

-- When an order line's rate was set: the quote's date for an order made from a quote, else the order's date.
create or replace function private.order_rate_date(p_order public.orders)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select v.quote_date from public.quote_versions v where v.id = p_order.source_quote_version_id and v.company_id = p_order.company_id),
                  p_order.order_date);
$$;
revoke all on function private.order_rate_date(public.orders) from public, anon, authenticated;

create or replace function public.orders_below_markup(p_limit integer default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_view();
  v_bases uuid[] := private.my_bases();
  v_today date := private.business_today(v_company);
  v_items jsonb := '[]'::jsonb;
  v_orders integer := 0;
  v_lines integer := 0;
  v_seen uuid[] := '{}';
  r record;
  v_check jsonb;
begin
  if p_limit is null or p_limit < 1 or p_limit > 200 then
    raise exception 'Choose up to 200 lines.' using errcode = '22023';
  end if;
  for r in
    select o.id as order_id, o.order_number, o.customer_id, o.pickup_location_id, o.status, private.order_rate_date(o) as rate_date,
           c.name as customer_name, l.id as line_id, l.line_no, l.material_id, l.unit_code, l.unit_rate_cents, l.description
      from public.orders o
      join public.order_lines l on l.order_id = o.id and l.company_id = o.company_id
      left join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
     where o.company_id = v_company
       and o.status in ('draft', 'confirmed', 'scheduled', 'dispatched', 'in_progress', 'partially_completed', 'on_hold')
       and (v_bases is null or o.base_id is null or o.base_id = any (v_bases))
       and l.kind = 'material' and l.calc_method = 'per_unit' and l.material_id is not null and l.unit_rate_cents is not null
     order by o.created_at desc, o.id, l.line_no
  loop
    v_check := private.cost_line_check(v_company, jsonb_build_object('key', r.line_id, 'material_id', r.material_id,
      'unit_code', r.unit_code, 'unit_rate_cents', r.unit_rate_cents, 'rate_date', r.rate_date, 'customer_id', r.customer_id,
      'pickup_location_id', r.pickup_location_id, 'on', v_today));
    if coalesce((v_check ->> 'cost_increase')::boolean, false) then
      v_lines := v_lines + 1;
      if not (r.order_id = any (v_seen)) then
        v_seen := v_seen || r.order_id;
        v_orders := v_orders + 1;
      end if;
      if v_lines <= p_limit then
        v_items := v_items || jsonb_build_array(v_check || jsonb_build_object('order_id', r.order_id, 'order_number', r.order_number,
          'status', r.status, 'customer_name', r.customer_name, 'line_no', r.line_no, 'description', r.description, 'unit_code', r.unit_code));
      end if;
    end if;
  end loop;
  return jsonb_build_object('orders', v_orders, 'lines', v_lines, 'items', v_items, 'as_of', v_today);
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Entering costs and markups (costs.manage)
-- -----------------------------------------------------------------------------
create or replace function public.set_material_cost(p_material uuid, p_location uuid, p_unit text, p_cost_cents integer,
                                                    p_effective_from date, p_note text default '')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_material public.materials%rowtype;
  v_location text;
  v_old public.material_costs%rowtype;
  v_id uuid;
  v_today date := private.business_today(v_company);
begin
  select * into v_material from public.materials where id = p_material and company_id = v_company;
  if not found then
    raise exception 'Choose one of your materials.' using errcode = '22023';
  end if;
  if p_location is not null then
    select name into v_location from public.company_locations where id = p_location and company_id = v_company;
    if v_location is null then
      raise exception 'Choose one of your pickup locations, or every location.' using errcode = '22023';
    end if;
  end if;
  if p_unit is null or not exists (select 1 from public.units_of_measure u where u.company_id = v_company and u.code = p_unit) then
    raise exception 'Choose a unit.' using errcode = '22023';
  end if;
  if p_cost_cents is null or p_cost_cents < 0 or p_cost_cents > 10000000 then
    raise exception 'Enter a cost from $0.00 to $100,000.00 per unit.' using errcode = '22023';
  end if;
  if p_effective_from is null or p_effective_from < date '2000-01-01' or p_effective_from > v_today + 366 then
    raise exception 'Choose the date the cost starts (up to a year ahead).' using errcode = '22023';
  end if;
  if length(coalesce(p_note, '')) > 300 then
    raise exception 'Keep the note under 300 characters.' using errcode = '22023';
  end if;

  -- A second cost for the same material, place, unit and day replaces the first (kept as removed, for the history).
  select * into v_old from public.material_costs c
   where c.company_id = v_company and c.material_id = p_material and c.location_id is not distinct from p_location
     and c.unit_code = p_unit and c.effective_from = p_effective_from and c.removed_at is null
   for update;
  if found then
    update public.material_costs set removed_at = now(), removed_by = auth.uid(), removed_reason = 'Replaced by a new cost for the same day'
     where id = v_old.id;
  end if;

  insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
  values (v_company, p_material, p_location, p_unit, p_cost_cents, p_effective_from, coalesce(trim(p_note), ''), auth.uid())
  returning id into v_id;

  perform private.log_event('costs.material_cost.set', 'material_cost', v_id,
    format('Material cost: %s at %s, %s per %s from %s%s', v_material.name, coalesce(v_location, 'every location'),
           '$' || to_char(p_cost_cents / 100.0, 'FM999,999,990.00'), p_unit, to_char(p_effective_from, 'YYYY-MM-DD'),
           case when v_old.id is not null then format(' (was %s)', '$' || to_char(v_old.cost_cents / 100.0, 'FM999,999,990.00')) else '' end),
    jsonb_build_object('material_id', p_material, 'location_id', p_location, 'unit_code', p_unit, 'cost_cents', p_cost_cents,
                       'effective_from', p_effective_from, 'replaced', v_old.id, 'replaced_cost_cents', v_old.cost_cents));
  return v_id;
end;
$$;

create or replace function public.remove_material_cost(p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_row public.material_costs%rowtype;
  v_name text;
begin
  if length(trim(coalesce(p_reason, ''))) < 3 or length(p_reason) > 300 then
    raise exception 'Say why the cost is removed (3 to 300 characters).' using errcode = '22023';
  end if;
  select * into v_row from public.material_costs where id = p_id and company_id = v_company and removed_at is null for update;
  if not found then
    raise exception 'That cost is not there any more.' using errcode = '22023';
  end if;
  update public.material_costs set removed_at = now(), removed_by = auth.uid(), removed_reason = trim(p_reason) where id = v_row.id;
  select name into v_name from public.materials where id = v_row.material_id and company_id = v_company;
  perform private.log_event('costs.material_cost.removed', 'material_cost', v_row.id,
    format('Material cost removed: %s, %s per %s from %s. Reason: %s', v_name, '$' || to_char(v_row.cost_cents / 100.0, 'FM999,999,990.00'),
           v_row.unit_code, to_char(v_row.effective_from, 'YYYY-MM-DD'), trim(p_reason)),
    jsonb_build_object('material_id', v_row.material_id, 'location_id', v_row.location_id, 'cost_cents', v_row.cost_cents,
                       'effective_from', v_row.effective_from, 'reason', trim(p_reason)));
end;
$$;

create or replace function public.set_markup(p_material uuid, p_customer uuid, p_markup_bp integer)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_costs_manage();
  v_material text;
  v_customer text;
  v_prev integer;
  v_id uuid;
  v_scope text;
begin
  if p_material is not null then
    select name into v_material from public.materials where id = p_material and company_id = v_company;
    if v_material is null then raise exception 'Choose one of your materials.' using errcode = '22023'; end if;
  end if;
  if p_customer is not null then
    select name into v_customer from public.customers where id = p_customer and company_id = v_company;
    if v_customer is null then raise exception 'Choose one of your customers.' using errcode = '22023'; end if;
  end if;
  if p_markup_bp is not null and (p_markup_bp < 0 or p_markup_bp > 100000) then
    raise exception 'Enter a markup from 0%% to 1000%%, or leave it empty.' using errcode = '22023';
  end if;
  select e.markup_bp into v_prev from public.markup_entries e
   where e.company_id = v_company and e.material_id is not distinct from p_material and e.customer_id is not distinct from p_customer
   order by e.entered_at desc, e.id desc limit 1;
  if v_prev is not distinct from p_markup_bp then
    return null; -- unchanged
  end if;
  if p_markup_bp is null and v_prev is null then
    return null;
  end if;
  insert into public.markup_entries (company_id, material_id, customer_id, markup_bp, entered_by)
  values (v_company, p_material, p_customer, p_markup_bp, auth.uid()) returning id into v_id;
  v_scope := case when p_customer is not null and p_material is not null then format('%s for %s', v_material, v_customer)
                  when p_customer is not null then format('customer %s', v_customer)
                  when p_material is not null then format('material %s', v_material)
                  else 'company default' end;
  perform private.log_event('costs.markup.set', 'markup', v_id,
    case when p_markup_bp is null then format('Markup removed: %s (was %s%%)', v_scope, trim(to_char(v_prev / 100.0, 'FM990.99')))
         else format('Markup: %s %s%%%s', v_scope, trim(to_char(p_markup_bp / 100.0, 'FM990.99')),
                     case when v_prev is not null then format(' (was %s%%)', trim(to_char(v_prev / 100.0, 'FM990.99'))) else '' end) end,
    jsonb_build_object('material_id', p_material, 'customer_id', p_customer, 'markup_bp', p_markup_bp, 'previous_bp', v_prev));
  return v_id;
end;
$$;

revoke all on function public.material_prices(jsonb), public.cost_warnings(jsonb), public.orders_below_markup(integer),
  public.set_material_cost(uuid, uuid, text, integer, date, text), public.remove_material_cost(uuid, text),
  public.set_markup(uuid, uuid, integer) from public, anon;
grant execute on function public.material_prices(jsonb), public.cost_warnings(jsonb), public.orders_below_markup(integer),
  public.set_material_cost(uuid, uuid, text, integer, date, text), public.remove_material_cost(uuid, text),
  public.set_markup(uuid, uuid, integer) to authenticated;

notify pgrst, 'reload schema';

-- Verification
do $$
begin
  if private.calc_price_cents(1234, 2500) <> 1543 or private.calc_price_cents(1000, 1250) <> 1125 or private.calc_price_cents(1, 5000) <> 2
     or private.calc_price_cents(0, 2500) <> 0 or private.calc_price_cents(1999, 0) <> 1999 then
    raise exception 'calc_price_cents does not round as documented';
  end if;
  if has_table_privilege('authenticated', 'public.material_costs', 'insert') or has_table_privilege('authenticated', 'public.markup_entries', 'update') then
    raise exception 'Costs are written only through their functions';
  end if;
end;
$$;
