-- =============================================================================
-- End-of-day close-out (EOD1, owner decisions 2026-11-28, all the recommended option; master plan §12).
--
-- 1. The checklist is derived on every read from the records that already exist; nothing is copied or stored as a
--    second list. For one dispatch base and one day (private.close_out_items):
--      * no_ticket      loads of the day that ran (a truck was assigned, or a ticket was voided) and were delivered (the
--                       planned end passed, the order is completed, or the driver tapped Left at the site or a delivery
--                       stop) without a live delivery ticket (the same rule as the Command Center's missing tickets);
--      * ticket_review  current tickets of the base still submitted or flagged, delivered on or before the day;
--      * not_released   trucks for the day (truck-day slots) of the day with an active assignment and no release;
--      * breakdown      driver breakdown reports of the base not resolved (open or acknowledged), sent by the day;
--      * no_truck       orders of the base with planned loads the next day and no truck assigned, one line per order.
-- 2. public.close_out_carries: "Carry over" an item with a short note (3 to 300 characters), recorded with who and when
--    and in the history (audit_events, close_out.carried). An item carried over on an earlier day that is still open is
--    listed first the next day ("Carried over from ..."), until it is fixed or the next day is closed.
-- 3. public.close_outs: "Close today", once per base and day, only when every open item is carried over (or none is
--    left); who and when, in the history (close_out.closed). It never blocks drivers, tickets or billing: no trigger
--    reads these tables.
-- 4. Who: people with dispatch (dispatch.edit) or ticket review (tickets.review) permission, at the bases they work at
--    (private.my_bases). Each base is closed separately.
-- 5. public.close_out_settings: the time the day should be closed by (default 7:00 PM, company time zone) and the time
--    the Command Center starts showing "Close today" (default 5:00 PM); settings.manage, recorded in the history.
-- 6. The reminder: once per company and day (private.close_out_reminders), when the set time has passed and a base with
--    work that day is not closed, the owners get one in-app alert (dispatch.day_not_closed, informational by default, so
--    its resolution sends nothing more). Run by the daily scheduled jobs (close_out_remind_cron, service role) and when a
--    member opens the Command Center or the close-out page (close_out_remind_check). Closing every such base resolves it.
-- 7. The end-of-day summary (B97, private.daily_summary) also says how many bases with work have not closed the day.
--
-- New tables carry company_id and RLS, and the read-only guard of an unpaid Taviron bill. Nothing is dropped or
-- deleted. Works with the code before it (the app reads the new functions only where they exist).
-- Reversible: supabase/rollbacks/20261120026600_close_out.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Alert type for the reminder
-- -----------------------------------------------------------------------------
insert into public.alert_event_types (code, category, label, min_priority, default_priority, default_ack_scope, default_escalation_minutes) values
  ('dispatch.day_not_closed', 'dispatch', 'The day was not closed by the set time', 'informational', 'informational', 'any', 1440)
on conflict (code) do nothing;

-- -----------------------------------------------------------------------------
-- 2. Tables
-- -----------------------------------------------------------------------------
create table public.close_out_settings (
  company_id  uuid primary key default private.current_company_id() references public.companies (id),
  remind_at   time not null default '19:00',
  show_from   time not null default '17:00',
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  check (show_from <= remind_at)
);
alter table public.close_out_settings enable row level security;
create policy close_out_settings_read on public.close_out_settings for select to authenticated
  using (company_id = (select private.current_company_id()));
grant select on public.close_out_settings to authenticated;

create table public.close_outs (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default private.current_company_id() references public.companies (id),
  base_id     uuid not null,
  day         date not null,
  carried     integer not null default 0 check (carried >= 0),
  closed_by   uuid default auth.uid() references auth.users (id) on delete set null,
  closed_at   timestamptz not null default now(),
  unique (company_id, base_id, day),
  foreign key (company_id, base_id) references public.dispatch_bases (company_id, id)
);
alter table public.close_outs enable row level security;
create policy close_outs_read on public.close_outs for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('dispatch.view')) or (select private.has_permission('tickets.view'))
              or (select private.has_permission('settings.manage'))));
grant select on public.close_outs to authenticated;
-- Base-limited people read only their own bases' rows (as the other base-limited tables).
create policy close_outs_base_access on public.close_outs as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or base_id = any (coalesce((select private.my_bases()), '{}')));

create table public.close_out_carries (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null default private.current_company_id() references public.companies (id),
  base_id     uuid not null,
  day         date not null,
  item_key    text not null check (item_key ~ '^[a-z_]+:[A-Za-z0-9:-]{1,120}$'),
  kind        text not null check (kind in ('no_ticket', 'ticket_review', 'not_released', 'breakdown', 'no_truck')),
  label       text not null default '' check (length(label) <= 200),
  note        text not null check (length(btrim(note)) between 3 and 300),
  carried_by  uuid default auth.uid() references auth.users (id) on delete set null,
  carried_at  timestamptz not null default now(),
  unique (company_id, base_id, day, item_key),
  foreign key (company_id, base_id) references public.dispatch_bases (company_id, id)
);
create index close_out_carries_recent on public.close_out_carries (company_id, base_id, day);
alter table public.close_out_carries enable row level security;
create policy close_out_carries_read on public.close_out_carries for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('dispatch.view')) or (select private.has_permission('tickets.view'))
              or (select private.has_permission('settings.manage'))));
grant select on public.close_out_carries to authenticated;
-- Base-limited people read only their own bases' rows (as the other base-limited tables).
create policy close_out_carries_base_access on public.close_out_carries as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or base_id = any (coalesce((select private.my_bases()), '{}')));

-- One reminder per company and day (internal: never read by the app).
create table private.close_out_reminders (
  company_id  uuid not null references public.companies (id),
  day         date not null,
  bases       text[] not null default '{}',
  alert_id    uuid,
  created_at  timestamptz not null default now(),
  primary key (company_id, day)
);
revoke all on private.close_out_reminders from public, anon, authenticated;

-- The read-only guard of an unpaid Taviron bill (PAY1) on the new company tables.
select private.billing_guard_attach();

-- -----------------------------------------------------------------------------
-- 3. Helpers (internal)
-- -----------------------------------------------------------------------------

-- The company's close-out times, with the defaults when nothing was saved.
create or replace function private.close_out_times(p_company uuid)
returns table (remind_at time, show_from time)
language sql
stable
set search_path = ''
as $$
  select coalesce(s.remind_at, '19:00'::time), coalesce(s.show_from, '17:00'::time)
    from (select 1) x
    left join public.close_out_settings s on s.company_id = p_company;
$$;
revoke all on function private.close_out_times(uuid) from public, anon, authenticated;

-- dispatch.edit or tickets.review (owner decision 2026-11-28).
create or replace function private.close_out_allowed()
returns boolean
language sql
stable
set search_path = ''
as $$
  select private.has_permission('dispatch.edit') or private.has_permission('tickets.review');
$$;
revoke all on function private.close_out_allowed() from public, anon, authenticated;

-- The caller's active bases (all of them for owners and people without base limits), default base first.
create or replace function private.close_out_bases(p_company uuid)
returns table (id uuid, name text, is_default boolean)
language sql
stable
set search_path = ''
as $$
  select b.id, b.name, b.is_default
    from public.dispatch_bases b
   where b.company_id = p_company and b.active
     and (private.base_unrestricted() or b.id = any (coalesce(private.my_bases(), '{}')))
   order by b.is_default desc, b.name, b.id;
$$;
revoke all on function private.close_out_bases(uuid) from public, anon, authenticated;

-- The open items of one base and day, from the records themselves.
create or replace function private.close_out_items(p_company uuid, p_base uuid, p_day date)
returns table (item_key text, kind text, sort_at timestamptz, order_id uuid, order_number text, customer_name text,
               load_id uuid, load_number integer, load_date date, ticket_id uuid, ticket_number text, report_id uuid,
               unit_number text, details jsonb)
language sql
stable
set search_path = ''
as $$
  -- Delivered without a ticket: the Command Center's missing-ticket rule (a due load without a live ticket that a
  -- truck ran), for the day, plus loads whose driver already tapped Left at the site or a delivery stop.
  (select 'no_ticket:' || b.load_id, 'no_ticket', b.ends_at, b.order_id, b.order_number, b.customer_name,
          b.load_id, b.load_number, b.load_date, null::uuid, null::text, null::uuid, tr.unit_number,
          jsonb_build_object('voided_numbers', to_jsonb(b.voided_numbers), 'assigned', b.assignment_id is not null,
                             'left_site', not b.is_due)
     from public.billing_load_status b
     join public.orders o on o.id = b.order_id and o.company_id = b.company_id
     left join public.trucks tr on tr.id = b.truck_id and tr.company_id = b.company_id
    where b.company_id = p_company and o.base_id = p_base and b.load_date = p_day and b.live_count = 0
      and (b.assignment_id is not null or b.voided_numbers is not null)
      and (b.is_due or exists (select 1 from public.load_stop_times st
                                where st.load_id = b.load_id and st.company_id = b.company_id
                                  and st.departed_at is not null and st.stop <> 'pickup')))
  union all
  -- Tickets waiting for review (current revisions), delivered on or before the day.
  (select 'ticket_review:' || t.ticket_number, 'ticket_review', t.created_at, t.order_id, t.snapshot ->> 'order_number',
          t.snapshot ->> 'customer_name', t.load_id, (t.snapshot ->> 'load_number')::int, (t.snapshot ->> 'load_date')::date,
          t.id, t.ticket_number, null::uuid, t.snapshot ->> 'truck_unit',
          jsonb_build_object('status', t.status)
     from public.delivery_tickets t
     join public.orders o on o.id = t.order_id and o.company_id = t.company_id
    where t.company_id = p_company and o.base_id = p_base and t.status in ('submitted', 'needs_review')
      and (t.delivered_at at time zone private.business_timezone(p_company))::date <= p_day)
  union all
  -- Trucks for the day not released yet.
  (select 'not_released:' || l.id, 'not_released', l.starts_at, o.id, o.order_number, c.name,
          l.id, l.load_number, l.load_date, null::uuid, null::text, null::uuid, tr.unit_number,
          jsonb_build_object('start_time', to_char(l.start_time, 'HH24:MI'), 'driver_name',
                             coalesce(private.demo_person_name(p_company, d.user_id), nullif(btrim(d.name), '')))
     from public.order_loads l
     join public.orders o on o.id = l.order_id and o.company_id = l.company_id
     join public.dispatch_assignments a on a.load_id = l.id and a.company_id = l.company_id and a.status = 'active'
     left join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
     left join public.trucks tr on tr.id = a.truck_id and tr.company_id = a.company_id
     left join public.drivers d on d.id = a.driver_id and d.company_id = a.company_id
    where l.company_id = p_company and o.base_id = p_base and l.load_date = p_day and l.status = 'planned'
      and o.job_type = 'truck_day' and l.released_at is null
      and o.status in ('scheduled', 'dispatched', 'in_progress', 'partially_completed', 'completed'))
  union all
  -- Breakdowns the drivers reported, not resolved.
  (select 'breakdown:' || r.id, 'breakdown', r.created_at, r.order_id, r.snapshot ->> 'order_number', r.snapshot ->> 'customer_name',
          r.load_id, (r.snapshot ->> 'load_number')::int, (r.snapshot ->> 'load_date')::date, null::uuid, null::text, r.id,
          case r.equipment when 'truck' then r.snapshot ->> 'truck_unit' when 'trailer' then r.snapshot ->> 'trailer_unit' end,
          jsonb_build_object('equipment', r.equipment, 'status', r.status, 'driver_name', r.snapshot ->> 'driver_name',
                             'description', left(r.description, 200))
     from public.field_reports r
     join public.orders o on o.id = r.order_id and o.company_id = r.company_id
    where r.company_id = p_company and o.base_id = p_base and r.kind = 'breakdown' and r.status in ('open', 'acknowledged')
      and (r.created_at at time zone private.business_timezone(p_company))::date <= p_day)
  union all
  -- The next day's orders with loads that have no truck, one line per order.
  (select 'no_truck:' || o.id || ':' || (p_day + 1), 'no_truck', min(l.starts_at), o.id, o.order_number, min(c.name),
          (array_agg(l.id order by l.starts_at, l.load_number))[1], null::int, p_day + 1, null::uuid, null::text, null::uuid, null::text,
          jsonb_build_object('load_numbers', to_jsonb(array_agg(l.load_number order by l.load_number)),
                             'first_start', to_char(min(l.start_time), 'HH24:MI'))
     from public.order_loads l
     join public.orders o on o.id = l.order_id and o.company_id = l.company_id
     left join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
    where l.company_id = p_company and o.base_id = p_base and l.load_date = p_day + 1 and l.status = 'planned'
      and o.status in ('scheduled', 'dispatched', 'in_progress', 'partially_completed')
      and not exists (select 1 from public.dispatch_assignments a
                       where a.load_id = l.id and a.company_id = l.company_id and a.status = 'active')
    group by o.id, o.order_number);
$$;
revoke all on function private.close_out_items(uuid, uuid, date) from public, anon, authenticated;

-- The day's list: the day's items plus items carried over on one of the 14 days before that are still open (listed
-- first), each with its carry-over for this day, if any.
create or replace function private.close_out_list(p_company uuid, p_base uuid, p_day date)
returns table (item_key text, kind text, sort_at timestamptz, order_id uuid, order_number text, customer_name text,
               load_id uuid, load_number integer, load_date date, ticket_id uuid, ticket_number text, report_id uuid,
               unit_number text, details jsonb,
               carried_from date, carried_from_note text, carried_from_by uuid,
               carry_note text, carried_by uuid, carried_at timestamptz)
language sql
stable
set search_path = ''
as $$
  with earlier as (
    select distinct on (c.item_key) c.item_key, c.day, c.note, c.carried_by
      from public.close_out_carries c
     where c.company_id = p_company and c.base_id = p_base and c.day < p_day and c.day >= p_day - 14
     order by c.item_key, c.day desc
  ), earlier_items as (
    select i.*
      from (select distinct e.day from earlier e) d
      cross join lateral private.close_out_items(p_company, p_base, d.day) i
     where exists (select 1 from earlier e where e.day = d.day and e.item_key = i.item_key)
  ), merged as (
    select distinct on (x.item_key) x.item_key, x.kind, x.sort_at, x.order_id, x.order_number, x.customer_name, x.load_id,
           x.load_number, x.load_date, x.ticket_id, x.ticket_number, x.report_id, x.unit_number, x.details
      from (select i.*, 1 as src from private.close_out_items(p_company, p_base, p_day) i
            union all
            select e.*, 2 from earlier_items e) x
     order by x.item_key, x.src
  )
  select m.*, e.day, e.note, e.carried_by, c.note, c.carried_by, c.carried_at
    from merged m
    left join earlier e on e.item_key = m.item_key
    left join public.close_out_carries c
      on c.company_id = p_company and c.base_id = p_base and c.day = p_day and c.item_key = m.item_key;
$$;
revoke all on function private.close_out_list(uuid, uuid, date) from public, anon, authenticated;

-- A person's shown name (the demo persona in a demo company).
create or replace function private.close_out_person(p_company uuid, p_user uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select case when p_user is null then null else coalesce(private.demo_person_name(p_company, p_user),
    (select coalesce(nullif(btrim(p.full_name), ''), 'Unnamed user') from public.profiles p where p.id = p_user), 'Unnamed user') end;
$$;
revoke all on function private.close_out_person(uuid, uuid) from public, anon, authenticated;

-- Bases (active) that had planned loads on the day and are not closed for it.
create or replace function private.close_out_unclosed(p_company uuid, p_day date)
returns table (base_id uuid, name text)
language sql
stable
set search_path = ''
as $$
  select b.id, b.name
    from public.dispatch_bases b
   where b.company_id = p_company and b.active
     and exists (select 1 from public.order_loads l join public.orders o on o.id = l.order_id and o.company_id = l.company_id
                  where l.company_id = p_company and o.base_id = b.id and l.load_date = p_day and l.status = 'planned')
     and not exists (select 1 from public.close_outs c where c.company_id = p_company and c.base_id = b.id and c.day = p_day)
   order by b.is_default desc, b.name;
$$;
revoke all on function private.close_out_unclosed(uuid, date) from public, anon, authenticated;

-- Checks shared by the functions below: permission, a base of the caller, a day from 14 days back to today.
create or replace function private.close_out_scope(p_base uuid, p_day date)
returns table (company_id uuid, base_id uuid, base_name text, day date, today date)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_today   date;
  v_base    uuid;
  v_name    text;
begin
  if not private.close_out_allowed() then
    raise exception 'You do not have permission to close the day (dispatch or ticket review).' using errcode = '42501';
  end if;
  v_today := private.business_today(v_company);
  if p_day is not null and (p_day > v_today or p_day < v_today - 14) then
    raise exception 'Choose today or one of the 14 days before it.' using errcode = '22023';
  end if;
  if p_base is null then
    select b.id, b.name into v_base, v_name from private.close_out_bases(v_company) b limit 1;
  else
    select b.id, b.name into v_base, v_name from private.close_out_bases(v_company) b where b.id = p_base;
  end if;
  if v_base is null then
    raise exception 'Base not found.' using errcode = 'P0002';
  end if;
  return query select v_company, v_base, v_name, coalesce(p_day, v_today), v_today;
end;
$$;
revoke all on function private.close_out_scope(uuid, date) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 4. The page: the day's list for one base, carry over, close
-- -----------------------------------------------------------------------------
create or replace function public.close_out_state(p_day date default null, p_base uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v       record;
  v_tz    text;
  v_items jsonb;
  v_close public.close_outs%rowtype;
  v_times record;
begin
  select * into v from private.close_out_scope(p_base, p_day);
  v_tz := private.business_timezone(v.company_id);
  select * into v_times from private.close_out_times(v.company_id);
  select coalesce(jsonb_agg(jsonb_build_object(
           'key', l.item_key, 'kind', l.kind, 'since', l.sort_at, 'order_id', l.order_id, 'order_number', l.order_number,
           'customer_name', l.customer_name, 'load_id', l.load_id, 'load_number', l.load_number, 'load_date', l.load_date,
           'ticket_id', l.ticket_id, 'ticket_number', l.ticket_number, 'report_id', l.report_id, 'unit_number', l.unit_number,
           'details', l.details,
           'carried_from', case when l.carried_from is not null then jsonb_build_object(
              'day', l.carried_from, 'note', l.carried_from_note, 'by', private.close_out_person(v.company_id, l.carried_from_by)) end,
           'carried', case when l.carried_at is not null then jsonb_build_object(
              'note', l.carry_note, 'by', private.close_out_person(v.company_id, l.carried_by), 'at', l.carried_at) end)
                            order by (l.carried_from is null), array_position(array['no_ticket', 'ticket_review', 'not_released', 'breakdown', 'no_truck'], l.kind),
                                     l.sort_at nulls last, l.item_key), '[]'::jsonb)
    into v_items
    from private.close_out_list(v.company_id, v.base_id, v.day) l;
  select * into v_close from public.close_outs c where c.company_id = v.company_id and c.base_id = v.base_id and c.day = v.day;
  return jsonb_build_object(
    'day', v.day, 'today', v.today, 'timezone', v_tz,
    'now_local', to_char(now() at time zone v_tz, 'HH24:MI'),
    'remind_at', to_char(date '2000-01-01' + v_times.remind_at, 'HH24:MI'), 'show_from', to_char(date '2000-01-01' + v_times.show_from, 'HH24:MI'),
    'base', jsonb_build_object('id', v.base_id, 'name', v.base_name),
    'bases', (select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name,
                'closed', exists (select 1 from public.close_outs c where c.company_id = v.company_id and c.base_id = b.id and c.day = v.day))), '[]'::jsonb)
                from private.close_out_bases(v.company_id) b),
    'closed', case when v_close.id is not null then jsonb_build_object(
                'by', private.close_out_person(v.company_id, v_close.closed_by), 'at', v_close.closed_at, 'carried', v_close.carried) end,
    'items', v_items,
    'open', (select count(*) from jsonb_array_elements(v_items) x where x -> 'carried' = 'null'::jsonb or x -> 'carried' is null));
end;
$$;
revoke all on function public.close_out_state(date, uuid) from public, anon;
grant execute on function public.close_out_state(date, uuid) to authenticated;

-- Carry one open item over to the next day, with a short note (recorded; once per item, base and day).
create or replace function public.close_out_carry(p_base uuid, p_day date, p_item_key text, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v       record;
  i       record;
  v_note  text := btrim(coalesce(p_note, ''));
  v_label text;
  v_id    uuid;
begin
  select * into v from private.close_out_scope(p_base, p_day);
  if p_day is null then
    raise exception 'Choose the day.' using errcode = '22023';
  end if;
  if length(v_note) < 3 then
    raise exception 'Add a short note: why it waits, and who picks it up.' using errcode = '22023';
  end if;
  if length(v_note) > 300 then
    raise exception 'Keep the note to 300 characters.' using errcode = '22023';
  end if;
  select * into i from private.close_out_list(v.company_id, v.base_id, v.day) l where l.item_key = p_item_key;
  if not found then
    raise exception 'That item is no longer open. Refresh the list.' using errcode = 'P0002';
  end if;
  select c.id into v_id from public.close_out_carries c
   where c.company_id = v.company_id and c.base_id = v.base_id and c.day = v.day and c.item_key = p_item_key;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'carried', false);
  end if;
  v_label := left(concat_ws(' ',
    case i.kind when 'no_ticket' then 'Delivered without a ticket:' when 'ticket_review' then 'Ticket waiting for review:'
                when 'not_released' then 'Truck not released:' when 'breakdown' then 'Open breakdown:'
                else 'Tomorrow without a truck:' end,
    coalesce('ticket ' || i.ticket_number, i.order_number || coalesce(' load ' || i.load_number, ''), 'unit ' || i.unit_number)), 200);
  insert into public.close_out_carries (company_id, base_id, day, item_key, kind, label, note)
  values (v.company_id, v.base_id, v.day, p_item_key, i.kind, v_label, private.clean_text(v_note, 300, 'Note'))
  on conflict (company_id, base_id, day, item_key) do nothing
  returning id into v_id;
  if v_id is null then
    return jsonb_build_object('carried', false);
  end if;
  perform private.log_event('close_out.carried', 'close_out_carry', v_id,
    format('Carried over to the next day (%s, %s): %s. Note: %s', v.base_name, to_char(v.day, 'FMDy Mon FMDD, YYYY'), v_label, v_note),
    jsonb_build_object('base_id', v.base_id, 'day', v.day, 'item_key', p_item_key, 'kind', i.kind, 'note', v_note));
  return jsonb_build_object('id', v_id, 'carried', true);
end;
$$;
revoke all on function public.close_out_carry(uuid, date, text, text) from public, anon;
grant execute on function public.close_out_carry(uuid, date, text, text) to authenticated;

-- Close the day at one base: only when every open item is carried over. Once per base and day.
create or replace function public.close_out_close(p_base uuid, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v        record;
  v_open   integer;
  v_carry  integer;
  v_id     uuid;
  v_at     timestamptz;
begin
  select * into v from private.close_out_scope(p_base, p_day);
  if p_day is null then
    raise exception 'Choose the day.' using errcode = '22023';
  end if;
  select c.id, c.closed_at into v_id, v_at from public.close_outs c
   where c.company_id = v.company_id and c.base_id = v.base_id and c.day = v.day;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'closed_at', v_at, 'closed', false);
  end if;
  select count(*) filter (where l.carried_at is null), count(*) filter (where l.carried_at is not null)
    into v_open, v_carry
    from private.close_out_list(v.company_id, v.base_id, v.day) l;
  if v_open > 0 then
    raise exception 'Fix or carry over the % open item% first.', v_open, case when v_open = 1 then '' else 's' end
      using errcode = '22023', hint = 'close_out_open';
  end if;
  insert into public.close_outs (company_id, base_id, day, carried)
  values (v.company_id, v.base_id, v.day, v_carry)
  on conflict (company_id, base_id, day) do nothing
  returning id, closed_at into v_id, v_at;
  if v_id is null then
    return jsonb_build_object('closed', false);
  end if;
  perform private.log_event('close_out.closed', 'close_out', v_id,
    format('Day closed: %s, %s (%s carried over)', v.base_name, to_char(v.day, 'FMDy Mon FMDD, YYYY'), v_carry),
    jsonb_build_object('base_id', v.base_id, 'day', v.day, 'carried', v_carry));
  -- Every base with work that day closed: the reminder, if one went out, is resolved (informational: nothing is sent).
  if not exists (select 1 from private.close_out_unclosed(v.company_id, v.day)) then
    perform private.comm_resolve_alert(v.company_id, 'dispatch.day_not_closed', v.day::text, 'Closed');
  end if;
  return jsonb_build_object('id', v_id, 'closed_at', v_at, 'closed', true);
end;
$$;
revoke all on function public.close_out_close(uuid, date) from public, anon;
grant execute on function public.close_out_close(uuid, date) to authenticated;

-- The Command Center's "Close today" row: today's state per base of the caller, or null without the permission.
create or replace function public.close_out_glance()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
  v_tz      text;
  v_today   date;
  v_times   record;
begin
  if v_company is null or not private.close_out_allowed() then
    return null;
  end if;
  v_tz := private.business_timezone(v_company);
  v_today := private.business_today(v_company);
  select * into v_times from private.close_out_times(v_company);
  return jsonb_build_object(
    'today', v_today, 'now_local', to_char(now() at time zone v_tz, 'HH24:MI'),
    'remind_at', to_char(date '2000-01-01' + v_times.remind_at, 'HH24:MI'), 'show_from', to_char(date '2000-01-01' + v_times.show_from, 'HH24:MI'),
    'bases', (select coalesce(jsonb_agg(jsonb_build_object(
                'id', b.id, 'name', b.name,
                'closed', exists (select 1 from public.close_outs c where c.company_id = v_company and c.base_id = b.id and c.day = v_today),
                'open', (select count(*) from private.close_out_list(v_company, b.id, v_today) l where l.carried_at is null))), '[]'::jsonb)
                from private.close_out_bases(v_company) b));
end;
$$;
revoke all on function public.close_out_glance() from public, anon;
grant execute on function public.close_out_glance() to authenticated;

-- -----------------------------------------------------------------------------
-- 5. Settings (settings.manage)
-- -----------------------------------------------------------------------------
create or replace function public.save_close_out_settings(p_remind_at time, p_show_from time)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('settings.manage');
  if p_remind_at is null or p_show_from is null then
    raise exception 'Choose both times.' using errcode = '22023';
  end if;
  if p_show_from > p_remind_at then
    raise exception 'Show "Close today" on the Command Center at or before the time the day should be closed by.' using errcode = '22023';
  end if;
  insert into public.close_out_settings (company_id, remind_at, show_from, updated_by, updated_at)
  values (v_company, to_char(date '2000-01-01' + p_remind_at, 'HH24:MI')::time, to_char(date '2000-01-01' + p_show_from, 'HH24:MI')::time, auth.uid(), now())
  on conflict (company_id) do update set remind_at = excluded.remind_at, show_from = excluded.show_from,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  perform private.log_event('close_out.settings_saved', 'company', v_company,
    format('End of day: close by %s, show "Close today" from %s', to_char(date '2000-01-01' + p_remind_at, 'FMHH12:MI AM'), to_char(date '2000-01-01' + p_show_from, 'FMHH12:MI AM')),
    jsonb_build_object('remind_at', to_char(date '2000-01-01' + p_remind_at, 'HH24:MI'), 'show_from', to_char(date '2000-01-01' + p_show_from, 'HH24:MI')));
  return jsonb_build_object('remind_at', to_char(date '2000-01-01' + p_remind_at, 'HH24:MI'), 'show_from', to_char(date '2000-01-01' + p_show_from, 'HH24:MI'));
end;
$$;
revoke all on function public.save_close_out_settings(time, time) from public, anon;
grant execute on function public.save_close_out_settings(time, time) to authenticated;

-- -----------------------------------------------------------------------------
-- 6. The reminder: once per company and day, to the owners
-- -----------------------------------------------------------------------------
create or replace function private.close_out_remind(p_company uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tz     text := private.business_timezone(p_company);
  v_today  date := private.business_today(p_company);
  v_local  timestamp := now() at time zone private.business_timezone(p_company);
  v_times  record;
  v_day    date;
  v_open   text[];
  v_total  integer;
  v_owners uuid[];
  v_id     uuid;
  v_n      integer := 0;
begin
  if not exists (select 1 from public.companies c where c.id = p_company and c.active) then
    return 0;
  end if;
  select * into v_times from private.close_out_times(p_company);
  -- Yesterday too: a daily job that runs after midnight still sends the evening's reminder (once).
  foreach v_day in array array[v_today - 1, v_today] loop
    continue when v_local < v_day + v_times.remind_at;
    continue when v_day < private.close_out_started();
    continue when exists (select 1 from private.close_out_reminders r where r.company_id = p_company and r.day = v_day);
    select array_agg(u.name) into v_open from private.close_out_unclosed(p_company, v_day) u;
    continue when v_open is null;
    insert into private.close_out_reminders (company_id, day, bases) values (p_company, v_day, v_open)
    on conflict (company_id, day) do nothing;
    continue when not found;
    select count(*) into v_total from public.dispatch_bases b where b.company_id = p_company and b.active;
    select coalesce(array_agg(distinct m.user_id), '{}') into v_owners
      from public.company_memberships m where m.company_id = p_company and m.active and m.role = 'owner';
    v_id := private.comm_raise_alert(p_company, 'dispatch.day_not_closed', v_day::text, 'close_out', null,
      left(format('%s was not closed by %s', to_char(v_day, 'FMDay, Mon FMDD'), to_char(date '2000-01-01' + v_times.remind_at, 'FMHH12:MI AM')), 200),
      left(case when v_total > 1 then format('Not closed at: %s. ', array_to_string(v_open, ', ')) else '' end
           || 'Open the close-out to see what is still open: fix it or carry it over with a note, then close the day.', 1000),
      '/close-out?day=' || v_day::text, v_owners);
    update private.close_out_reminders set alert_id = v_id where company_id = p_company and day = v_day;
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;
revoke all on function private.close_out_remind(uuid) from public, anon, authenticated;

-- The scheduled jobs (service role): every active company with work today or yesterday.
create or replace function public.close_out_remind_cron()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c       record;
  v_n     integer := 0;
  v_fail  integer := 0;
begin
  for c in select co.id from public.companies co
            where co.active and exists (select 1 from public.order_loads l where l.company_id = co.id and l.status = 'planned'
                                         and l.load_date between private.business_today(co.id) - 1 and private.business_today(co.id)) loop
    begin
      v_n := v_n + private.close_out_remind(c.id);
    exception when others then
      v_fail := v_fail + 1; -- one company's problem never stops the others; the next run tries again
    end;
  end loop;
  return jsonb_build_object('reminders', v_n, 'failed', v_fail);
end;
$$;
revoke all on function public.close_out_remind_cron() from public, anon, authenticated;
grant execute on function public.close_out_remind_cron() to service_role;

-- When a member opens the Command Center or the close-out page: the same check for the caller's company only.
create or replace function public.close_out_remind_check()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
begin
  if v_company is null or not (private.close_out_allowed() or private.has_permission('dispatch.view') or private.has_permission('tickets.view')) then
    return 0;
  end if;
  return private.close_out_remind(v_company);
end;
$$;
revoke all on function public.close_out_remind_check() from public, anon;
grant execute on function public.close_out_remind_check() to authenticated;

-- -----------------------------------------------------------------------------
-- 7. End-of-day summary (B97): bases with work that have not closed the day. Latest definition: 20261120004200;
--    'close_out' added (counts only).
-- -----------------------------------------------------------------------------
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
  ), worked as (
    select b.id from public.dispatch_bases b
     where b.company_id = p_company and b.active
       and exists (select 1 from public.order_loads l join public.orders o on o.id = l.order_id and o.company_id = l.company_id
                    where l.company_id = p_company and o.base_id = b.id and l.load_date = p_day and l.status = 'planned')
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
    'tomorrow_without_truck', (select count(*) from tomorrow_loads tl where tl.id not in (select load_id from assigned)),
    -- EOD1 (20261120026600): bases with planned loads that day, and how many of them have not closed the day.
    'close_out', jsonb_build_object(
      'bases', (select count(*) from worked),
      'not_closed', (select count(*) from worked w
                      where not exists (select 1 from public.close_outs c where c.company_id = p_company and c.base_id = w.id and c.day = p_day)))
  );
$$;
revoke all on function private.daily_summary(uuid, date) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 8. Reminders count from the day this update was installed (UTC date): no reminder for a day before it.
-- -----------------------------------------------------------------------------
create table private.close_out_install (
  id       boolean primary key default true check (id),
  started  date not null
);
revoke all on private.close_out_install from public, anon, authenticated;
insert into private.close_out_install (started) values ((now() at time zone 'UTC')::date) on conflict (id) do nothing;

create or replace function private.close_out_started()
returns date
language sql
stable
set search_path = ''
as $$
  select coalesce((select i.started from private.close_out_install i), current_date);
$$;
revoke all on function private.close_out_started() from public, anon, authenticated;

notify pgrst, 'reload schema';

-- -----------------------------------------------------------------------------
-- Verification
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from public.alert_event_types where code = 'dispatch.day_not_closed') then
    raise exception 'The reminder alert type is missing.';
  end if;
  if (select count(*) from pg_trigger g where g.tgname = 'a_billing_read_only'
        and g.tgrelid in ('public.close_outs'::regclass, 'public.close_out_carries'::regclass, 'public.close_out_settings'::regclass)) <> 3 then
    raise exception 'The read-only guard is not attached to the new tables.';
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.prosecdef
      and p.proname in ('close_out_scope', 'close_out_state', 'close_out_carry', 'close_out_close', 'close_out_glance',
                        'save_close_out_settings', 'close_out_remind', 'close_out_remind_cron', 'close_out_remind_check', 'daily_summary')
      and not (coalesce(p.proconfig, '{}') @> array['search_path=""'])) then
    raise exception 'A security definer function does not pin its search path.';
  end if;
end;
$$;
