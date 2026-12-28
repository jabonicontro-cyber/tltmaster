-- =============================================================================
-- PINV1 "Scan a parts invoice" (owner decisions 2026-12; master plan §12 PINV1, docs/AI.md §19).
--
-- Mechanics and office staff photograph a supplier's parts invoice; the AI reading (capability parts_invoice_reading,
-- off until it has evaluation evidence) or the person types the lines; the person checks them and saves them into
-- parts inventory. Owner decisions:
--   1. Each line goes into stock by default; per line the person can instead choose "used on a truck" (a truck of the
--      company, at one of the person's bases) or "for a work order" (an open work order). A part used on a truck
--      without a work order cannot be returned to stock afterwards (part_return only reverses uses on a work order).
--   2. Prices and costs are saved only by people with maintenance.costs. Lines from anyone else (quantities, part names)
--      are saved at once; their prices wait on "Invoices to price-check" for a cost holder to confirm. A company lets
--      mechanics price invoices by giving them maintenance.costs (no separate setting).
--   3. Entering an invoice needs maintenance.manage (mechanics and owners by default; the office only when an owner
--      grants it). The invoice photo is visible only to cost holders.
--
-- Tables
--   parts_invoices         supplier, invoice number and date, base, status (needs_price_check / complete), whether the
--                          lines came from a reading, the submission key, who entered it. maintenance.view reads it (and
--                          only the invoices at the person's bases); the photo's path is not readable (has_photo is).
--   parts_invoice_lines    part, what was printed, quantity and where it went (stock / truck / work_order).
--   parts_invoice_prices   unit cost and line total per line, tax and total per invoice (line_id null), their source
--                          (typed by a cost holder, or the AI / sample reading waiting to be confirmed) and whether a cost
--                          holder confirmed them. maintenance.costs only (RLS); written only by the functions below.
--   private.parts_invoice_readings  the prices an AI (or demo sample) reading found on a scan by someone WITHOUT
--                          maintenance.costs: held out of the browser so that person never sees them, then attached to the
--                          invoice as unconfirmed suggestions for the cost holder. Not readable by any app user.
--   part_movements gains truck_id (a part used on a truck) and invoice_line_id (the line that brought it in).
--
-- Functions
--   parts_invoice_submit(p)                  maintenance.manage; idempotent on the submission key, one invoice per
--                                            supplier + invoice number (advisory locks on both); bases (my_bases);
--                                            stock, truck and work-order lines; prices only from a cost holder outside a
--                                            support visit (p.with_prices = false narrows it, for role previews).
--   parts_invoice_confirm_prices(invoice, p) maintenance.costs, never during a support visit: every line's unit cost,
--                                            filled into the received stock movement and, for work-order lines, a part
--                                            cost line on the work order; status complete. Audited.
--   parts_invoice_hold_reading(company, user, prices, simulated)  service role only (the scan route's admin client).
--   parts_invoice_photo_begin / _path        the photo in the private maintenance-photos bucket; the path only for
--                                            maintenance.costs.
--   private.maintenance_cost_audit_action    price entries of parts invoices and work order cost lines carry figures:
--                                            the audit log shows them only with maintenance.costs (audit_read replaced).
--   demo_parts_invoice_samples()             demo owner only, once: one priced invoice and one waiting for prices.
--
-- Read-only after an unpaid Taviron bill (PAY1): the guard is attached to the new tables.
-- Additive. Works with the code before and after it. Reversible: supabase/rollbacks/20261120027640_parts_invoices.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------
create table public.parts_invoices (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies (id),
  base_id         uuid,
  supplier        text not null check (length(trim(supplier)) between 1 and 120),
  invoice_number  text not null default '' check (length(invoice_number) <= 60),
  invoice_date    date check (invoice_date between date '2000-01-01' and date '2099-12-31'),
  status          text not null default 'needs_price_check' check (status in ('needs_price_check', 'complete')),
  source          text not null default 'typed' check (source in ('typed', 'ai_reading', 'sample_reading')),
  photo_path      text unique check (photo_path ~ '^[0-9a-f-]{36}/parts-invoices/[0-9a-f-]{36}\.(jpg|png|webp)$'),
  photo_mime      text check (photo_mime in ('image/jpeg', 'image/png', 'image/webp')),
  has_photo       boolean generated always as (photo_path is not null) stored,
  note            text not null default '' check (length(note) <= 300),
  submission_key  uuid not null,
  created_by      uuid references auth.users (id) on delete set null default auth.uid(),
  created_at      timestamptz not null default now(),
  priced_by       uuid references auth.users (id) on delete set null,
  priced_at       timestamptz,
  unique (company_id, id),
  unique (company_id, submission_key),
  foreign key (company_id, base_id) references public.dispatch_bases (company_id, id)
);
comment on table public.parts_invoices is 'PINV1: supplier parts invoices entered into parts inventory (no money; prices in parts_invoice_prices).';
create unique index parts_invoices_number_unique on public.parts_invoices (company_id, lower(trim(supplier)), lower(trim(invoice_number))) where invoice_number <> '';
create index parts_invoices_status_idx on public.parts_invoices (company_id, status, created_at desc);

create table public.parts_invoice_lines (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies (id),
  invoice_id     uuid not null,
  position       integer not null check (position between 1 and 60),
  part_id        uuid not null,
  description    text not null default '' check (length(description) <= 200),
  quantity       numeric(12, 2) not null check (quantity > 0 and quantity <= 1000000),
  disposition    text not null default 'stock' check (disposition in ('stock', 'truck', 'work_order')),
  truck_id       uuid,
  work_order_id  uuid,
  -- The part cost line this line added to its work order (once its price is known).
  cost_line_id   uuid references public.work_order_costs (id) on delete set null,
  created_at     timestamptz not null default now(),
  unique (company_id, id),
  unique (invoice_id, position),
  check ((disposition = 'stock' and truck_id is null and work_order_id is null)
      or (disposition = 'truck' and truck_id is not null and work_order_id is null)
      or (disposition = 'work_order' and work_order_id is not null and truck_id is null)),
  foreign key (company_id, invoice_id) references public.parts_invoices (company_id, id) on delete cascade,
  foreign key (company_id, part_id) references public.parts (company_id, id),
  foreign key (company_id, truck_id) references public.trucks (company_id, id),
  foreign key (company_id, work_order_id) references public.work_orders (company_id, id)
);
create index parts_invoice_lines_invoice_idx on public.parts_invoice_lines (invoice_id, position);

create table public.parts_invoice_prices (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies (id),
  invoice_id        uuid not null,
  -- null: the invoice's own tax and total.
  line_id           uuid,
  unit_cost_cents   bigint check (unit_cost_cents between 0 and 100000000),
  line_total_cents  bigint check (line_total_cents between 0 and 10000000000),
  tax_cents         bigint check (tax_cents between 0 and 10000000000),
  total_cents       bigint check (total_cents between 0 and 10000000000),
  -- entered: typed or confirmed by a cost holder; ai_reading / sample_reading: read from the photo, not yet confirmed.
  source            text not null check (source in ('entered', 'ai_reading', 'sample_reading')),
  confirmed         boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_by        uuid references auth.users (id) on delete set null,
  updated_at        timestamptz not null default now(),
  unique nulls not distinct (invoice_id, line_id),
  check (line_id is null or (tax_cents is null and total_cents is null)),
  check (line_id is not null or (unit_cost_cents is null and line_total_cents is null)),
  foreign key (company_id, invoice_id) references public.parts_invoices (company_id, id) on delete cascade,
  foreign key (company_id, line_id) references public.parts_invoice_lines (company_id, id) on delete cascade
);
comment on table public.parts_invoice_prices is 'PINV1: what the parts on an invoice cost. maintenance.costs only (RLS); written by the parts invoice functions.';

create table private.parts_invoice_readings (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  prices      jsonb not null,
  simulated   boolean not null default false,
  created_at  timestamptz not null default now(),
  used_at     timestamptz
);
create index parts_invoice_readings_age on private.parts_invoice_readings (created_at);
revoke all on private.parts_invoice_readings from public, anon, authenticated;

alter table public.part_movements add column truck_id uuid;
alter table public.part_movements add column invoice_line_id uuid;
alter table public.part_movements add constraint part_movements_truck_fk foreign key (company_id, truck_id) references public.trucks (company_id, id);
alter table public.part_movements add constraint part_movements_invoice_line_fk foreign key (company_id, invoice_line_id) references public.parts_invoice_lines (company_id, id);
alter table public.part_movements add constraint part_movements_truck_use check (truck_id is null or (kind = 'used' and work_order_id is null));
create index part_movements_truck_idx on public.part_movements (truck_id) where truck_id is not null;
create index part_movements_invoice_line_idx on public.part_movements (invoice_line_id) where invoice_line_id is not null;
grant select (truck_id, invoice_line_id) on public.part_movements to authenticated;

-- -----------------------------------------------------------------------------
-- 2. Who reads what
-- -----------------------------------------------------------------------------
alter table public.parts_invoices enable row level security;
alter table public.parts_invoice_lines enable row level security;
alter table public.parts_invoice_prices enable row level security;

create policy parts_invoices_read on public.parts_invoices for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('maintenance.view')));
create policy parts_invoices_base_access on public.parts_invoices as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or base_id is null or array[base_id] <@ (select private.my_bases()));

create policy parts_invoice_lines_read on public.parts_invoice_lines for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('maintenance.view')));
create policy parts_invoice_lines_base_access on public.parts_invoice_lines as restrictive for select to authenticated
  using ((select private.base_unrestricted())
         or (exists (select 1 from public.parts_invoices i where i.id = parts_invoice_lines.invoice_id)
             and (truck_id is null or exists (select 1 from public.trucks t where t.id = parts_invoice_lines.truck_id))
             and (work_order_id is null or exists (select 1 from public.work_orders w where w.id = parts_invoice_lines.work_order_id))));

create policy parts_invoice_prices_read on public.parts_invoice_prices for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('maintenance.costs')));
create policy parts_invoice_prices_base_access on public.parts_invoice_prices as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or exists (select 1 from public.parts_invoices i where i.id = parts_invoice_prices.invoice_id));

-- A part used on a truck is read like the truck (base access).
create policy part_movements_truck_access on public.part_movements as restrictive for select to authenticated
  using ((select private.base_unrestricted()) or truck_id is null or exists (select 1 from public.trucks t where t.id = part_movements.truck_id));

revoke all on public.parts_invoices, public.parts_invoice_lines, public.parts_invoice_prices from anon, authenticated;
-- The photo's storage path is not granted: cost holders open the photo through parts_invoice_photo_path().
grant select (id, company_id, base_id, supplier, invoice_number, invoice_date, status, source, has_photo, note, submission_key,
              created_by, created_at, priced_by, priced_at) on public.parts_invoices to authenticated;
grant select on public.parts_invoice_lines, public.parts_invoice_prices to authenticated;

-- Read-only after an unpaid Taviron bill (PAY1, 20261120025710).
create trigger a_billing_read_only before insert or update or delete on public.parts_invoices for each row execute function private.billing_write_guard();
create trigger a_billing_read_only before insert or update or delete on public.parts_invoice_lines for each row execute function private.billing_write_guard();
create trigger a_billing_read_only before insert or update or delete on public.parts_invoice_prices for each row execute function private.billing_write_guard();

-- -----------------------------------------------------------------------------
-- 3. History: price entries only with maintenance.costs
-- -----------------------------------------------------------------------------
create or replace function private.maintenance_cost_audit_action(p_action text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_action like 'parts_invoice_price.%' or p_action like 'work_order_cost.%', false);
$$;
revoke all on function private.maintenance_cost_audit_action(text) from public, anon, authenticated;
-- Policies call it as the reading person: execute is needed, it reads nothing.
grant execute on function private.maintenance_cost_audit_action(text) to authenticated;

drop policy if exists audit_read on public.audit_events;
create policy audit_read on public.audit_events for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('audit.view'))
         and (not private.cost_audit_action(action) or (select private.costs_ok()))
         and (not private.maintenance_cost_audit_action(action) or (select private.has_permission('maintenance.costs'))));

-- -----------------------------------------------------------------------------
-- 4. Helpers
-- -----------------------------------------------------------------------------
-- Cents from a JSON value: null when missing or empty; refuses anything that is not a whole number of cents in range.
create or replace function private.parts_invoice_cents(p jsonb, p_key text, p_max bigint)
returns bigint
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := p ->> p_key;
begin
  if v is null or trim(v) = '' then
    return null;
  end if;
  if trim(v) !~ '^\d{1,12}$' or trim(v)::bigint > p_max then
    raise exception 'Enter prices of $0 or more.' using errcode = '22023';
  end if;
  return trim(v)::bigint;
end;
$$;
revoke all on function private.parts_invoice_cents(jsonb, text, bigint) from public, anon, authenticated;

-- A truck of the caller's company that the caller may work with (own fleet, at one of their bases).
create or replace function private.parts_invoice_truck(p_company uuid, p_truck uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_base uuid;
begin
  select t.base_id into v_base from public.trucks t where t.id = p_truck and t.company_id = p_company and t.hauler_id is null;
  if not found then
    raise exception 'Choose one of your company''s trucks.' using errcode = 'P0002';
  end if;
  if v_base is not null and not private.base_unrestricted() and not (v_base = any (private.my_bases())) then
    raise exception 'You can only work with trucks at your dispatch bases.' using errcode = '42501';
  end if;
  return p_truck;
end;
$$;
revoke all on function private.parts_invoice_truck(uuid, uuid) from public, anon, authenticated;

-- An open work order of the caller's company at the caller's bases, locked.
create or replace function private.parts_invoice_work_order(p_company uuid, p_wo uuid)
returns public.work_orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  w public.work_orders%rowtype;
  v_base uuid;
begin
  select * into w from public.work_orders where id = p_wo and company_id = p_company for update;
  if not found then
    raise exception 'Work order not found.' using errcode = 'P0002';
  end if;
  if w.status in ('completed', 'closed', 'canceled') then
    raise exception 'Work order % is closed. Choose an open work order.', w.number using errcode = '22023';
  end if;
  if not private.base_unrestricted() then
    for v_base in select base_id from public.trucks where id = w.truck_id union all select base_id from public.trailers where id = w.trailer_id loop
      if v_base is not null and not (v_base = any (private.my_bases())) then
        raise exception 'You can only work with work orders at your dispatch bases.' using errcode = '42501';
      end if;
    end loop;
  end if;
  return w;
end;
$$;
revoke all on function private.parts_invoice_work_order(uuid, uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 5. Enter an invoice
-- -----------------------------------------------------------------------------
-- p: { submission_key, supplier, invoice_number, invoice_date, base_id, note, reading_id, with_prices (default true;
--      false only narrows), tax_cents, total_cents,
--      lines: [{ part_id | part_name + part_number + unit, description, quantity, disposition, truck_id, work_order_id,
--                unit_cost_cents, line_total_cents, reading_line }] }
create or replace function public.parts_invoice_submit(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_company();
  v_key      uuid;
  v_existing public.parts_invoices%rowtype;
  v_costs    boolean;
  v_supplier text := left(trim(coalesce(p ->> 'supplier', '')), 120);
  v_number   text := left(trim(coalesce(p ->> 'invoice_number', '')), 60);
  v_date     date;
  v_base     uuid;
  -- Worked out here, never taken from the browser: 'ai_reading' or 'sample_reading' only when this person's own held
  -- reading (parts_invoice_hold_reading, scan route) is used; a sample reading exists only in demo companies.
  v_source   text := 'typed';
  v_reading  private.parts_invoice_readings%rowtype;
  v_held     jsonb;
  v_id       uuid;
  v_line     jsonb;
  v_pos      integer := 0;
  v_part     public.parts%rowtype;
  v_qty      numeric;
  v_disp     text;
  v_truck    uuid;
  w          public.work_orders%rowtype;
  v_line_id  uuid;
  v_unit     bigint;
  v_ltotal   bigint;
  v_priced   integer := 0;
  v_suggest  jsonb;
  v_name     text;
  v_pnum     text;
  v_tax      bigint;
  v_total    bigint;
  v_status   text;
  v_stock    integer := 0;
  v_used     integer := 0;
  v_cost_line uuid;
begin
  perform private.require_permission('maintenance.manage');
  -- Prices only from someone who may see them, never during a Taviron support visit; the app narrows it for previews.
  v_costs := private.has_permission('maintenance.costs') and private.support_company() is null
             and coalesce((p ->> 'with_prices')::boolean, true);

  begin
    v_key := (p ->> 'submission_key')::uuid;
  exception when others then
    v_key := null;
  end;
  if v_key is null then
    raise exception 'The form is missing its submission key. Reload the page and try again.' using errcode = '22023';
  end if;
  -- The same submission twice (a double tap, a retry after a lost answer): the first one's result.
  perform pg_advisory_xact_lock(hashtextextended('parts_invoice_submit:' || v_company || ':' || v_key, 0));
  select * into v_existing from public.parts_invoices where company_id = v_company and submission_key = v_key;
  if found then
    if v_existing.created_by is distinct from auth.uid() then
      raise exception 'This invoice was already entered.' using errcode = '23505';
    end if;
    return jsonb_build_object('invoice_id', v_existing.id, 'status', v_existing.status, 'repeated', true,
      'lines', (select count(*) from public.parts_invoice_lines l where l.invoice_id = v_existing.id));
  end if;

  if v_supplier = '' then
    raise exception 'Enter the supplier''s name (who sent the invoice).' using errcode = '22023';
  end if;
  if nullif(p ->> 'invoice_date', '') is not null then
    begin
      v_date := (p ->> 'invoice_date')::date;
    exception when others then
      raise exception 'Enter the invoice date as a calendar date.' using errcode = '22023';
    end;
    if v_date < date '2000-01-01' or v_date > (now() + interval '2 days')::date then
      raise exception 'Enter the invoice date (not in the future).' using errcode = '22023';
    end if;
  end if;
  if nullif(p ->> 'base_id', '') is not null then
    v_base := (p ->> 'base_id')::uuid;
    if not exists (select 1 from public.dispatch_bases b where b.id = v_base and b.company_id = v_company and b.active) then
      raise exception 'Choose an active base of this company.' using errcode = '22023';
    end if;
    if not private.base_unrestricted() and not (v_base = any (private.my_bases())) then
      raise exception 'You can only enter invoices for your own dispatch bases.' using errcode = '42501';
    end if;
  end if;
  if jsonb_typeof(p -> 'lines') is distinct from 'array' or jsonb_array_length(p -> 'lines') = 0 then
    raise exception 'Add at least one part line.' using errcode = '22023';
  end if;
  if jsonb_array_length(p -> 'lines') > 60 then
    raise exception 'An invoice can have at most 60 lines. Enter the rest as a second invoice.' using errcode = '22023';
  end if;

  -- One invoice per supplier and invoice number.
  if v_number <> '' then
    perform pg_advisory_xact_lock(hashtextextended('parts_invoice_number:' || v_company || ':' || lower(v_supplier) || '|' || lower(v_number), 0));
    select * into v_existing from public.parts_invoices
     where company_id = v_company and lower(trim(supplier)) = lower(v_supplier) and lower(trim(invoice_number)) = lower(v_number);
    if found then
      raise exception 'Invoice % from % was already entered on %. Nothing was saved again.', v_number, v_supplier,
        to_char(v_existing.created_at at time zone 'UTC', 'Mon DD, YYYY') using errcode = '23505';
    end if;
  end if;

  -- The reading this person's scan produced (held by the scan route): it sets the source, and for someone without cost
  -- access its prices become suggestions for the price check.
  if nullif(p ->> 'reading_id', '') is not null then
    begin
      select * into v_reading from private.parts_invoice_readings r
       where r.id = (p ->> 'reading_id')::uuid and r.company_id = v_company and r.user_id = auth.uid()
         and r.used_at is null and r.created_at > now() - interval '1 day'
       for update;
    exception when invalid_text_representation then
      v_reading := null;
    end;
    if v_reading.id is not null then
      v_source := case when v_reading.simulated then 'sample_reading' else 'ai_reading' end;
      if not v_costs then
        v_held := v_reading.prices;
      end if;
      update private.parts_invoice_readings set used_at = now() where id = v_reading.id;
    end if;
  end if;

  insert into public.parts_invoices (company_id, base_id, supplier, invoice_number, invoice_date, status, source, note, submission_key, created_by)
  values (v_company, v_base, v_supplier, v_number, v_date, 'needs_price_check', v_source, left(trim(coalesce(p ->> 'note', '')), 300), v_key, auth.uid())
  returning id into v_id;

  for v_line in select value from jsonb_array_elements(p -> 'lines') loop
    v_pos := v_pos + 1;
    -- The part: one of the company's parts, the part with the same part number, or a new part.
    v_part := null;
    if nullif(v_line ->> 'part_id', '') is not null then
      select * into v_part from public.parts where id = (v_line ->> 'part_id')::uuid and company_id = v_company for update;
      if not found then
        raise exception 'Line %: part not found.', v_pos using errcode = 'P0002';
      end if;
    else
      v_name := left(trim(coalesce(v_line ->> 'part_name', v_line ->> 'description', '')), 160);
      v_pnum := left(trim(coalesce(v_line ->> 'part_number', '')), 60);
      if v_pnum <> '' then
        select * into v_part from public.parts where company_id = v_company and lower(part_number) = lower(v_pnum) for update;
      end if;
      if v_part.id is null then
        if v_name = '' then
          raise exception 'Line %: enter the part''s name.', v_pos using errcode = '22023';
        end if;
        insert into public.parts (company_id, part_number, name, unit)
        values (v_company, v_pnum, v_name, coalesce(nullif(left(trim(coalesce(v_line ->> 'unit', '')), 20), ''), 'each'))
        returning * into v_part;
      end if;
    end if;
    if not v_part.active then
      update public.parts set active = true, updated_at = now() where id = v_part.id;
    end if;

    begin
      v_qty := (v_line ->> 'quantity')::numeric;
    exception when others then
      v_qty := null;
    end;
    if v_qty is null or v_qty <= 0 or v_qty > 1000000 or v_qty <> round(v_qty, 2) then
      raise exception 'Line %: enter how many came (more than 0).', v_pos using errcode = '22023';
    end if;
    v_disp := coalesce(nullif(v_line ->> 'disposition', ''), 'stock');
    if v_disp not in ('stock', 'truck', 'work_order') then
      raise exception 'Line %: choose where the part goes.', v_pos using errcode = '22023';
    end if;
    v_truck := null;
    w := null;
    if v_disp = 'truck' then
      if nullif(v_line ->> 'truck_id', '') is null then
        raise exception 'Line %: choose the truck the part was used on.', v_pos using errcode = '22023';
      end if;
      v_truck := private.parts_invoice_truck(v_company, (v_line ->> 'truck_id')::uuid);
    elsif v_disp = 'work_order' then
      if nullif(v_line ->> 'work_order_id', '') is null then
        raise exception 'Line %: choose the work order.', v_pos using errcode = '22023';
      end if;
      w := private.parts_invoice_work_order(v_company, (v_line ->> 'work_order_id')::uuid);
    end if;

    insert into public.parts_invoice_lines (company_id, invoice_id, position, part_id, description, quantity, disposition, truck_id, work_order_id)
    values (v_company, v_id, v_pos, v_part.id, left(trim(coalesce(v_line ->> 'description', '')), 200), v_qty, v_disp, v_truck, w.id)
    returning id into v_line_id;

    -- Prices: typed by a cost holder, or held from the reading as unconfirmed suggestions.
    v_unit := null;
    v_ltotal := null;
    if v_costs then
      v_unit := private.parts_invoice_cents(v_line, 'unit_cost_cents', 100000000);
      v_ltotal := private.parts_invoice_cents(v_line, 'line_total_cents', 10000000000);
      if v_unit is not null or v_ltotal is not null then
        insert into public.parts_invoice_prices (company_id, invoice_id, line_id, unit_cost_cents, line_total_cents, source, confirmed, updated_by)
        values (v_company, v_id, v_line_id, v_unit, v_ltotal, 'entered', v_unit is not null, auth.uid());
      end if;
      if v_unit is not null then
        v_priced := v_priced + 1;
      end if;
    elsif v_held is not null and nullif(v_line ->> 'reading_line', '') is not null then
      select value into v_suggest from jsonb_array_elements(coalesce(v_held -> 'lines', '[]')) e
       where e.value ->> 'line' = v_line ->> 'reading_line' limit 1;
      if v_suggest is not null then
        insert into public.parts_invoice_prices (company_id, invoice_id, line_id, unit_cost_cents, line_total_cents, source, confirmed)
        values (v_company, v_id, v_line_id, private.parts_invoice_cents(v_suggest, 'unit_cost_cents', 100000000),
                private.parts_invoice_cents(v_suggest, 'line_total_cents', 10000000000),
                case when v_reading.simulated then 'sample_reading' else 'ai_reading' end, false);
      end if;
      v_suggest := null;
    end if;

    -- Stock: received into stock; for a truck or a work order, received and used at once (on hand does not change).
    insert into public.part_movements (company_id, part_id, kind, quantity, unit_cost_cents, note, created_by, invoice_line_id)
    values (v_company, v_part.id, 'received', v_qty, case when v_costs then v_unit end,
            left(format('Invoice %s from %s', coalesce(nullif(v_number, ''), '(no number)'), v_supplier), 300), auth.uid(), v_line_id);
    if v_disp = 'stock' then
      update public.parts set on_hand = on_hand + v_qty, updated_at = now() where id = v_part.id;
      v_stock := v_stock + 1;
    else
      insert into public.part_movements (company_id, part_id, kind, quantity, unit_cost_cents, work_order_id, truck_id, note, created_by, invoice_line_id)
      values (v_company, v_part.id, 'used', -v_qty, case when v_costs then v_unit end, w.id, v_truck,
              case when v_disp = 'truck' then 'Used on the truck (from the invoice)' else '' end, auth.uid(), v_line_id);
      update public.parts set updated_at = now() where id = v_part.id;
      v_used := v_used + 1;
      if w.id is not null and v_costs and v_unit is not null then
        insert into public.work_order_costs (company_id, work_order_id, kind, description, part_number, vendor_name, quantity, unit_cost_cents, created_by)
        values (v_company, w.id, 'part', left(v_part.name, 200), v_part.part_number, left(v_supplier, 120), v_qty, v_unit, auth.uid())
        returning id into v_cost_line;
        update public.parts_invoice_lines set cost_line_id = v_cost_line where id = v_line_id;
      end if;
    end if;
  end loop;

  -- The invoice's tax and total.
  if v_costs then
    v_tax := private.parts_invoice_cents(p, 'tax_cents', 10000000000);
    v_total := private.parts_invoice_cents(p, 'total_cents', 10000000000);
    if v_tax is not null or v_total is not null then
      insert into public.parts_invoice_prices (company_id, invoice_id, line_id, tax_cents, total_cents, source, confirmed, updated_by)
      values (v_company, v_id, null, v_tax, v_total, 'entered', true, auth.uid());
    end if;
  elsif v_held is not null and (v_held ? 'tax_cents' or v_held ? 'total_cents') then
    insert into public.parts_invoice_prices (company_id, invoice_id, line_id, tax_cents, total_cents, source, confirmed)
    values (v_company, v_id, null, private.parts_invoice_cents(v_held, 'tax_cents', 10000000000),
            private.parts_invoice_cents(v_held, 'total_cents', 10000000000), case when v_reading.simulated then 'sample_reading' else 'ai_reading' end, false);
  end if;

  -- Complete only when a cost holder priced every line; anything else waits for the price check.
  v_status := case when v_costs and v_priced = v_pos then 'complete' else 'needs_price_check' end;
  update public.parts_invoices set status = v_status,
         priced_by = case when v_status = 'complete' then auth.uid() end, priced_at = case when v_status = 'complete' then now() end
   where id = v_id;

  perform private.log_event('parts_invoice.entered', 'parts_invoice', v_id,
    format('Parts invoice %s from %s entered: %s line(s)', coalesce(nullif(v_number, ''), '(no number)'), v_supplier, v_pos),
    jsonb_build_object('lines', v_pos, 'into_stock', v_stock, 'used', v_used, 'status', v_status, 'source', v_source));
  if v_costs and v_priced > 0 then
    perform private.log_event('parts_invoice_price.entered', 'parts_invoice', v_id, 'Parts invoice prices entered',
      jsonb_build_object('priced_lines', v_priced, 'tax_cents', v_tax, 'total_cents', v_total));
  end if;
  return jsonb_build_object('invoice_id', v_id, 'status', v_status, 'lines', v_pos, 'repeated', false);
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. Confirm the prices (cost holders)
-- -----------------------------------------------------------------------------
-- p: { lines: [{ line_id, unit_cost_cents, line_total_cents }], tax_cents, total_cents }. Every line needs a unit cost.
create or replace function public.parts_invoice_confirm_prices(p_invoice uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v       public.parts_invoices%rowtype;
  l       public.parts_invoice_lines%rowtype;
  v_in    jsonb;
  v_unit  bigint;
  v_ltot  bigint;
  v_tax   bigint;
  v_total bigint;
  v_part  public.parts%rowtype;
  v_wo    public.work_orders%rowtype;
  v_skipped integer := 0;
  v_lines integer := 0;
  v_cost_line uuid;
begin
  perform private.require_permission('maintenance.costs');
  if private.support_company() is not null then
    raise exception 'Prices are confirmed by the company''s own people, not during a Taviron support visit.' using errcode = '42501';
  end if;
  select * into v from public.parts_invoices where id = p_invoice and company_id = v_company for update;
  if not found then
    raise exception 'Invoice not found.' using errcode = 'P0002';
  end if;
  if v.base_id is not null and not private.base_unrestricted() and not (v.base_id = any (private.my_bases())) then
    raise exception 'You can only work with invoices at your dispatch bases.' using errcode = '42501';
  end if;
  if v.status = 'complete' then
    raise exception 'The prices on this invoice were already checked.' using errcode = '22023';
  end if;

  for l in select * from public.parts_invoice_lines where invoice_id = v.id order by position loop
    v_lines := v_lines + 1;
    select value into v_in from jsonb_array_elements(coalesce(p -> 'lines', '[]')) e where e.value ->> 'line_id' = l.id::text limit 1;
    v_unit := case when v_in is null then null else private.parts_invoice_cents(v_in, 'unit_cost_cents', 100000000) end;
    if v_unit is null then
      raise exception 'Enter the unit cost on line % (0 when it was free).', l.position using errcode = '22023';
    end if;
    v_ltot := private.parts_invoice_cents(v_in, 'line_total_cents', 10000000000);
    insert into public.parts_invoice_prices (company_id, invoice_id, line_id, unit_cost_cents, line_total_cents, source, confirmed, updated_by)
    values (v_company, v.id, l.id, v_unit, v_ltot, 'entered', true, auth.uid())
    on conflict (invoice_id, line_id) do update
       set unit_cost_cents = excluded.unit_cost_cents, line_total_cents = excluded.line_total_cents, confirmed = true,
           source = case when parts_invoice_prices.unit_cost_cents is not distinct from excluded.unit_cost_cents then parts_invoice_prices.source else 'entered' end,
           updated_by = auth.uid(), updated_at = now();
    -- The cost the part came in at, on the line's stock movements, and on any part already returned to stock from the
    -- line's use (part_return before the price check copies the use's cost, which was still unknown).
    update public.part_movements set unit_cost_cents = v_unit where invoice_line_id = l.id and company_id = v_company;
    update public.part_movements r set unit_cost_cents = v_unit
      from public.part_movements u
     where u.invoice_line_id = l.id and u.kind = 'used' and r.returned_from = u.id and r.company_id = v_company;
    if l.disposition = 'work_order' then
      select * into v_wo from public.work_orders where id = l.work_order_id;
      if v_wo.status in ('closed', 'canceled') then
        v_skipped := v_skipped + 1;
      else
        if l.cost_line_id is not null then
          update public.work_order_costs set unit_cost_cents = v_unit where id = l.cost_line_id and unit_cost_cents is distinct from v_unit;
        else
          select * into v_part from public.parts where id = l.part_id;
          insert into public.work_order_costs (company_id, work_order_id, kind, description, part_number, vendor_name, quantity, unit_cost_cents, created_by)
          values (v_company, l.work_order_id, 'part', left(v_part.name, 200), v_part.part_number, left(v.supplier, 120), l.quantity, v_unit, auth.uid())
          returning id into v_cost_line;
          update public.parts_invoice_lines set cost_line_id = v_cost_line where id = l.id;
        end if;
        -- Returns from this use, as part_return does: the full quantity is charged and each return gets its credit line
        -- (negative quantity, returned_movement_id) at the same unit cost, so the work order is charged the net quantity.
        update public.work_order_costs c set unit_cost_cents = v_unit
          from public.part_movements r join public.part_movements u on u.id = r.returned_from
         where u.invoice_line_id = l.id and u.kind = 'used' and c.returned_movement_id = r.id and c.unit_cost_cents is distinct from v_unit;
        select * into v_part from public.parts where id = l.part_id;
        insert into public.work_order_costs (company_id, work_order_id, kind, description, part_number, quantity, unit_cost_cents, created_by, returned_movement_id)
        select v_company, l.work_order_id, 'part', left('Returned to stock: ' || v_part.name, 200), v_part.part_number, -r.quantity, v_unit, auth.uid(), r.id
          from public.part_movements r join public.part_movements u on u.id = r.returned_from
         where u.invoice_line_id = l.id and u.kind = 'used' and r.kind = 'returned'
           and not exists (select 1 from public.work_order_costs c where c.returned_movement_id = r.id);
      end if;
    end if;
    v_in := null;
  end loop;

  v_tax := private.parts_invoice_cents(p, 'tax_cents', 10000000000);
  v_total := private.parts_invoice_cents(p, 'total_cents', 10000000000);
  delete from public.parts_invoice_prices where invoice_id = v.id and line_id is null;
  if v_tax is not null or v_total is not null then
    insert into public.parts_invoice_prices (company_id, invoice_id, line_id, tax_cents, total_cents, source, confirmed, updated_by)
    values (v_company, v.id, null, v_tax, v_total, 'entered', true, auth.uid());
  end if;
  update public.parts_invoices set status = 'complete', priced_by = auth.uid(), priced_at = now() where id = v.id;
  perform private.log_event('parts_invoice_price.confirmed', 'parts_invoice', v.id,
    format('Parts invoice %s from %s: prices checked', coalesce(nullif(v.invoice_number, ''), '(no number)'), v.supplier),
    jsonb_build_object('lines', v_lines, 'tax_cents', v_tax, 'total_cents', v_total, 'closed_work_orders_skipped', v_skipped));
  return jsonb_build_object('lines', v_lines, 'closed_work_orders_skipped', v_skipped);
end;
$$;

-- -----------------------------------------------------------------------------
-- 7. Held readings (the scan route, service role only)
-- -----------------------------------------------------------------------------
-- The prices a reading found, held for a person without maintenance.costs. p_prices: { lines: [{ line, unit_cost_cents,
-- line_total_cents }], tax_cents, total_cents }. A simulated (sample) reading only for demo companies, a real one only
-- for real companies. Readings older than a day are removed.
create or replace function public.parts_invoice_hold_reading(p_company uuid, p_user uuid, p_prices jsonb, p_simulated boolean)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo boolean;
  v_id uuid;
  v_line jsonb;
begin
  select c.is_demo into v_demo from public.companies c
    join public.company_memberships m on m.company_id = c.id and m.user_id = p_user and m.active
   where c.id = p_company and c.active;
  if not found then
    raise exception 'Not a member of this company.' using errcode = '42501';
  end if;
  if coalesce(p_simulated, false) <> v_demo then
    raise exception 'Sample readings are only for demo companies.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_prices) is distinct from 'object' or jsonb_typeof(coalesce(p_prices -> 'lines', '[]')) <> 'array'
     or jsonb_array_length(coalesce(p_prices -> 'lines', '[]')) > 60 or length(p_prices::text) > 20000 then
    raise exception 'Not a reading.' using errcode = '22023';
  end if;
  for v_line in select value from jsonb_array_elements(coalesce(p_prices -> 'lines', '[]')) loop
    if (v_line ->> 'line') !~ '^\d{1,2}$' then
      raise exception 'Not a reading.' using errcode = '22023';
    end if;
    perform private.parts_invoice_cents(v_line, 'unit_cost_cents', 100000000), private.parts_invoice_cents(v_line, 'line_total_cents', 10000000000);
  end loop;
  perform private.parts_invoice_cents(p_prices, 'tax_cents', 10000000000), private.parts_invoice_cents(p_prices, 'total_cents', 10000000000);
  delete from private.parts_invoice_readings where created_at < now() - interval '1 day';
  insert into private.parts_invoice_readings (company_id, user_id, prices, simulated)
  values (p_company, p_user, jsonb_build_object('lines', coalesce(p_prices -> 'lines', '[]'), 'tax_cents', p_prices -> 'tax_cents', 'total_cents', p_prices -> 'total_cents'),
          coalesce(p_simulated, false))
  returning id into v_id;
  return v_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- 8. The invoice photo (private maintenance-photos bucket; only cost holders open it)
-- -----------------------------------------------------------------------------
create or replace function public.parts_invoice_photo_begin(p_invoice uuid, p_mime text, p_size integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v public.parts_invoices%rowtype;
  v_path text;
begin
  perform private.require_permission('maintenance.manage');
  select * into v from public.parts_invoices where id = p_invoice and company_id = v_company for update;
  if not found or (v.created_by is distinct from auth.uid() and not private.has_permission('maintenance.costs')) then
    raise exception 'Invoice not found.' using errcode = 'P0002';
  end if;
  if p_mime is null or p_mime not in ('image/jpeg', 'image/png', 'image/webp') or p_size is null or p_size < 1 or p_size > 5242880 then
    raise exception 'Photos must be JPEG, PNG or WebP and at most 5 MB.' using errcode = '22023';
  end if;
  if v.photo_path is not null then
    raise exception 'This invoice already has its photo.' using errcode = '22023';
  end if;
  v_path := format('%s/parts-invoices/%s.%s', v_company, gen_random_uuid(), case p_mime when 'image/png' then 'png' when 'image/webp' then 'webp' else 'jpg' end);
  update public.parts_invoices set photo_path = v_path, photo_mime = p_mime where id = v.id;
  return v_path;
end;
$$;

-- The upload failed (or storage was unavailable) after parts_invoice_photo_begin reserved the path: the scan route
-- (service role, after its own checks) releases it, so has_photo stays false and the person can try again. Only that
-- exact reserved path is cleared; nothing an app user can call.
create or replace function public.parts_invoice_photo_release(p_invoice uuid, p_path text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.parts_invoices set photo_path = null, photo_mime = null
   where id = p_invoice and photo_path is not null and photo_path = p_path;
  return found;
end;
$$;

create or replace function public.parts_invoice_photo_path(p_invoice uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select i.photo_path from public.parts_invoices i
   where i.id = p_invoice and i.company_id = private.require_company() and private.has_permission('maintenance.costs')
     and private.has_permission('maintenance.view')
     and (i.base_id is null or private.base_unrestricted() or i.base_id = any (private.my_bases()));
$$;

-- -----------------------------------------------------------------------------
-- 9. Demo samples (demo owner only; once per demo; called from src/server/demo/samples.ts)
-- -----------------------------------------------------------------------------
-- Fictional: "Sample Parts Supply (fictional)" invoice SPS-1042 (priced, into stock) and "Sample Truck Parts
-- (fictional)" invoice STP-2207 entered without prices (one line used on an open work order, one on a truck, one into
-- stock), waiting on Invoices to price-check with the sample reading's prices as unconfirmed suggestions.
create or replace function public.demo_parts_invoice_samples()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo uuid := private.demo_owner_company();
  v_inv uuid;
  v_line uuid;
  v_part uuid;
  v_wo uuid;
  v_truck uuid;
  r record;
  v_pos integer;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  if exists (select 1 from public.parts_invoices where company_id = v_demo) or not exists (select 1 from public.parts where company_id = v_demo) then
    return 0;
  end if;

  -- 1. Priced, into stock.
  insert into public.parts_invoices (company_id, supplier, invoice_number, invoice_date, status, source, submission_key, created_by, created_at, priced_by, priced_at)
  values (v_demo, 'Sample Parts Supply (fictional)', 'SPS-1042', (now() - interval '6 days')::date, 'complete', 'sample_reading', gen_random_uuid(), auth.uid(),
          now() - interval '6 days', auth.uid(), now() - interval '6 days')
  returning id into v_inv;
  v_pos := 0;
  for r in select * from (values ('LF-3000', 'OIL FILTER LF3000', 6, 1895), ('FF-5488', 'FUEL FILTER FF5488', 4, 4250)) x(num, printed, qty, cost) loop
    select id into v_part from public.parts where company_id = v_demo and part_number = r.num;
    continue when v_part is null;
    v_pos := v_pos + 1;
    insert into public.parts_invoice_lines (company_id, invoice_id, position, part_id, description, quantity, disposition, created_at)
    values (v_demo, v_inv, v_pos, v_part, r.printed, r.qty, 'stock', now() - interval '6 days') returning id into v_line;
    insert into public.parts_invoice_prices (company_id, invoice_id, line_id, unit_cost_cents, line_total_cents, source, confirmed, updated_by)
    values (v_demo, v_inv, v_line, r.cost, r.cost * r.qty, 'entered', true, auth.uid());
    insert into public.part_movements (company_id, part_id, kind, quantity, unit_cost_cents, note, created_by, created_at, invoice_line_id)
    values (v_demo, v_part, 'received', r.qty, r.cost, 'Invoice SPS-1042 from Sample Parts Supply (fictional)', auth.uid(), now() - interval '6 days', v_line);
    update public.parts set on_hand = on_hand + r.qty where id = v_part;
  end loop;
  insert into public.parts_invoice_prices (company_id, invoice_id, line_id, tax_cents, total_cents, source, confirmed, updated_by)
  values (v_demo, v_inv, null, 1594, 6 * 1895 + 4 * 4250 + 1594, 'entered', true, auth.uid());

  -- 2. Entered without prices: waiting for the price check.
  select id into v_wo from public.work_orders where company_id = v_demo and status not in ('completed', 'closed', 'canceled') order by created_at limit 1;
  select id into v_truck from public.trucks where company_id = v_demo and active and hauler_id is null order by unit_number limit 1;
  insert into public.parts_invoices (company_id, supplier, invoice_number, invoice_date, status, source, submission_key, created_by, created_at)
  values (v_demo, 'Sample Truck Parts (fictional)', 'STP-2207', (now() - interval '2 days')::date, 'needs_price_check', 'sample_reading', gen_random_uuid(), auth.uid(), now() - interval '2 days')
  returning id into v_inv;
  v_pos := 0;
  for r in select * from (values ('BS-4707', 'BRAKE SHOE KIT 4707', 1, 13150, 'work_order'), ('LT-1157', 'BULB 1157 (10 PK)', 2, 475, 'truck'), ('DEF-25', 'DEF 2.5 GAL', 10, 330, 'stock')) x(num, printed, qty, cost, disp) loop
    select id into v_part from public.parts where company_id = v_demo and part_number = r.num;
    continue when v_part is null;
    continue when r.disp = 'work_order' and v_wo is null;
    continue when r.disp = 'truck' and v_truck is null;
    v_pos := v_pos + 1;
    insert into public.parts_invoice_lines (company_id, invoice_id, position, part_id, description, quantity, disposition, truck_id, work_order_id, created_at)
    values (v_demo, v_inv, v_pos, v_part, r.printed, r.qty, r.disp, case when r.disp = 'truck' then v_truck end, case when r.disp = 'work_order' then v_wo end, now() - interval '2 days')
    returning id into v_line;
    insert into public.parts_invoice_prices (company_id, invoice_id, line_id, unit_cost_cents, line_total_cents, source, confirmed)
    values (v_demo, v_inv, v_line, r.cost, r.cost * r.qty, 'sample_reading', false);
    insert into public.part_movements (company_id, part_id, kind, quantity, note, created_by, created_at, invoice_line_id)
    values (v_demo, v_part, 'received', r.qty, 'Invoice STP-2207 from Sample Truck Parts (fictional)', auth.uid(), now() - interval '2 days', v_line);
    if r.disp = 'stock' then
      update public.parts set on_hand = on_hand + r.qty where id = v_part;
    else
      insert into public.part_movements (company_id, part_id, kind, quantity, work_order_id, truck_id, note, created_by, created_at, invoice_line_id)
      values (v_demo, v_part, 'used', -r.qty, case when r.disp = 'work_order' then v_wo end, case when r.disp = 'truck' then v_truck end,
              case when r.disp = 'truck' then 'Used on the truck (from the invoice)' else '' end, auth.uid(), now() - interval '2 days', v_line);
    end if;
  end loop;
  insert into public.parts_invoice_prices (company_id, invoice_id, line_id, tax_cents, total_cents, source, confirmed)
  values (v_demo, v_inv, null, 1013, 13150 + 2 * 475 + 10 * 330 + 1013, 'sample_reading', false);
  return 2;
end;
$$;

revoke all on function public.parts_invoice_submit(jsonb), public.parts_invoice_confirm_prices(uuid, jsonb),
  public.parts_invoice_hold_reading(uuid, uuid, jsonb, boolean), public.parts_invoice_photo_begin(uuid, text, integer),
  public.parts_invoice_photo_path(uuid), public.parts_invoice_photo_release(uuid, text), public.demo_parts_invoice_samples()
  from public, anon, authenticated;
grant execute on function public.parts_invoice_submit(jsonb), public.parts_invoice_confirm_prices(uuid, jsonb),
  public.parts_invoice_photo_begin(uuid, text, integer), public.parts_invoice_photo_path(uuid), public.demo_parts_invoice_samples() to authenticated;
grant execute on function public.parts_invoice_hold_reading(uuid, uuid, jsonb, boolean), public.parts_invoice_photo_release(uuid, text) to service_role;

notify pgrst, 'reload schema';
