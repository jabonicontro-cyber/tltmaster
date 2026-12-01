-- Rollback of 20261120027300_bill_delivered_quantity.sql: the previous definitions of every replaced function and of
-- billing_exceptions, and the new functions and trigger removed. Handoffs and invoices made while it was installed keep
-- their figures (immutable records); their ticket shares are then computed by the older rule.
drop trigger if exists invoice_lines_check on public.invoices;

CREATE OR REPLACE FUNCTION public.hand_off_orders(p_order_ids uuid[], p_reference text, p_notes text, p_submission_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_company  uuid;
  v_ref      text := private.clean_text(p_reference, 80, 'Reference');
  v_notes    text := private.clean_text(p_notes, 1000, 'Notes');
  v_ids      uuid[];
  v_batch    public.billing_handoffs%rowtype;
  v_s        public.billing_order_status%rowtype;
  v_problems text;
  v_count    integer;
begin
  perform private.require_permission('billing.manage');
  v_company := private.require_company();

  if p_submission_key is not null then
    select * into v_batch from public.billing_handoffs where company_id = v_company and submission_key = p_submission_key;
    if found then
      return jsonb_build_object('handoff_id', v_batch.id, 'batch_number', v_batch.batch_number, 'created', false,
        'orders', (select count(*) from public.billing_handoff_orders where handoff_id = v_batch.id));
    end if;
  end if;

  select array_agg(distinct x order by x) into v_ids from unnest(p_order_ids) x where x is not null;
  if v_ids is null then raise exception 'Choose at least one order to hand off.'; end if;
  if array_length(v_ids, 1) > 200 then raise exception 'Hand off at most 200 orders at a time.'; end if;

  -- Lock in a fixed order: orders, then their loads, then their tickets.
  perform 1 from public.orders where id = any(v_ids) and company_id = v_company order by id for update;
  get diagnostics v_count = row_count;
  if v_count <> array_length(v_ids, 1) then raise exception 'Order not found.'; end if;
  perform 1 from public.order_loads where order_id = any(v_ids) and company_id = v_company order by id for update;
  perform 1 from public.delivery_tickets where order_id = any(v_ids) and company_id = v_company order by id for update;
  perform private.require_prices_checked(v_ids);

  select string_agg(format('%s (in batch %s)', order_number, batch_number), ', ' order by order_number) into v_problems
  from public.billing_order_status
  where company_id = v_company and order_id = any(v_ids) and readiness = 'handed_off';
  if v_problems is not null then
    raise exception 'Already handed off for billing: %. Undo that handoff first if it must be repeated.', v_problems
      using errcode = 'PT409';
  end if;

  select string_agg(format('%s (%s)', s.order_number, replace(coalesce(s.readiness, 'not in billing'), '_', ' ')), ', ' order by s.order_number)
  into v_problems
  from unnest(v_ids) i(id)
  left join public.billing_order_status s on s.order_id = i.id and s.company_id = v_company
  where s.readiness is distinct from 'ready';
  if v_problems is not null then
    raise exception 'Only orders that are ready to bill can be handed off. Not ready: %.', v_problems;
  end if;

  insert into public.billing_handoffs (company_id, batch_number, reference, notes, submission_key, created_by)
  values (v_company, private.next_document_number(v_company, 'billing'), v_ref, v_notes, p_submission_key, auth.uid())
  returning * into v_batch;

  for v_s in select * from public.billing_order_status where company_id = v_company and order_id = any(v_ids) order by order_number loop
    insert into public.billing_handoff_orders (company_id, handoff_id, order_id, documents_fingerprint, snapshot)
    select v_company, v_batch.id, v_s.order_id, v_s.documents_fingerprint, jsonb_build_object(
      'order', jsonb_build_object(
        'order_id', v_s.order_id, 'order_number', v_s.order_number, 'customer_number', v_s.customer_number,
        'customer_name', v_s.customer_name, 'project_name', v_s.project_name, 'customer_po', v_s.customer_po,
        'service_start', v_s.service_start, 'service_end', v_s.service_end, 'completed_at', v_s.completed_at,
        'subtotal_cents', o.subtotal_cents, 'discount_cents', o.discount_cents, 'tax_cents', o.tax_cents,
        'total_cents', o.total_cents, 'acknowledgment_reason', v_s.acknowledgment_reason),
      'lines', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'line_id', ol.id, 'line_no', ol.line_no, 'kind', ol.kind, 'calc_method', ol.calc_method,
          'description', ol.description, 'unit_code', ol.unit_code, 'quantity', ol.quantity,
          'unit_rate_cents', ol.unit_rate_cents, 'percent_bp', ol.percent_bp, 'amount_cents', ol.amount_cents,
          'price_source', ol.price_source, 'taxable', ol.taxable,
          'delivered_quantity', ls.delivered_quantity, 'quantity_check', ls.quantity_check) order by ol.line_no), '[]')
        from public.order_lines ol
        left join public.billing_line_status ls on ls.line_id = ol.id
        where ol.order_id = v_s.order_id and ol.company_id = v_company),
      'tickets', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'ticket_id', dt.id, 'ticket_number', dt.ticket_number, 'revision', dt.revision,
          'load_number', dt.snapshot ->> 'load_number', 'order_line_id', dt.order_line_id,
          'delivered_at', dt.delivered_at, 'quantity', dt.quantity, 'unit_code', dt.unit_code,
          'external_reference', dt.external_reference) order by dt.ticket_number), '[]')
        from public.delivery_tickets dt
        where dt.order_id = v_s.order_id and dt.company_id = v_company and dt.status = 'accepted'))
    from public.orders o where o.id = v_s.order_id and o.company_id = v_company;

    perform private.log_event('billing.handed_off', 'order', v_s.order_id,
      format('Handed off for billing in batch %s%s', v_batch.batch_number,
             case when v_ref <> '' then ' (' || v_ref || ')' else '' end),
      jsonb_build_object('handoff_id', v_batch.id, 'batch_number', v_batch.batch_number));
  end loop;

  return jsonb_build_object('handoff_id', v_batch.id, 'batch_number', v_batch.batch_number, 'created', true,
    'orders', array_length(v_ids, 1));
end;
$function$;

CREATE OR REPLACE FUNCTION private.handoff_ticket_shares(p_snapshot jsonb)
 RETURNS TABLE(ticket_number text, entity_id uuid, cents bigint)
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  v_lines   jsonb := coalesce(p_snapshot -> 'lines', '[]'::jsonb);
  v_tickets jsonb := coalesce(p_snapshot -> 'tickets', '[]'::jsonb);
  cells     jsonb := '{}'::jsonb;
  l         jsonb;
  nums      text[];
  w         numeric[];
  parts     bigint[];
  all_nums  text[];
  direct    numeric[] := '{}';
  k         text;
  i         int;
  v_sum     bigint := 0;
  v_total   bigint;
begin
  if jsonb_typeof(v_tickets) <> 'array' or jsonb_array_length(v_tickets) = 0 then
    return;
  end if;
  select array_agg(distinct x ->> 'ticket_number') into all_nums from jsonb_array_elements(v_tickets) x;
  select array_agg(n order by n) into all_nums from unnest(all_nums) n;

  -- Lines delivered by tickets: split over those tickets by quantity.
  for l in select value from jsonb_array_elements(v_lines) loop
    v_sum := v_sum + coalesce((l ->> 'amount_cents')::bigint, 0);
    select array_agg(x ->> 'ticket_number' order by x ->> 'ticket_number'), array_agg(coalesce((x ->> 'quantity')::numeric, 0) order by x ->> 'ticket_number')
      into nums, w
      from jsonb_array_elements(v_tickets) x where x ->> 'order_line_id' = l ->> 'line_id';
    if nums is not null then
      parts := private.split_cents(coalesce((l ->> 'amount_cents')::bigint, 0), w);
      for i in 1 .. array_length(nums, 1) loop
        k := nums[i] || '|' || coalesce(l ->> 'billing_entity_id', '');
        cells := jsonb_set(cells, array[k], to_jsonb(coalesce((cells ->> k)::bigint, 0) + parts[i]));
      end loop;
    end if;
  end loop;

  -- Lines without tickets (flat charges): over the order's tickets by the value they already carry.
  for i in 1 .. array_length(all_nums, 1) loop
    direct[i] := (select coalesce(sum(abs(e.value::bigint)), 0) from jsonb_each_text(cells) e where split_part(e.key, '|', 1) = all_nums[i]);
  end loop;
  for l in select value from jsonb_array_elements(v_lines) loop
    if coalesce((l ->> 'amount_cents')::bigint, 0) <> 0
       and not exists (select 1 from jsonb_array_elements(v_tickets) x where x ->> 'order_line_id' = l ->> 'line_id') then
      parts := private.split_cents((l ->> 'amount_cents')::bigint, direct);
      for i in 1 .. array_length(all_nums, 1) loop
        k := all_nums[i] || '|' || coalesce(l ->> 'billing_entity_id', '');
        cells := jsonb_set(cells, array[k], to_jsonb(coalesce((cells ->> k)::bigint, 0) + parts[i]));
      end loop;
    end if;
  end loop;

  -- Tax and discount (the billed total minus the lines): over every share by its size.
  v_total := coalesce((p_snapshot -> 'order' ->> 'total_cents')::bigint, v_sum);
  if v_total <> v_sum and cells <> '{}'::jsonb then
    select array_agg(e.key order by e.key), array_agg(abs(e.value::bigint)::numeric order by e.key) into nums, w from jsonb_each_text(cells) e;
    parts := private.split_cents(v_total - v_sum, w);
    for i in 1 .. array_length(nums, 1) loop
      cells := jsonb_set(cells, array[nums[i]], to_jsonb((cells ->> nums[i])::bigint + parts[i]));
    end loop;
  end if;

  return query
    select split_part(e.key, '|', 1), nullif(split_part(e.key, '|', 2), '')::uuid, e.value::bigint from jsonb_each_text(cells) e;
end;
$function$;

create or replace view public.billing_exceptions with (security_invoker = true) as
 SELECT e.company_id,
    e.order_id,
    e.kind,
    e.load_id,
    e.line_id,
    e.load_number,
    e.line_no,
    e.expected_quantity,
    e.actual_quantity,
    e.unit_code,
    e.ticket_units,
    e.difference,
    e.key
   FROM ( SELECT l.company_id,
            l.order_id,
            l.exception_kind AS kind,
            l.load_id,
            NULL::uuid AS line_id,
            l.load_number,
            NULL::integer AS line_no,
            l.planned_quantity AS expected_quantity,
            l.delivered_quantity AS actual_quantity,
            l.planned_unit_code AS unit_code,
            l.ticket_units,
            l.quantity_difference AS difference,
            concat_ws(':'::text, 'load', l.load_id, l.quantity_check, l.planned_quantity, l.planned_unit_code, l.delivered_quantity, array_to_string(l.ticket_units, '|'::text)) AS key
           FROM ( SELECT billing_load_status.load_id,
                    billing_load_status.company_id,
                    billing_load_status.order_id,
                    billing_load_status.order_number,
                    billing_load_status.order_status,
                    billing_load_status.customer_id,
                    billing_load_status.customer_name,
                    billing_load_status.load_number,
                    billing_load_status.load_date,
                    billing_load_status.start_time,
                    billing_load_status.end_time,
                    billing_load_status.ends_at,
                    billing_load_status.planned_quantity,
                    billing_load_status.planned_unit_code,
                    billing_load_status.assignment_id,
                    billing_load_status.truck_id,
                    billing_load_status.trailer_id,
                    billing_load_status.driver_id,
                    billing_load_status.is_due,
                    billing_load_status.live_count,
                    billing_load_status.accepted_count,
                    billing_load_status.pending_count,
                    billing_load_status.other_unit_count,
                    billing_load_status.delivered_quantity,
                    billing_load_status.ticket_units,
                    billing_load_status.live_numbers,
                    billing_load_status.voided_numbers,
                    billing_load_status.documentation_state,
                    billing_load_status.quantity_check,
                    billing_load_status.quantity_difference,
                        CASE billing_load_status.quantity_check
                            WHEN 'units_differ'::text THEN 'load_units_differ'::text
                            ELSE 'load_quantity'::text
                        END AS exception_kind
                   FROM billing_load_status
                  WHERE billing_load_status.quantity_check = ANY (ARRAY['over'::text, 'under'::text, 'units_differ'::text])) l
        UNION ALL
         SELECT x.company_id,
            x.order_id,
            x.exception_kind AS kind,
            NULL::uuid AS load_id,
            x.line_id,
            NULL::integer AS load_number,
            x.line_no,
            x.ordered_quantity AS expected_quantity,
            x.delivered_quantity AS actual_quantity,
            x.unit_code,
            x.ticket_units,
                CASE
                    WHEN x.exception_kind = 'line_quantity'::text THEN x.quantity_difference
                    ELSE NULL::numeric
                END AS difference,
            concat_ws(':'::text, 'line', x.line_id, x.exception_kind, x.ordered_quantity, x.unit_code, x.delivered_quantity, x.unit_rate_cents, array_to_string(x.ticket_units, '|'::text)) AS key
           FROM ( SELECT b.line_id,
                    b.company_id,
                    b.order_id,
                    b.order_status,
                    b.line_no,
                    b.kind,
                    b.description,
                    b.material_id,
                    b.unit_code,
                    b.ordered_quantity,
                    b.unit_rate_cents,
                    b.amount_cents,
                    b.price_source,
                    b.live_count,
                    b.pending_count,
                    b.other_unit_count,
                    b.delivered_quantity,
                    b.ticket_units,
                    b.quantity_check,
                    b.quantity_difference,
                    b.pricing_check,
                    k.exception_kind
                   FROM billing_line_status b
                     CROSS JOIN LATERAL ( VALUES (
                                CASE
                                    WHEN b.quantity_check = ANY (ARRAY['over'::text, 'under'::text]) THEN 'line_quantity'::text
                                    WHEN b.quantity_check = 'units_differ'::text THEN 'line_units_differ'::text
                                    WHEN b.quantity_check = 'no_tickets'::text THEN 'line_no_tickets'::text
                                    ELSE NULL::text
                                END), (
                                CASE
                                    WHEN b.pricing_check = 'zero_rate'::text THEN 'line_zero_rate'::text
                                    ELSE NULL::text
                                END)) k(exception_kind)
                  WHERE k.exception_kind IS NOT NULL) x
        UNION ALL
         SELECT o.company_id,
            o.id AS order_id,
            'po_missing'::text AS kind,
            NULL::uuid AS load_id,
            NULL::uuid AS line_id,
            NULL::integer AS load_number,
            NULL::integer AS line_no,
            NULL::numeric AS expected_quantity,
            NULL::numeric AS actual_quantity,
            NULL::text AS unit_code,
            NULL::text[] AS ticket_units,
            NULL::numeric AS difference,
            concat_ws(':'::text, 'po', o.id) AS key
           FROM orders o
             JOIN customers c ON c.id = o.customer_id AND c.company_id = o.company_id
          WHERE c.po_required AND TRIM(BOTH FROM o.customer_po) = ''::text AND (o.status = ANY (ARRAY['scheduled'::order_status, 'dispatched'::order_status, 'in_progress'::order_status, 'partially_completed'::order_status, 'completed'::order_status]))) e
     LEFT JOIN billing_tolerance_settings t ON t.company_id = e.company_id
  WHERE NOT ((e.kind = ANY (ARRAY['load_quantity'::text, 'line_quantity'::text])) AND t.percent IS NOT NULL AND e.expected_quantity IS NOT NULL AND e.expected_quantity <> 0::numeric AND e.difference IS NOT NULL AND abs(e.difference) <= (abs(e.expected_quantity) * t.percent / 100::numeric));

CREATE OR REPLACE FUNCTION public.accounting_begin_send(p_handoff_order uuid, p_entity uuid, p_simulated boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_company uuid := private.require_company();
  v_row public.accounting_invoice_sends%rowtype;
  v_conn public.accounting_connections%rowtype := private.accounting_connection(p_entity);
begin
  perform private.require_permission('billing.manage');
  -- Only a demo company records simulated sends; a real company's send always goes to its QuickBooks.
  if coalesce(p_simulated, false) and not exists (select 1 from public.companies c where c.id = v_company and c.is_demo) then
    raise exception 'Only demo companies simulate sends.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.billing_handoff_orders h where h.id = p_handoff_order and h.company_id = v_company and h.reverted_at is null) then
    raise exception 'This order is not in a current billing handoff.' using errcode = 'P0002';
  end if;
  if coalesce(p_simulated, false) is false and (v_conn.id is null or v_conn.status <> 'connected' or v_conn.item_id is null) then
    raise exception 'Connect QuickBooks for this business and choose the product or service for invoice lines first.' using errcode = 'P0001';
  end if;
  select * into v_row from public.accounting_invoice_sends s
   where s.handoff_order_id = p_handoff_order and s.billing_entity_id is not distinct from p_entity for update;
  if not found then
    insert into public.accounting_invoice_sends (company_id, handoff_order_id, billing_entity_id, status, simulated)
    values (v_company, p_handoff_order, p_entity, 'sending', coalesce(p_simulated, false))
    returning * into v_row;
    return jsonb_build_object('id', v_row.id, 'go', true, 'connection', v_conn.id);
  end if;
  if v_row.status = 'sent' then
    return jsonb_build_object('id', v_row.id, 'go', false, 'status', 'sent', 'number', v_row.external_number);
  end if;
  if v_row.status = 'sending' and v_row.requested_at > now() - interval '10 minutes' then
    return jsonb_build_object('id', v_row.id, 'go', false, 'status', 'sending');
  end if;
  update public.accounting_invoice_sends
     set status = 'sending', attempts = attempts + 1, requested_by = auth.uid(), requested_at = now(), simulated = coalesce(p_simulated, false)
   where id = v_row.id;
  return jsonb_build_object('id', v_row.id, 'go', true, 'connection', v_conn.id);
end;
$function$;

CREATE OR REPLACE FUNCTION public.invoice_combine_candidates()
 RETURNS TABLE(handoff_order_id uuid, order_id uuid, order_number text, customer_id uuid, customer_name text, customer_po text, project_name text, service_start date, service_end date, total_cents bigint, handed_off_at timestamp with time zone)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select h.id, h.order_id, h.snapshot -> 'order' ->> 'order_number', o.customer_id, c.name,
         coalesce(h.snapshot -> 'order' ->> 'customer_po', ''), coalesce(h.snapshot -> 'order' ->> 'project_name', ''),
         (h.snapshot -> 'order' ->> 'service_start')::date, (h.snapshot -> 'order' ->> 'service_end')::date,
         coalesce((h.snapshot -> 'order' ->> 'total_cents')::bigint, 0), b.created_at
    from public.billing_handoff_orders h
    join public.billing_handoffs b on b.id = h.handoff_id
    join public.orders o on o.id = h.order_id and o.company_id = h.company_id
    join public.customers c on c.id = o.customer_id and c.company_id = o.company_id
   where h.company_id = private.current_company_id() and h.reverted_at is null
     and not exists (select 1 from public.invoice_orders io where io.handoff_order_id = h.id and io.active)
     and not exists (select 1 from public.invoices i where i.handoff_order_id = h.id and i.status <> 'void')
     and not exists (select 1 from public.accounting_invoice_sends s where s.handoff_order_id = h.id and s.status = 'sent' and not s.simulated)
   order by c.name, (h.snapshot -> 'order' ->> 'service_start'), (h.snapshot -> 'order' ->> 'order_number');
$function$;

CREATE OR REPLACE FUNCTION public.demo_invoice_samples()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_demo uuid := private.demo_owner_company();
  v_today date;
  v_tz text;
  r record;
  v_inv uuid;
  v_total bigint;
  v_ready uuid[];
  v_issue date;
  n integer := 0;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  if exists (select 1 from public.invoices where company_id = v_demo) then
    return 0;
  end if;
  v_today := private.company_today(v_demo);
  select coalesce(nullif(s.timezone, ''), 'America/Chicago') into v_tz from public.company_settings s where s.company_id = v_demo;
  v_tz := coalesce(v_tz, 'America/Chicago');
  insert into public.invoicing_settings (company_id, issuer, terms_days, footer)
  values (v_demo, 'taviron', 30, 'Thank you for your business. Demo company: this invoice is fictional.')
  on conflict (company_id) do nothing;
  -- Up to three handed-off orders: hand off ready demo orders when there are fewer (as the office would), oldest
  -- delivery first, keeping one ready.
  select array_agg(order_id) into v_ready from (
    select s.order_id from public.billing_order_status s
     where s.company_id = v_demo and s.readiness = 'ready'
     order by (select max(t.delivered_at) from public.delivery_tickets t
                where t.company_id = v_demo and t.order_id = s.order_id and t.status = 'accepted') nulls last, s.order_number
     limit greatest(0, least(3 - (select count(*) from public.billing_handoff_orders h where h.company_id = v_demo and h.reverted_at is null),
                             -- always leave one order ready to bill, so Billing still shows that state
                             (select count(*) from public.billing_order_status rs where rs.company_id = v_demo and rs.readiness = 'ready') - 1))) x;
  if coalesce(cardinality(v_ready), 0) > 0 then
    perform public.hand_off_orders(v_ready, 'Demo invoices', 'Handed off so the demo has invoices to show.', gen_random_uuid());
  end if;
  -- Oldest delivery first: the last accepted delivery of each order (its service end when it has none).
  for r in select h.id, x.last_day
             from public.billing_handoff_orders h
             cross join lateral (
               select coalesce(max((t.delivered_at at time zone v_tz)::date), (h.snapshot -> 'order' ->> 'service_end')::date, v_today) as last_day
                 from public.delivery_tickets t
                where t.company_id = v_demo and t.order_id = h.order_id and t.status = 'accepted') x
            where h.company_id = v_demo and h.reverted_at is null
              and not exists (select 1 from public.accounting_invoice_sends s where s.handoff_order_id = h.id and s.status = 'sent' and not s.simulated)
            order by x.last_day, h.id limit 3 loop
    v_inv := public.invoice_create(r.id);
    -- The day after the last delivery (the office bills the next morning), never before it and never in the future;
    -- the later ones a few days back when they can be, so their payments fall after the invoice.
    v_issue := least(r.last_day + 1, v_today);
    if n > 0 then
      v_issue := greatest(r.last_day, least(v_issue, v_today - 3));
    end if;
    v_issue := greatest(v_issue, v_today - 90);
    perform public.invoice_issue(v_inv, v_issue);
    select total_cents into v_total from public.invoices where id = v_inv;
    if n = 1 and v_total > 1 then
      perform public.invoice_add_payment(v_inv, v_total / 2, greatest(v_issue, v_today - 3), 'check', '1042', 'Partial payment (demo)');
    elsif n = 2 and v_total > 0 then
      perform public.invoice_add_payment(v_inv, v_total, greatest(v_issue, v_today - 2), 'ach', '', 'Paid in full (demo)');
    end if;
    n := n + 1;
  end loop;
  return n;
end;
$function$;

CREATE OR REPLACE FUNCTION private.profit_load_rows(p_company uuid, p_from date, p_to date)
 RETURNS TABLE(key uuid, load_id uuid, assignment_id uuid, delivered_on date, order_id uuid, order_number text, customer_id uuid, customer_name text, truck_id uuid, truck_unit text, hired boolean, driver_id uuid, driver_name text, material_id uuid, materials text, tickets integer, load_count numeric, time_loads numeric, miles_loads numeric, revenue_cents bigint, material_cost_cents bigint, hours numeric, time_cost_cents bigint, fixed_cents bigint, miles numeric, miles_source text, miles_note text, fuel_price_mills integer, fuel_price_source text, mpg numeric, mpg_source text, fuel_cents bigint, profit_cents bigint, margin_bp integer, complete boolean, missing text[])
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_tz text := private.business_timezone(p_company);
  r public.company_cost_rates%rowtype;
  v_has_rates boolean;
  v_gps boolean;
  v_yard_lat numeric;
  v_yard_lng numeric;
begin
  select * into r from public.company_cost_rates c where c.company_id = p_company;
  v_has_rates := found and (r.truck_hour_cents is not null or r.driver_hour_cents is not null or r.per_load_cents is not null);
  v_gps := exists (select 1 from public.telematics_settings s where s.company_id = p_company and s.source = 'feed');
  select s.yard_latitude, s.yard_longitude into v_yard_lat, v_yard_lng from public.company_settings s where s.company_id = p_company;

  return query
  with tk as (
    select coalesce(t.assignment_id, t.load_id) as k, t.load_id as lid, t.assignment_id as aid, t.order_id as oid, t.truck_id as tid,
           t.driver_id as did, (t.delivered_at at time zone v_tz)::date as day, coalesce(t.material_id, l.material_id) as mid,
           case when t.unit_code = l.unit_code and l.calc_method = 'per_unit' and l.unit_rate_cents > 0
                then round(t.quantity * l.unit_rate_cents)::bigint end as value_cents,
           case when coalesce(t.material_id, l.material_id) is null then 0::bigint
                else (select round(t.quantity * m.cost_cents)::bigint
                        from private.material_cost_at(p_company, coalesce(t.material_id, l.material_id), t.unit_code, o.pickup_location_id,
                                                      (t.delivered_at at time zone v_tz)::date) m) end as material_cents,
           -- A ticket written in loads counts as that many loads (owner walkthrough 2026-11-29).
           case when t.unit_code = 'load' and t.quantity > 0 then t.quantity end as load_qty,
           t.order_line_id as olid
      from public.delivery_tickets t
      left join public.order_lines l on l.id = t.order_line_id and l.company_id = p_company
      left join public.orders o on o.id = t.order_id and o.company_id = p_company
     where t.company_id = p_company and t.status = 'accepted'
       and (t.delivered_at at time zone v_tz)::date between p_from and p_to
  ), per_line as (
    -- Loads per order line of a load: two per-load lines on one trip count once (the largest line, below).
    select pl.k, max(pl.q) as q from (
      select tk.k, sum(tk.load_qty) as q from tk where tk.load_qty is not null group by tk.k, tk.olid
    ) pl group by pl.k
  ), loads as (
    select tk.k, min(tk.lid::text)::uuid as lid, min(tk.aid::text)::uuid as aid, min(tk.oid::text)::uuid as oid,
           min(tk.tid::text)::uuid as tid, min(tk.did::text)::uuid as did, min(tk.day) as day,
           case when count(distinct tk.mid) = 1 then min(tk.mid::text)::uuid end as mid,
           array_remove(array_agg(distinct tk.mid), null) as mids,
           count(*)::integer as n, greatest(1, coalesce((select pl.q from per_line pl where pl.k = tk.k), 0))::numeric as nloads, sum(tk.value_cents)::bigint as revenue, bool_or(tk.value_cents is null) as unpriced,
           sum(tk.material_cents)::bigint as material, bool_or(tk.material_cents is null) as material_missing
      from tk group by tk.k
  ), base as (
    select l.*, a.starts_at, a.ends_at, coalesce(a.truck_id, l.tid) as truck, coalesce(a.driver_id, l.did) as driver,
           round(extract(epoch from (a.ends_at - a.starts_at)) / 3600.0, 2) as hrs,
           o.order_number as onum, o.customer_id as cid, o.pickup_location_id as pit, o.site_id, o.site_label,
           coalesce(o.job_type, 'loads') = 'truck_day' as truck_day
      from loads l
      left join public.dispatch_assignments a on a.id = l.k and a.company_id = p_company
      left join public.orders o on o.id = l.oid and o.company_id = p_company
  ), placed as (
    select b.*, tr.unit_number, tr.hauler_id is not null as is_hired, c.name as cname, d.name as dname,
           pl.latitude as pit_lat, pl.longitude as pit_lng, cs.latitude as site_lat, cs.longitude as site_lng,
           nx.next_lat, nx.next_lng, nx.has_next,
           (select string_agg(m.name, ', ' order by m.name) from public.materials m where m.company_id = p_company and m.id = any (b.mids)) as mnames
      from base b
      left join public.trucks tr on tr.id = b.truck and tr.company_id = p_company
      left join public.customers c on c.id = b.cid and c.company_id = p_company
      left join public.drivers d on d.id = b.driver and d.company_id = p_company
      left join public.company_locations pl on pl.id = b.pit and pl.company_id = p_company
      -- The job site: the order's saved site, or the one saved site of that customer with the same name (as the Route Planner).
      left join lateral (
        select s.latitude, s.longitude from public.customer_sites s
         where s.company_id = p_company and s.id = b.site_id
        union all
        select min(s.latitude), min(s.longitude) from public.customer_sites s
         where b.site_id is null and s.company_id = p_company and s.customer_id = b.cid and s.label = b.site_label and b.site_label <> ''
        having count(*) = 1
      ) cs on true
      left join lateral (
        select nl.latitude as next_lat, nl.longitude as next_lng, true as has_next
          from public.dispatch_assignments na
          join public.orders no2 on no2.id = na.order_id and no2.company_id = p_company
          left join public.company_locations nl on nl.id = no2.pickup_location_id and nl.company_id = p_company
         where b.starts_at is not null and na.company_id = p_company and na.truck_id = b.truck and na.status = 'active'
           and na.id <> b.k and na.starts_at > b.starts_at
           and (na.starts_at at time zone v_tz)::date = (b.starts_at at time zone v_tz)::date
         order by na.starts_at, na.id limit 1
      ) nx on true
  ), mileage as (
    select p.*,
           case when v_gps and p.starts_at is not null then (
             select case when count(*) >= 2 then sum(seg) end from (
               select private.straight_miles((lag(vp.latitude) over w)::numeric, (lag(vp.longitude) over w)::numeric, vp.latitude::numeric, vp.longitude::numeric) as seg
                 from public.vehicle_positions vp
                where vp.company_id = p_company and vp.truck_id = p.truck and vp.source = 'feed'
                  and vp.recorded_at between p.starts_at and p.ends_at
               window w as (order by vp.recorded_at, vp.id)) g) end as gps_miles,
           private.straight_miles(p.pit_lat, p.pit_lng, p.site_lat, p.site_lng) as leg1,
           case when coalesce(p.has_next, false) then private.straight_miles(p.site_lat, p.site_lng, p.next_lat, p.next_lng)
                else private.straight_miles(p.site_lat, p.site_lng, v_yard_lat, v_yard_lng) end as leg2
      from placed p
  ), fueled as (
    select m.*,
           case when m.gps_miles is not null then round(m.gps_miles, 1)
                when m.leg1 is not null and m.leg2 is not null then round(m.leg1 + m.leg2, 1) end as mi,
           case when m.gps_miles is not null then 'gps' when m.leg1 is not null and m.leg2 is not null then 'straight' end as mi_source,
           case when m.gps_miles is not null then 'gps'
                when m.starts_at is null or m.truck is null then 'no_truck'
                when m.pit is null then 'no_pickup_location'
                when m.pit_lat is null then 'pickup_not_located'
                when m.site_lat is null then 'site_not_located'
                when coalesce(m.has_next, false) and m.next_lat is null then 'next_pickup_not_located'
                when coalesce(m.has_next, false) then 'to_next_pickup'
                when v_yard_lat is null then 'yard_not_located'
                else 'back_to_yard' end as mi_note,
           fp.price_mills as fpm, fp.source as fps, tm.mpg as tmpg, tm.source as tms
      from mileage m
      -- FUEL3: the price of the truck's own fuel type (diesel when the load has no truck).
      left join lateral private.fuel_price_at(p_company, m.day,
        coalesce((select tf.fuel_type from public.trucks tf where tf.id = m.truck and tf.company_id = p_company), 'diesel')) fp on true
      left join lateral private.truck_mpg_at(p_company, m.truck, m.day) tm on m.truck is not null
  ), factored as (
    -- How many times the trip's hours and miles count (see the header): only a loads job repeats them per load.
    select f.*,
           case when f.truck_day then 1::numeric else f.nloads end as tl,
           case when f.truck_day or f.mi_source is distinct from 'straight' then 1::numeric else f.nloads end as ml
      from fueled f
  ), costed as (
    select f.*,
           case when v_has_rates and not coalesce(f.is_hired, false) and f.hrs is not null and f.hrs > 0
                then round(f.hrs * f.tl * (coalesce(r.truck_hour_cents, 0) + coalesce(r.driver_hour_cents, 0)))::bigint end as time_cost,
           case when v_has_rates and not coalesce(f.is_hired, false) then round(coalesce(r.per_load_cents, 0) * f.nloads)::bigint end as fixed,
           case when coalesce(f.is_hired, false) then null else private.fuel_cost_cents(f.mi * f.ml, f.fpm, f.tmpg) end as fuel,
           array_remove(array[
             case when f.revenue is null then 'revenue' end,
             case when f.revenue is not null and f.unpriced then 'unpriced_ticket' end,
             case when f.material_missing then 'material_cost' end,
             case when coalesce(f.is_hired, false) then 'hired_truck' end,
             case when not coalesce(f.is_hired, false) and not v_has_rates then 'cost_rates' end,
             case when not coalesce(f.is_hired, false) and (f.hrs is null or f.hrs <= 0) then 'hours' end,
             case when not coalesce(f.is_hired, false) and f.mi is null then 'miles' end,
             case when not coalesce(f.is_hired, false) and f.fpm is null then 'fuel_price' end,
             case when not coalesce(f.is_hired, false) and f.truck is not null and f.tmpg is null then 'mpg' end
           ], null) as gaps
      from factored f
  )
  select c.k, c.lid, c.aid, c.day, c.oid, c.onum, c.cid, c.cname, c.truck, c.unit_number, coalesce(c.is_hired, false), c.driver,
         c.dname, c.mid, c.mnames, c.n, trim_scale(c.nloads), trim_scale(c.tl), trim_scale(c.ml), c.revenue, case when c.material_missing then null else c.material end, c.hrs, c.time_cost,
         c.fixed, c.mi, c.mi_source, c.mi_note, c.fpm, c.fps, c.tmpg, c.tms, c.fuel,
         case when cardinality(c.gaps) = 0 then c.revenue - c.material - c.time_cost - c.fixed - c.fuel end,
         case when cardinality(c.gaps) = 0 and c.revenue > 0
              then round(((c.revenue - c.material - c.time_cost - c.fixed - c.fuel) * 10000)::numeric / c.revenue)::integer end,
         cardinality(c.gaps) = 0, c.gaps
    from costed c
   order by c.day, c.k;
end;
$function$;

drop function if exists private.invoice_lines_check();
drop function if exists public.billing_charges(uuid[]);
drop function if exists private.billing_order_totals(uuid);
drop function if exists private.billing_line_charges(uuid);
drop function if exists private.lines_bill_ordered(jsonb);
