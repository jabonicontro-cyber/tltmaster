-- =============================================================================
-- Printable delivery tickets (TKP1, owner 2026-11-28; master plan §12).
--
-- (1) Blank ticket pads: an office user asks for N blank tickets (1 to 200); Taviron reserves the company's next N
--     numbers and returns a printable page (2 tickets per letter page). Numbering continues from the last reserved
--     range, so two printed tickets never share a number:
--       * public.ticket_pad_counters  one row per company: the next free pad number (locked FOR UPDATE while a range
--                                     is reserved, so concurrent prints are serialized), and who set the starting
--                                     number once (a company moving from existing paper books).
--       * public.ticket_pad_ranges    one row per print: first and last number, sample (a demo company), who printed
--                                     and when. An exclusion constraint makes overlapping ranges in one company
--                                     impossible, even if the counter were ever wrong.
--     Who may print: tickets.edit (the people who enter delivery tickets: owner, office, dispatcher by default).
--     Setting the starting number once: settings.manage (a company setting; owner by default), only before the
--     first print.
-- (2) A printed copy of any ticket: the app reads the ticket with the person's own access (row-level security). This
--     migration adds public.ticket_print_details(uuid) for the two things the page cannot read itself: the matched pit
--     ticket number (only for tickets.review, the people who read pit tickets) and whether the copy is a sample.
--
-- Numbers never look like Taviron's own ticket numbers (ticket_ref_key): pad numbers are digits only; Taviron's
-- ticket numbers carry the prefix letters of Settings → Numbering (TKT-1001 → TKT1001). A print is refused while the
-- ticket prefix has no letter, a prefix without a letter is refused once pads exist (trigger on document_sequences),
-- and a range skips past any older digits-only Taviron ticket number it would meet.
--
-- Demo companies print the same way; their ranges are marked sample and the page says SAMPLE. Their numbers stay in
-- the demo company (the counter is per company).
-- (3) The pad ticket number on a delivery ticket (delivery_tickets.pad_number; section 3 below).
-- Additive (two tables, one nullable column, functions, two triggers; three ticket entry functions renamed to private
-- and wrapped under their public names with the same arguments and results). Works with the code before it (the
-- payloads simply carry no pad number) and after it.
-- Reversible: supabase/rollbacks/20261120026100_printable_tickets.down.sql
-- =============================================================================

create extension if not exists btree_gist with schema extensions;

create table if not exists public.ticket_pad_counters (
  company_id    uuid primary key references public.companies (id) on delete cascade,
  next_number   bigint not null default 1001 check (next_number between 1 and 1000000000),
  start_set_by  uuid references auth.users (id) on delete set null,
  start_set_at  timestamptz,
  updated_at    timestamptz not null default now()
);

create table if not exists public.ticket_pad_ranges (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies (id) on delete cascade,
  first_number  bigint not null check (first_number >= 1),
  last_number   bigint not null check (last_number >= first_number and last_number <= 999999999 and last_number - first_number < 200),
  ticket_count  integer generated always as ((last_number - first_number + 1)::integer) stored,
  is_sample     boolean not null default false,
  request_key   uuid not null,
  printed_by    uuid references auth.users (id) on delete set null default auth.uid(),
  printed_at    timestamptz not null default now(),
  unique (company_id, request_key),
  constraint ticket_pad_ranges_no_overlap exclude using gist (
    company_id with =, int8range(first_number, last_number, '[]') with &&)
);
create index if not exists ticket_pad_ranges_recent on public.ticket_pad_ranges (company_id, printed_at desc);

-- Reading: the people who print pads (tickets.edit) and the people who review tickets. No client writes.
alter table public.ticket_pad_counters enable row level security;
alter table public.ticket_pad_ranges enable row level security;
revoke all on public.ticket_pad_counters, public.ticket_pad_ranges from anon, authenticated;
grant select on public.ticket_pad_counters, public.ticket_pad_ranges to authenticated;
-- A company that is read-only over an unpaid bill reserves no new pad numbers (PAY1 guard, security review 2026-11-28).
select private.billing_guard_attach();

drop policy if exists ticket_pad_counters_read on public.ticket_pad_counters;
create policy ticket_pad_counters_read on public.ticket_pad_counters for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('tickets.edit')) or (select private.has_permission('tickets.review'))));
drop policy if exists ticket_pad_ranges_read on public.ticket_pad_ranges;
create policy ticket_pad_ranges_read on public.ticket_pad_ranges for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('tickets.edit')) or (select private.has_permission('tickets.review'))));

-- -----------------------------------------------------------------------------
-- Rules shared with the app (src/lib/tickets/pads.ts mirrors them; tests/db/printable-tickets.test.ts checks)
-- -----------------------------------------------------------------------------

-- Does the company's own ticket numbering carry a letter (so its numbers can never equal a digits-only pad number)?
create or replace function private.ticket_pad_prefix_ok(p_company uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select d.prefix ~ '[A-Za-z]' from public.document_sequences d where d.company_id = p_company and d.key = 'ticket'), true);
$$;
revoke all on function private.ticket_pad_prefix_ok(uuid) from public, anon, authenticated;

-- Once pads exist, Taviron's ticket prefix keeps a letter (otherwise TKT-less numbers could equal printed ones).
create or replace function private.ticket_pad_prefix_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.key = 'ticket' and new.prefix is distinct from old.prefix and new.prefix !~ '[A-Za-z]'
     and exists (select 1 from public.ticket_pad_ranges r where r.company_id = new.company_id) then
    raise exception 'Keep at least one letter in the ticket prefix: blank ticket pads use numbers only, and the two must never look alike.'
      using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function private.ticket_pad_prefix_guard() from public, anon, authenticated;
drop trigger if exists document_sequences_ticket_pad_prefix on public.document_sequences;
create trigger document_sequences_ticket_pad_prefix before update on public.document_sequences
  for each row execute function private.ticket_pad_prefix_guard();

-- A range as the app reads it.
create or replace function private.ticket_pad_range_json(r public.ticket_pad_ranges, p_already boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('id', r.id, 'first_number', r.first_number, 'last_number', r.last_number, 'count', r.ticket_count,
                            'sample', r.is_sample, 'printed_at', r.printed_at, 'already', p_already);
$$;
revoke all on function private.ticket_pad_range_json(public.ticket_pad_ranges, boolean) from public, anon;

-- -----------------------------------------------------------------------------
-- Reserve the next numbers (tickets.edit). Idempotent per request key: the same form sent twice prints one range.
-- -----------------------------------------------------------------------------
create or replace function public.ticket_pad_reserve(p_count integer, p_request_key uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_range   public.ticket_pad_ranges%rowtype;
  v_next    bigint;
  v_first   bigint;
  v_last    bigint;
  v_sample  boolean;
begin
  perform private.require_permission('tickets.edit');
  if p_count is null or p_count < 1 or p_count > 200 then
    raise exception 'Choose between 1 and 200 tickets.' using errcode = '22023';
  end if;
  if p_request_key is null then
    raise exception 'The print request could not be read. Try again.' using errcode = '22023';
  end if;
  select * into v_range from public.ticket_pad_ranges where company_id = v_company and request_key = p_request_key;
  if found then
    return private.ticket_pad_range_json(v_range, true);
  end if;
  if not private.ticket_pad_prefix_ok(v_company) then
    raise exception 'Your Taviron ticket numbers have no letters, so printed numbers could look the same. Add a letter to the ticket prefix in Settings, Numbering, then print.'
      using errcode = '22023';
  end if;

  -- One locked row per company serializes concurrent prints; a rolled-back print rolls the counter back with it.
  insert into public.ticket_pad_counters (company_id) values (v_company) on conflict (company_id) do nothing;
  select next_number into v_next from public.ticket_pad_counters where company_id = v_company for update;
  -- The same request key may have committed while this one waited for the lock.
  select * into v_range from public.ticket_pad_ranges where company_id = v_company and request_key = p_request_key;
  if found then
    return private.ticket_pad_range_json(v_range, true);
  end if;

  v_first := v_next;
  -- An older Taviron ticket number made of digits only (from a prefix without letters before any pad was printed)
  -- inside the range: start after the highest such number instead.
  if exists (select 1 from public.delivery_tickets t where t.company_id = v_company and t.ticket_ref_key ~ '^[0-9]{1,9}$'
              and t.ticket_ref_key::bigint between v_first and v_first + p_count - 1) then
    select max(t.ticket_ref_key::bigint) + 1 into v_first
      from public.delivery_tickets t
     where t.company_id = v_company and t.ticket_ref_key ~ '^[0-9]{1,9}$';
  end if;
  v_last := v_first + p_count - 1;
  if v_last > 999999999 then
    raise exception 'The ticket numbers have reached 999,999,999. Contact Taviron support.' using errcode = '22023';
  end if;

  select c.is_demo into v_sample from public.companies c where c.id = v_company;
  insert into public.ticket_pad_ranges (company_id, first_number, last_number, is_sample, request_key)
  values (v_company, v_first, v_last, coalesce(v_sample, false), p_request_key)
  returning * into v_range;
  update public.ticket_pad_counters set next_number = v_last + 1, updated_at = now() where company_id = v_company;

  perform private.log_event('ticket_pads.printed', 'ticket_pad_range', v_range.id,
    format('Blank tickets %s to %s printed (%s)%s', v_first, v_last, p_count, case when v_range.is_sample then ', sample' else '' end),
    jsonb_build_object('first_number', v_first, 'last_number', v_last, 'count', p_count, 'sample', v_range.is_sample));
  return private.ticket_pad_range_json(v_range, false);
end;
$$;

-- -----------------------------------------------------------------------------
-- The starting number, set once (settings.manage), before the first print: a company moving from existing books.
-- -----------------------------------------------------------------------------
create or replace function public.ticket_pad_set_start(p_first bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_counter public.ticket_pad_counters%rowtype;
begin
  perform private.require_permission('settings.manage');
  if p_first is null or p_first < 1 or p_first > 999999000 then
    raise exception 'Choose a starting number from 1 to 999,999,000.' using errcode = '22023';
  end if;
  insert into public.ticket_pad_counters (company_id) values (v_company) on conflict (company_id) do nothing;
  select * into v_counter from public.ticket_pad_counters where company_id = v_company for update;
  if v_counter.start_set_at is not null then
    raise exception 'The starting number was already set. Numbers continue from the last printed ticket.' using errcode = '22023';
  end if;
  if exists (select 1 from public.ticket_pad_ranges r where r.company_id = v_company) then
    raise exception 'Tickets were already printed. Numbers continue from the last printed ticket.' using errcode = '22023';
  end if;
  update public.ticket_pad_counters
     set next_number = p_first, start_set_by = auth.uid(), start_set_at = now(), updated_at = now()
   where company_id = v_company
  returning * into v_counter;
  perform private.log_event('ticket_pads.start_set', 'company', v_company,
    format('Blank ticket numbering starts at %s', p_first), jsonb_build_object('first_number', p_first));
  return jsonb_build_object('next_number', v_counter.next_number, 'start_set_at', v_counter.start_set_at);
end;
$$;

-- -----------------------------------------------------------------------------
-- What a printed copy of a ticket needs beyond the person's own reads (tickets.view): whether it is a sample, and the
-- matched pit ticket number for people who read pit tickets (tickets.review). No money.
-- -----------------------------------------------------------------------------
create or replace function public.ticket_print_details(p_ticket uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_t       public.delivery_tickets%rowtype;
  v_day     date;
  v_pit     text;
  v_review  boolean := private.has_permission('tickets.review');
begin
  perform private.require_permission('tickets.view');
  select * into v_t from public.delivery_tickets where id = p_ticket and company_id = v_company;
  if not found then
    raise exception 'Ticket not found.' using errcode = 'P0002';
  end if;
  if v_review and v_t.status not in ('voided', 'superseded') then
    v_day := (v_t.delivered_at at time zone private.business_timezone(v_company))::date;
    select p.ticket_number into v_pit
      from private.pit_ticket_states(v_company, null, null, v_day - 2, v_day + 2) s
      join public.pit_tickets p on p.id = s.pit_ticket_id and p.company_id = v_company
     where s.ticket_id = v_t.id and s.state in ('matched', 'difference')
     order by p.ticket_date, p.ticket_number
     limit 1;
  end if;
  return jsonb_build_object(
    'sample', coalesce((select c.is_demo from public.companies c where c.id = v_company), false),
    'pit_shown', v_review,
    'pit_ticket_number', v_pit);
end;
$$;

revoke all on function public.ticket_pad_reserve(integer, uuid), public.ticket_pad_set_start(bigint),
  public.ticket_print_details(uuid) from public, anon;
grant execute on function public.ticket_pad_reserve(integer, uuid), public.ticket_pad_set_start(bigint),
  public.ticket_print_details(uuid) to authenticated;

-- =============================================================================
-- (3) The pad ticket number on a delivery ticket (owner decision 2026-11-28, TKP1 question 1: separate fields).
--
-- delivery_tickets.pad_number is the company's own printed pad number ("Pad ticket #"), beside external_reference
-- ("Paper / scale ticket #"), which stays the pit's scale ticket number: pit matching is unchanged. Entered by the
-- driver or the office (the AI ticket reader only suggests it to a reviewer). Never blocks a ticket; it is flagged
-- for office review (status needs_review) when:
--   * pad_number_not_printed  the number is not in any range the company printed;
--   * duplicate_pad_number    another live ticket of the company has the same pad number.
-- How it reaches the row: the four public entry points (submit_delivery_ticket, driver_submit_ticket,
-- submit_ticket_without_dispatch, correct_delivery_ticket) read "pad_number" from their payload into a
-- transaction-local setting (tlt.pad_number) around the unchanged original body, and a BEFORE INSERT trigger applies
-- it. The originals of the last three are kept as private.*_tkp1_base (renamed and moved; their bodies untouched);
-- submit_delivery_ticket is three lines and is redefined in full. A payload without the key keeps a correction's
-- previous pad number; an empty value clears it.
-- =============================================================================

alter table public.delivery_tickets add column if not exists pad_number bigint
  check (pad_number is null or pad_number between 1 and 999999999);
create index if not exists delivery_tickets_pad_number on public.delivery_tickets (company_id, pad_number) where pad_number is not null;

create or replace function private.ticket_pad_number_apply()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_in      text := current_setting('tlt.pad_number', true);
  v_reasons text[] := '{}';
begin
  if v_in is null or v_in = '~' then
    -- Not given: a correction keeps the previous revision's pad number.
    if new.supersedes_id is not null and new.pad_number is null then
      select t.pad_number into new.pad_number from public.delivery_tickets t where t.id = new.supersedes_id and t.company_id = new.company_id;
    end if;
  elsif v_in = '' then
    new.pad_number := null;
  elsif v_in ~ '^[0-9]{1,9}$' and v_in::bigint >= 1 then
    new.pad_number := v_in::bigint;
  else
    raise exception 'The pad ticket number is the number printed in red on your blank ticket: digits only.' using errcode = '22023';
  end if;

  if new.pad_number is not null and new.status in ('submitted', 'needs_review') then
    if not exists (select 1 from public.ticket_pad_ranges r
                    where r.company_id = new.company_id and new.pad_number between r.first_number and r.last_number) then
      v_reasons := v_reasons || 'pad_number_not_printed'::text;
    end if;
    if exists (select 1 from public.delivery_tickets t
                where t.company_id = new.company_id and t.pad_number = new.pad_number
                  and t.ticket_number is distinct from new.ticket_number and t.status not in ('voided', 'superseded')) then
      v_reasons := v_reasons || 'duplicate_pad_number'::text;
    end if;
    if cardinality(v_reasons) > 0 then
      new.review_reasons := coalesce(new.review_reasons, '{}') || array(select x from unnest(v_reasons) x where not x = any (coalesce(new.review_reasons, '{}')));
      if new.status = 'submitted' then
        new.status := 'needs_review';
      end if;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.ticket_pad_number_apply() from public, anon, authenticated;
drop trigger if exists c_ticket_pad_number on public.delivery_tickets;
create trigger c_ticket_pad_number before insert on public.delivery_tickets
  for each row execute function private.ticket_pad_number_apply();

-- The payload's pad number, for the trigger: '~' = not given, '' = none, otherwise the typed value.
create or replace function private.ticket_pad_number_set(p_payload jsonb)
returns void
language sql
set search_path = ''
as $$
  select set_config('tlt.pad_number',
    case when p_payload ? 'pad_number' then coalesce(trim(p_payload ->> 'pad_number'), '') else '~' end, true);
$$;
revoke all on function private.ticket_pad_number_set(jsonb) from public, anon, authenticated;

-- The originals, unchanged, under a private name (grants removed: only the wrappers below call them).
alter function public.driver_submit_ticket(jsonb) rename to driver_submit_ticket_tkp1_base;
alter function public.driver_submit_ticket_tkp1_base(jsonb) set schema private;
alter function public.submit_ticket_without_dispatch(jsonb) rename to submit_ticket_without_dispatch_tkp1_base;
alter function public.submit_ticket_without_dispatch_tkp1_base(jsonb) set schema private;
alter function public.correct_delivery_ticket(uuid, jsonb, text) rename to correct_delivery_ticket_tkp1_base;
alter function public.correct_delivery_ticket_tkp1_base(uuid, jsonb, text) set schema private;
revoke all on function private.driver_submit_ticket_tkp1_base(jsonb), private.submit_ticket_without_dispatch_tkp1_base(jsonb),
  private.correct_delivery_ticket_tkp1_base(uuid, jsonb, text) from public, anon, authenticated;

create or replace function public.submit_delivery_ticket(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_out     jsonb;
begin
  perform private.require_permission('tickets.edit');
  v_company := private.require_company();
  perform private.ticket_pad_number_set(p_payload);
  v_out := private.create_ticket(v_company, p_payload, 'office');
  perform set_config('tlt.pad_number', '~', true);
  return v_out;
end;
$$;

create or replace function public.driver_submit_ticket(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_out jsonb;
begin
  perform private.ticket_pad_number_set(p_payload);
  v_out := private.driver_submit_ticket_tkp1_base(p_payload);
  perform set_config('tlt.pad_number', '~', true);
  return v_out;
end;
$$;

create or replace function public.submit_ticket_without_dispatch(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_out jsonb;
begin
  perform private.ticket_pad_number_set(p_payload);
  v_out := private.submit_ticket_without_dispatch_tkp1_base(p_payload);
  perform set_config('tlt.pad_number', '~', true);
  return v_out;
end;
$$;

create or replace function public.correct_delivery_ticket(p_ticket_id uuid, p_payload jsonb, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_out jsonb;
begin
  perform private.ticket_pad_number_set(p_payload);
  v_out := private.correct_delivery_ticket_tkp1_base(p_ticket_id, p_payload, p_reason);
  perform set_config('tlt.pad_number', '~', true);
  return v_out;
end;
$$;

revoke all on function public.submit_delivery_ticket(jsonb), public.driver_submit_ticket(jsonb),
  public.submit_ticket_without_dispatch(jsonb), public.correct_delivery_ticket(uuid, jsonb, text) from public, anon;
grant execute on function public.submit_delivery_ticket(jsonb), public.driver_submit_ticket(jsonb),
  public.submit_ticket_without_dispatch(jsonb), public.correct_delivery_ticket(uuid, jsonb, text) to authenticated, service_role;
