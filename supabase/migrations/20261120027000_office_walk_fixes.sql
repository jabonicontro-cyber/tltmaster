-- =============================================================================
-- Office and owner walkthrough fixes (2026-11-29). Functions and one loosened check only; no rows change.
-- Before applying: the earlier definitions are in 20261120025500, 20261120026100, 20261120007000, 20261120005100 and
-- 20261120026300 (the rollback restores them).
--
-- (1) Pit matching (PT1, 20261120025500):
--     * a pit ticket matches a ticket with its number also when the same truck delivered it that day, even if the
--       order loads at another pit, unless another pit ticket with that number fits the ticket too (then a person
--       chooses): private.pit_truck_day, private.pit_number_match;
--     * one suggestion per ticket (the strongest reason), with an honest reason: same_number_many (more than one live
--       ticket of this load has the number), same_number_other_pit (the order loads at another pit, named),
--       same_number_other_day (delivered on another day), same_truck_day;
--     * a pit row says whether its truck is one of the company's (our_truck);
--     * Create ticket also lists that day's loads of any truck still waiting for a ticket, each load's live tickets (to
--       link the pit ticket to one through pit_ticket_confirm, audited) and what the order carries (materials).
-- (2) Pad ticket numbers have no leading zeros: "01001" is refused with a clear message instead of being stored as 1001.
-- (3) Revenue check: handed off for billing but never invoiced (Taviron issuing the invoices) is a finding (not_invoiced),
--     which billing managers can mark checked like the others (revenue_leak_check).
-- (4) Feedback: the page path may keep the open tab (?tab=, ?view=, ?state= or ?show= with a tab name only).
-- Works with the code before and after it. Reversible: supabase/rollbacks/20261120027000_office_walk_fixes.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- (1) Pit matching
-- -----------------------------------------------------------------------------
-- The pit's truck delivered the ticket on the pit's date (company time zone). Truck keys as private.pit_truck_key.
create or replace function private.pit_truck_day(p_zone text, p_date date, p_truck_key text, p_ticket_truck_key text, p_delivered timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(p_truck_key, '') <> '' and p_truck_key = p_ticket_truck_key
     and p_delivered >= (p_date::timestamp at time zone p_zone)
     and p_delivered < ((p_date + 1)::timestamp at time zone p_zone);
$$;
revoke all on function private.pit_truck_day(text, date, text, text, timestamptz) from public, anon, authenticated;

-- A pit ticket and a ticket with its number are the same load: private.pit_same_load (this pit or no pickup, within a
-- day), or the same truck on the same day when no other pit ticket with that number (not "Not ours") fits the ticket
-- either way. Called only from the pit functions, with the caller's company.
create or replace function private.pit_number_match(p_company uuid, p_zone text, p_pit uuid, p_location uuid, p_date date, p_key text,
                                                    p_truck_key text, p_pickup uuid, p_delivered timestamptz, p_ticket_truck_key text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select private.pit_same_load(p_zone, p_location, p_date, p_pickup, p_delivered)
      or (private.pit_truck_day(p_zone, p_date, p_truck_key, p_ticket_truck_key, p_delivered)
          and not exists (select 1 from public.pit_tickets o
                           where o.company_id = p_company and o.id <> p_pit and o.not_ours_at is null and o.ticket_key = p_key
                             and (private.pit_same_load(p_zone, o.location_id, o.ticket_date, p_pickup, p_delivered)
                                  or private.pit_truck_day(p_zone, o.ticket_date, o.truck_key, p_ticket_truck_key, p_delivered))));
$$;
revoke all on function private.pit_number_match(uuid, text, uuid, uuid, date, text, text, uuid, timestamptz, text) from public, anon, authenticated;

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
        select array_agg(t.id order by t.created_at) filter (where private.pit_number_match(p_company, (select zone from z), r.id, r.location_id, r.ticket_date, r.ticket_key, r.truck_key, o.pickup_location_id, t.delivered_at, private.pit_truck_key(coalesce(tt.unit_number, t.snapshot ->> 'truck_unit', '')))) as ids,
               array_agg(t.id order by t.created_at) filter (where not private.pit_number_match(p_company, (select zone from z), r.id, r.location_id, r.ticket_date, r.ticket_key, r.truck_key, o.pickup_location_id, t.delivered_at, private.pit_truck_key(coalesce(tt.unit_number, t.snapshot ->> 'truck_unit', '')))) as other_ids
          from public.delivery_tickets t
          join public.orders o on o.id = t.order_id and o.company_id = t.company_id
          left join public.trucks tt on tt.id = t.truck_id and tt.company_id = t.company_id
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
      select jsonb_agg(jsonb_build_object('ticket_id', d.id, 'reason', d.reason, 'pickup_name', d.pickup_name) order by d.rank, d.gap, d.number) as cands
        from (
        -- One suggestion per ticket: the strongest reason wins (the same number before the same truck and day).
        select distinct on (c.id) c.* from (
          -- The same number on more than one live ticket of this load: a person picks the right one.
          select x.id, 'same_number_many' as reason, 0 as rank, abs(x.quantity - k.quantity) as gap, x.ticket_number as number,
                 null::text as pickup_name
            from public.delivery_tickets x
           where k.not_ours_at is null and k.ticket_id is null and cardinality(k.exact_ids) > 1 and x.id = any (k.exact_ids)
          union all
          -- The same number, but another pit or another date: never a match, only a suggestion for a person, and not a
          -- ticket another pit ticket already has.
          -- Which it is: the order loads at another pit (named), or it was delivered on another day.
          select x.id, case when xo.pickup_location_id is not null and xo.pickup_location_id <> k.location_id then 'same_number_other_pit'
                            else 'same_number_other_day' end,
                 0, abs(x.quantity - k.quantity), x.ticket_number,
                 (select pl.name from public.company_locations pl where pl.id = xo.pickup_location_id and pl.company_id = xo.company_id)
            from public.delivery_tickets x
            join public.orders xo on xo.id = x.order_id and xo.company_id = x.company_id
            left join public.trucks xt on xt.id = x.truck_id and xt.company_id = x.company_id
           where k.not_ours_at is null and k.ticket_id is null and cardinality(k.exact_ids) = 0 and x.id = any (k.number_ids)
             and not exists (select 1 from public.pit_tickets o where o.company_id = p_company and o.id <> k.id
                               and o.confirmed_ticket_number = x.ticket_number)
             and not exists (select 1 from public.pit_tickets o where o.company_id = p_company and o.id <> k.id and o.not_ours_at is null
                               and o.ticket_key = k.ticket_key
                               and private.pit_number_match(p_company, (select zone from z), o.id, o.location_id, o.ticket_date, o.ticket_key, o.truck_key, xo.pickup_location_id, x.delivered_at, private.pit_truck_key(coalesce(xt.unit_number, x.snapshot ->> 'truck_unit', ''))))
          union all
          -- Same truck, same day, same unit, quantity within the tolerance; a ticket another pit ticket already has is left out.
          (select x.id, 'same_truck_day', 1, abs(x.quantity - k.quantity), x.ticket_number, null::text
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
                            and private.pit_number_match(p_company, (select zone from z), o.id, o.location_id, o.ticket_date, o.ticket_key, o.truck_key, xo.pickup_location_id, x.delivered_at,
                                                         private.pit_truck_key(coalesce(tr.unit_number, x.snapshot ->> 'truck_unit', '')))))
            order by abs(x.quantity - k.quantity), x.delivered_at
            limit 5)
        ) c
        order by c.id, c.rank, c.gap
        ) d
    ) s on true;
$$;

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
    'truck', p.truck_text,
    -- Null without a truck in the file; false when no truck of the company (active or not) has that unit number.
    'our_truck', case when p.truck_key = '' then null
                      else exists (select 1 from public.trucks tr where tr.company_id = p.company_id and private.pit_truck_key(tr.unit_number) = p.truck_key) end,
    'quantity', p.quantity, 'unit_text', p.unit_text, 'unit_code', p.unit_code, 'material', p.material_text,
    'state', p_state, 'matched_by', p_matched_by,
    'ticket', case when p_ticket is not null then private.pit_ticket_brief(p_company, p_ticket) end,
    'candidates', coalesce((select jsonb_agg(private.pit_ticket_brief(p_company, (c ->> 'ticket_id')::uuid) || (c - 'ticket_id'))
                              from jsonb_array_elements(p_candidates) c), '[]'::jsonb),
    'confirmed_at', p.confirmed_at, 'confirmed_by_name', private.pit_person(p_company, p.confirmed_by),
    'not_ours_reason', nullif(p.not_ours_reason, ''), 'not_ours_at', p.not_ours_at, 'not_ours_by_name', private.pit_person(p_company, p.not_ours_by),
    'kept_note', nullif(p.kept_note, ''), 'kept_at', p.kept_at, 'kept_by_name', private.pit_person(p_company, p.kept_by),
    'price_per_unit_cents', case when p_costs then (select pr.price_per_unit_cents from public.pit_ticket_prices pr where pr.pit_ticket_id = p.id) end)
  from public.pit_tickets p
  join public.company_locations l on l.id = p.location_id and l.company_id = p.company_id
  where p.id = p_id and p.company_id = p_company;
$$;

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
                                           and t.status <> 'superseded' and t.status <> 'voided'),
                   -- The load's live tickets, so the office can link the pit ticket to one instead of entering another.
                   'tickets', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'ticket_number', t.ticket_number, 'quantity', t.quantity,
                                                                          'unit_code', t.unit_code, 'external_reference', t.external_reference) order by t.ticket_number)
                                          from public.delivery_tickets t where t.load_id = l.id and t.company_id = l.company_id
                                           and t.status <> 'superseded' and t.status <> 'voided' and private.ticket_mistake_base_ok(t.id)), '[]'::jsonb),
                   -- What the order carries (material name, else the line), to compare with the pit's material.
                   'materials', coalesce((select jsonb_agg(distinct coalesce(m.name, ol.description))
                                            from public.order_lines ol
                                            left join public.materials m on m.id = ol.material_id and m.company_id = ol.company_id
                                           where ol.order_id = o.id and ol.company_id = o.company_id and ol.calc_method = 'per_unit'
                                             and ol.kind <> 'discount'), '[]'::jsonb)) as j,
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
             -- The pit's truck, this pit, or any truck's load still waiting for a ticket that day.
             and (v_row.truck_key = '' or private.pit_truck_key(tr.unit_number) = v_row.truck_key or o.pickup_location_id = v_row.location_id
                  or not exists (select 1 from public.delivery_tickets t where t.load_id = l.id and t.company_id = l.company_id
                                   and t.status <> 'superseded' and t.status <> 'voided'))
           order by 2 desc, 3 desc, 4, 5
           limit 30) x), '[]'::jsonb));
end;
$$;

-- -----------------------------------------------------------------------------
-- (2) Pad ticket numbers
-- -----------------------------------------------------------------------------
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
  elsif v_in ~ '^[1-9][0-9]{0,8}$' then
    new.pad_number := v_in::bigint;
  elsif v_in ~ '^0[0-9]*$' then
    -- Printed pad numbers never start with 0; "01001" would be stored as 1001 and no longer look like the paper.
    raise exception 'Pad ticket numbers have no zeros in front: type the red number exactly as printed, for example 1001.' using errcode = '22023';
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

-- -----------------------------------------------------------------------------
-- (3) Revenue check
-- -----------------------------------------------------------------------------
create or replace function public.revenue_leaks(p_days integer default 7, p_include_checked boolean default false)
returns table (finding_key text, kind text, order_id uuid, order_number text, customer_name text, ref_id uuid, ref_label text,
               detail text, amount_cents bigint, estimated boolean, since date, checked_reason text, checked_at timestamptz)
language plpgsql
stable
security invoker
set search_path = ''
as $$
-- Runs with the caller's own rights (RLS): company, billing.view and dispatch-base access apply to every row read.
declare
  v_company uuid := private.current_company_id();
  v_today date;
  v_issuer text;
begin
  if v_company is null or not private.has_permission('billing.view') then
    raise exception 'You do not have permission to perform this action (billing.view).' using errcode = '42501';
  end if;
  if p_days is null or p_days not between 1 and 90 then
    raise exception 'Choose 1 to 90 days.' using errcode = '22023';
  end if;
  v_today := (now() at time zone coalesce((select cs.timezone from public.company_settings cs where cs.company_id = v_company), 'America/Chicago'))::date;
  v_issuer := coalesce((select s.issuer from public.invoicing_settings s where s.company_id = v_company), 'quickbooks');

  return query
  with
  delivered as (
    -- Value of accepted deliveries per order at the order's own rates (per-unit lines with matching units only).
    select b.order_id, sum(round(b.delivered_quantity * b.unit_rate_cents))::bigint as value_cents
    from public.billing_line_status b
    where b.company_id = v_company and b.delivered_quantity is not null and b.other_unit_count = 0
    group by b.order_id
  ),
  found as (
    select 'not_billed:' || s.order_id as k, 'not_billed'::text as kd, s.order_id as oid, s.order_number as onum, s.customer_name as cust,
           s.order_id as rid, s.order_number as rlabel,
           format('Ready to bill since the last delivery on %s; not handed off.', to_char(s.service_end, 'Mon DD')) as det,
           coalesce(d.value_cents, s.total_cents::bigint) as amt, d.value_cents is not null as est, s.service_end as sn
    from public.billing_order_status s
    left join delivered d on d.order_id = s.order_id
    where s.company_id = v_company and s.readiness = 'ready' and s.service_end <= v_today - p_days
    union all
    select 'stuck:' || s.order_id || ':' || s.readiness, 'stuck', s.order_id, s.order_number, s.customer_name, s.order_id, s.order_number,
           case s.readiness
             when 'missing_documentation' then format('%s delivered without a ticket; billing waits on paperwork.', case s.loads_missing when 1 then '1 load' else s.loads_missing || ' loads' end)
             when 'needs_review' then case s.tickets_pending when 1 then '1 ticket waiting for review; billing waits on it.' else s.tickets_pending || ' tickets waiting for review; billing waits on them.' end
             else case s.exceptions_count when 1 then '1 billing exception to resolve or acknowledge.' else s.exceptions_count || ' billing exceptions to resolve or acknowledge.' end end,
           coalesce(d.value_cents, s.total_cents::bigint), d.value_cents is not null, s.service_end
    from public.billing_order_status s
    left join delivered d on d.order_id = s.order_id
    where s.company_id = v_company and s.readiness in ('missing_documentation', 'needs_review', 'blocked')
      and s.service_end <= v_today - p_days and s.tickets_accepted > 0
    union all
    -- Handed off for a different quantity than delivered (frozen at handoff; per-unit lines in the same unit).
    select case when (l ->> 'delivered_quantity')::numeric > (l ->> 'quantity')::numeric then 'billed_short:' else 'billed_over:' end
             || h.id || ':' || (l ->> 'line_id') || ':' || (l ->> 'quantity') || ':' || (l ->> 'delivered_quantity'),
           case when (l ->> 'delivered_quantity')::numeric > (l ->> 'quantity')::numeric then 'billed_short' else 'billed_over' end,
           h.order_id, h.snapshot -> 'order' ->> 'order_number', h.snapshot -> 'order' ->> 'customer_name', h.id, h.snapshot -> 'order' ->> 'order_number',
           format('%s: billed %s %s, tickets show %s.', l ->> 'description', trim_scale((l ->> 'quantity')::numeric)::text,
                  l ->> 'unit_code', trim_scale((l ->> 'delivered_quantity')::numeric)::text),
           round(((l ->> 'delivered_quantity')::numeric - (l ->> 'quantity')::numeric) * (l ->> 'unit_rate_cents')::numeric)::bigint,
           true, (h.snapshot -> 'order' ->> 'service_end')::date
    from public.billing_handoff_orders h
    cross join lateral jsonb_array_elements(h.snapshot -> 'lines') l
    where h.company_id = v_company and h.reverted_at is null
      and l ->> 'calc_method' = 'per_unit' and l ->> 'delivered_quantity' is not null and l ->> 'unit_rate_cents' is not null
      and (l ->> 'delivered_quantity')::numeric <> (l ->> 'quantity')::numeric
    union all
    select 'zero_rate:' || b.line_id || ':' || b.delivered_quantity, 'zero_rate', b.order_id, b.order_number, c.name, b.line_id, b.order_number,
           format('%s: %s %s delivered at $0.', b.description, trim_scale(b.delivered_quantity)::text, b.unit_code),
           null::bigint, false, o.order_date
    from public.billing_line_status b
    join public.orders o on o.id = b.order_id and o.company_id = b.company_id
    join public.customers c on c.id = o.customer_id
    where b.company_id = v_company and b.pricing_check = 'zero_rate' and b.kind <> 'discount' and coalesce(b.delivered_quantity, 0) > 0
    union all
    select 'below_price_list:' || ol.id || ':' || ol.unit_rate_cents || ':' || coalesce(b.delivered_quantity, ol.quantity), 'below_price_list',
           o.id, o.order_number, c.name, ol.id, o.order_number,
           format('%s: $%s per %s, price list $%s.', ol.description, to_char(ol.unit_rate_cents / 100.0, 'FM999,990.00'), ol.unit_code,
                  to_char(ol.catalog_rate_cents / 100.0, 'FM999,990.00')),
           round((ol.catalog_rate_cents - ol.unit_rate_cents) * coalesce(b.delivered_quantity, ol.quantity))::bigint, true, o.order_date
    from public.order_lines ol
    join public.orders o on o.id = ol.order_id and o.company_id = ol.company_id
    join public.customers c on c.id = o.customer_id
    left join public.billing_line_status b on b.line_id = ol.id and b.company_id = ol.company_id and b.other_unit_count = 0
    where ol.company_id = v_company and ol.calc_method = 'per_unit' and ol.unit_rate_cents > 0
      and ol.catalog_rate_cents is not null and ol.unit_rate_cents < ol.catalog_rate_cents
      and o.status not in ('draft', 'canceled')
    union all
    -- Handed off for billing but never invoiced (Taviron issues the invoices; with QuickBooks the handoff is the end
    -- of the work here). A voided invoice not replaced is its own finding below.
    select 'not_invoiced:' || h.id, 'not_invoiced', h.order_id, h.snapshot -> 'order' ->> 'order_number', h.snapshot -> 'order' ->> 'customer_name',
           h.order_id, h.snapshot -> 'order' ->> 'order_number',
           format('Handed off for billing; no invoice issued yet (last delivery %s).', to_char((h.snapshot -> 'order' ->> 'service_end')::date, 'Mon DD')),
           coalesce((h.snapshot -> 'order' ->> 'total_cents')::bigint, 0), false, (h.snapshot -> 'order' ->> 'service_end')::date
    from public.billing_handoff_orders h
    where h.company_id = v_company and h.reverted_at is null and v_issuer = 'taviron'
      and (h.snapshot -> 'order' ->> 'service_end')::date <= v_today - p_days
      and not exists (select 1 from public.invoice_orders io join public.invoices i on i.id = io.invoice_id
                       where io.handoff_order_id = h.id and (i.status = 'void' or (io.active and i.status = 'issued')))
      and not exists (select 1 from public.invoices i where i.handoff_order_id = h.id and i.status in ('issued', 'void'))
    union all
    select 'voided_invoice:' || i.id, 'voided_invoice', i.order_id, i.order_number, c.name, i.id, coalesce(i.number, 'Draft'),
           format('Invoice %s was voided (%s) and not replaced.', coalesce(i.number, 'draft'), i.void_reason),
           i.total_cents::bigint, false, i.voided_at::date
    from public.invoices i
    join public.customers c on c.id = i.customer_id
    where i.company_id = v_company and i.status = 'void' and i.number is not null
      and exists (select 1 from public.invoice_orders v
                    join public.billing_handoff_orders h on h.id = v.handoff_order_id and h.reverted_at is null
                   where v.invoice_id = i.id
                   and not exists (select 1 from public.invoice_orders a where a.handoff_order_id = v.handoff_order_id and a.active))
  )
  select f.k, f.kd, f.oid, f.onum, f.cust, f.rid, f.rlabel, f.det, f.amt, f.est, f.sn, r.reason, r.reviewed_at
  from found f
  left join public.revenue_leak_reviews r on r.company_id = v_company and r.finding_key = f.k
  where p_include_checked or r.id is null
  order by f.amt desc nulls first, f.sn;
end;
$$;


-- A handed-off order that is fine without an invoice (billed another way) can be marked checked like the others.
create or replace function public.revenue_leak_check(p_key text, p_kind text, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  perform private.require_permission('billing.manage');
  if p_key is null or length(p_key) not between 10 and 200 or split_part(p_key, ':', 1) <> p_kind
     or p_kind not in ('not_billed', 'not_invoiced', 'stuck', 'billed_short', 'billed_over', 'zero_rate', 'below_price_list', 'voided_invoice') then
    raise exception 'Unknown finding.' using errcode = '22023';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Say why this is fine (3 to 300 characters).' using errcode = '22023';
  end if;
  insert into public.revenue_leak_reviews (company_id, finding_key, kind, reason) values (v_company, p_key, p_kind, v_reason)
  on conflict (company_id, finding_key) do update set reason = excluded.reason, reviewed_by = auth.uid(), reviewed_at = now();
  perform private.log_event('revenue_leak.checked', 'company', v_company, format('Revenue finding checked: %s', v_reason),
                            jsonb_build_object('finding', p_key, 'kind', p_kind));
end;
$$;

-- -----------------------------------------------------------------------------
-- (4) Feedback page with the open tab
-- -----------------------------------------------------------------------------
create or replace function public.feedback_submit(p_kind text, p_message text, p_page text, p_app_mode text, p_app_version text, p_viewing_as text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_company();
  v_me uuid := auth.uid();
  v_demo boolean;
  v_role text;
  v_page text := coalesce(p_page, '');
  v_message text := btrim(coalesce(p_message, ''));
  v_id uuid;
begin
  if v_me is null then raise exception 'Sign in again.' using errcode = '42501'; end if;
  if coalesce(p_kind, '') not in ('problem', 'suggestion') then
    raise exception 'Choose Something''s wrong or Suggestion.' using errcode = '22023';
  end if;
  if length(v_message) < 5 then raise exception 'Write a few words (at least 5 characters).' using errcode = '22023'; end if;
  if length(v_message) > 4000 then raise exception 'Keep it under 4000 characters.' using errcode = '22023'; end if;
  -- The path, and at most the open tab (?tab=, ?view=, ?state= or ?show= with a tab name): any other query or a fragment is
  -- dropped (it could hold names or search words), and an unusual path is not stored at all.
  v_page := split_part(v_page, '#', 1);
  if v_page !~ '^/[A-Za-z0-9/_.~%-]{0,199}\?(tab|view|state|show)=[a-z][a-z0-9_-]{0,39}$' then
    v_page := split_part(v_page, '?', 1);
  end if;
  if v_page !~ '^/[A-Za-z0-9/_.~%-]{0,199}(\?(tab|view|state|show)=[a-z][a-z0-9_-]{0,39})?$' then v_page := ''; end if;
  -- Accidental floods (a stuck button, a double tap): per person, across companies.
  if (select count(*) from public.feedback_reports r where r.user_id = v_me and r.created_at > now() - interval '10 minutes') >= 5
     or (select count(*) from public.feedback_reports r where r.user_id = v_me and r.created_at > now() - interval '1 day') >= 30 then
    raise exception 'You sent several reports just now. Wait a few minutes, then send this one again.' using errcode = 'P0001';
  end if;
  select c.is_demo into v_demo from public.companies c where c.id = v_company;
  -- The role is read here, never sent by the app. A Taviron support visit has no membership.
  select m.role into v_role from public.company_memberships m where m.company_id = v_company and m.user_id = v_me and m.active;
  if v_role is null and private.support_company() is not null then v_role := 'taviron_support'; end if;
  insert into public.feedback_reports (company_id, user_id, kind, message, page, role, viewing_as, app_mode, app_version, is_demo, email_status, email_detail)
  values (v_company, v_me, p_kind, v_message, v_page, left(coalesce(v_role, ''), 40),
          -- A demo view (role preview) only exists in demo companies.
          case when coalesce(v_demo, false) and p_viewing_as in ('owner', 'dispatcher', 'multi', 'office', 'driver', 'mechanic') then p_viewing_as end,
          case when p_app_mode in ('phone', 'desktop', 'app') then p_app_mode else 'desktop' end,
          case when coalesce(p_app_version, '') ~ '^[A-Za-z0-9._-]{0,40}$' then coalesce(p_app_version, '') else '' end,
          coalesce(v_demo, false),
          case when coalesce(v_demo, false) then 'not_sent' else 'pending' end,
          case when coalesce(v_demo, false) then 'Demo company: nothing is emailed.' else '' end)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'is_demo', coalesce(v_demo, false));
end;
$$;

-- The stored page: the path and at most the open tab (the same rule as feedback_submit and src/lib/feedback.ts).
alter table public.feedback_reports drop constraint if exists feedback_reports_page_check;
alter table public.feedback_reports add constraint feedback_reports_page_check
  check (page = '' or page ~ '^/[A-Za-z0-9/_.~%-]{0,199}(\?(tab|view|state|show)=[a-z][a-z0-9_-]{0,39})?$');

-- Checks: every function this migration defines is pinned (search_path = ''); the definer ones were already reviewed.
do $$
begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where (n.nspname, p.proname) in (('private', 'pit_truck_day'), ('private', 'pit_number_match'), ('private', 'pit_ticket_states'),
                                               ('private', 'pit_row_json'), ('public', 'pit_ticket_for_entry'), ('private', 'ticket_pad_number_apply'),
                                               ('public', 'revenue_leaks'), ('public', 'revenue_leak_check'), ('public', 'feedback_submit'))
                and not coalesce(p.proconfig, '{}') @> array['search_path=""']) then
    raise exception 'A function of this migration does not pin its search_path.';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'private' and p.proname in ('pit_truck_day', 'pit_number_match') and p.prosecdef) then
    raise exception 'The pit match helpers must not be security definer functions.';
  end if;
end;
$$;
