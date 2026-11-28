-- =============================================================================
-- Demo samples for costs, markup and profit (FIN1; CLAUDE.md "Demo tenants stay in sync"; docs/DEMO_TENANTS.md).
--
-- public.demo_cost_samples(): the demo owner only (private.demo_owner_company(); refused for every real company), each
-- part only while the demo has none of that kind, so Refresh adds nothing twice and never changes what a prospect entered.
-- Fictional figures, derived from the demo's own order rates (the demo prices material delivered, haul included):
--   * Material costs: for each active material with priced order lines in its default unit, a cost for every pickup
--     location from a year ago at 40% of its average rate (to the nickel). The material on the most open orders cost
--     the same and went up two days ago (66%): its open orders, priced before, are now below the markup, so the editor,
--     the order page and the Command Center show the cost-increase warning, and its loads show the lowest margins. A
--     second material also has a cheaper cost at the first quarry or plant (36%), so the pit history shows.
--   * One sample material without a price-list rate ("Recycled concrete base (sample)", tons) with a cost, so a quote
--     fills the calculated price (cost + markup) in every demo that hauls aggregate.
--   * Markups: company default 60% (delivered prices carry the haul), 70% on the second material, 50% for the busiest
--     customer.
--   * Fuel: an entered sample price of $3.890 per gallon from 30 days ago (the demo's receipts are older than 14 days).
--   * Miles per gallon: typed for every own active truck except the last one, which keeps its receipts (and reads "fuel
--     cost not known" when they do not add up), so the Profit page shows an incomplete load.
-- Called from src/server/demo/samples.ts (presenter seed, prospect seed and Refresh). Additive; no existing row changes.
-- Reversible: supabase/rollbacks/20261120025420_demo_cost_samples.down.sql
-- =============================================================================

create or replace function public.demo_cost_samples()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo uuid := private.demo_owner_company();
  v_today date;
  v_added integer := 0;
  v_pit uuid;
  v_busy uuid;
  r record;
  v_i integer := 0;
  v_first uuid;
  v_first_rate numeric;
  v_second uuid;
  v_n integer;
  v_open constant text[] := array['draft', 'confirmed', 'scheduled', 'dispatched', 'in_progress', 'partially_completed', 'on_hold'];
  v_sample uuid;
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  v_today := private.business_today(v_demo);

  if not exists (select 1 from public.material_costs where company_id = v_demo) then
    select id into v_pit from public.company_locations
     where company_id = v_demo and active and kind in ('quarry', 'plant') order by name limit 1;
    -- The materials with their average agreed rate in their default unit, the one on the most open orders first.
    for r in
      select m.id as material_id, m.default_unit_code as unit_code, avg(l.unit_rate_cents) as rate,
             row_number() over (order by count(*) filter (where o.status::text = any (v_open)) desc, m.name) as pos
        from public.materials m
        join public.order_lines l on l.material_id = m.id and l.company_id = v_demo and l.unit_code = m.default_unit_code
                                 and l.calc_method = 'per_unit' and l.unit_rate_cents > 0
        join public.orders o on o.id = l.order_id and o.company_id = v_demo
       where m.company_id = v_demo and m.active
       group by m.id, m.default_unit_code, m.name
       order by 4
    loop
      insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
      values (v_demo, r.material_id, null, r.unit_code, (round(r.rate * 0.40 / 5) * 5)::integer, v_today - 365, 'Sample cost (fictional)', auth.uid());
      v_added := v_added + 1;
      if r.pos = 1 then
        v_first := r.material_id;
        v_first_rate := r.rate;
        insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
        values (v_demo, r.material_id, null, r.unit_code, (round(r.rate * 0.66 / 5) * 5)::integer, v_today - 2, 'Sample cost increase (fictional)', auth.uid());
        v_added := v_added + 1;
      elsif r.pos = 2 then
        v_second := r.material_id;
        if v_pit is not null then
          insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
          values (v_demo, r.material_id, v_pit, r.unit_code, (round(r.rate * 0.36 / 5) * 5)::integer, v_today - 365, 'Sample cost at this pit (fictional)', auth.uid());
          v_added := v_added + 1;
        end if;
      end if;
    end loop;

    -- A material without a price-list rate, so a quote fills the calculated price.
    if v_first is not null and exists (select 1 from public.units_of_measure u where u.company_id = v_demo and u.code = 'ton') then
      select id into v_sample from public.materials where company_id = v_demo and lower(name) = lower('Recycled concrete base (sample)');
      if v_sample is null then
        insert into public.materials (company_id, name, description, default_unit_code, taxable_default, is_sample)
        values (v_demo, 'Recycled concrete base (sample)', 'Sample material without a price-list rate: quotes fill cost + markup.', 'ton', true, true)
        returning id into v_sample;
        v_added := v_added + 1;
      end if;
      insert into public.material_costs (company_id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by)
      values (v_demo, v_sample, null, 'ton', (round(v_first_rate * 0.40 / 5) * 5)::integer, v_today - 365, 'Sample cost (fictional)', auth.uid());
      v_added := v_added + 1;
    end if;
  end if;

  if not exists (select 1 from public.markup_entries where company_id = v_demo) then
    insert into public.markup_entries (company_id, material_id, customer_id, markup_bp, entered_by) values (v_demo, null, null, 6000, auth.uid());
    v_added := v_added + 1;
    select c.material_id into v_second from public.material_costs c
     where c.company_id = v_demo and c.location_id is not null and c.removed_at is null order by c.entered_at limit 1;
    if v_second is not null then
      insert into public.markup_entries (company_id, material_id, customer_id, markup_bp, entered_by) values (v_demo, v_second, null, 7000, auth.uid());
      v_added := v_added + 1;
    end if;
    select o.customer_id into v_busy from public.orders o where o.company_id = v_demo group by o.customer_id order by count(*) desc, o.customer_id limit 1;
    if v_busy is not null then
      insert into public.markup_entries (company_id, material_id, customer_id, markup_bp, entered_by) values (v_demo, null, v_busy, 5000, auth.uid());
      v_added := v_added + 1;
    end if;
  end if;

  if not exists (select 1 from public.fuel_price_entries where company_id = v_demo) then
    insert into public.fuel_price_entries (company_id, price_mills, effective_from, note, entered_by)
    values (v_demo, 3890, v_today - 30, 'Sample price (fictional)', auth.uid());
    v_added := v_added + 1;
  end if;

  if not exists (select 1 from public.truck_mpg_entries where company_id = v_demo) then
    select count(*) into v_n from public.trucks where company_id = v_demo and active and hauler_id is null;
    for r in select id from public.trucks where company_id = v_demo and active and hauler_id is null order by unit_number loop
      v_i := v_i + 1;
      exit when v_i >= v_n; -- the last truck keeps its receipts
      insert into public.truck_mpg_entries (company_id, truck_id, mpg, entered_by) values (v_demo, r.id, 6.0 + (v_i % 5) * 0.2, auth.uid());
      v_added := v_added + 1;
    end loop;
  end if;
  return v_added;
end;
$$;
revoke all on function public.demo_cost_samples() from public, anon;
grant execute on function public.demo_cost_samples() to authenticated;
notify pgrst, 'reload schema';
