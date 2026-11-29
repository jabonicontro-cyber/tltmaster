-- =============================================================================
-- Closed days for dispatch (CD1, owner decisions 2026-11-28, all the recommended option; master plan §12).
--
-- 1. public.closed_days: a day the company (or one dispatch base) is closed, with a plain name ("Thanksgiving").
--    Company-wide when base_id is null; limited to one base otherwise. Removing one keeps the row (removed_at/by), so
--    the history stays and nothing is deleted. Read by every member (pickers, the board); written only through
--    closed_days_add / closed_day_remove (settings.manage), each recorded in the history.
-- 2. public.closed_day_keeps: an authorized person's decision that one order may work on one closed day, with the
--    reason (a recorded override). Written only through keep_closed_day / repeat_order_closed_day.
-- 3. A new permission "Schedule on closed days" (dispatch.closed_days), owners by default; an owner can give it to
--    another role in Settings → Roles and permissions.
-- 4. Enforcement in the database, for every path (functions, imports, samples), on days from the company's today on:
--      * order_loads: a planned load dated on a closed day (new, or its date changed) is refused with
--        "Closed: Thanksgiving (Thu Nov 26)." (hint closed_day). Loads recorded from a delivery ticket (work already
--        done) are never refused.
--      * orders: a scheduled start or end date on a closed day (set, changed or moved to the closed base) is refused.
--      * dispatch_assignments: a new assignment on a closed day's load is refused until the day is kept.
--      * booking_requests: the customer portal cannot request a company-wide closed day (portal_booking_state shows
--        the closure; a base-limited closure applies once the office books the order at that base).
--      * repeat_order: a closed date is refused; repeat_order_closed_day does it with the permission and a reason.
--    A keep for (order, day) lets that order's schedule, loads and assignments use the day. The trigger also accepts a
--    reason set for the transaction by repeat_order_closed_day (taviron.closed_day_reason) together with the
--    permission, the same pattern as assign_load_off_shift.
-- 5. Standing jobs (RO1) skip closed days on their own (private.standing_job_days).
-- 6. Command Center: a new kind closed_day_work, "Scheduled on a closed day", one item per order and closed day with
--    planned loads or a scheduled start or end on it, from today on, until the work moves or the day is kept. Derived
--    on every read, never stored; nothing is moved, canceled or sent automatically.
-- 7. Holiday suggestions: private.us_holidays(year) computes the US federal holidays plus the day after Thanksgiving
--    and Christmas Eve for any year (with the federal observed weekday when a fixed-date holiday falls on a weekend);
--    closed_day_suggestions(year) lists them for Settings. Only the ones a person ticks become closed days.
-- 8. Demo sample (demo_closed_day_sample, demo owner only): one closure on the first suggested holiday more than three
--    weeks ahead with no work on it, so sample work (at most about two weeks ahead) never lands on it.
--
-- Existing functions are changed as before: repeat_order and portal_booking_state are redefined in full from their
-- live definitions (20261120025100, 20261120005500); private.standing_job_days (20261120025100) likewise; the
-- Command Center lists are changed by a pattern on their current text, stopping if a pattern is not found once.
-- No table, column or row is dropped or deleted. Works with the code before it (the app only reads the new table where
-- it exists). Reversible: supabase/rollbacks/20261120026200_closed_days.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The permission
-- -----------------------------------------------------------------------------
insert into public.permissions (code, category, description) values
  ('dispatch.closed_days', 'Dispatch', 'Schedule on closed days: plan or keep work on a day the company is closed, with a reason that is recorded')
on conflict (code) do nothing;

insert into public.role_permission_defaults (role, permission) values ('owner', 'dispatch.closed_days')
on conflict do nothing;

insert into public.role_permissions (company_id, role, permission)
select c.id, 'owner'::public.app_role, 'dispatch.closed_days' from public.companies c
on conflict do nothing;

-- -----------------------------------------------------------------------------
-- 2. Tables
-- -----------------------------------------------------------------------------
create table public.closed_days (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null default private.current_company_id() references public.companies (id),
  day          date not null,
  name         text not null check (length(btrim(name)) between 1 and 80),
  base_id      uuid,
  holiday_key  text check (holiday_key is null or holiday_key ~ '^[a-z_]{1,40}$'),
  is_sample    boolean not null default false,
  created_by   uuid default auth.uid() references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  removed_at   timestamptz,
  removed_by   uuid references auth.users (id) on delete set null,
  unique (company_id, id),
  foreign key (company_id, base_id) references public.dispatch_bases (company_id, id)
);
-- One active closure per day and scope (company-wide, or one base).
create unique index closed_days_one_per_day on public.closed_days
  (company_id, day, coalesce(base_id, '00000000-0000-0000-0000-000000000000'::uuid)) where removed_at is null;
create index closed_days_active on public.closed_days (company_id, day) where removed_at is null;

alter table public.closed_days enable row level security;
create policy closed_days_read on public.closed_days for select to authenticated
  using (company_id = (select private.current_company_id()));
grant select on public.closed_days to authenticated;

create table public.closed_day_keeps (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null default private.current_company_id() references public.companies (id),
  order_id      uuid not null,
  day           date not null,
  closure_name  text not null,
  reason        text not null check (length(btrim(reason)) between 3 and 500),
  kept_by       uuid default auth.uid() references auth.users (id) on delete set null,
  kept_at       timestamptz not null default now(),
  unique (company_id, order_id, day),
  foreign key (company_id, order_id) references public.orders (company_id, id) on delete cascade
);

alter table public.closed_day_keeps enable row level security;
create policy closed_day_keeps_read on public.closed_day_keeps for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('dispatch.view')) or (select private.has_permission('orders.view'))));
grant select on public.closed_day_keeps to authenticated;

-- The read-only guard of an unpaid Taviron bill (PAY1) on the new company tables.
select private.billing_guard_attach();

-- -----------------------------------------------------------------------------
-- 3. Helpers (internal; called from the security definer functions and triggers below)
-- -----------------------------------------------------------------------------

-- The name of the closure that applies to a day at a base (company-wide first), or null when the day is open.
create or replace function private.closed_day_name(p_company uuid, p_base uuid, p_day date)
returns text
language sql
stable
set search_path = ''
as $$
  select c.name from public.closed_days c
   where c.company_id = p_company and c.day = p_day and c.removed_at is null
     and (c.base_id is null or c.base_id = p_base)
   order by c.base_id nulls first
   limit 1;
$$;
revoke all on function private.closed_day_name(uuid, uuid, date) from public, anon, authenticated;

-- "Closed: Thanksgiving (Thu Nov 26)."
create or replace function private.closed_day_message(p_name text, p_day date)
returns text
language sql
immutable
set search_path = ''
as $$
  select 'Closed: ' || p_name || ' (' || to_char(p_day, 'FMDy Mon FMDD') || ').';
$$;
revoke all on function private.closed_day_message(text, date) from public, anon, authenticated;

-- Refuses work on a closed day from the company's today on, unless the order keeps that day, or this transaction carries
-- a reason (repeat_order_closed_day) and the person holds "Schedule on closed days".
create or replace function private.closed_day_guard(p_company uuid, p_base uuid, p_order uuid, p_day date)
returns void
language plpgsql
stable
set search_path = ''
as $$
declare
  v_name   text;
  v_reason text := nullif(btrim(coalesce(current_setting('taviron.closed_day_reason', true), '')), '');
begin
  if p_day is null or p_day < private.business_today(p_company) then
    return;
  end if;
  v_name := private.closed_day_name(p_company, p_base, p_day);
  if v_name is null then
    return;
  end if;
  if p_order is not null and exists (select 1 from public.closed_day_keeps k
                                      where k.company_id = p_company and k.order_id = p_order and k.day = p_day) then
    return;
  end if;
  if v_reason is not null and private.has_permission('dispatch.closed_days') then
    return;
  end if;
  raise exception '%', private.closed_day_message(v_name, p_day)
    using errcode = 'P0001', hint = 'closed_day', detail = p_day::text;
end;
$$;
revoke all on function private.closed_day_guard(uuid, uuid, uuid, date) from public, anon, authenticated;

-- The work of the company on a day at a base (null = every base) that is not kept: per order, its planned loads that day
-- and whether its scheduled start or end is that day. Open orders only (confirmed through partially completed).
create or replace function private.work_on_day(p_company uuid, p_day date, p_base uuid)
returns table (order_id uuid, load_numbers integer[], order_dates boolean)
language sql
stable
set search_path = ''
as $$
  select o.id,
         coalesce((select array_agg(l.load_number order by l.load_number) from public.order_loads l
                    where l.order_id = o.id and l.company_id = p_company and l.status = 'planned' and l.load_date = p_day), '{}'),
         (o.scheduled_start = p_day or o.scheduled_end = p_day)
    from public.orders o
   where o.company_id = p_company
     and o.status in ('confirmed', 'scheduled', 'dispatched', 'in_progress', 'partially_completed')
     and (p_base is null or o.base_id = p_base)
     and (o.scheduled_start = p_day or o.scheduled_end = p_day
          or exists (select 1 from public.order_loads l
                      where l.order_id = o.id and l.company_id = p_company and l.status = 'planned' and l.load_date = p_day))
     and not exists (select 1 from public.closed_day_keeps k where k.company_id = p_company and k.order_id = o.id and k.day = p_day);
$$;
revoke all on function private.work_on_day(uuid, date, uuid) from public, anon, authenticated;

-- Work scheduled on the company's closed days from today on, per order and day (the Command Center item).
create or replace function private.closed_day_work(p_company uuid)
returns table (order_id uuid, day date, name text, load_numbers integer[], order_dates boolean, closed_at timestamptz)
language sql
stable
set search_path = ''
as $$
  select w.order_id, c.day, (array_agg(c.name order by c.base_id nulls first))[1], max(w.load_numbers),
         bool_or(w.order_dates), min(c.created_at)
    from public.closed_days c
    cross join lateral private.work_on_day(p_company, c.day, c.base_id) w
   where c.company_id = p_company and c.removed_at is null and c.day >= private.business_today(p_company)
   group by w.order_id, c.day;
$$;
revoke all on function private.closed_day_work(uuid) from public, anon, authenticated;

-- The nth ISO weekday (1 = Monday) of a month; p_n = -1 for the last one.
create or replace function private.nth_weekday(p_year integer, p_month integer, p_dow integer, p_n integer)
returns date
language sql
immutable
set search_path = ''
as $$
  select case when p_n > 0 then
           make_date(p_year, p_month, 1) + ((p_dow - extract(isodow from make_date(p_year, p_month, 1))::int + 7) % 7) + (p_n - 1) * 7
         else
           (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date
             - ((extract(isodow from (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day'))::int - p_dow + 7) % 7)
         end;
$$;
revoke all on function private.nth_weekday(integer, integer, integer, integer) from public, anon, authenticated;

-- The US federal holidays of a year plus the day after Thanksgiving and Christmas Eve. `observed` is the federal
-- weekday off when a fixed-date holiday falls on a Saturday (the Friday before) or a Sunday (the Monday after).
create or replace function private.us_holidays(p_year integer)
returns table (holiday_key text, name text, day date, observed date)
language sql
immutable
set search_path = ''
as $$
  with h(holiday_key, name, day, fixed, ord) as (values
    ('new_years_day', 'New Year''s Day', make_date(p_year, 1, 1), true, 1),
    ('mlk_day', 'Martin Luther King Jr. Day', private.nth_weekday(p_year, 1, 1, 3), false, 2),
    ('presidents_day', 'Presidents'' Day', private.nth_weekday(p_year, 2, 1, 3), false, 3),
    ('memorial_day', 'Memorial Day', private.nth_weekday(p_year, 5, 1, -1), false, 4),
    ('juneteenth', 'Juneteenth', make_date(p_year, 6, 19), true, 5),
    ('independence_day', 'Independence Day', make_date(p_year, 7, 4), true, 6),
    ('labor_day', 'Labor Day', private.nth_weekday(p_year, 9, 1, 1), false, 7),
    ('columbus_day', 'Columbus Day', private.nth_weekday(p_year, 10, 1, 2), false, 8),
    ('veterans_day', 'Veterans Day', make_date(p_year, 11, 11), true, 9),
    ('thanksgiving', 'Thanksgiving', private.nth_weekday(p_year, 11, 4, 4), false, 10),
    ('day_after_thanksgiving', 'Day after Thanksgiving', private.nth_weekday(p_year, 11, 4, 4) + 1, false, 11),
    ('christmas_eve', 'Christmas Eve', make_date(p_year, 12, 24), false, 12),
    ('christmas_day', 'Christmas Day', make_date(p_year, 12, 25), true, 13))
  select h.holiday_key, h.name, h.day,
         case when not h.fixed then null
              when extract(isodow from h.day) = 6 then h.day - 1
              when extract(isodow from h.day) = 7 then h.day + 1 end
    from h
   order by h.ord;
$$;
revoke all on function private.us_holidays(integer) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. Enforcement triggers
-- -----------------------------------------------------------------------------
create or replace function private.closed_day_load_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_base uuid;
begin
  if new.status <> 'planned' or new.from_ticket then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.load_date is not distinct from old.load_date and old.status = new.status then
    return new;
  end if;
  select o.base_id into v_base from public.orders o where o.id = new.order_id and o.company_id = new.company_id;
  perform private.closed_day_guard(new.company_id, v_base, new.order_id, new.load_date);
  return new;
end;
$$;
revoke all on function private.closed_day_load_check() from public, anon, authenticated;
create trigger order_loads_closed_day before insert or update of load_date, status on public.order_loads
  for each row execute function private.closed_day_load_check();

-- A date is checked when it is new (an insert or a changed date) or when the order moves to another base and that date
-- was open at the old one. A move that leaves a date closed where it already was (a company-wide closure, or both bases
-- closed) adds no work to a closed day: it is let through, and the Command Center keeps listing that work. Refusing it
-- stopped every base move of such an order, e.g. a demo switched to Growth spreading its orders over the new bases.
create or replace function private.closed_day_order_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_moved boolean := tg_op = 'UPDATE' and new.base_id is distinct from old.base_id;
begin
  if new.status in ('canceled', 'completed') then
    return new;
  end if;
  if new.scheduled_start is not null
     and (tg_op = 'INSERT' or new.scheduled_start is distinct from old.scheduled_start
          or (v_moved and private.closed_day_name(new.company_id, old.base_id, new.scheduled_start) is null)) then
    perform private.closed_day_guard(new.company_id, new.base_id, new.id, new.scheduled_start);
  end if;
  if new.scheduled_end is not null and new.scheduled_end is distinct from new.scheduled_start
     and (tg_op = 'INSERT' or new.scheduled_end is distinct from old.scheduled_end
          or (v_moved and private.closed_day_name(new.company_id, old.base_id, new.scheduled_end) is null)) then
    perform private.closed_day_guard(new.company_id, new.base_id, new.id, new.scheduled_end);
  end if;
  return new;
end;
$$;
revoke all on function private.closed_day_order_check() from public, anon, authenticated;
-- After orders_default_base (triggers of one kind fire in name order), so a new order is checked at its base.
create trigger orders_schedule_closed_day before insert or update of scheduled_start, scheduled_end, base_id on public.orders
  for each row execute function private.closed_day_order_check();

create or replace function private.closed_day_assignment_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day  date;
  v_base uuid;
  v_ticket boolean;
begin
  if new.status <> 'active' then
    return new;
  end if;
  select l.load_date, o.base_id, l.from_ticket into v_day, v_base, v_ticket
    from public.order_loads l join public.orders o on o.id = l.order_id and o.company_id = l.company_id
   where l.id = new.load_id and l.company_id = new.company_id;
  if coalesce(v_ticket, false) then
    return new;
  end if;
  perform private.closed_day_guard(new.company_id, v_base, new.order_id, v_day);
  return new;
end;
$$;
revoke all on function private.closed_day_assignment_check() from public, anon, authenticated;
create trigger dispatch_assignments_closed_day before insert on public.dispatch_assignments
  for each row execute function private.closed_day_assignment_check();

-- The customer portal: a company-wide closed day cannot be requested (customers have no base and no override).
create or replace function private.closed_day_booking_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
begin
  if new.day < private.business_today(new.company_id) then
    return new;
  end if;
  v_name := private.closed_day_name(new.company_id, null, new.day);
  if v_name is not null then
    raise exception '% Choose another open day.', private.closed_day_message(v_name, new.day)
      using errcode = '22023', hint = 'closed_day';
  end if;
  return new;
end;
$$;
revoke all on function private.closed_day_booking_check() from public, anon, authenticated;
create trigger booking_requests_closed_day before insert or update of day on public.booking_requests
  for each row execute function private.closed_day_booking_check();

-- -----------------------------------------------------------------------------
-- 5. Settings: list suggestions, add and remove closed days, see the work they affect (settings.manage)
-- -----------------------------------------------------------------------------

-- The work a closure on this day (at this base, or company-wide) would affect, for the caller's bases.
create or replace function public.closed_day_affected(p_day date, p_base uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  if not (private.has_permission('settings.manage') or private.has_permission('dispatch.view') or private.has_permission('orders.view')) then
    raise exception 'You do not have permission to perform this action (settings.manage).' using errcode = '42501';
  end if;
  if p_day is null then
    raise exception 'Choose a day.' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('order_id', o.id, 'order_number', o.order_number, 'customer_name', c.name,
                                        'load_numbers', to_jsonb(w.load_numbers), 'order_dates', w.order_dates, 'status', o.status)
                     order by o.order_number)
      from private.work_on_day(v_company, p_day, p_base) w
      join public.orders o on o.id = w.order_id and o.company_id = v_company
      left join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
     where private.order_base_ok(o)), '[]'::jsonb);
end;
$$;
revoke all on function public.closed_day_affected(date, uuid) from public, anon;
grant execute on function public.closed_day_affected(date, uuid) to authenticated;

-- The year's suggested holidays for the checkboxes, with the closure already on each day (company-wide or at a base).
create or replace function public.closed_day_suggestions(p_year integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  if p_year is null or p_year not between 2000 and 2100 then
    raise exception 'Choose a year between 2000 and 2100.' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('key', h.holiday_key, 'name', h.name, 'day', h.day, 'observed', h.observed,
                                        'closed', (select c.name from public.closed_days c where c.company_id = v_company and c.day = h.day and c.removed_at is null and c.base_id is null limit 1),
                                        'observed_closed', (select c.name from public.closed_days c where c.company_id = v_company and c.day = h.observed and c.removed_at is null and c.base_id is null limit 1)))
      from private.us_holidays(p_year) h), '[]'::jsonb);
end;
$$;
revoke all on function public.closed_day_suggestions(integer) from public, anon;
grant execute on function public.closed_day_suggestions(integer) to authenticated;

-- Add closed days: [{ "day": "2026-11-26", "name": "Thanksgiving", "holiday_key": "thanksgiving" }], company-wide or
-- at one base. A day already closed in the same scope is left as it is. Returns what was added and the work on those
-- days (listed; nothing is moved, canceled or sent).
create or replace function public.closed_days_add(p_items jsonb, p_base uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_today   date;
  v_item    jsonb;
  v_day     date;
  v_name    text;
  v_key     text;
  v_id      uuid;
  v_base    text;
  v_added   jsonb := '[]'::jsonb;
  v_skipped integer := 0;
begin
  perform private.require_permission('settings.manage');
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Choose at least one day.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_items) > 60 then
    raise exception 'Add at most 60 days at once.' using errcode = '22023';
  end if;
  if p_base is not null then
    select b.name into v_base from public.dispatch_bases b where b.id = p_base and b.company_id = v_company and b.active;
    if v_base is null then
      raise exception 'Choose an active base of this company.' using errcode = 'P0002';
    end if;
  end if;
  v_today := private.business_today(v_company);
  for v_item in select * from jsonb_array_elements(p_items) loop
    begin
      v_day := nullif(v_item ->> 'day', '')::date;
    exception when others then
      raise exception 'Enter each day as a full date.' using errcode = '22023';
    end;
    v_name := btrim(coalesce(v_item ->> 'name', ''));
    v_key := nullif(btrim(coalesce(v_item ->> 'holiday_key', '')), '');
    if v_day is null then
      raise exception 'Enter each day as a full date.' using errcode = '22023';
    end if;
    if v_day < v_today then
      raise exception 'The day % has passed. Choose today or a later day.', to_char(v_day, 'FMDy Mon FMDD, YYYY') using errcode = '22023';
    end if;
    if v_day > v_today + 800 then
      raise exception 'Choose days within the next two years.' using errcode = '22023';
    end if;
    if length(v_name) = 0 or length(v_name) > 80 then
      raise exception 'Give each closed day a name of up to 80 characters, for example Thanksgiving.' using errcode = '22023';
    end if;
    if v_key is not null and v_key !~ '^[a-z_]{1,40}$' then
      v_key := null;
    end if;
    -- Already closed in this scope, or company-wide (a base closure on a company-wide closed day adds nothing).
    if exists (select 1 from public.closed_days c where c.company_id = v_company and c.day = v_day and c.removed_at is null
                and (c.base_id is null or c.base_id is not distinct from p_base)) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    insert into public.closed_days (company_id, day, name, base_id, holiday_key)
    values (v_company, v_day, private.clean_text(v_name, 80, 'Name'), p_base, v_key)
    returning id into v_id;
    perform private.log_event('closed_day.added', 'closed_day', v_id,
      format('Closed day added: %s, %s (%s)', v_name, to_char(v_day, 'FMDy Mon FMDD, YYYY'), coalesce(v_base, 'company-wide')),
      jsonb_build_object('day', v_day, 'name', v_name, 'base_id', p_base));
    v_added := v_added || jsonb_build_array(jsonb_build_object('id', v_id, 'day', v_day, 'name', v_name,
                 'affected', public.closed_day_affected(v_day, p_base)));
  end loop;
  return jsonb_build_object('added', v_added, 'skipped', v_skipped);
end;
$$;
revoke all on function public.closed_days_add(jsonb, uuid) from public, anon;
grant execute on function public.closed_days_add(jsonb, uuid) to authenticated;

-- Remove a closed day (the record stays, marked removed); the work on it is no longer refused or flagged.
create or replace function public.closed_day_remove(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_row     public.closed_days%rowtype;
begin
  perform private.require_permission('settings.manage');
  update public.closed_days set removed_at = now(), removed_by = auth.uid()
   where id = p_id and company_id = v_company and removed_at is null
   returning * into v_row;
  if not found then
    raise exception 'Closed day not found.' using errcode = 'P0002';
  end if;
  perform private.log_event('closed_day.removed', 'closed_day', v_row.id,
    format('Closed day removed: %s, %s', v_row.name, to_char(v_row.day, 'FMDy Mon FMDD, YYYY')),
    jsonb_build_object('day', v_row.day, 'name', v_row.name, 'base_id', v_row.base_id));
  return jsonb_build_object('id', v_row.id, 'day', v_row.day);
end;
$$;
revoke all on function public.closed_day_remove(uuid) from public, anon;
grant execute on function public.closed_day_remove(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 6. The override: keep an order's work on a closed day, with a reason (dispatch.closed_days)
-- -----------------------------------------------------------------------------
create or replace function public.keep_closed_day(p_order_id uuid, p_day date, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_order   public.orders%rowtype;
  v_name    text;
  v_reason  text := btrim(coalesce(p_reason, ''));
  v_id      uuid;
begin
  perform private.require_permission('dispatch.closed_days');
  if length(v_reason) < 3 then
    raise exception 'Say why this work goes ahead on the closed day; the reason is recorded.' using errcode = '22023';
  end if;
  select * into v_order from public.orders where id = p_order_id and company_id = v_company;
  if not found or not private.order_base_ok(v_order) then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  if v_order.status in ('canceled', 'completed') then
    raise exception 'Order % is %.', v_order.order_number, v_order.status using errcode = '22023';
  end if;
  v_name := private.closed_day_name(v_company, v_order.base_id, p_day);
  if v_name is null then
    raise exception 'That day is not a closed day.' using errcode = '22023';
  end if;
  select k.id into v_id from public.closed_day_keeps k where k.company_id = v_company and k.order_id = v_order.id and k.day = p_day;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'kept', false);
  end if;
  insert into public.closed_day_keeps (company_id, order_id, day, closure_name, reason)
  values (v_company, v_order.id, p_day, v_name, private.clean_text(v_reason, 500, 'Reason'))
  returning id into v_id;
  perform private.log_event('order.closed_day_kept', 'order', v_order.id,
    format('%s goes ahead on a closed day: %s, %s. Reason: %s', v_order.order_number, v_name, to_char(p_day, 'FMDy Mon FMDD, YYYY'), v_reason),
    jsonb_build_object('day', p_day, 'closure', v_name, 'reason', v_reason));
  return jsonb_build_object('id', v_id, 'kept', true);
end;
$$;
revoke all on function public.keep_closed_day(uuid, date, text) from public, anon;
grant execute on function public.keep_closed_day(uuid, date, text) to authenticated;

-- -----------------------------------------------------------------------------
-- 7. Repeat this order (RO1): closed dates refused; with the permission and a reason, the drafts are made and each
--    closed date is kept for its new order. Latest definition of repeat_order: 20261120025100 (unchanged otherwise).
-- -----------------------------------------------------------------------------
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
  v_base    uuid;
  v_out     jsonb := '[]'::jsonb;
begin
  perform private.require_order_repeat(v_company);
  select o.base_id into v_base from public.orders o where o.id = p_order_id and o.company_id = v_company;
  if not found then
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
  -- Closed days (CD1): refused before anything is made.
  foreach v_date in array v_dates loop
    perform private.closed_day_guard(v_company, v_base, null, v_date);
  end loop;
  foreach v_date in array v_dates loop
    v_out := v_out || jsonb_build_array(private.repeat_order_core(p_order_id, v_date));
  end loop;
  return jsonb_build_object('orders', v_out);
end;
$$;

create or replace function public.repeat_order_closed_day(p_order_id uuid, p_dates date[], p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_reason  text := btrim(coalesce(p_reason, ''));
  v_result  jsonb;
  v_made    jsonb;
  v_order   uuid;
  v_day     date;
  v_base    uuid;
  v_name    text;
  v_number  text;
begin
  perform private.require_permission('dispatch.closed_days');
  if length(v_reason) < 3 then
    raise exception 'Say why this work goes ahead on the closed day; the reason is recorded.' using errcode = '22023';
  end if;
  perform set_config('taviron.closed_day_reason', left(v_reason, 500), true);
  v_result := public.repeat_order(p_order_id, p_dates);
  perform set_config('taviron.closed_day_reason', '', true);
  for v_made in select * from jsonb_array_elements(v_result -> 'orders') loop
    v_order := (v_made ->> 'order_id')::uuid;
    v_day := (v_made ->> 'date')::date;
    select o.base_id, o.order_number into v_base, v_number from public.orders o where o.id = v_order and o.company_id = v_company;
    v_name := private.closed_day_name(v_company, v_base, v_day);
    if v_name is not null then
      insert into public.closed_day_keeps (company_id, order_id, day, closure_name, reason)
      values (v_company, v_order, v_day, v_name, private.clean_text(v_reason, 500, 'Reason'))
      on conflict (company_id, order_id, day) do nothing;
      perform private.log_event('order.closed_day_kept', 'order', v_order,
        format('%s goes ahead on a closed day: %s, %s. Reason: %s', v_number, v_name, to_char(v_day, 'FMDy Mon FMDD, YYYY'), v_reason),
        jsonb_build_object('day', v_day, 'closure', v_name, 'reason', v_reason));
    end if;
  end loop;
  return v_result;
end;
$$;
revoke all on function public.repeat_order_closed_day(uuid, date[], text) from public, anon;
grant execute on function public.repeat_order_closed_day(uuid, date[], text) to authenticated;

-- -----------------------------------------------------------------------------
-- 8. Standing jobs skip closed days on their own (latest definition: 20261120025100; one condition added).
-- -----------------------------------------------------------------------------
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
     -- Closed days (CD1, 20261120026200), at the copied order's base.
     and private.closed_day_name(p_job.company_id,
           (select o.base_id from public.orders o where o.id = p_job.source_order_id and o.company_id = p_job.company_id), x.d) is null
   order by 1;
$$;

-- -----------------------------------------------------------------------------
-- 9. Customer portal booking shows closed days (latest definition: 20261120005500; 'closed' added to each day).
-- -----------------------------------------------------------------------------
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
               'open', coalesce(c.loads, 0) > private.booking_used(v.company_id, d::date)
                       and private.closed_day_name(v.company_id, null, d::date) is null,
               'closed', private.closed_day_name(v.company_id, null, d::date)) order by d)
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

-- -----------------------------------------------------------------------------
-- 10. Command Center: "Scheduled on a closed day" (closed_day_work), by pattern as 20261120025510 did.
-- -----------------------------------------------------------------------------
do $$
declare
  r record;
  v_def text;
  v_new text;
begin
  for r in select * from (values
      ('private.operational_exceptions_all(uuid)'::regprocedure,
       E'\\nend;\\s*\\$function\\$\\s*$',
       E'\n\n  -- Scheduled on a closed day (CD1, 20261120026200): per order and closed day from today on, its planned loads or\n  -- scheduled start or end on the day, until the work moves or someone allowed keeps the day with a reason.\n  return query\n  select ''closed_day_work:'' || w.order_id || '':'' || w.day, ''closed_day_work'', case when w.day <= v_today + 7 then 2 else 3 end,\n         w.closed_at, w.order_id, o.order_number, c.name, null::uuid, null::int, w.day,\n         null::uuid, null::text, null::text, null::uuid, null::text, null::uuid,\n         array[''scheduled_on_closed_day''],\n         jsonb_build_object(''closure'', w.name, ''day'', w.day, ''load_numbers'', to_jsonb(w.load_numbers), ''order_dates'', w.order_dates)\n    from private.closed_day_work(p_company) w\n    join public.orders o on o.id = w.order_id and o.company_id = p_company\n    left join public.customers c on c.id = o.customer_id and c.company_id = o.company_id;\nend;\n$function$\n'),
      ('private.visible_exception_kinds()'::regprocedure,
       E'(unnest\\(array\\[[^\\]]*)\\]\\) k',
       E'\\1, ''closed_day_work'']) k'),
      ('public.exception_assignee_options()'::regprocedure,
       E'(unnest\\(array\\[[^\\]]*)\\]\\) kind',
       E'\\1, ''closed_day_work'']) kind'),
      ('private.exception_visible(text)'::regprocedure,
       E'(\\n\\s*else false)',
       E'\n    when ''closed_day_work''          then private.has_permission(''dispatch.view'') or private.has_permission(''orders.view'')\\1'),
      ('private.exception_resolve_permission(text)'::regprocedure,
       E'(\\n\\s*end\\s*\\n\\$function\\$)',
       E'\n    when ''closed_day_work''          then ''dispatch.edit''\\1')) as t(fn, pattern, replacement)
  loop
    v_def := pg_get_functiondef(r.fn);
    if v_def like '%closed_day_work%' then
      raise exception '% already has the closed-day kind; nothing was changed.', r.fn;
    end if;
    if (select count(*) from regexp_matches(v_def, r.pattern, 'g')) <> 1 then
      raise exception 'The text of % is not as expected; nothing was changed.', r.fn;
    end if;
    v_new := regexp_replace(v_def, r.pattern, r.replacement);
    execute v_new;
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- 11. Demo sample: one closure on the first suggested holiday more than three weeks ahead with no work on it, and one
--     sample order booked on it "before the closure" (a load and its date), so the Command Center shows "Scheduled on a
--     closed day" in every demo (owner 2026-11-28, demo parity). Never touches closures or orders people added.
-- -----------------------------------------------------------------------------
create or replace function public.demo_closed_day_sample()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo   uuid := private.demo_owner_company();
  v_marker constant text := 'Booked before the closed day (sample)';
  v_today  date;
  v_year   integer;
  v_h      record;
  v_cd     public.closed_days%rowtype;
  v_old    uuid;
  v_src    uuid;
  v_new    uuid;
  v_r      jsonb;
  v_added  integer := 0;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  v_today := private.business_today(v_demo);
  -- The sample work reaches about two weeks ahead: a sample closure it is about to reach moves to a later holiday, so a
  -- refresh never schedules a sample on it; its sample order is canceled with it. Closures people added are never touched.
  for v_cd in select * from public.closed_days
               where company_id = v_demo and is_sample and removed_at is null and day between v_today and v_today + 21 loop
    for v_old in select o.id from public.orders o
                  where o.company_id = v_demo and o.project_name = v_marker and o.created_at >= v_cd.created_at
                    and o.status not in ('canceled', 'completed') loop
      begin
        perform public.set_order_status(v_old, 'canceled', 'Sample moved with the sample closed day', null);
      exception when others then
        null; -- a person changed it (for example a ticket on it): it stays as it is
      end;
    end loop;
    update public.closed_days set removed_at = now(), removed_by = auth.uid() where id = v_cd.id;
  end loop;

  select * into v_cd from public.closed_days
   where company_id = v_demo and is_sample and removed_at is null and day > v_today + 21 order by day limit 1;
  if not found then
    v_year := extract(year from v_today)::int;
    select h.* into v_h
      from (select * from private.us_holidays(v_year) union all select * from private.us_holidays(v_year + 1)) h
     where h.day > v_today + 21
       and not exists (select 1 from public.closed_days c where c.company_id = v_demo and c.day = h.day and c.removed_at is null)
       and not exists (select 1 from public.orders o where o.company_id = v_demo and o.status not in ('canceled', 'completed')
                        and (o.scheduled_start = h.day or o.scheduled_end = h.day))
       and not exists (select 1 from public.order_loads l where l.company_id = v_demo and l.status = 'planned' and l.load_date = h.day)
     order by h.day
     limit 1;
    if v_h.day is null then
      return 0;
    end if;
    insert into public.closed_days (company_id, day, name, holiday_key, is_sample)
    values (v_demo, v_h.day, v_h.name, v_h.holiday_key, true)
    returning * into v_cd;
    perform private.log_event('closed_day.added', 'closed_day', v_cd.id,
      format('Closed day added: %s, %s (company-wide, demo sample)', v_h.name, to_char(v_h.day, 'FMDy Mon FMDD, YYYY')),
      jsonb_build_object('day', v_h.day, 'name', v_h.name, 'sample', true));
    v_added := 1;
  end if;

  -- Work already booked on the closed day, once per sample closure: a copy of one of the demo's settled orders through
  -- the real paths (Repeat this order, confirm, schedule, plan a load), as if booked before the day was closed. The
  -- closed-day check lets it through for this transaction only (taviron.closed_day_reason with the owner's permission);
  -- nothing is kept, so the Command Center lists it until someone moves it or keeps it.
  if not exists (select 1 from public.orders o where o.company_id = v_demo and o.project_name = v_marker and o.created_at >= v_cd.created_at) then
    select o.id into v_src
      from public.orders o
      join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
     where o.company_id = v_demo
       and o.status in ('confirmed', 'scheduled', 'dispatched', 'in_progress', 'completed')
       and o.site_line1 <> '' and o.project_name <> v_marker and not c.po_required
       and private.repeat_source_problem(o) is null
       and not exists (select 1 from private.credit_holds(v_demo, array[o.customer_id]))
       and exists (select 1 from public.order_lines l where l.order_id = o.id and l.company_id = o.company_id
                    and l.calc_method = 'per_unit' and l.unit_rate_cents > 0)
     order by o.order_number
     limit 1;
    if v_src is not null then
      begin
        perform set_config('taviron.closed_day_reason', 'Demo sample: booked before the closed day', true);
        v_r := public.repeat_order(v_src, array[v_cd.day]);
        v_new := (v_r -> 'orders' -> 0 ->> 'order_id')::uuid;
        update public.orders set project_name = v_marker where id = v_new and company_id = v_demo;
        perform public.set_order_status(v_new, 'confirmed', '', null);
        perform public.update_order_schedule(v_new, null, jsonb_build_object('scheduled_start', v_cd.day, 'scheduled_end', v_cd.day));
        perform public.set_order_status(v_new, 'scheduled', '', null);
        perform public.save_order_load(jsonb_build_object('order_id', v_new, 'load_date', v_cd.day, 'start_time', '07:00', 'end_time', '09:00'));
        perform set_config('taviron.closed_day_reason', '', true);
        v_added := v_added + 1;
      exception when others then
        -- Left out, as a person would be refused (for example a price still to be checked); the closure stays.
        perform set_config('taviron.closed_day_reason', '', true);
      end;
    end if;
  end if;
  return v_added;
end;
$$;
revoke all on function public.demo_closed_day_sample() from public, anon;
grant execute on function public.demo_closed_day_sample() to authenticated;

notify pgrst, 'reload schema';

-- -----------------------------------------------------------------------------
-- Verification
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from public.companies c where not exists (
       select 1 from public.role_permissions rp where rp.company_id = c.id and rp.role = 'owner' and rp.permission = 'dispatch.closed_days')) then
    raise exception 'Every company''s owner role should hold dispatch.closed_days';
  end if;
  if private.exception_resolve_permission('closed_day_work') is distinct from 'dispatch.edit'
     or pg_get_functiondef('private.visible_exception_kinds()'::regprocedure) not like '%''closed_day_work''%'
     or pg_get_functiondef('public.exception_assignee_options()'::regprocedure) not like '%''closed_day_work''%'
     or pg_get_functiondef('private.exception_visible(text)'::regprocedure) not like '%''closed_day_work''%'
     or pg_get_functiondef('private.operational_exceptions_all(uuid)'::regprocedure) not like '%''closed_day_work:''%' then
    raise exception 'The closed-day kind was not added everywhere.';
  end if;
  if (select array_agg(day order by day) from private.us_holidays(2026))
     is distinct from array['2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-07-04', '2026-09-07',
                            '2026-10-12', '2026-11-11', '2026-11-26', '2026-11-27', '2026-12-24', '2026-12-25']::date[] then
    raise exception 'The 2026 holiday dates are wrong.';
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.prosecdef
      and p.proname in ('closed_day_load_check', 'closed_day_order_check', 'closed_day_assignment_check', 'closed_day_booking_check',
                        'closed_day_affected', 'closed_day_suggestions', 'closed_days_add', 'closed_day_remove', 'keep_closed_day',
                        'repeat_order', 'repeat_order_closed_day', 'portal_booking_state', 'demo_closed_day_sample',
                        'operational_exceptions_all', 'exception_assignee_options')
      and not (coalesce(p.proconfig, '{}') @> array['search_path=""'])) then
    raise exception 'A security definer function does not pin its search path.';
  end if;
end;
$$;
