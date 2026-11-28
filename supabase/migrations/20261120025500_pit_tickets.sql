-- =============================================================================
-- Pit ticket matching (owner decisions 2026-11-28, master plan §12 PT1, asked question by question).
--
-- The office uploads a pit's (quarry's, plant's) ticket report as a spreadsheet for one of the company's pickup
-- locations, maps its columns once per pit (remembered), previews it and saves it. Taviron then compares the pit's
-- tickets with the company's own delivery tickets:
--   (1) spreadsheets first (CSV or Excel; the app reads the file, this database checks every row again);
--   (2) a match is the pit's ticket number equal to a ticket's paper / scale ticket number (both normalized: capitals,
--       letters and digits only, the same rule as ticket_ref_key), within the company, for the same load: the ticket's
--       order loads at that pit (or has no pickup recorded) and was delivered within a day of the pit's date
--       (private.pit_same_load; security review 2026-11-28). An equal number elsewhere is only a suggestion. Otherwise
--       Taviron only SUGGESTS likely pairs (same truck unit, same day, same unit, quantity within private.pit_suggest_tolerance()), and a
--       person confirms or rejects each one. Nothing is ever paired on a suggestion alone;
--   (3) nothing changes a ticket: a matched pair whose quantity (or unit) differs is listed in the office's ticket review
--       ("Pit says 22.4 t, driver entered 21.4 t"); the office corrects the ticket with the usual correction, or keeps
--       the ticket's figure with a note. A pit row with no ticket is "Hauled but not ticketed": Create ticket opens the
--       normal ticket entry pre-filled (the office confirms), or "Not ours" with a reason;
--   (4) a price column is the load's actual material cost. It is stored in its own table, readable ONLY through
--       private.pit_costs_ok() (FIN1 HOOK, below), and recorded only by someone who passes the same check.
--
-- Matching is DERIVED on every read (private.pit_ticket_states), never stored: a ticket entered, corrected or voided
-- later shows at once. Only people's decisions are stored (a confirmed pair, a rejected suggestion, "Not ours", "keep
-- the ticket's figure"), each with who and when, and audited (audit_events, entity 'pit_ticket').
--
--   * public.pit_file_layouts      the column layout remembered per pit (header text -> field).
--   * public.pit_ticket_uploads    one row per file (idempotent: the same file for the same pit is recorded once).
--   * public.pit_tickets           one row per pit ticket, unique per pit + normalized ticket number + date, so an
--                                  overlapping report never adds a row twice (the first upload's figures are kept).
--   * public.pit_ticket_prices     the price per unit from the file (cents). Read: private.pit_costs_ok() only.
--   * public.pit_ticket_rejections a suggestion (or a match) a person said is not this pit ticket.
--   Reading: tickets.review (the people who review tickets upload and match). Writing: the functions below only.
--
--   * public.pit_ticket_locations(), pit_ticket_upload(jsonb), pit_ticket_list(jsonb), pit_ticket_differences(text),
--     pit_ticket_confirm(uuid, uuid), pit_ticket_reject(uuid, uuid), pit_ticket_not_ours(uuid, text),
--     pit_ticket_not_ours_undo(uuid), pit_ticket_keep_difference(uuid, text), pit_ticket_for_entry(uuid).
--   * public.demo_pit_ticket_samples(): a fictional pit file in a demo company (demo owner only).
-- Additive (tables, functions, one index on delivery_tickets). Works with the code before and after it.
-- Reversible: supabase/rollbacks/20261120025500_pit_tickets.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Rules shared with the app (src/lib/tickets/pit.ts mirrors them; tests/db/pit-tickets.test.ts checks they agree)
-- -----------------------------------------------------------------------------

-- A ticket number as compared: capitals, letters and digits only ("t-1001 " = "T1001"), as ticket_ref_key.
create or replace function private.pit_key(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select regexp_replace(upper(coalesce(p_value, '')), '[^A-Z0-9]', '', 'g');
$$;

-- A truck unit as compared: lower case, letters and digits only ("T 12" = "t-12" = "T12"). The fleet keeps unit
-- numbers unique ignoring case and outer spaces; for a suggestion (never an action) inner spaces and dashes are ignored too.
create or replace function private.pit_truck_key(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select lower(regexp_replace(coalesce(p_value, ''), '[^A-Za-z0-9]', '', 'g'));
$$;

-- How close two quantities must be (as a share of the pit's quantity) for Taviron to SUGGEST a pair. A display aid for
-- suggestions only: it never pairs, changes or flags anything, and it is not a billing tolerance. 0.10 = 10 %.
create or replace function private.pit_suggest_tolerance()
returns numeric
language sql
immutable
set search_path = ''
as $$
  select 0.10::numeric;
$$;

-- =============================================================================
-- FIN1 HOOK (PT1 decision 4): who may see and record pit prices (the load's actual material cost).
-- PLACEHOLDER until FIN1 ("Costs and profit", branch fin1-costs-profit) is merged: today billing.view. At the merge,
-- change the body to private.has_permission('costs.view') (FIN1's permission) in a new migration; the app's mirror is
-- canSeePitCosts() in src/lib/tickets/pit.ts. Every read and write of pit prices goes through this one function.
-- =============================================================================
create or replace function private.pit_costs_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_permission('billing.view');
$$;
-- Read by the row policy of pit_ticket_prices, so signed-in people may call it (it only answers about the caller).
revoke all on function private.pit_costs_ok() from public, anon;
grant execute on function private.pit_costs_ok() to authenticated;

-- A pit file's unit as one of the company's units: its code, name or abbreviation, or a common way pits write it.
-- Null when it is none of them (the row is kept; the quantity is then never compared or suggested).
create or replace function private.pit_unit_code(p_company uuid, p_text text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  with t as (select trim(lower(regexp_replace(coalesce(p_text, ''), '[.\s]+', ' ', 'g'))) as v),
  syn as (
    select case
      when (select v from t) in ('t', 'tn', 'tns', 'ton', 'tons', 'st', 'short ton', 'short tons', 'net tons', 'net ton') then 'ton'
      when (select v from t) in ('cy', 'cyd', 'yd', 'yds', 'yd3', 'cu yd', 'cu yds', 'cubic yard', 'cubic yards', 'yards') then 'cu_yd'
      when (select v from t) in ('ld', 'lds', 'load', 'loads') then 'load'
    end as code)
  select u.code from public.units_of_measure u
   where u.company_id = p_company and u.active and (select v from t) <> ''
     and (u.code = (select code from syn) or lower(u.code) = (select v from t) or lower(u.label) = (select v from t)
          or lower(u.abbreviation) = (select v from t))
   order by (u.code = (select code from syn)) desc nulls last, u.sort_order
   limit 1;
$$;
revoke all on function private.pit_unit_code(uuid, text) from public, anon, authenticated;

-- Paper / scale ticket numbers as compared, for the exact match (an index, so matching never scans every ticket).
create index if not exists delivery_tickets_pit_ref
  on public.delivery_tickets (company_id, (regexp_replace(upper(external_reference), '[^A-Z0-9]', '', 'g')))
  where external_reference <> '' and status <> 'superseded';

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table if not exists public.pit_file_layouts (
  company_id  uuid not null references public.companies (id),
  location_id uuid not null,
  columns     jsonb not null default '{}'::jsonb check (jsonb_typeof(columns) = 'object'),
  updated_by  uuid references auth.users (id) on delete set null default auth.uid(),
  updated_at  timestamptz not null default now(),
  primary key (company_id, location_id),
  foreign key (company_id, location_id) references public.company_locations (company_id, id) on delete cascade
);

create table if not exists public.pit_ticket_uploads (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies (id),
  location_id  uuid not null,
  file_name    text not null default '' check (length(file_name) <= 200),
  file_sha256  text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  row_count    integer not null default 0 check (row_count >= 0),
  new_rows     integer not null default 0 check (new_rows >= 0),
  already_rows integer not null default 0 check (already_rows >= 0),
  changed_rows integer not null default 0 check (changed_rows >= 0),
  with_prices  boolean not null default false,
  is_sample    boolean not null default false,
  uploaded_by  uuid references auth.users (id) on delete set null default auth.uid(),
  uploaded_at  timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, location_id, file_sha256),
  foreign key (company_id, location_id) references public.company_locations (company_id, id) on delete cascade
);
create index if not exists pit_ticket_uploads_recent on public.pit_ticket_uploads (company_id, uploaded_at desc);

create table if not exists public.pit_tickets (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies (id),
  location_id     uuid not null,
  upload_id       uuid not null,
  row_number      integer not null check (row_number between 1 and 1000000),
  ticket_number   text not null check (length(trim(ticket_number)) between 1 and 40),
  ticket_key      text not null check (length(ticket_key) between 1 and 40),
  ticket_date     date not null,
  ticket_time     time,
  truck_text      text not null default '' check (length(truck_text) <= 40),
  truck_key       text not null default '' check (length(truck_key) <= 40),
  quantity        numeric(12, 3) not null check (quantity > 0 and quantity < 1000000),
  unit_text       text not null default '' check (length(unit_text) <= 30),
  unit_code       text,
  material_text   text not null default '' check (length(material_text) <= 120),
  -- A pair a person confirmed (the ticket number stays the same across corrections).
  confirmed_ticket_number text,
  confirmed_by    uuid references auth.users (id) on delete set null,
  confirmed_at    timestamptz,
  -- "Not ours", with the reason.
  not_ours_reason text not null default '' check (length(not_ours_reason) <= 300),
  not_ours_by     uuid references auth.users (id) on delete set null,
  not_ours_at     timestamptz,
  -- "Keep the ticket's figure" for a difference: the ticket's quantity and unit as kept. A later correction to another
  -- figure shows the difference again.
  kept_quantity   numeric(12, 3),
  kept_unit_code  text,
  kept_note       text not null default '' check (length(kept_note) <= 500),
  kept_by         uuid references auth.users (id) on delete set null,
  kept_at         timestamptz,
  created_at      timestamptz not null default now(),
  unique (company_id, id),
  unique (company_id, location_id, ticket_key, ticket_date),
  foreign key (company_id, location_id) references public.company_locations (company_id, id) on delete cascade,
  foreign key (company_id, upload_id) references public.pit_ticket_uploads (company_id, id) on delete cascade,
  foreign key (company_id, unit_code) references public.units_of_measure (company_id, code),
  constraint pit_tickets_confirmed check ((confirmed_ticket_number is null) = (confirmed_at is null)),
  constraint pit_tickets_not_ours check ((not_ours_at is null) = (length(trim(not_ours_reason)) = 0)),
  constraint pit_tickets_one_decision check (not (confirmed_at is not null and not_ours_at is not null)),
  constraint pit_tickets_kept check ((kept_at is null) = (kept_quantity is null))
);
create index if not exists pit_tickets_key on public.pit_tickets (company_id, ticket_key);
create index if not exists pit_tickets_day on public.pit_tickets (company_id, ticket_date desc);
create index if not exists pit_tickets_upload on public.pit_tickets (company_id, upload_id);
create index if not exists pit_tickets_confirmed_number on public.pit_tickets (company_id, confirmed_ticket_number) where confirmed_ticket_number is not null;

create table if not exists public.pit_ticket_prices (
  pit_ticket_id         uuid primary key,
  company_id            uuid not null references public.companies (id),
  price_per_unit_cents  bigint not null check (price_per_unit_cents >= 0 and price_per_unit_cents <= 100000000),
  recorded_by           uuid references auth.users (id) on delete set null default auth.uid(),
  recorded_at           timestamptz not null default now(),
  foreign key (company_id, pit_ticket_id) references public.pit_tickets (company_id, id) on delete cascade
);

create table if not exists public.pit_ticket_rejections (
  company_id    uuid not null references public.companies (id),
  pit_ticket_id uuid not null,
  ticket_number text not null,
  rejected_by   uuid references auth.users (id) on delete set null default auth.uid(),
  rejected_at   timestamptz not null default now(),
  primary key (pit_ticket_id, ticket_number),
  foreign key (company_id, pit_ticket_id) references public.pit_tickets (company_id, id) on delete cascade
);

-- Reading: the people who review tickets; prices also need the costs check. No client writes.
alter table public.pit_file_layouts enable row level security;
alter table public.pit_ticket_uploads enable row level security;
alter table public.pit_tickets enable row level security;
alter table public.pit_ticket_prices enable row level security;
alter table public.pit_ticket_rejections enable row level security;
revoke all on public.pit_file_layouts, public.pit_ticket_uploads, public.pit_tickets, public.pit_ticket_prices,
  public.pit_ticket_rejections from anon, authenticated;
grant select on public.pit_file_layouts, public.pit_ticket_uploads, public.pit_tickets, public.pit_ticket_prices,
  public.pit_ticket_rejections to authenticated;

drop policy if exists pit_file_layouts_read on public.pit_file_layouts;
create policy pit_file_layouts_read on public.pit_file_layouts for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('tickets.review')));
drop policy if exists pit_ticket_uploads_read on public.pit_ticket_uploads;
create policy pit_ticket_uploads_read on public.pit_ticket_uploads for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('tickets.review')));
drop policy if exists pit_tickets_read on public.pit_tickets;
create policy pit_tickets_read on public.pit_tickets for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('tickets.review')));
drop policy if exists pit_ticket_rejections_read on public.pit_ticket_rejections;
create policy pit_ticket_rejections_read on public.pit_ticket_rejections for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('tickets.review')));
-- FIN1 HOOK: prices only through private.pit_costs_ok().
drop policy if exists pit_ticket_prices_read on public.pit_ticket_prices;
create policy pit_ticket_prices_read on public.pit_ticket_prices for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('tickets.review'))
         and (select private.pit_costs_ok()));

-- The company guard every business table has (a row never moves to another company).
do $$
declare
  t text;
begin
  foreach t in array array['pit_file_layouts', 'pit_ticket_uploads', 'pit_tickets', 'pit_ticket_prices', 'pit_ticket_rejections'] loop
    execute format('drop trigger if exists a_company_guard on public.%I', t);
    execute format('create trigger a_company_guard before update on public.%I for each row execute function private.forbid_company_change()', t);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- Matching, derived on every read
-- -----------------------------------------------------------------------------
-- An exact match by number must also be the same load (security review 2026-11-28): the ticket's order loads at this
-- pit (or has no pickup recorded) and the ticket was delivered within a day of the pit's date, in the company's time
-- zone. Equal numbers that fail this (another pit, another year) are only ever offered as a suggestion.
create or replace function private.pit_same_load(p_zone text, p_location uuid, p_date date, p_pickup uuid, p_delivered timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select (p_pickup is null or p_pickup = p_location)
     and p_delivered >= ((p_date - 1)::timestamp at time zone p_zone)
     and p_delivered < ((p_date + 2)::timestamp at time zone p_zone);
$$;
revoke all on function private.pit_same_load(text, uuid, date, uuid, timestamptz) from public, anon, authenticated;

-- One row per pit ticket in scope (optionally one pit, one upload, a date range):
--   state      not_ours | matched | difference | suggested | not_ticketed
--   ticket_id  the matched ticket's current revision (matched / difference)
--   matched_by 'number' (the paper / scale number equals the pit's number, one ticket only, and private.pit_same_load:
--              the ticket's order loads at this pit or has no pickup, delivered within a day of the pit's date) or
--              'confirmed' (a person)
--   candidates suggested tickets [{ticket_id, reason: same_number | same_truck_day}], best first (suggested only); a ticket
--              with the pit's number that is not the same load (another pit, another date) is only a same_number suggestion
-- A ticket is live when it is submitted, waiting for review or accepted (not voided, not replaced by a correction).
-- A person's "not this ticket" (pit_ticket_rejections) removes a ticket from this pit ticket's matches and suggestions.
create or replace function private.pit_ticket_states(p_company uuid, p_location uuid, p_upload uuid, p_from date, p_to date)
returns table (pit_ticket_id uuid, state text, ticket_id uuid, matched_by text, candidates jsonb)
language sql
stable
security definer
set search_path = ''
as $$
  with z as (select private.business_timezone(p_company) as zone),
  r as (
    select p.* from public.pit_tickets p
     where p.company_id = p_company
       and (p_location is null or p.location_id = p_location)
       and (p_upload is null or p.upload_id = p_upload)
       and (p_from is null or p.ticket_date >= p_from)
       and (p_to is null or p.ticket_date <= p_to)
  ),
  m as (
    select r.*, c.id as confirmed_id, coalesce(e.ids, '{}') as exact_ids, coalesce(e.other_ids, '{}') as number_ids
      from r
      left join lateral (
        select t.id from public.delivery_tickets t
         where r.confirmed_ticket_number is not null and t.company_id = p_company
           and t.ticket_number = r.confirmed_ticket_number and t.status <> 'superseded' and t.status <> 'voided'
         limit 1) c on true
      left join lateral (
        -- ids: same number and the same load (exact); other_ids: same number, another pit or date (suggestion only).
        select array_agg(t.id order by t.created_at) filter (where private.pit_same_load((select zone from z), r.location_id, r.ticket_date, o.pickup_location_id, t.delivered_at)) as ids,
               array_agg(t.id order by t.created_at) filter (where not private.pit_same_load((select zone from z), r.location_id, r.ticket_date, o.pickup_location_id, t.delivered_at)) as other_ids
          from public.delivery_tickets t
          join public.orders o on o.id = t.order_id and o.company_id = t.company_id
         where t.company_id = p_company and t.external_reference <> '' and t.status <> 'superseded' and t.status <> 'voided'
           and regexp_replace(upper(t.external_reference), '[^A-Z0-9]', '', 'g') = r.ticket_key
           and not exists (select 1 from public.pit_ticket_rejections j where j.pit_ticket_id = r.id and j.ticket_number = t.ticket_number)
      ) e on true
  ),
  k as (
    select m.*,
           case when m.confirmed_id is not null then m.confirmed_id when cardinality(m.exact_ids) = 1 then m.exact_ids[1] end as ticket_id,
           case when m.confirmed_id is not null then 'confirmed' when cardinality(m.exact_ids) = 1 then 'number' end as matched_by
      from m
  )
  select k.id,
         case when k.not_ours_at is not null then 'not_ours'
              when k.ticket_id is not null then
                case when t.unit_code is distinct from k.unit_code or t.quantity <> k.quantity then
                       case when k.kept_quantity = t.quantity and k.kept_unit_code is not distinct from t.unit_code then 'matched' else 'difference' end
                     else 'matched' end
              when jsonb_array_length(coalesce(s.cands, '[]'::jsonb)) > 0 then 'suggested'
              else 'not_ticketed' end,
         case when k.not_ours_at is null then k.ticket_id end,
         case when k.not_ours_at is null then k.matched_by end,
         case when k.not_ours_at is null and k.ticket_id is null then coalesce(s.cands, '[]'::jsonb) else '[]'::jsonb end
    from k
    left join public.delivery_tickets t on t.id = k.ticket_id and t.company_id = p_company
    left join lateral (
      select jsonb_agg(jsonb_build_object('ticket_id', c.id, 'reason', c.reason) order by c.rank, c.gap, c.number) as cands
        from (
          -- The same number on more than one live ticket of this load: a person picks the right one.
          select x.id, 'same_number' as reason, 0 as rank, abs(x.quantity - k.quantity) as gap, x.ticket_number as number
            from public.delivery_tickets x
           where k.not_ours_at is null and k.ticket_id is null and cardinality(k.exact_ids) > 1 and x.id = any (k.exact_ids)
          union all
          -- The same number, but another pit or another date: never a match, only a suggestion for a person, and not a
          -- ticket another pit ticket already has.
          select x.id, 'same_number', 0, abs(x.quantity - k.quantity), x.ticket_number
            from public.delivery_tickets x
            join public.orders xo on xo.id = x.order_id and xo.company_id = x.company_id
           where k.not_ours_at is null and k.ticket_id is null and cardinality(k.exact_ids) = 0 and x.id = any (k.number_ids)
             and not exists (select 1 from public.pit_tickets o where o.company_id = p_company and o.id <> k.id
                               and o.confirmed_ticket_number = x.ticket_number)
             and not exists (select 1 from public.pit_tickets o where o.company_id = p_company and o.id <> k.id and o.not_ours_at is null
                               and o.ticket_key = k.ticket_key
                               and private.pit_same_load((select zone from z), o.location_id, o.ticket_date, xo.pickup_location_id, x.delivered_at))
          union all
          -- Same truck, same day, same unit, quantity within the tolerance; a ticket another pit ticket already has is left out.
          (select x.id, 'same_truck_day', 1, abs(x.quantity - k.quantity), x.ticket_number
             from public.delivery_tickets x
             join public.orders xo on xo.id = x.order_id and xo.company_id = x.company_id
             left join public.trucks tr on tr.id = x.truck_id and tr.company_id = x.company_id
            where k.not_ours_at is null and k.ticket_id is null and cardinality(k.exact_ids) = 0
              and k.truck_key <> '' and k.unit_code is not null
              and x.company_id = p_company and x.status <> 'superseded' and x.status <> 'voided'
              and x.delivered_at >= (k.ticket_date::timestamp at time zone (select zone from z))
              and x.delivered_at < ((k.ticket_date + 1)::timestamp at time zone (select zone from z))
              and x.unit_code = k.unit_code
              and abs(x.quantity - k.quantity) <= k.quantity * private.pit_suggest_tolerance()
              and private.pit_truck_key(coalesce(tr.unit_number, x.snapshot ->> 'truck_unit', '')) = k.truck_key
              and not exists (select 1 from public.pit_ticket_rejections j where j.pit_ticket_id = k.id and j.ticket_number = x.ticket_number)
              and not exists (select 1 from public.pit_tickets o where o.company_id = p_company and o.id <> k.id
                                 and o.confirmed_ticket_number = x.ticket_number)
              and not (x.external_reference <> '' and exists (
                         select 1 from public.pit_tickets o where o.company_id = p_company and o.id <> k.id and o.not_ours_at is null
                            and o.ticket_key = regexp_replace(upper(x.external_reference), '[^A-Z0-9]', '', 'g')
                            and private.pit_same_load((select zone from z), o.location_id, o.ticket_date, xo.pickup_location_id, x.delivered_at)))
            order by abs(x.quantity - k.quantity), x.delivered_at
            limit 5)
        ) c
    ) s on true;
$$;
revoke all on function private.pit_ticket_states(uuid, uuid, uuid, date, date) from public, anon, authenticated;

-- A ticket as the pit pages show it. Someone limited to some dispatch bases sees a ticket of another base only as
-- "a ticket of another base" (as on delivery tickets themselves).
create or replace function private.pit_ticket_brief(p_company uuid, p_ticket uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select case when not private.ticket_mistake_base_ok(t.id) then jsonb_build_object('other_base', true)
    else jsonb_build_object(
      'id', t.id, 'ticket_number', t.ticket_number, 'revision', t.revision, 'status', t.status,
      'quantity', t.quantity, 'unit_code', t.unit_code, 'delivered_at', t.delivered_at,
      'external_reference', t.external_reference, 'order_id', t.order_id,
      'order_number', t.snapshot ->> 'order_number', 'customer_name', t.snapshot ->> 'customer_name',
      'truck_unit', coalesce(tr.unit_number, t.snapshot ->> 'truck_unit'),
      'driver_name', coalesce(private.demo_person_name(p_company, d.user_id), d.name, t.snapshot ->> 'driver_name'),
      -- "driver entered" when the driver's own sign-in sent it; otherwise the office entered it.
      'entered_by_driver', d.user_id is not null and d.user_id = t.created_by)
    end
    from public.delivery_tickets t
    left join public.trucks tr on tr.id = t.truck_id and tr.company_id = t.company_id
    left join public.drivers d on d.id = t.driver_id and d.company_id = t.company_id
   where t.id = p_ticket and t.company_id = p_company;
$$;
revoke all on function private.pit_ticket_brief(uuid, uuid) from public, anon, authenticated;

-- A person's name as the pit pages show it (demo people by their sample names).
create or replace function private.pit_person(p_company uuid, p_user uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case when p_user is null then null else coalesce(private.demo_person_name(p_company, p_user),
    (select coalesce(nullif(trim(pr.full_name), ''), 'Unnamed user') from public.profiles pr where pr.id = p_user), 'Former user') end;
$$;
revoke all on function private.pit_person(uuid, uuid) from public, anon, authenticated;

-- A pit row as the pages show it (with its price only for someone who passes the costs check).
create or replace function private.pit_row_json(p_company uuid, p_id uuid, p_state text, p_ticket uuid, p_matched_by text, p_candidates jsonb, p_costs boolean)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id, 'location_id', p.location_id, 'location_name', l.name, 'upload_id', p.upload_id, 'row_number', p.row_number,
    'ticket_number', p.ticket_number, 'ticket_date', p.ticket_date, 'ticket_time', to_char(p.ticket_time, 'HH24:MI'),
    'truck', p.truck_text, 'quantity', p.quantity, 'unit_text', p.unit_text, 'unit_code', p.unit_code, 'material', p.material_text,
    'state', p_state, 'matched_by', p_matched_by,
    'ticket', case when p_ticket is not null then private.pit_ticket_brief(p_company, p_ticket) end,
    'candidates', coalesce((select jsonb_agg(private.pit_ticket_brief(p_company, (c ->> 'ticket_id')::uuid) || jsonb_build_object('reason', c ->> 'reason'))
                              from jsonb_array_elements(p_candidates) c), '[]'::jsonb),
    'confirmed_at', p.confirmed_at, 'confirmed_by_name', private.pit_person(p_company, p.confirmed_by),
    'not_ours_reason', nullif(p.not_ours_reason, ''), 'not_ours_at', p.not_ours_at, 'not_ours_by_name', private.pit_person(p_company, p.not_ours_by),
    'kept_note', nullif(p.kept_note, ''), 'kept_at', p.kept_at, 'kept_by_name', private.pit_person(p_company, p.kept_by),
    'price_per_unit_cents', case when p_costs then (select pr.price_per_unit_cents from public.pit_ticket_prices pr where pr.pit_ticket_id = p.id) end)
  from public.pit_tickets p
  join public.company_locations l on l.id = p.location_id and l.company_id = p.company_id
  where p.id = p_id and p.company_id = p_company;
$$;
revoke all on function private.pit_row_json(uuid, uuid, text, uuid, text, jsonb, boolean) from public, anon, authenticated;


-- The pit row for a decision: the caller's company, tickets.review, locked.
create or replace function private.pit_row_for_change(p_pit uuid)
returns public.pit_tickets
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_row public.pit_tickets%rowtype;
begin
  perform private.require_permission('tickets.review');
  select * into v_row from public.pit_tickets where id = p_pit and company_id = v_company for update;
  if not found then
    raise exception 'Pit ticket not found.' using errcode = 'P0002';
  end if;
  return v_row;
end;
$$;
revoke all on function private.pit_row_for_change(uuid) from public, anon, authenticated;

create or replace function private.pit_state_of(p_row public.pit_tickets)
returns table (state text, ticket_id uuid, matched_by text, candidates jsonb)
language sql
stable
security definer
set search_path = ''
as $$
  select s.state, s.ticket_id, s.matched_by, s.candidates
    from private.pit_ticket_states(p_row.company_id, p_row.location_id, null, p_row.ticket_date, p_row.ticket_date) s
   where s.pit_ticket_id = p_row.id;
$$;
revoke all on function private.pit_state_of(public.pit_tickets) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- The pits and their remembered layouts
-- -----------------------------------------------------------------------------
create or replace function public.pit_ticket_locations()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('tickets.review');
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'kind', l.kind, 'city', l.city,
                                        'columns', coalesce(f.columns, '{}'::jsonb), 'layout_saved_at', f.updated_at)
                     order by l.name)
      from public.company_locations l
      left join public.pit_file_layouts f on f.company_id = l.company_id and f.location_id = l.id
     where l.company_id = v_company and l.active and l.kind in ('quarry', 'plant', 'pickup')), '[]'::jsonb);
end;
$$;

-- -----------------------------------------------------------------------------
-- Upload
-- -----------------------------------------------------------------------------
-- p = {location_id, file_name, file_sha256, columns: {header: field}, rows: [{row_number, ticket_number, ticket_date,
--      ticket_time, truck, quantity, unit, material, price_per_unit_cents}]}
-- The app prepared the rows from the file; every row is checked again here. The same file for the same pit returns the
-- earlier upload. A pit ticket already uploaded (same pit, number and date) is kept as first uploaded and counted as
-- "already uploaded" (and as "different in this file" when its figures differ). Prices need private.pit_costs_ok().
create or replace function public.pit_ticket_upload(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_company();
  v_today    date;
  v_location public.company_locations%rowtype;
  v_sha      text := lower(coalesce(p ->> 'file_sha256', ''));
  v_name     text := left(trim(coalesce(p ->> 'file_name', '')), 200);
  v_columns  jsonb := coalesce(p -> 'columns', '{}'::jsonb);
  v_rows     jsonb := coalesce(p -> 'rows', '[]'::jsonb);
  v_upload   uuid;
  v_prior    public.pit_ticket_uploads%rowtype;
  v_r        jsonb;
  v_n        integer := 0;
  v_new      integer := 0;
  v_already  integer := 0;
  v_changed  integer := 0;
  v_prices   integer := 0;
  v_number   text;
  v_key      text;
  v_date     date;
  v_time     time;
  v_truck    text;
  v_qty      numeric;
  v_unit     text;
  v_material text;
  v_price    bigint;
  v_id       uuid;
  v_existing public.pit_tickets%rowtype;
  v_line     text;
  v_fields   text[] := array['ticket_number', 'truck', 'quantity', 'unit', 'date', 'time', 'material', 'price'];
  v_costs    boolean := private.pit_costs_ok();
begin
  perform private.require_permission('tickets.review');
  v_today := private.business_today(v_company);
  begin
    v_location.id := (p ->> 'location_id')::uuid;
  exception when others then
    raise exception 'Choose the pit the file is from.' using errcode = '22023';
  end;
  select * into v_location from public.company_locations
   where id = v_location.id and company_id = v_company and active and kind in ('quarry', 'plant', 'pickup');
  if not found then
    raise exception 'Choose one of your pits, quarries or plants (Settings → Locations).' using errcode = '22023';
  end if;
  if v_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'The file could not be read. Choose it again.' using errcode = '22023';
  end if;
  if jsonb_typeof(v_rows) <> 'array' or jsonb_array_length(v_rows) = 0 then
    raise exception 'The file has no rows to save.' using errcode = '22023';
  end if;
  if jsonb_array_length(v_rows) > 2000 then
    raise exception 'Upload at most 2,000 rows at a time. Split the file by date.' using errcode = '22023';
  end if;
  -- The column layout: known fields only, ticket number, truck, quantity, unit and date each once.
  if jsonb_typeof(v_columns) <> 'object' or (select count(*) from jsonb_object_keys(v_columns)) > 60
     or exists (select 1 from jsonb_each_text(v_columns) c where length(c.key) > 100 or not (c.value = any (v_fields)))
     or exists (select 1 from jsonb_each_text(v_columns) c group by c.value having count(*) > 1)
     or (select count(*) from jsonb_each_text(v_columns) c where c.value in ('ticket_number', 'truck', 'quantity', 'unit', 'date')) <> 5 then
    raise exception 'Choose the columns again: ticket number, truck, quantity, unit and date each need one column.' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_each_text(v_columns) c where c.value = 'price') and not v_costs then
    raise exception 'Prices from the pit are material costs: only people who may see costs can record them. Leave the price column out.' using errcode = '42501';
  end if;

  -- The same file for the same pit: the earlier upload, nothing added.
  select * into v_prior from public.pit_ticket_uploads where company_id = v_company and location_id = v_location.id and file_sha256 = v_sha;
  if found then
    return jsonb_build_object('upload_id', v_prior.id, 'created', false, 'row_count', v_prior.row_count, 'new_rows', 0,
                              'already_rows', v_prior.row_count, 'changed_rows', 0, 'uploaded_at', v_prior.uploaded_at);
  end if;

  insert into public.pit_ticket_uploads (company_id, location_id, file_name, file_sha256)
  values (v_company, v_location.id, v_name, v_sha) returning id into v_upload;

  for v_r in select value from jsonb_array_elements(v_rows) loop
    v_n := v_n + 1;
    v_line := format('Row %s', coalesce(v_r ->> 'row_number', v_n::text));
    v_number := trim(coalesce(v_r ->> 'ticket_number', ''));
    v_key := private.pit_key(v_number);
    if v_key = '' or length(v_number) > 40 then
      raise exception '%: the ticket number is missing or longer than 40 characters.', v_line using errcode = '22023';
    end if;
    begin
      v_date := (v_r ->> 'ticket_date')::date;
      v_time := nullif(v_r ->> 'ticket_time', '')::time;
    exception when others then
      raise exception '%: the date or time is not valid.', v_line using errcode = '22023';
    end;
    if v_date is null or v_date > v_today or v_date < v_today - 730 then
      raise exception '%: the date must be within the last two years and not after today.', v_line using errcode = '22023';
    end if;
    v_truck := trim(coalesce(v_r ->> 'truck', ''));
    if length(v_truck) > 40 then
      raise exception '%: the truck is longer than 40 characters.', v_line using errcode = '22023';
    end if;
    begin
      v_qty := (v_r ->> 'quantity')::numeric;
    exception when others then
      raise exception '%: the quantity is not a number.', v_line using errcode = '22023';
    end;
    if v_qty is null or v_qty <= 0 or v_qty >= 1000000 or v_qty <> round(v_qty, 3) then
      raise exception '%: the quantity must be more than 0 with at most 3 decimals.', v_line using errcode = '22023';
    end if;
    v_unit := left(trim(coalesce(v_r ->> 'unit', '')), 30);
    v_material := left(trim(coalesce(v_r ->> 'material', '')), 120);
    v_price := null;
    if nullif(v_r ->> 'price_per_unit_cents', '') is not null then
      if not v_costs then
        raise exception 'Prices from the pit are material costs: only people who may see costs can record them.' using errcode = '42501';
      end if;
      begin
        v_price := (v_r ->> 'price_per_unit_cents')::bigint;
      exception when others then
        raise exception '%: the price is not in dollars and cents.', v_line using errcode = '22023';
      end;
      if v_price < 0 or v_price > 100000000 then
        raise exception '%: the price is out of range.', v_line using errcode = '22023';
      end if;
    end if;

    insert into public.pit_tickets (company_id, location_id, upload_id, row_number, ticket_number, ticket_key, ticket_date, ticket_time,
                                    truck_text, truck_key, quantity, unit_text, unit_code, material_text)
    values (v_company, v_location.id, v_upload, least(greatest(coalesce((v_r ->> 'row_number')::int, v_n), 1), 1000000), v_number, v_key,
            v_date, v_time, v_truck, private.pit_truck_key(v_truck), v_qty, v_unit, private.pit_unit_code(v_company, v_unit), v_material)
    on conflict (company_id, location_id, ticket_key, ticket_date) do nothing
    returning id into v_id;
    if v_id is null then
      v_already := v_already + 1;
      select * into v_existing from public.pit_tickets
       where company_id = v_company and location_id = v_location.id and ticket_key = v_key and ticket_date = v_date;
      if v_existing.quantity <> v_qty or v_existing.truck_key <> private.pit_truck_key(v_truck)
         or v_existing.unit_code is distinct from private.pit_unit_code(v_company, v_unit) then
        v_changed := v_changed + 1;
      end if;
    else
      v_new := v_new + 1;
      if v_price is not null then
        insert into public.pit_ticket_prices (pit_ticket_id, company_id, price_per_unit_cents) values (v_id, v_company, v_price);
        v_prices := v_prices + 1;
      end if;
    end if;
    v_id := null;
  end loop;

  update public.pit_ticket_uploads
     set row_count = v_n, new_rows = v_new, already_rows = v_already, changed_rows = v_changed, with_prices = v_prices > 0
   where id = v_upload;
  -- The layout is remembered for this pit (the last one saved wins).
  insert into public.pit_file_layouts (company_id, location_id, columns, updated_by, updated_at)
  values (v_company, v_location.id, v_columns, auth.uid(), now())
  on conflict (company_id, location_id) do update set columns = excluded.columns, updated_by = excluded.updated_by, updated_at = excluded.updated_at;

  perform private.log_event('pit_tickets.uploaded', 'company_location', v_location.id,
    format('Pit file "%s" for %s: %s rows, %s new, %s already uploaded%s', coalesce(nullif(v_name, ''), 'unnamed'), v_location.name,
           v_n, v_new, v_already, case when v_changed > 0 then format(' (%s with other figures, kept as first uploaded)', v_changed) else '' end),
    jsonb_build_object('upload_id', v_upload, 'rows', v_n, 'new_rows', v_new, 'already_rows', v_already, 'changed_rows', v_changed));
  -- A financial record (the loads' actual material cost): its own audit line, with the count only.
  if v_prices > 0 then
    perform private.log_event('pit_tickets.prices_recorded', 'company_location', v_location.id,
      format('%s pit prices recorded from "%s" for %s', v_prices, coalesce(nullif(v_name, ''), 'unnamed'), v_location.name),
      jsonb_build_object('upload_id', v_upload, 'prices', v_prices));
  end if;
  return jsonb_build_object('upload_id', v_upload, 'created', true, 'row_count', v_n, 'new_rows', v_new,
                            'already_rows', v_already, 'changed_rows', v_changed, 'prices', v_prices);
end;
$$;

-- -----------------------------------------------------------------------------
-- Reading
-- -----------------------------------------------------------------------------
-- p = {location_id?, upload_id?, from?, to?, state?, limit?}: counts per state for the scope, and its rows (newest first).
create or replace function public.pit_ticket_list(p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_company();
  v_location uuid;
  v_upload   uuid;
  v_from     date;
  v_to       date;
  v_state    text := nullif(coalesce(p ->> 'state', ''), '');
  v_limit    integer;
  v_costs    boolean := private.pit_costs_ok();
  v_out      jsonb;
begin
  perform private.require_permission('tickets.review');
  begin
    v_location := nullif(p ->> 'location_id', '')::uuid;
    v_upload := nullif(p ->> 'upload_id', '')::uuid;
    v_from := nullif(p ->> 'from', '')::date;
    v_to := nullif(p ->> 'to', '')::date;
    v_limit := least(greatest(coalesce(nullif(p ->> 'limit', '')::int, 200), 1), 500);
  exception when others then
    raise exception 'The filter could not be read.' using errcode = '22023';
  end;
  if v_state is not null and v_state not in ('matched', 'difference', 'suggested', 'not_ticketed', 'not_ours') then
    raise exception 'The filter could not be read.' using errcode = '22023';
  end if;
  with st as (select * from private.pit_ticket_states(v_company, v_location, v_upload, v_from, v_to)),
  shown as (
    select st.*, p.ticket_date, p.ticket_number from st join public.pit_tickets p on p.id = st.pit_ticket_id
     where v_state is null or st.state = v_state
  )
  select jsonb_build_object(
    'counts', coalesce((select jsonb_object_agg(x.state, x.n) from (select st.state, count(*) as n from st group by st.state) x), '{}'::jsonb),
    'total', (select count(*) from shown),
    'prices_shown', v_costs,
    'rows', coalesce((select jsonb_agg(private.pit_row_json(v_company, s.pit_ticket_id, s.state, s.ticket_id, s.matched_by, s.candidates, v_costs)
                                       order by s.ticket_date desc, s.ticket_number)
                        from (select * from shown order by ticket_date desc, ticket_number limit v_limit) s), '[]'::jsonb))
  into v_out;
  return v_out;
end;
$$;

-- Open differences (a matched pair whose figures differ, not kept): for the office's ticket review, all of them or one
-- ticket's (all revisions of a ticket share its number).
create or replace function public.pit_ticket_differences(p_ticket_number text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('tickets.review');
  return coalesce((
    select jsonb_agg(private.pit_row_json(v_company, s.pit_ticket_id, s.state, s.ticket_id, s.matched_by, s.candidates, false)
                     order by p.ticket_date, p.ticket_number)
      from private.pit_ticket_states(v_company, null, null, null, null) s
      join public.pit_tickets p on p.id = s.pit_ticket_id
      join public.delivery_tickets t on t.id = s.ticket_id and t.company_id = v_company
     where s.state = 'difference' and private.ticket_mistake_base_ok(t.id)
       and (p_ticket_number is null or t.ticket_number = p_ticket_number)), '[]'::jsonb);
end;
$$;

-- -----------------------------------------------------------------------------
-- People's decisions (tickets.review; each audited)
-- -----------------------------------------------------------------------------
-- Confirm a pair: the pit ticket has no match yet and is not "Not ours"; the ticket is live, of the company (and the
-- person's bases), and not already another pit ticket's. Confirming the same pair again changes nothing.
create or replace function public.pit_ticket_confirm(p_pit uuid, p_ticket uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.pit_tickets := private.pit_row_for_change(p_pit);
  v_t   public.delivery_tickets%rowtype;
  v_state text;
  v_loc text;
begin
  select * into v_t from public.delivery_tickets
   where id = p_ticket and company_id = v_row.company_id and status <> 'superseded' and status <> 'voided';
  if not found or not private.ticket_mistake_base_ok(v_t.id) then
    raise exception 'That ticket is not open any more (corrected or voided). Refresh the page.' using errcode = 'P0002';
  end if;
  if v_row.confirmed_ticket_number = v_t.ticket_number then
    return jsonb_build_object('confirmed', false, 'ticket_number', v_t.ticket_number);
  end if;
  if v_row.not_ours_at is not null then
    raise exception 'This pit ticket is marked "Not ours". Undo that first.' using errcode = '22023';
  end if;
  if v_row.confirmed_ticket_number is not null then
    raise exception 'This pit ticket is already matched to ticket %. Choose "Not this ticket" there first.', v_row.confirmed_ticket_number using errcode = '22023';
  end if;
  select s.state into v_state from private.pit_state_of(v_row) s;
  if v_state in ('matched', 'difference') then
    raise exception 'This pit ticket already matches a ticket by its number.' using errcode = '22023';
  end if;
  if exists (select 1 from public.pit_tickets o where o.company_id = v_row.company_id and o.id <> v_row.id and o.confirmed_ticket_number = v_t.ticket_number)
     or (v_t.external_reference <> '' and exists (
           select 1 from public.pit_tickets o where o.company_id = v_row.company_id and o.id <> v_row.id and o.not_ours_at is null
              and o.ticket_key = private.pit_key(v_t.external_reference)
              -- the other pit ticket matches it by number only when it is the same load (same pit, within a day)
              and private.pit_same_load(private.business_timezone(v_row.company_id), o.location_id, o.ticket_date,
                                        (select ord.pickup_location_id from public.orders ord where ord.id = v_t.order_id and ord.company_id = v_t.company_id),
                                        v_t.delivered_at)
              and not exists (select 1 from public.pit_ticket_rejections j where j.pit_ticket_id = o.id and j.ticket_number = v_t.ticket_number))) then
    raise exception 'Ticket % is already matched to another pit ticket.', v_t.ticket_number using errcode = '22023';
  end if;
  update public.pit_tickets set confirmed_ticket_number = v_t.ticket_number, confirmed_by = auth.uid(), confirmed_at = now() where id = v_row.id;
  delete from public.pit_ticket_rejections where pit_ticket_id = v_row.id and ticket_number = v_t.ticket_number;
  select name into v_loc from public.company_locations where id = v_row.location_id;
  perform private.log_event('pit_ticket.match_confirmed', 'pit_ticket', v_row.id,
    format('Pit ticket %s (%s, %s) matched to ticket %s', v_row.ticket_number, v_loc, to_char(v_row.ticket_date, 'YYYY-MM-DD'), v_t.ticket_number),
    jsonb_build_object('ticket_id', v_t.id, 'ticket_number', v_t.ticket_number));
  return jsonb_build_object('confirmed', true, 'ticket_number', v_t.ticket_number);
end;
$$;

-- "Not this ticket": a suggestion, or a match (by number or confirmed), is not this pit ticket. Recorded once per pair;
-- a confirmed match to it is undone.
create or replace function public.pit_ticket_reject(p_pit uuid, p_ticket uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.pit_tickets := private.pit_row_for_change(p_pit);
  v_number text;
  v_undone boolean := false;
begin
  select ticket_number into v_number from public.delivery_tickets where id = p_ticket and company_id = v_row.company_id;
  if v_number is null or not private.ticket_mistake_base_ok(p_ticket) then
    raise exception 'Ticket not found.' using errcode = 'P0002';
  end if;
  insert into public.pit_ticket_rejections (company_id, pit_ticket_id, ticket_number, rejected_by)
  values (v_row.company_id, v_row.id, v_number, auth.uid())
  on conflict (pit_ticket_id, ticket_number) do nothing;
  if v_row.confirmed_ticket_number = v_number then
    update public.pit_tickets set confirmed_ticket_number = null, confirmed_by = null, confirmed_at = null where id = v_row.id;
    v_undone := true;
  end if;
  perform private.log_event(case when v_undone then 'pit_ticket.match_undone' else 'pit_ticket.suggestion_rejected' end, 'pit_ticket', v_row.id,
    format('Pit ticket %s: ticket %s is not this one', v_row.ticket_number, v_number), jsonb_build_object('ticket_number', v_number));
  return jsonb_build_object('rejected', true, 'match_undone', v_undone);
end;
$$;

-- "Not ours" (another hauler, a pit mistake): with a reason. Not for a pit ticket that matches one of the company's tickets.
create or replace function public.pit_ticket_not_ours(p_pit uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.pit_tickets := private.pit_row_for_change(p_pit);
  v_reason text := private.clean_text(coalesce(p_reason, ''), 300, 'Reason');
  v_state text;
begin
  if length(v_reason) = 0 then
    raise exception 'Say why it is not yours, for example "Another hauler''s truck".' using errcode = '22023';
  end if;
  if v_row.not_ours_at is not null then
    return;
  end if;
  select s.state into v_state from private.pit_state_of(v_row) s;
  if v_state in ('matched', 'difference') then
    raise exception 'This pit ticket matches one of your tickets. Choose "Not this ticket" first if the match is wrong.' using errcode = '22023';
  end if;
  update public.pit_tickets set not_ours_reason = v_reason, not_ours_by = auth.uid(), not_ours_at = now() where id = v_row.id;
  perform private.log_event('pit_ticket.not_ours', 'pit_ticket', v_row.id,
    format('Pit ticket %s marked not ours: %s', v_row.ticket_number, v_reason), '{}'::jsonb);
end;
$$;

create or replace function public.pit_ticket_not_ours_undo(p_pit uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.pit_tickets := private.pit_row_for_change(p_pit);
begin
  if v_row.not_ours_at is null then
    return;
  end if;
  update public.pit_tickets set not_ours_reason = '', not_ours_by = null, not_ours_at = null where id = v_row.id;
  perform private.log_event('pit_ticket.not_ours_undone', 'pit_ticket', v_row.id,
    format('Pit ticket %s is no longer marked not ours (was: %s)', v_row.ticket_number, v_row.not_ours_reason), '{}'::jsonb);
end;
$$;

-- "Keep the ticket's figure": the office checked a difference and the ticket is right. Nothing changes on the ticket;
-- the pit ticket records the ticket's quantity and unit as kept, with the note. A later correction to another figure
-- shows the difference again; a correction to the pit's figure ends it by itself.
create or replace function public.pit_ticket_keep_difference(p_pit uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.pit_tickets := private.pit_row_for_change(p_pit);
  v_note text := private.clean_text(coalesce(p_note, ''), 500, 'Note');
  v_s record;
  v_t public.delivery_tickets%rowtype;
begin
  if length(v_note) = 0 then
    raise exception 'Say why the ticket''s figure is right, for example "Checked the scale ticket".' using errcode = '22023';
  end if;
  select * into v_s from private.pit_state_of(v_row);
  if v_s.state is distinct from 'difference' then
    raise exception 'This pit ticket has no difference to check.' using errcode = '22023';
  end if;
  select * into v_t from public.delivery_tickets where id = v_s.ticket_id and company_id = v_row.company_id;
  if not private.ticket_mistake_base_ok(v_t.id) then
    raise exception 'Pit ticket not found.' using errcode = 'P0002';
  end if;
  update public.pit_tickets set kept_quantity = v_t.quantity, kept_unit_code = v_t.unit_code, kept_note = v_note, kept_by = auth.uid(), kept_at = now()
   where id = v_row.id;
  perform private.log_event('pit_ticket.difference_kept', 'pit_ticket', v_row.id,
    format('Pit ticket %s says %s %s; ticket %s kept at %s %s: %s', v_row.ticket_number, trim(to_char(v_row.quantity, 'FM999999990.###')),
           coalesce(v_row.unit_code, nullif(v_row.unit_text, ''), ''), v_t.ticket_number, trim(to_char(v_t.quantity, 'FM999999990.###')), v_t.unit_code, v_note),
    jsonb_build_object('ticket_id', v_t.id));
end;
$$;

-- Create ticket from a pit ticket "hauled but not ticketed": the pit row, and the loads it may belong to (that day,
-- assigned, on a ticketable order; the same truck and this pit first, loads still without a ticket first). The ticket
-- itself is entered through the normal ticket entry (submit_delivery_ticket) with the pit's number as its paper /
-- scale number, which then matches it by number.
create or replace function public.pit_ticket_for_entry(p_pit uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_row public.pit_tickets%rowtype;
  v_state text;
begin
  perform private.require_permission('tickets.review');
  perform private.require_permission('tickets.edit');
  select * into v_row from public.pit_tickets where id = p_pit and company_id = v_company;
  if not found then
    raise exception 'Pit ticket not found.' using errcode = 'P0002';
  end if;
  select s.state into v_state from private.pit_state_of(v_row) s;
  return jsonb_build_object(
    'pit', private.pit_row_json(v_company, v_row.id, v_state, null, null, '[]'::jsonb, false),
    'state', v_state,
    'loads', coalesce((
      select jsonb_agg(x.j order by x.truck_matches desc, x.pickup_matches desc, x.has_ticket, x.start_time)
        from (
          select jsonb_build_object('load_id', l.id, 'load_number', l.load_number, 'load_date', l.load_date,
                   'start_time', to_char(l.start_time, 'HH24:MI'), 'end_time', to_char(l.end_time, 'HH24:MI'),
                   'order_id', o.id, 'order_number', o.order_number, 'customer_name', c.name,
                   'truck_unit', tr.unit_number, 'driver_name', coalesce(private.demo_person_name(v_company, d.user_id), d.name),
                   'truck_matches', v_row.truck_key <> '' and private.pit_truck_key(tr.unit_number) = v_row.truck_key,
                   'pickup_matches', o.pickup_location_id is not distinct from v_row.location_id,
                   'has_ticket', exists (select 1 from public.delivery_tickets t where t.load_id = l.id and t.company_id = l.company_id
                                           and t.status <> 'superseded' and t.status <> 'voided')) as j,
                 v_row.truck_key <> '' and private.pit_truck_key(tr.unit_number) = v_row.truck_key as truck_matches,
                 o.pickup_location_id is not distinct from v_row.location_id as pickup_matches,
                 exists (select 1 from public.delivery_tickets t where t.load_id = l.id and t.company_id = l.company_id
                           and t.status <> 'superseded' and t.status <> 'voided') as has_ticket,
                 l.start_time
            from public.order_loads l
            join public.orders o on o.id = l.order_id and o.company_id = l.company_id
            join public.dispatch_assignments a on a.load_id = l.id and a.company_id = l.company_id and a.status = 'active'
            left join public.trucks tr on tr.id = a.truck_id and tr.company_id = a.company_id
            left join public.drivers d on d.id = a.driver_id and d.company_id = a.company_id
            left join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
           where l.company_id = v_company and l.status = 'planned' and l.load_date = v_row.ticket_date
             and o.status in ('scheduled', 'dispatched', 'in_progress', 'partially_completed', 'completed')
             and (private.base_unrestricted() or o.base_id is null or o.base_id = any (coalesce(private.my_bases(), '{}')))
             and (v_row.truck_key = '' or private.pit_truck_key(tr.unit_number) = v_row.truck_key or o.pickup_location_id = v_row.location_id)
           limit 20) x), '[]'::jsonb));
end;
$$;

revoke all on function public.pit_ticket_locations(), public.pit_ticket_upload(jsonb), public.pit_ticket_list(jsonb),
  public.pit_ticket_differences(text), public.pit_ticket_confirm(uuid, uuid), public.pit_ticket_reject(uuid, uuid),
  public.pit_ticket_not_ours(uuid, text), public.pit_ticket_not_ours_undo(uuid), public.pit_ticket_keep_difference(uuid, text),
  public.pit_ticket_for_entry(uuid) from public, anon;
grant execute on function public.pit_ticket_locations(), public.pit_ticket_upload(jsonb), public.pit_ticket_list(jsonb),
  public.pit_ticket_differences(text), public.pit_ticket_confirm(uuid, uuid), public.pit_ticket_reject(uuid, uuid),
  public.pit_ticket_not_ours(uuid, text), public.pit_ticket_not_ours_undo(uuid), public.pit_ticket_keep_difference(uuid, text),
  public.pit_ticket_for_entry(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Demo sample: one fictional pit file with matches, a difference, a suggestion, two "hauled but not ticketed" and one
-- "not ours", so the Pit tickets page, the review queue and the Command Center show every case.
-- -----------------------------------------------------------------------------
-- Only the active owner of an active demo company (private.demo_owner_company(); a real company is refused, 42501).
-- Added once (a demo that has any pit upload gets none). Built from the demo's own recent tickets and loads, at the
-- pickup most of its orders load at. Fictional prices (the demo owner holds the costs check). Nothing is sent.
create or replace function public.demo_pit_ticket_samples()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo  uuid := private.demo_owner_company();
  v_loc   public.company_locations%rowtype;
  v_tz    text;
  v_today date;
  v_up    uuid;
  v_n     integer := 0;
  v_i     integer := 0;
  v_id    uuid;
  v_qty   numeric;
  v_num   text;
  v_unit  text;
  r       record;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  if exists (select 1 from public.pit_ticket_uploads where company_id = v_demo) then
    return 0;
  end if;
  select l.* into v_loc from public.company_locations l
   where l.company_id = v_demo and l.active and l.kind in ('quarry', 'plant', 'pickup')
   order by (select count(*) from public.orders o where o.company_id = v_demo and o.pickup_location_id = l.id) desc, (l.kind = 'quarry') desc, l.name
   limit 1;
  if not found then
    return 0;
  end if;
  v_tz := private.business_timezone(v_demo);
  v_today := private.business_today(v_demo);
  insert into public.pit_ticket_uploads (company_id, location_id, file_name, file_sha256, is_sample, uploaded_by)
  values (v_demo, v_loc.id, 'Pit ticket report (demo sample).csv', encode(sha256(convert_to('demo-pit-sample:' || v_demo::text, 'UTF8')), 'hex'), true, auth.uid())
  returning id into v_up;
  insert into public.pit_file_layouts (company_id, location_id, columns, updated_by)
  values (v_demo, v_loc.id, '{"Ticket No": "ticket_number", "Truck": "truck", "Net": "quantity", "UOM": "unit", "Date": "date", "Time": "time", "Product": "material", "Price": "price"}'::jsonb, auth.uid())
  on conflict (company_id, location_id) do nothing;

  -- Recent live tickets with a truck and a paper number: four match by number (the second with another weight), one
  -- whose paper number the driver typed wrong (suggested by truck, day and weight).
  for r in
    select t.*, tr.unit_number, coalesce(m.name, t.snapshot ->> 'line_description', '') as material_name, u.abbreviation
      from public.delivery_tickets t
      join public.trucks tr on tr.id = t.truck_id and tr.company_id = t.company_id
      left join public.materials m on m.id = t.material_id and m.company_id = t.company_id
      left join public.units_of_measure u on u.company_id = t.company_id and u.code = t.unit_code
      -- Loads from this pit (or with no pickup recorded): the only ones a pit ticket matches by number.
      join public.orders ord on ord.id = t.order_id and ord.company_id = t.company_id
                            and (ord.pickup_location_id is null or ord.pickup_location_id = v_loc.id)
     where t.company_id = v_demo and t.status in ('submitted', 'needs_review', 'accepted') and t.external_reference <> ''
       and t.delivered_at > now() - interval '21 days' and (t.delivered_at at time zone v_tz)::date <= v_today
       and private.pit_key(t.external_reference) <> ''
       and not exists (select 1 from public.delivery_tickets o where o.company_id = t.company_id and o.id <> t.id
                         and o.status <> 'superseded' and o.status <> 'voided' and o.external_reference <> ''
                         and private.pit_key(o.external_reference) = private.pit_key(t.external_reference))
     order by t.delivered_at desc
     limit 5
  loop
    v_i := v_i + 1;
    v_qty := case when v_i = 2 then r.quantity + 1 else r.quantity end;
    v_num := case when v_i = 5 then left(r.external_reference, 36) || '-8' else r.external_reference end;
    insert into public.pit_tickets (company_id, location_id, upload_id, row_number, ticket_number, ticket_key, ticket_date, ticket_time,
                                    truck_text, truck_key, quantity, unit_text, unit_code, material_text)
    values (v_demo, v_loc.id, v_up, v_i + 1, left(v_num, 40), left(private.pit_key(v_num), 40), (r.delivered_at at time zone v_tz)::date,
            (r.delivered_at at time zone v_tz)::time, left(r.unit_number, 40), left(private.pit_truck_key(r.unit_number), 40), v_qty,
            left(coalesce(r.abbreviation, r.unit_code), 30), r.unit_code, left(r.material_name, 120))
    on conflict do nothing
    returning id into v_id;
    if v_id is not null then
      v_n := v_n + 1;
      insert into public.pit_ticket_prices (pit_ticket_id, company_id, price_per_unit_cents, recorded_by)
      values (v_id, v_demo, 1150 + v_i * 25, auth.uid());
    end if;
    v_id := null;
  end loop;

  -- Hauled but not ticketed: assigned loads of the last week still without a ticket, on a truck with no other ticket
  -- that day (so nothing is suggested), so "Create ticket" opens their ticket entry.
  for r in
    select l.id, l.load_date, l.planned_quantity, coalesce(l.unit_code, ol.unit_code) as unit_code, tr.unit_number,
           coalesce(mt.name, ol.description, '') as material_name, u.abbreviation
      from public.order_loads l
      join public.orders o on o.id = l.order_id and o.company_id = l.company_id
      join public.dispatch_assignments a on a.load_id = l.id and a.company_id = l.company_id and a.status = 'active'
      join public.trucks tr on tr.id = a.truck_id and tr.company_id = a.company_id
      left join lateral (select x.unit_code, x.description, x.material_id from public.order_lines x
                          where x.order_id = o.id and x.company_id = o.company_id and x.kind = 'material' order by x.line_no limit 1) ol on true
      left join public.materials mt on mt.id = ol.material_id and mt.company_id = o.company_id
      left join public.units_of_measure u on u.company_id = l.company_id and u.code = coalesce(l.unit_code, ol.unit_code)
     where l.company_id = v_demo and l.status = 'planned' and l.load_date between v_today - 7 and v_today
       and o.status in ('scheduled', 'dispatched', 'in_progress', 'partially_completed', 'completed')
       and coalesce(l.unit_code, ol.unit_code) is not null
       and not exists (select 1 from public.delivery_tickets t where t.load_id = l.id and t.company_id = l.company_id and t.status <> 'superseded' and t.status <> 'voided')
       and not exists (select 1 from public.delivery_tickets t where t.company_id = l.company_id and t.truck_id = a.truck_id
                         and t.status <> 'superseded' and t.status <> 'voided' and (t.delivered_at at time zone v_tz)::date = l.load_date)
     order by l.load_date desc, l.start_time
     limit 2
  loop
    v_i := v_i + 1;
    v_unit := r.unit_code;
    insert into public.pit_tickets (company_id, location_id, upload_id, row_number, ticket_number, ticket_key, ticket_date, ticket_time,
                                    truck_text, truck_key, quantity, unit_text, unit_code, material_text)
    values (v_demo, v_loc.id, v_up, v_i + 1, format('DEMO-P%s', 40100 + v_i), private.pit_key(format('DEMO-P%s', 40100 + v_i)), r.load_date, time '07:40',
            left(r.unit_number, 40), left(private.pit_truck_key(r.unit_number), 40),
            case when v_unit in ('load', 'each') then 1 else coalesce(nullif(r.planned_quantity, 0), 22.4) end,
            left(coalesce(r.abbreviation, v_unit), 30), v_unit, left(r.material_name, 120))
    on conflict do nothing
    returning id into v_id;
    if v_id is not null then
      v_n := v_n + 1;
    end if;
    v_id := null;
  end loop;
  -- None found (every recent load has its ticket): one row of a demo truck yesterday, still hauled but not ticketed.
  if not exists (select 1 from public.pit_tickets where upload_id = v_up and ticket_key like 'DEMOP4%') then
    select tr.unit_number into v_num from public.trucks tr where tr.company_id = v_demo and tr.active order by tr.unit_number limit 1;
    select code into v_unit from public.units_of_measure where company_id = v_demo and code = 'ton';
    v_i := v_i + 1;
    insert into public.pit_tickets (company_id, location_id, upload_id, row_number, ticket_number, ticket_key, ticket_date, ticket_time,
                                    truck_text, truck_key, quantity, unit_text, unit_code, material_text)
    values (v_demo, v_loc.id, v_up, v_i + 1, 'DEMO-P40199', 'DEMOP40199', v_today - 1, time '13:10', left(coalesce(v_num, 'Truck 7'), 40),
            left(private.pit_truck_key(coalesce(v_num, 'Truck 7')), 40), 22.4, 't', v_unit, 'Crushed stone (demo)')
    on conflict do nothing;
    v_n := v_n + 1;
  end if;

  -- Not ours: another hauler's truck on the company's pit account, marked by the office with the reason.
  v_i := v_i + 1;
  select code into v_unit from public.units_of_measure where company_id = v_demo and code = 'ton';
  insert into public.pit_tickets (company_id, location_id, upload_id, row_number, ticket_number, ticket_key, ticket_date, ticket_time,
                                  truck_text, truck_key, quantity, unit_text, unit_code, material_text, not_ours_reason, not_ours_by, not_ours_at)
  values (v_demo, v_loc.id, v_up, v_i + 1, 'DEMO-P40777', 'DEMOP40777', v_today - 2, time '09:05', 'H-52', 'h52', 18.2, 't', v_unit,
          'Crushed stone (demo)', 'Another hauler''s truck on our pit account (demo)', auth.uid(), now())
  on conflict do nothing;
  v_n := v_n + 1;

  update public.pit_ticket_uploads set row_count = v_n, new_rows = v_n, with_prices = exists (select 1 from public.pit_ticket_prices pr join public.pit_tickets p on p.id = pr.pit_ticket_id where p.upload_id = v_up)
   where id = v_up;
  return v_n;
end;
$$;

revoke all on function public.demo_pit_ticket_samples() from public, anon;
grant execute on function public.demo_pit_ticket_samples() to authenticated;

notify pgrst, 'reload schema';

-- Verification
do $$
begin
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname, p.proname) in (('private', 'pit_costs_ok'), ('private', 'pit_unit_code'), ('private', 'pit_ticket_states'),
                                     ('private', 'pit_ticket_brief'), ('private', 'pit_row_json'), ('private', 'pit_person'),
                                     ('private', 'pit_row_for_change'), ('private', 'pit_state_of'),
                                     ('public', 'pit_ticket_locations'), ('public', 'pit_ticket_upload'), ('public', 'pit_ticket_list'),
                                     ('public', 'pit_ticket_differences'), ('public', 'pit_ticket_confirm'), ('public', 'pit_ticket_reject'),
                                     ('public', 'pit_ticket_not_ours'), ('public', 'pit_ticket_not_ours_undo'),
                                     ('public', 'pit_ticket_keep_difference'), ('public', 'pit_ticket_for_entry'),
                                     ('public', 'demo_pit_ticket_samples'))
      and not (p.prosecdef and coalesce(p.proconfig, '{}') @> array['search_path=""']))
  then
    raise exception 'A new function is not a pinned security definer function.';
  end if;
  if has_table_privilege('authenticated', 'public.pit_tickets', 'insert') or has_table_privilege('authenticated', 'public.pit_tickets', 'update')
     or has_table_privilege('authenticated', 'public.pit_ticket_prices', 'insert')
     or has_table_privilege('anon', 'public.pit_tickets', 'select') or has_table_privilege('anon', 'public.pit_ticket_prices', 'select') then
    raise exception 'Pit tickets are written through their functions only.';
  end if;
end;
$$;
