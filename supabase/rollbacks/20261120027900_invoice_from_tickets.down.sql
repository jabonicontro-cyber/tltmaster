-- Rollback of 20261120027900_invoice_from_tickets (TKINV1): invoice drafts made from picked delivery tickets.
-- Refuses while any invoice made from tickets exists (draft, issued or void): those invoices have no handoff, and an
-- invoice is a financial record that is never deleted by a rollback. Restores the 20261120007000 invoice_orders
-- trigger, the 20261120027710 delivery_facts and the 20261120027700 delivery_apply; removes the ticket list, its
-- guards and functions, and the invoices.source column; handoffs are required on invoices again.
begin;
do $$
begin
  if exists (select 1 from public.invoices where source = 'tickets') then
    raise exception 'Invoices made from tickets exist. They are financial records and are not removed by this rollback; resolve them with the owner first.';
  end if;
end;
$$;
drop function if exists public.invoice_create_from_tickets(uuid[]);
drop function if exists public.ticket_invoice_candidates(uuid, date, date, uuid, text);
drop function if exists private.ticket_invoice_rows(uuid, uuid[]);
drop trigger if exists d_ticket_on_invoice on public.delivery_tickets;
drop function if exists private.ticket_on_invoice_guard();
drop trigger if exists b_handoff_not_ticket_invoiced on public.billing_handoff_orders;
drop function if exists private.handoff_not_ticket_invoiced();
drop trigger if exists invoice_tickets_on_void on public.invoices;
drop function if exists private.invoice_tickets_on_void();
drop table if exists public.invoice_tickets;
CREATE OR REPLACE FUNCTION private.invoice_orders_on_insert()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if exists (select 1 from public.invoice_orders o where o.handoff_order_id = new.handoff_order_id and o.active) then
    raise exception 'This order already has an invoice.' using errcode = '23505';
  end if;
  insert into public.invoice_orders (company_id, invoice_id, handoff_order_id, order_id, order_number, position, total_cents, active)
  values (new.company_id, new.id, new.handoff_order_id, new.order_id,
          coalesce((select o.order_number from public.orders o where o.id = new.order_id), new.order_number),
          1, new.total_cents, new.status <> 'void');
  return new;
end;
$function$;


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
  v_to_charge := greatest(0, (select count(*)::int from public.order_loads l
     where l.order_id = o.id and l.company_id = p_company and l.status = 'planned'
       and exists (select 1 from public.delivery_tickets dt where dt.load_id = l.id and dt.company_id = l.company_id and dt.status = 'accepted')
       and not exists (select 1 from public.delivery_load_charges c where c.load_id = l.id)));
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
     and not exists (select 1 from public.delivery_load_charges c where c.load_id = l.id);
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


-- revert_billing_handoff as 20261016000100 defined it.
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

alter table public.invoices drop constraint if exists invoices_source_handoff;
alter table public.invoices drop column if exists source;
alter table public.invoices alter column handoff_order_id set not null;
alter table public.invoice_orders alter column handoff_order_id set not null;
commit;
