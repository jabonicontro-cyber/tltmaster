-- =============================================================================
-- TKINV1 Make an invoice draft from the delivery tickets you pick (owner decisions 2026-12-28, master plan §12).
--
--   1. Office staff tick delivery tickets in Billing, Tickets ready to invoice, and press "Make invoice": the result is
--      an ordinary invoice DRAFT (public.invoices, source 'tickets'), opened on the normal invoice page. Nothing is
--      issued, sent or exported: the existing issue / send / payment flow is unchanged.
--   2. One customer per invoice; the tickets may come from several orders of that customer. Mixing customers is refused
--      here (and by the page).
--   3. One line per ticket: date, ticket number, job site, material, quantity and unit, the order line's unit price
--      (the price the order was given by the existing price resolution) and the amount. A hauling line that follows the
--      material (BILL1, private.billing_line_charges) is its own line tied to the ticket ("Hauling for ticket ...").
--      Delivery per mile (DLV1) for a ticket's load is its own line tied to that ticket, once per load:
--        * a load already charged on the order by DLV1 (delivery_load_charges) bills its share of that order line
--          (the line's miles / the loads it charged, at its rate);
--        * a load not charged yet bills the miles per load x the rate from private.delivery_facts when it is ready;
--        * a load whose delivery is on an active ticket invoice is never charged again, here or by delivery_apply.
--   4. A ticket is on at most one active invoice (unique index on the ticket number, so a corrected revision is covered
--      too); voiding the invoice frees it. The tickets and their orders are locked while the draft is made.
--   5. Pickable only: accepted (reviewed) tickets of orders that are not canceled and not handed off as a whole, with a
--      price on the order, the order's unit, prices checked (financial review M1), a PO when the customer needs one, and
--      no other charges on the order that are not billed per ticket (fuel surcharge, discounts, flat charges): those
--      orders are billed as a whole. Each refusal says why in plain words.
--   6. Billing businesses (B89) are not merged: a ticket whose own charges bill from two businesses cannot be picked
--      (its order is billed as a whole), and tickets of different businesses are refused together ("make one invoice
--      per business"). Which business bills what on such invoices is an open owner question (ENT2); no rule is made up.
--   7. The other path stays consistent: an order with tickets on an active ticket invoice cannot be handed off as a
--      whole, and an invoiced ticket cannot be corrected or voided until its invoice is voided.
--
-- Money: read with billing.view, made with billing.manage (database and server), never during a Taviron support visit.
-- Every change goes through the functions below; the draft is in the history (invoice.created) and each ticket row is
-- audited. Additive except: invoices.handoff_order_id and invoice_orders.handoff_order_id become nullable for invoices
-- made from tickets (a check keeps order invoices requiring their handoff).
-- Reversible: supabase/rollbacks/20261120027900_invoice_from_tickets.down.sql (refuses while ticket invoices exist).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Invoices made from tickets reuse public.invoices
-- -----------------------------------------------------------------------------
alter table public.invoices add column source text not null default 'order' check (source in ('order', 'tickets'));
alter table public.invoices alter column handoff_order_id drop not null;
alter table public.invoices add constraint invoices_source_handoff check ((source = 'tickets') = (handoff_order_id is null));
alter table public.invoice_orders alter column handoff_order_id drop not null;

-- An invoice made from tickets lists its orders itself (no handoff); order invoices as before (20261120007000).
create or replace function private.invoice_orders_on_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.handoff_order_id is null then
    return new;
  end if;
  if exists (select 1 from public.invoice_orders o where o.handoff_order_id = new.handoff_order_id and o.active) then
    raise exception 'This order already has an invoice.' using errcode = '23505';
  end if;
  insert into public.invoice_orders (company_id, invoice_id, handoff_order_id, order_id, order_number, position, total_cents, active)
  values (new.company_id, new.id, new.handoff_order_id, new.order_id,
          coalesce((select o.order_number from public.orders o where o.id = new.order_id), new.order_number),
          1, new.total_cents, new.status <> 'void');
  return new;
end;
$$;
revoke all on function private.invoice_orders_on_insert() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. The tickets an invoice bills
-- -----------------------------------------------------------------------------
create table public.invoice_tickets (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references public.companies (id),
  invoice_id       uuid not null,
  ticket_id        uuid not null,
  ticket_number    text not null,
  order_id         uuid not null,
  load_id          uuid not null,
  -- Set on the one ticket that carries its load's delivery charge.
  delivery_load_id uuid,
  position         integer not null check (position >= 1),
  amount_cents     bigint not null,
  active           boolean not null default true,
  created_at       timestamptz not null default now(),
  foreign key (company_id, invoice_id) references public.invoices (company_id, id) on delete cascade,
  foreign key (company_id, ticket_id) references public.delivery_tickets (company_id, id) on delete cascade,
  foreign key (company_id, order_id) references public.orders (company_id, id) on delete cascade,
  foreign key (company_id, load_id) references public.order_loads (company_id, id) on delete cascade,
  check (delivery_load_id is null or delivery_load_id = load_id),
  unique (invoice_id, ticket_id)
);
-- One active invoice per ticket (any revision of it): no double invoicing, also when two people try at once.
create unique index invoice_tickets_one_active on public.invoice_tickets (company_id, ticket_number) where active;
-- A load's delivery is billed once.
create unique index invoice_tickets_delivery_once on public.invoice_tickets (delivery_load_id) where active and delivery_load_id is not null;
create index invoice_tickets_invoice_idx on public.invoice_tickets (invoice_id);
create index invoice_tickets_order_idx on public.invoice_tickets (company_id, order_id) where active;

alter table public.invoice_tickets enable row level security;
revoke all on public.invoice_tickets from public, anon, authenticated;
grant select on public.invoice_tickets to authenticated;
create policy invoice_tickets_read on public.invoice_tickets for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('billing.view')));
create trigger a_company_guard before update of company_id on public.invoice_tickets for each row execute function private.forbid_company_change();
create trigger invoice_tickets_audit after insert or update or delete on public.invoice_tickets
  for each row execute function private.audit_row_change('invoice_ticket');
select private.billing_guard_attach();

-- Voiding (or discarding) the invoice frees its tickets and their loads' delivery.
create or replace function private.invoice_tickets_on_void()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'void' and old.status <> 'void' then
    update public.invoice_tickets set active = false where invoice_id = new.id and active;
  end if;
  return new;
end;
$$;
revoke all on function private.invoice_tickets_on_void() from public, anon, authenticated;
create trigger invoice_tickets_on_void after update of status on public.invoices
  for each row execute function private.invoice_tickets_on_void();

-- -----------------------------------------------------------------------------
-- 3. The other paths stay consistent
-- -----------------------------------------------------------------------------
-- An order whose tickets are on an active invoice made from tickets is not handed off as a whole (it would bill them
-- again through the order's invoice or QuickBooks).
create or replace function private.handoff_not_ticket_invoiced()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_number text;
begin
  if exists (select 1 from public.invoice_tickets it where it.order_id = new.order_id and it.company_id = new.company_id and it.active) then
    select o.order_number into v_number from public.orders o where o.id = new.order_id;
    raise exception 'Some tickets of order % are already on an invoice made from tickets, so the order cannot be handed off as a whole. Invoice its other tickets from Tickets ready to invoice, or void that invoice first.', v_number
      using errcode = 'PT409';
  end if;
  return new;
end;
$$;
revoke all on function private.handoff_not_ticket_invoiced() from public, anon, authenticated;
create trigger b_handoff_not_ticket_invoiced before insert on public.billing_handoff_orders
  for each row execute function private.handoff_not_ticket_invoiced();

-- A ticket on an active invoice keeps its accepted status (no correction, review or void) until the invoice is voided.
create or replace function private.ticket_on_invoice_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_inv text;
begin
  if old.status = 'accepted' and new.status is distinct from old.status then
    select coalesce(i.number, 'a draft invoice') into v_inv
      from public.invoice_tickets it join public.invoices i on i.id = it.invoice_id
     where it.company_id = old.company_id and it.ticket_number = old.ticket_number and it.active limit 1;
    if v_inv is not null then
      raise exception 'Ticket % is on invoice % (made from tickets). Void or discard that invoice first, then change the ticket.', old.ticket_number,
        case when v_inv = 'a draft invoice' then 'draft' else v_inv end using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.ticket_on_invoice_guard() from public, anon, authenticated;
create trigger d_ticket_on_invoice before update of status on public.delivery_tickets
  for each row execute function private.ticket_on_invoice_guard();

-- Delivery per mile (DLV1): a load whose delivery is on an active invoice made from tickets counts as charged; billing
-- never adds it to the order again (the 20261120027710 function and the 20261120027700 function, one condition added).

CREATE OR REPLACE FUNCTION private.delivery_facts(p_company uuid, p_order uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  o           public.orders%rowtype;
  v_item      public.charge_items%rowtype;
  v_base      public.dispatch_bases%rowtype;
  v_site      public.customer_sites%rowtype;
  v_town      public.delivery_towns%rowtype;
  v_typed     public.order_delivery_miles%rowtype;
  v_road      public.site_road_miles%rowtype;
  v_trip      text;
  v_town_mi   numeric;
  v_miles     numeric;
  v_source    text;
  v_rate      bigint;
  v_rate_src  text;
  v_per_load  numeric;
  v_delivered integer := 0;
  v_charged   integer := 0;
  v_to_charge integer := 0;
  v_status    text;
  v_next      text := '';
  v_road_want boolean := false;
  v_handed    boolean := false;
begin
  select * into o from public.orders where id = p_order and company_id = p_company;
  if not found then return null; end if;
  select * into v_item from public.charge_items where id = private.delivery_charge_item(p_company);
  select coalesce((select s.trip from public.delivery_settings s where s.company_id = p_company), 'one_way') into v_trip;
  select * into v_base from public.dispatch_bases b
   where b.company_id = p_company and (b.id = o.base_id or (o.base_id is null and b.is_default and b.active))
   order by (b.id = o.base_id) desc limit 1;
  if o.site_id is not null then
    select * into v_site from public.customer_sites where id = o.site_id and company_id = p_company;
    select t.* into v_town from public.site_delivery_towns st join public.delivery_towns t on t.id = st.town_id and t.company_id = st.company_id
     where st.site_id = o.site_id and st.company_id = p_company;
  end if;
  select * into v_typed from public.order_delivery_miles where order_id = o.id and company_id = p_company;

  -- a. Typed for the order.
  if v_typed.id is not null then
    v_miles := v_typed.miles; v_source := 'typed';
  end if;
  -- b. The town list: the site's town (active) and its miles from the order's base.
  if v_miles is null and v_town.id is not null and v_town.active and v_base.id is not null then
    select m.miles into v_town_mi from public.delivery_town_miles m where m.town_id = v_town.id and m.base_id = v_base.id and m.company_id = p_company;
    if v_town_mi is not null then v_miles := v_town_mi; v_source := 'town'; end if;
  end if;
  -- c. Road miles stored for this site and base, for their current coordinates only.
  if v_miles is null and v_site.id is not null and v_base.id is not null then
    select * into v_road from public.site_road_miles r
     where r.site_id = v_site.id and r.base_id = v_base.id and r.company_id = p_company
       and r.site_latitude = v_site.latitude and r.site_longitude = v_site.longitude
       and r.base_latitude is not distinct from v_base.latitude and r.base_longitude is not distinct from v_base.longitude;
    if v_road.id is not null then
      v_miles := v_road.miles; v_source := 'road';
    elsif v_site.latitude is not null and v_base.latitude is not null then
      v_road_want := true;
    end if;
  end if;

  v_per_load := case when v_miles is null then null when v_trip = 'round_trip' then v_miles * 2 else v_miles end;
  if v_item.id is not null then
    select r.rate_cents, r.source into v_rate, v_rate_src
      from private.resolve_price(o.customer_id, null, v_item.id, 'mile', o.order_date) r;
  end if;

  -- Loads: planned (not canceled) with an accepted ticket are delivered; each is charged once.
  select count(*)::int into v_delivered
    from public.order_loads l
   where l.order_id = o.id and l.company_id = p_company and l.status = 'planned'
     and exists (select 1 from public.delivery_tickets dt where dt.load_id = l.id and dt.company_id = l.company_id and dt.status = 'accepted');
  -- Loads charged earlier and canceled or re-ticketed since still count as charged.
  select count(*)::int into v_charged from public.delivery_load_charges c where c.order_id = o.id and c.company_id = p_company;
  -- TKINV1: loads whose delivery is on an invoice made from tickets count as charged too (never charged twice).
  v_charged := v_charged + (select count(*)::int from public.invoice_tickets it
     where it.order_id = o.id and it.company_id = p_company and it.active and it.delivery_load_id is not null
       and not exists (select 1 from public.delivery_load_charges c where c.load_id = it.delivery_load_id));
  v_to_charge := greatest(0, (select count(*)::int from public.order_loads l
     where l.order_id = o.id and l.company_id = p_company and l.status = 'planned'
       and exists (select 1 from public.delivery_tickets dt where dt.load_id = l.id and dt.company_id = l.company_id and dt.status = 'accepted')
       and not exists (select 1 from public.delivery_load_charges c where c.load_id = l.id)
       and not exists (select 1 from public.invoice_tickets it where it.delivery_load_id = l.id and it.active)));
  v_handed := exists (select 1 from public.billing_order_status s where s.order_id = o.id and s.company_id = p_company and s.readiness = 'handed_off');

  if v_item.id is null or not v_item.active then
    v_status := 'not_set_up';
    v_next := 'Delivery per mile is not set up. Set it up in Settings, Delivery towns and miles.';
  elsif o.status = 'canceled' or o.job_type = 'truck_day' then
    v_status := 'not_applicable';
    v_next := case when o.job_type = 'truck_day' then 'Trucks for the day are billed by the hour, not by delivery miles.' else 'This order is canceled.' end;
  elsif v_miles is null then
    v_status := 'miles_missing';
    v_next := case
      when o.site_id is null then 'Type the one-way miles from the base for this order (the job site is not a saved site of the customer).'
      when v_base.id is null then 'Choose the order''s dispatch base, or type the one-way miles for this order.'
      when v_town.id is not null and not v_town.active then format('The job site''s town %s is turned off. Turn it back on or choose another town, or type the miles for this order.', v_town.name)
      when v_town.id is not null then format('Add the miles from %s to %s in Settings, Delivery towns and miles, or type the miles for this order.', v_base.name, v_town.name)
      when v_road_want then 'Road miles could not be worked out yet. Choose the job site''s town, or type the miles for this order.'
      else 'Choose the job site''s town in Settings, Delivery towns and miles, or type the one-way miles for this order.'
    end;
  elsif v_rate is null then
    v_status := 'rate_missing';
    v_next := format('Add a rate per mile for "%s" to the standard price list (Rates and pricing, Price lists).', v_item.name);
  else
    v_status := 'ready';
  end if;

  return jsonb_build_object(
    'order_id', o.id, 'order_status', o.status, 'job_type', o.job_type, 'customer_id', o.customer_id, 'handed_off', v_handed,
    'status', v_status, 'next_step', v_next,
    'charge_item_id', v_item.id, 'charge_name', v_item.name,
    'base', case when v_base.id is null then null else jsonb_build_object('id', v_base.id, 'name', v_base.name, 'latitude', v_base.latitude, 'longitude', v_base.longitude) end,
    'site', case when v_site.id is null then null else jsonb_build_object('id', v_site.id, 'label', v_site.label, 'latitude', v_site.latitude, 'longitude', v_site.longitude) end,
    'town', case when v_town.id is null then null else jsonb_build_object('id', v_town.id, 'name', v_town.name, 'state', v_town.state, 'active', v_town.active) end,
    'typed', case when v_typed.id is null then null else jsonb_build_object('miles', v_typed.miles, 'note', v_typed.note, 'updated_by', v_typed.updated_by, 'updated_at', v_typed.updated_at) end,
    'road', case when v_road.id is null then null else jsonb_build_object('miles', v_road.miles, 'source', v_road.source, 'computed_at', v_road.computed_at) end,
    'road_wanted', v_road_want,
    'miles_one_way', v_miles, 'miles_source', v_source, 'trip', v_trip, 'miles_per_load', v_per_load,
    'rate_cents', v_rate, 'rate_source', v_rate_src,
    'per_load_cents', case when v_rate is null or v_per_load is null then null else round(v_per_load * v_rate)::bigint end,
    'loads_delivered', v_delivered, 'loads_charged', v_charged, 'loads_to_charge', v_to_charge,
    'charge_miles', case when v_per_load is null then null else v_per_load * v_to_charge end,
    'charge_cents', case when v_rate is null or v_per_load is null then null else round(v_per_load * v_to_charge * v_rate)::bigint end
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.delivery_apply(p_order uuid, p_expected_cents bigint)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_company uuid := private.require_company();
  o       public.orders%rowtype;
  f       jsonb;
  v_line  uuid;
  v_no    integer;
  v_qty   numeric;
  v_rate  bigint;
  v_amt   bigint;
  v_loads integer;
  v_marked integer;
  v_desc  text;
begin
  perform private.require_permission('billing.manage');
  select * into o from public.orders where id = p_order and company_id = v_company for update;
  if not found or not private.order_base_ok(o) then raise exception 'Order not found.' using errcode = 'P0002'; end if;
  if o.status in ('draft', 'canceled') then raise exception 'Delivery is added to scheduled or completed orders only.' using errcode = '22023'; end if;
  f := private.delivery_facts(v_company, o.id);
  if (f ->> 'handed_off')::boolean then
    raise exception 'This order was already handed off for billing. Undo the handoff first.' using errcode = '22023';
  end if;
  if f ->> 'status' <> 'ready' then
    raise exception '%', coalesce(nullif(f ->> 'next_step', ''), 'The delivery charge cannot be worked out.') using errcode = '22023';
  end if;
  v_loads := (f ->> 'loads_to_charge')::int;
  if v_loads <= 0 then raise exception 'No delivered load is waiting for its delivery charge.' using errcode = '22023'; end if;
  -- A delivery line put on the order another way (typed on the order) would bill the same loads twice.
  if exists (select 1 from public.order_lines ol
              where ol.order_id = o.id and ol.company_id = v_company and ol.charge_item_id = (f ->> 'charge_item_id')::uuid
                and not exists (select 1 from public.delivery_load_charges c where c.order_line_id = ol.id)) then
    raise exception 'This order already has a "Delivery (per mile)" line that was added by hand. Remove it from the order first, then add the delivery here.' using errcode = '22023';
  end if;
  v_qty := (f ->> 'charge_miles')::numeric;
  v_rate := (f ->> 'rate_cents')::bigint;
  v_amt := (f ->> 'charge_cents')::bigint;
  if p_expected_cents is distinct from v_amt then
    raise exception 'The delivery charge changed since it was shown. Check it again.' using errcode = 'PT409';
  end if;
  if v_qty <= 0 or v_qty > 10000 or v_rate <= 0 then
    raise exception 'The delivery charge is outside the limits for one line.' using errcode = '22023';
  end if;
  v_desc := format('Delivery: %s mi %s × %s %s',
    regexp_replace(to_char((f ->> 'miles_one_way')::numeric, 'FM999990.0'), '\.0$', ''),
    case when f ->> 'trip' = 'round_trip' then 'each way (round trip)' else 'one way' end,
    v_loads, case when v_loads = 1 then 'load' else 'loads' end);
  if f -> 'base' ->> 'name' is not null then v_desc := v_desc || format(', from %s', f -> 'base' ->> 'name'); end if;

  perform set_config('tlt.billed_extra', 'on', true);
  select coalesce(max(line_no), 0) + 1 into v_no from public.order_lines where order_id = o.id;
  insert into public.order_lines (company_id, order_id, line_no, kind, calc_method, charge_item_id, description, unit_code,
                                  unit_label, quantity, unit_rate_cents, catalog_rate_cents, price_source, taxable, amount_cents)
  select v_company, o.id, v_no, ci.kind, 'per_unit', ci.id, left(v_desc, 300), 'mile', 'miles', round(v_qty, 3), v_rate, v_rate,
         (case when f ->> 'rate_source' = 'customer' then 'customer' else 'standard' end)::public.price_source,
         ci.taxable_default, round(round(v_qty, 3) * v_rate)::bigint
    from public.charge_items ci where ci.id = (f ->> 'charge_item_id')::uuid
  returning id into v_line;
  perform private.recompute_order_totals(o.id);
  update public.orders set edit_seq = edit_seq + 1 where id = o.id;
  perform set_config('tlt.billed_extra', 'off', true);

  insert into public.delivery_load_charges (company_id, load_id, order_id, order_line_id, created_by)
  select v_company, l.id, o.id, v_line, auth.uid()
    from public.order_loads l
   where l.order_id = o.id and l.company_id = v_company and l.status = 'planned'
     and exists (select 1 from public.delivery_tickets dt where dt.load_id = l.id and dt.company_id = l.company_id and dt.status = 'accepted')
     and not exists (select 1 from public.delivery_load_charges c where c.load_id = l.id)
     -- TKINV1: a load whose delivery is already on an invoice made from tickets is not charged again.
     and not exists (select 1 from public.invoice_tickets it where it.delivery_load_id = l.id and it.active);
  -- The facts and this insert read the loads at different moments: a ticket accepted in between would mark a load
  -- charged that the line does not bill. Different count: undo everything and ask to look again.
  get diagnostics v_marked = row_count;
  if v_marked <> v_loads then
    raise exception 'The delivered loads changed while the delivery was being added. Check it again.' using errcode = 'PT409';
  end if;

  perform private.log_event('billing.delivery_added', 'order', o.id,
    format('Delivery added to %s: %s mi x %s = %s', o.order_number, round(v_qty, 1), to_char(v_rate / 100.0, 'FM999999990.00'), to_char(v_amt / 100.0, 'FM999999990.00')),
    jsonb_build_object('order_line_id', v_line, 'loads', v_loads, 'miles_source', f ->> 'miles_source', 'trip', f ->> 'trip', 'amount_cents', v_amt));
  return v_line;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 3b. Undoing a handoff that is already invoiced (security review TKINV1, 2026-12-28)
-- -----------------------------------------------------------------------------
-- revert_billing_handoff (20261016000100) as before, plus: refused while the handoff is on an active invoice or was
-- really sent to QuickBooks (a send in progress included; simulated demo sends do not count). Undoing it then would
-- let the same work be invoiced again, by order or from its tickets. Void the invoice first.
create or replace function public.revert_billing_handoff(p_handoff_order_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_h       public.billing_handoff_orders%rowtype;
  v_batch   text;
  v_number  text;
  v_reason  text := private.clean_text(p_reason, 500, 'Reason');
begin
  perform private.require_permission('billing.manage');
  v_company := private.require_company();
  select * into v_h from public.billing_handoff_orders where id = p_handoff_order_id and company_id = v_company for update;
  if not found then raise exception 'Handoff not found.'; end if;
  if v_h.reverted_at is not null then
    raise exception 'This handoff was already undone.' using errcode = 'PT409';
  end if;
  if exists (select 1 from public.invoice_orders io where io.handoff_order_id = v_h.id and io.company_id = v_company and io.active) then
    raise exception 'This order is already on an invoice. Void the invoice first, then undo the handoff.' using errcode = '22023';
  end if;
  if exists (select 1 from public.accounting_invoice_sends ais
              where ais.handoff_order_id = v_h.id and ais.company_id = v_company and ais.status in ('sent', 'sending') and not ais.simulated) then
    raise exception 'This order was sent to QuickBooks as an invoice. Void that invoice in QuickBooks first; the handoff cannot be undone here.' using errcode = '22023';
  end if;
  if length(v_reason) = 0 then raise exception 'Enter the reason for undoing the handoff.'; end if;

  update public.billing_handoff_orders set reverted_at = now(), reverted_by = auth.uid(), revert_reason = v_reason
  where id = v_h.id;
  select batch_number into v_batch from public.billing_handoffs where id = v_h.handoff_id;
  select order_number into v_number from public.orders where id = v_h.order_id;
  perform private.log_event('billing.handoff_undone', 'order', v_h.order_id,
    format('Billing handoff undone (batch %s): %s', v_batch, v_reason),
    jsonb_build_object('handoff_id', v_h.handoff_id, 'batch_number', v_batch));
  return jsonb_build_object('order_id', v_h.order_id, 'order_number', v_number, 'batch_number', v_batch);
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. The rule, in one place: what each ticket would bill, or why it cannot be picked (internal)
-- -----------------------------------------------------------------------------
-- For the given tickets of a company: the ticket's lines (its own line, and a hauling line that follows the material),
-- its load's delivery (once per load: shown on each ticket of the load with delivery_load_id; the draft puts it on the
-- first picked ticket of the load), the businesses its lines bill from, and pickable / reason / note.
create or replace function private.ticket_invoice_rows(p_company uuid, p_tickets uuid[])
returns table (ticket_id uuid, ticket_number text, delivered_at timestamptz, delivered_on date, order_id uuid, order_number text,
               customer_id uuid, customer_name text, customer_po text, project_name text, job_site text, material text,
               quantity numeric, unit_code text, unit_rate_cents bigint, ticket_cents bigint, taxable_cents bigint, tax_rate_bp integer,
               load_id uuid, delivery_load_id uuid, delivery_cents bigint, delivery_taxable boolean, lines jsonb, delivery jsonb,
               entity_ids uuid[], pickable boolean, reason text, note text)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_tz      text := coalesce((select s.timezone from public.company_settings s where s.company_id = p_company), 'America/Chicago');
  v_charges jsonb := '{}'::jsonb;
  v_facts   jsonb := '{}'::jsonb;
  r         record;
  c         record;
  f         jsonb;
  ch        jsonb;
  x         public.order_lines%rowtype;
  v_n       integer;
  v_miles   numeric;
  v_rate    bigint;
  v_kind    public.charge_kind;
  v_taxable boolean;
  v_amt     bigint;
  v_line    jsonb;
  v_ent     uuid;
  v_others  text;
  v_tracked boolean;
  v_desc    text;
begin
  for r in
    select t.id as tid, t.ticket_number as tnum, t.status as tstatus, t.delivered_at as tat, t.quantity as tqty, t.unit_code as tunit,
           t.load_id as tload, (t.delivered_at at time zone v_tz)::date as ton,
           o.id as oid, o.order_number as onum, o.status as ostatus, o.customer_id as cid, o.customer_po as opo, o.project_name as oproject,
           o.tax_rate_bp as otax, o.price_check_requested_at as pcr, o.price_checked_at as pcd,
           nullif(btrim(concat_ws(', ', nullif(btrim(o.site_label), ''), nullif(btrim(o.site_line1), ''))), '') as osite,
           cu.name as cname, cu.po_required as cpo,
           ol.id as lid, ol.kind as lkind, ol.calc_method as lcalc, ol.unit_code as lunit, ol.unit_rate_cents as lrate,
           ol.description as ldesc, ol.taxable as ltax, ol.charge_item_id as litem,
           l.status as lstatus
      from public.delivery_tickets t
      join public.orders o on o.id = t.order_id and o.company_id = t.company_id
      join public.customers cu on cu.id = o.customer_id and cu.company_id = o.company_id
      join public.order_lines ol on ol.id = t.order_line_id and ol.company_id = t.company_id
      join public.order_loads l on l.id = t.load_id and l.company_id = t.company_id
     where t.company_id = p_company and t.id = any (coalesce(p_tickets, '{}'))
     order by cu.name, cu.id, t.delivered_at, t.ticket_number
  loop
    ticket_id := r.tid; ticket_number := r.tnum; delivered_at := r.tat; delivered_on := r.ton; order_id := r.oid;
    order_number := r.onum; customer_id := r.cid; customer_name := r.cname; customer_po := r.opo; project_name := r.oproject;
    job_site := coalesce(r.osite, ''); material := r.ldesc; quantity := r.tqty; unit_code := r.tunit; unit_rate_cents := r.lrate;
    tax_rate_bp := r.otax; load_id := r.tload;
    ticket_cents := null; taxable_cents := null; delivery_load_id := null; delivery_cents := null; delivery_taxable := null;
    lines := '[]'::jsonb; delivery := null; entity_ids := '{}'; pickable := false; reason := null; note := '';

    if not (v_charges ? r.oid::text) then
      v_charges := v_charges || jsonb_build_object(r.oid::text, coalesce((select jsonb_agg(to_jsonb(b)) from private.billing_line_charges(r.oid) b), '[]'::jsonb));
    end if;
    v_tracked := r.lcalc = 'per_unit' and r.lkind <> 'discount'
                 and not exists (select 1 from public.charge_items ci where ci.id = r.litem and ci.company_id = p_company and not ci.ticket_required);
    -- Charges of the order that are not billed per ticket: percentages, discounts and flat charges (a DLV1 delivery
    -- line is billed per load below, so it is not one of them).
    select string_agg(distinct ol2.description, ', ') into v_others
      from jsonb_array_elements(v_charges -> r.oid::text) b
      join public.order_lines ol2 on ol2.id = (b ->> 'line_id')::uuid
     where b ->> 'basis' in ('as_ordered', 'percentage')
       and coalesce(ol2.amount_cents, 0) <> 0
       and not exists (select 1 from public.delivery_load_charges d where d.order_line_id = ol2.id);

    if r.ostatus in ('draft', 'canceled') then
      reason := 'The order is canceled.';
    elsif exists (select 1 from public.billing_handoff_orders h where h.order_id = r.oid and h.company_id = p_company and h.reverted_at is null) then
      reason := 'This order was handed off for billing as a whole. Invoice it from Billing, Handed off.';
    -- Defence in depth (security review TKINV1): an order already invoiced as a whole, or really sent to QuickBooks,
    -- stays billed as a whole even if its handoff was marked undone some other way.
    elsif exists (select 1 from public.invoice_orders io where io.order_id = r.oid and io.company_id = p_company and io.active and io.handoff_order_id is not null)
       or exists (select 1 from public.accounting_invoice_sends ais join public.billing_handoff_orders h on h.id = ais.handoff_order_id
                   where h.order_id = r.oid and ais.company_id = p_company and ais.status in ('sent', 'sending') and not ais.simulated) then
      reason := 'This order is already on an invoice as a whole. Its tickets cannot go on another invoice.';
    elsif r.tstatus <> 'accepted' then
      reason := 'This ticket is not accepted yet. Review it first.';
    elsif exists (select 1 from public.invoice_tickets it where it.company_id = p_company and it.ticket_number = r.tnum and it.active) then
      reason := 'This ticket is already on an invoice.';
    elsif r.pcr is not null and r.pcd is null then
      reason := 'A price on this order is waiting to be checked. Confirm it on the order first.';
    elsif r.cpo and btrim(coalesce(r.opo, '')) = '' then
      reason := 'This customer needs a PO number on invoices and the order has none. Add the PO on the order first.';
    elsif not v_tracked then
      reason := 'This ticket''s line is not billed per ticket.';
    elsif r.tunit is distinct from r.lunit then
      reason := format('The ticket is in %s but the order is priced per %s. Correct the ticket or the order first.', r.tunit, r.lunit);
    elsif coalesce(r.lrate, 0) <= 0 then
      reason := format('No price for %s on the order yet. Add the price on the order first.', r.ldesc);
    elsif v_others is not null then
      reason := format('The order also charges %s, which is not billed per ticket. Bill this order as a whole from Ready to bill.', v_others);
    end if;

    if reason is null then
      pickable := true;
      -- The ticket's own line.
      v_amt := private.line_amount_cents(r.lkind, 'per_unit', r.tqty, r.lrate, null, 0);
      v_ent := private.billing_entity_for(p_company, r.lkind::text);
      v_desc := concat_ws(' · ', to_char(r.ton, 'Mon FMDD'), 'Ticket ' || r.tnum, nullif(r.osite, ''), r.ldesc);
      lines := jsonb_build_array(jsonb_build_object(
        'kind', r.lkind, 'calc_method', 'per_unit', 'description', left(v_desc, 300), 'unit_code', r.lunit, 'quantity', r.tqty,
        'unit_rate_cents', r.lrate, 'amount_cents', v_amt, 'taxable', r.ltax, 'line_id', r.lid, 'order_number', r.onum,
        'ticket_number', r.tnum, 'ticket_id', r.tid, 'delivered_on', r.ton, 'job_site', coalesce(r.osite, ''), 'material', r.ldesc,
        'delivered_quantity', r.tqty, 'billed_from', 'ticket', 'billing_entity_id', v_ent,
        'billing_entity_name', (select e.name from public.billing_entities e where e.id = v_ent)));
      ticket_cents := v_amt;
      taxable_cents := case when r.ltax then v_amt else 0 end;
      if v_ent is not null then entity_ids := entity_ids || v_ent; end if;
      -- A hauling (or other) line that follows this material line (BILL1): its own line, tied to the ticket.
      for ch in select value from jsonb_array_elements(v_charges -> r.oid::text)
                 where value ->> 'basis' = 'follows_material' and value ->> 'follows_line_id' = r.lid::text loop
        select * into x from public.order_lines where id = (ch ->> 'line_id')::uuid;
        if coalesce(x.unit_rate_cents, 0) <= 0 then
          note := concat_ws(' ', nullif(note, ''), format('%s has no price on the order, so it is not charged.', x.description));
          continue;
        end if;
        v_amt := private.line_amount_cents(x.kind, 'per_unit', r.tqty, x.unit_rate_cents, null, 0);
        v_ent := private.billing_entity_for(p_company, x.kind::text);
        lines := lines || jsonb_build_array(jsonb_build_object(
          'kind', x.kind, 'calc_method', 'per_unit', 'description', left(format('%s for ticket %s', x.description, r.tnum), 300),
          'unit_code', x.unit_code, 'quantity', r.tqty, 'unit_rate_cents', x.unit_rate_cents, 'amount_cents', v_amt, 'taxable', x.taxable,
          'line_id', x.id, 'order_number', r.onum, 'ticket_number', r.tnum, 'ticket_id', r.tid, 'delivered_on', r.ton,
          'job_site', coalesce(r.osite, ''), 'material', x.description, 'for_ticket', r.tnum, 'delivered_quantity', r.tqty,
          'billed_from', 'follows_material', 'billing_entity_id', v_ent,
          'billing_entity_name', (select e.name from public.billing_entities e where e.id = v_ent)));
        ticket_cents := ticket_cents + v_amt;
        taxable_cents := taxable_cents + case when x.taxable then v_amt else 0 end;
        if v_ent is not null and not (v_ent = any (entity_ids)) then entity_ids := entity_ids || v_ent; end if;
      end loop;

      -- Delivery per mile for the ticket's load (DLV1), once per load.
      v_miles := null; v_rate := null; v_kind := null; v_taxable := null;
      if exists (select 1 from public.invoice_tickets it where it.delivery_load_id = r.tload and it.active) then
        null; -- already billed on another invoice made from tickets
      elsif exists (select 1 from public.delivery_load_charges d where d.load_id = r.tload and d.company_id = p_company) then
        -- Charged on the order by DLV1: this load's share of that order line.
        select ol3.* into x from public.delivery_load_charges d join public.order_lines ol3 on ol3.id = d.order_line_id
         where d.load_id = r.tload and d.company_id = p_company;
        select count(*)::int into v_n from public.delivery_load_charges d where d.order_line_id = x.id;
        if x.id is not null and v_n > 0 and coalesce(x.unit_rate_cents, 0) > 0 and x.quantity is not null then
          v_miles := round(x.quantity / v_n, 3); v_rate := x.unit_rate_cents; v_kind := x.kind; v_taxable := x.taxable;
        end if;
      else
        if not (v_facts ? r.oid::text) then
          v_facts := v_facts || jsonb_build_object(r.oid::text, coalesce(private.delivery_facts(p_company, r.oid), 'null'::jsonb));
        end if;
        f := v_facts -> r.oid::text;
        if f is not null and jsonb_typeof(f) = 'object' then
          if f ->> 'status' = 'ready' and r.lstatus = 'planned' and (f ->> 'miles_per_load') is not null and (f ->> 'rate_cents') is not null then
            v_miles := round((f ->> 'miles_per_load')::numeric, 3); v_rate := (f ->> 'rate_cents')::bigint;
            select ci.kind, ci.taxable_default into v_kind, v_taxable from public.charge_items ci where ci.id = (f ->> 'charge_item_id')::uuid;
          elsif f ->> 'status' in ('miles_missing', 'rate_missing') then
            note := concat_ws(' ', nullif(note, ''), 'No delivery charge: ' || coalesce(nullif(f ->> 'next_step', ''), 'the delivery miles or rate are missing.'));
          end if;
        end if;
      end if;
      if v_miles is not null and v_miles > 0 and v_rate > 0 and v_kind is not null then
        v_amt := private.line_amount_cents(v_kind, 'per_unit', v_miles, v_rate, null, 0);
        v_ent := private.billing_entity_for(p_company, v_kind::text);
        delivery_load_id := r.tload;
        delivery_cents := v_amt;
        delivery_taxable := coalesce(v_taxable, false);
        delivery := jsonb_build_object(
          'kind', v_kind, 'calc_method', 'per_unit',
          'description', left(format('Delivery for ticket %s: %s mi', r.tnum, regexp_replace(to_char(v_miles, 'FM999990.0'), '\.0$', '')), 300),
          'unit_code', 'mile', 'quantity', v_miles, 'unit_rate_cents', v_rate, 'amount_cents', v_amt, 'taxable', coalesce(v_taxable, false),
          'order_number', r.onum, 'ticket_number', r.tnum, 'ticket_id', r.tid, 'delivered_on', r.ton, 'job_site', coalesce(r.osite, ''),
          'material', 'Delivery', 'for_ticket', r.tnum, 'load_id', r.tload, 'billed_from', 'delivery', 'billing_entity_id', v_ent,
          'billing_entity_name', (select e.name from public.billing_entities e where e.id = v_ent));
        if v_ent is not null and not (v_ent = any (entity_ids)) then entity_ids := entity_ids || v_ent; end if;
      end if;
      -- One ticket whose own charges bill from two businesses (B89 rules, e.g. material and hauling): never merged on
      -- one invoice, and not split by a rule nobody decided (ENT2 open): the order is billed as a whole.
      if cardinality(entity_ids) > 1 then
        pickable := false;
        reason := format('This ticket''s charges bill from two businesses (%s). One invoice bills from one business, so bill this order as a whole from Ready to bill.',
          (select string_agg(e.name, ' and ' order by e.name) from public.billing_entities e where e.id = any (entity_ids)));
        lines := '[]'::jsonb; delivery := null; ticket_cents := null; taxable_cents := null; delivery_load_id := null; delivery_cents := null;
      end if;
    end if;
    return next;
  end loop;
end;
$$;
revoke all on function private.ticket_invoice_rows(uuid, uuid[]) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 5. Reading: the tickets ready to invoice (billing.view; the caller's company and dispatch bases)
-- -----------------------------------------------------------------------------
-- Accepted tickets not on an active invoice, of orders not handed off as a whole, oldest first (at most 1000), with
-- what each would bill or why it cannot be picked. Filters: customer, delivered from / to (the company's dates), order,
-- job site (text contained in the site name or address).
create or replace function public.ticket_invoice_candidates(p_customer uuid default null, p_from date default null, p_to date default null,
                                                            p_order uuid default null, p_site text default null)
returns table (ticket_id uuid, ticket_number text, delivered_at timestamptz, delivered_on date, order_id uuid, order_number text,
               customer_id uuid, customer_name text, customer_po text, project_name text, job_site text, material text,
               quantity numeric, unit_code text, unit_rate_cents bigint, ticket_cents bigint, taxable_cents bigint, tax_rate_bp integer,
               load_id uuid, delivery_load_id uuid, delivery_cents bigint, delivery_taxable boolean, lines jsonb, delivery jsonb,
               entity_ids uuid[], pickable boolean, reason text, note text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_tz text;
  v_site text := lower(btrim(coalesce(p_site, '')));
  v_ids uuid[];
begin
  perform private.require_permission('billing.view');
  if length(v_site) > 100 then
    raise exception 'Type at most 100 characters to find a job site.' using errcode = '22023';
  end if;
  v_tz := coalesce((select s.timezone from public.company_settings s where s.company_id = v_company), 'America/Chicago');
  select array_agg(x.id) into v_ids from (
    select t.id
      from public.delivery_tickets t
      join public.orders o on o.id = t.order_id and o.company_id = t.company_id
     where t.company_id = v_company and t.status = 'accepted'
       and o.status not in ('draft', 'canceled')
       and private.order_base_ok(o)
       and not exists (select 1 from public.billing_handoff_orders h where h.order_id = o.id and h.company_id = v_company and h.reverted_at is null)
       and not exists (select 1 from public.invoice_orders io where io.order_id = o.id and io.company_id = v_company and io.active and io.handoff_order_id is not null)
       and not exists (select 1 from public.accounting_invoice_sends ais join public.billing_handoff_orders h on h.id = ais.handoff_order_id
                        where h.order_id = o.id and ais.company_id = v_company and ais.status in ('sent', 'sending') and not ais.simulated)
       and not exists (select 1 from public.invoice_tickets it where it.company_id = v_company and it.ticket_number = t.ticket_number and it.active)
       and (p_customer is null or o.customer_id = p_customer)
       and (p_order is null or o.id = p_order)
       and (p_from is null or (t.delivered_at at time zone v_tz)::date >= p_from)
       and (p_to is null or (t.delivered_at at time zone v_tz)::date <= p_to)
       and (v_site = '' or position(v_site in lower(o.site_label || ' ' || o.site_line1 || ' ' || o.site_city)) > 0)
     order by t.delivered_at, t.ticket_number
     limit 1000) x;
  return query select * from private.ticket_invoice_rows(v_company, v_ids);
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. Making the draft (billing.manage; never during a Taviron support visit)
-- -----------------------------------------------------------------------------
create or replace function public.invoice_create_from_tickets(p_tickets uuid[])
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_company();
  v_settings public.invoicing_settings%rowtype;
  v_ids      uuid[];
  v_found    integer;
  v_bad      text;
  v_cust     uuid;
  v_entities uuid[] := '{}';
  v_entity   jsonb;
  c          public.customers%rowtype;
  r          record;
  l          jsonb;
  v_lines    jsonb := '[]'::jsonb;
  v_no       integer := 0;
  v_pos      integer := 0;
  v_loads    uuid[] := '{}';
  v_orders   jsonb := '{}'::jsonb;  -- order id -> {number, position, sub, taxable, rate}
  v_sub      bigint := 0;
  v_tax      bigint := 0;
  v_tax_o    bigint;
  v_numbers  text[] := '{}';
  v_first    uuid;
  v_carry    boolean;
  v_amount   bigint;
  v_id       uuid;
  k          text;
  ov         jsonb;
begin
  perform private.require_permission('billing.manage');
  if private.support_company() is not null then
    raise exception 'Taviron support cannot make invoices. Ask someone at the company who manages billing.' using errcode = '42501';
  end if;
  select * into v_settings from public.invoicing_settings where company_id = v_company;
  if coalesce(v_settings.issuer, 'quickbooks') <> 'taviron' then
    raise exception 'Your company issues invoices in QuickBooks. To issue them from Taviron, change it in Settings → Invoicing.' using errcode = '22023';
  end if;
  select array_agg(distinct x) into v_ids from unnest(coalesce(p_tickets, '{}')) x where x is not null;
  if coalesce(cardinality(v_ids), 0) = 0 then
    raise exception 'Tick at least one ticket to put on the invoice.' using errcode = '22023';
  end if;
  if cardinality(v_ids) > 500 then
    raise exception 'One invoice can bill up to 500 tickets.' using errcode = '22023';
  end if;

  -- Lock in the order hand_off_orders uses (orders, then tickets), so a handoff, a delivery charge or a second person
  -- making an invoice from the same tickets waits for this one and then sees it.
  perform 1 from public.orders o where o.company_id = v_company
     and o.id in (select t.order_id from public.delivery_tickets t where t.id = any (v_ids) and t.company_id = v_company)
   order by o.id for update;
  perform 1 from public.delivery_tickets t where t.id = any (v_ids) and t.company_id = v_company order by t.id for update;
  select count(*) into v_found from public.delivery_tickets t join public.orders o on o.id = t.order_id and o.company_id = t.company_id
   where t.id = any (v_ids) and t.company_id = v_company and private.order_base_ok(o);
  if v_found <> cardinality(v_ids) then
    raise exception 'Ticket not found.' using errcode = 'P0002';
  end if;
  select string_agg(t.ticket_number, ', ' order by t.ticket_number) into v_bad
    from public.delivery_tickets t
   where t.id = any (v_ids) and exists (select 1 from public.invoice_tickets it where it.company_id = v_company and it.ticket_number = t.ticket_number and it.active);
  if v_bad is not null then
    raise exception 'Ticket % is already on an invoice.', v_bad using errcode = 'PT409';
  end if;
  select count(distinct o.customer_id) into v_found
    from public.delivery_tickets t join public.orders o on o.id = t.order_id and o.company_id = t.company_id where t.id = any (v_ids);
  if v_found <> 1 then
    raise exception 'One invoice bills one customer. Choose tickets of the same customer.' using errcode = '22023';
  end if;

  for r in select * from private.ticket_invoice_rows(v_company, v_ids) loop
    if not r.pickable then
      raise exception 'Ticket % cannot be invoiced: %', r.ticket_number, r.reason using errcode = '22023';
    end if;
    v_cust := r.customer_id;
    if v_first is null then v_first := r.order_id; end if;
    for i in 1 .. coalesce(cardinality(r.entity_ids), 0) loop
      if not (r.entity_ids[i] = any (v_entities)) then v_entities := v_entities || r.entity_ids[i]; end if;
    end loop;
  end loop;
  if cardinality(v_entities) > 1 then
    raise exception 'These tickets bill from two businesses; make one invoice per business.' using errcode = '22023', hint = 'billing_entities';
  end if;

  -- One line per ticket (and the lines tied to it), by delivery date; each load's delivery once, on its first ticket.
  for r in select * from private.ticket_invoice_rows(v_company, v_ids) x order by x.delivered_at, x.ticket_number loop
    k := r.order_id::text;
    if not (v_orders ? k) then
      v_pos := v_pos + 1;
      v_numbers := v_numbers || r.order_number;
      v_orders := v_orders || jsonb_build_object(k, jsonb_build_object('number', r.order_number, 'position', v_pos, 'sub', 0, 'taxable', 0, 'rate', r.tax_rate_bp));
    end if;
    v_amount := 0;
    for l in select value from jsonb_array_elements(r.lines) loop
      v_no := v_no + 1;
      v_lines := v_lines || jsonb_build_array(l || jsonb_build_object('line_no', v_no));
      v_amount := v_amount + (l ->> 'amount_cents')::bigint;
      v_orders := jsonb_set(v_orders, array[k, 'taxable'], to_jsonb((v_orders -> k ->> 'taxable')::bigint + case when (l ->> 'taxable')::boolean then (l ->> 'amount_cents')::bigint else 0 end));
    end loop;
    v_carry := r.delivery is not null and not (r.delivery_load_id = any (v_loads));
    if v_carry then
      v_loads := v_loads || r.delivery_load_id;
      v_no := v_no + 1;
      v_lines := v_lines || jsonb_build_array(r.delivery || jsonb_build_object('line_no', v_no));
      v_amount := v_amount + r.delivery_cents;
      v_orders := jsonb_set(v_orders, array[k, 'taxable'], to_jsonb((v_orders -> k ->> 'taxable')::bigint + case when r.delivery_taxable then r.delivery_cents else 0 end));
    end if;
    v_orders := jsonb_set(v_orders, array[k, 'sub'], to_jsonb((v_orders -> k ->> 'sub')::bigint + v_amount));
    v_sub := v_sub + v_amount;
  end loop;
  -- Tax: each order's own rate on that order's taxable lines.
  for k, ov in select key, value from jsonb_each(v_orders) loop
    v_tax_o := round((ov ->> 'taxable')::numeric * (ov ->> 'rate')::integer / 10000)::bigint;
    v_orders := jsonb_set(v_orders, array[k, 'tax'], to_jsonb(v_tax_o));
    v_tax := v_tax + v_tax_o;
  end loop;

  select * into c from public.customers where id = v_cust and company_id = v_company;
  select jsonb_build_object('name', coalesce(nullif(e.legal_name, ''), e.name), 'address_line1', e.address_line1, 'address_line2', e.address_line2,
                            'city', e.city, 'region', e.region, 'postal_code', e.postal_code, 'phone', e.phone, 'email', e.email)
    into v_entity from public.billing_entities e
   where e.company_id = v_company and e.active
     and (case when cardinality(v_entities) = 1 then e.id = v_entities[1] else e.is_default end);

  insert into public.invoices (company_id, source, handoff_order_id, order_id, customer_id, order_number, customer_po, project_name,
                               service_start, service_end, bill_to, issued_by_entity, lines, subtotal_cents, discount_cents,
                               tax_cents, total_cents, terms_days, footer)
  select v_company, 'tickets', null, v_first, c.id, left(array_to_string(v_numbers, ', '), 2000),
         coalesce((select string_agg(distinct nullif(btrim(od.customer_po), ''), ', ') from public.orders od
                    where od.company_id = v_company and od.id in (select (key)::uuid from jsonb_each(v_orders))), ''),
         case when (select count(distinct od.project_name) from public.orders od
                     where od.company_id = v_company and od.id in (select (key)::uuid from jsonb_each(v_orders))) = 1
              then (select od.project_name from public.orders od where od.id = v_first) else '' end,
         (select min((t.delivered_at at time zone coalesce((select s.timezone from public.company_settings s where s.company_id = v_company), 'America/Chicago'))::date)
            from public.delivery_tickets t where t.id = any (v_ids)),
         (select max((t.delivered_at at time zone coalesce((select s.timezone from public.company_settings s where s.company_id = v_company), 'America/Chicago'))::date)
            from public.delivery_tickets t where t.id = any (v_ids)),
         jsonb_build_object('name', c.name, 'customer_number', c.customer_number, 'email', c.email, 'line1', c.billing_line1,
                            'line2', c.billing_line2, 'city', c.billing_city, 'state', c.billing_state, 'postal_code', c.billing_postal_code),
         v_entity, v_lines, v_sub, 0, v_tax, v_sub + v_tax, coalesce(v_settings.terms_days, 30), coalesce(v_settings.footer, '')
  returning id into v_id;

  -- The orders it bills (each with its part of the total) and each ticket.
  for k, ov in select key, value from jsonb_each(v_orders) loop
    insert into public.invoice_orders (company_id, invoice_id, handoff_order_id, order_id, order_number, position, total_cents)
    values (v_company, v_id, null, k::uuid, ov ->> 'number', (ov ->> 'position')::int, (ov ->> 'sub')::bigint + (ov ->> 'tax')::bigint);
  end loop;
  v_pos := 0;
  v_loads := '{}';
  for r in select * from private.ticket_invoice_rows(v_company, v_ids) x order by x.delivered_at, x.ticket_number loop
    v_pos := v_pos + 1;
    v_carry := r.delivery is not null and not (r.delivery_load_id = any (v_loads));
    if v_carry then v_loads := v_loads || r.delivery_load_id; end if;
    insert into public.invoice_tickets (company_id, invoice_id, ticket_id, ticket_number, order_id, load_id, delivery_load_id, position, amount_cents)
    values (v_company, v_id, r.ticket_id, r.ticket_number, r.order_id, r.load_id, case when v_carry then r.delivery_load_id end, v_pos,
            r.ticket_cents + case when v_carry then r.delivery_cents else 0 end);
  end loop;

  perform private.log_event('invoice.created', 'invoice', v_id,
    format('Draft invoice from %s %s (%s %s: %s)', cardinality(v_ids), case when cardinality(v_ids) = 1 then 'ticket' else 'tickets' end,
           cardinality(v_numbers), case when cardinality(v_numbers) = 1 then 'order' else 'orders' end, array_to_string(v_numbers, ', ')),
    jsonb_build_object('source', 'tickets', 'tickets', cardinality(v_ids), 'orders', to_jsonb(v_numbers), 'total_cents', v_sub + v_tax));
  return v_id;
end;
$$;

revoke all on function public.ticket_invoice_candidates(uuid, date, date, uuid, text), public.invoice_create_from_tickets(uuid[]) from public, anon;
grant execute on function public.ticket_invoice_candidates(uuid, date, date, uuid, text), public.invoice_create_from_tickets(uuid[]) to authenticated;
