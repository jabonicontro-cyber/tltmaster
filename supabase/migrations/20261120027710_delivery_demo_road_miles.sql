-- DLV1 follow-up: the demo's automatic (sample) road miles.
--
-- Demo dispatch bases usually have no location on the map, so 20261120027700 never gave a demo job site its sample road
-- miles (the "automatic miles" case of the demo). Additive:
--   * site_road_miles.base_latitude / base_longitude may be empty, for source 'sample' only (a demo whose base has no
--     location); real road miles ('road') still always store both coordinates they were computed for;
--   * private.delivery_facts matches the stored base coordinates with "is not distinct from" (an empty base location
--     only matches a sample row, since road rows always have one);
--   * public.demo_delivery_samples adds the sample road miles once per demo, also for demos that already got their towns.
-- Rollback: supabase/rollbacks/20261120027710_delivery_demo_road_miles.down.sql.

alter table public.site_road_miles alter column base_latitude drop not null;
alter table public.site_road_miles alter column base_longitude drop not null;
alter table public.site_road_miles add constraint site_road_miles_base_location
  check ((base_latitude is null) = (base_longitude is null) and (base_latitude is not null or source = 'sample'));

create or replace function private.delivery_facts(p_company uuid, p_order uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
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
$$;

create or replace function public.demo_delivery_samples()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo  uuid := private.demo_owner_company();
  v_item  uuid;
  v_std   uuid;
  v_n     integer := 0;
  v_town  uuid;
  b       record;
  s       record;
  v_site  uuid;
  i       integer := 0;
  v_names text[] := array['Cedar Hollow', 'Millbrook', 'Prairie Bend'];
  v_miles numeric[] := array[12, 18, 27];
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  -- Towns, rate and the first site's town: once per demo (when it has no towns yet).
  if not exists (select 1 from public.delivery_towns where company_id = v_demo) then
  v_item := private.delivery_setup_core(v_demo);
  -- A fictional standard rate (labelled sample in the price list's notes), only when the demo has none for the item.
  select id into v_std from public.price_lists where company_id = v_demo and is_standard and active limit 1;
  if v_std is not null and not exists (select 1 from public.price_list_entries where company_id = v_demo and charge_item_id = v_item) then
    insert into public.price_list_entries (company_id, price_list_id, charge_item_id, unit_code, rate_cents, effective_from, notes)
    values (v_demo, v_std, v_item, 'mile', 400, current_date - 30, 'Sample rate (demo)');
    v_n := v_n + 1;
  end if;

  -- Three fictional towns with one-way miles from each active base (a little further from each next base).
  for i in 1..3 loop
    insert into public.delivery_towns (company_id, name, state, is_sample)
    values (v_demo, v_names[i], coalesce((select b2.state from public.dispatch_bases b2 where b2.company_id = v_demo and b2.is_default limit 1), ''), true)
    returning id into v_town;
    v_n := v_n + 1;
    for b in select id, row_number() over (order by is_default desc, code) as rn from public.dispatch_bases where company_id = v_demo and active loop
      insert into public.delivery_town_miles (company_id, town_id, base_id, miles)
      values (v_demo, v_town, b.id, v_miles[i] + (b.rn - 1) * 9);
    end loop;
  end loop;

  -- The first job site of the demo's recent delivered orders gets a town.
  select cs.id into v_site
    from public.customer_sites cs
    join lateral (select max(o.order_date) as last_date from public.orders o
                   where o.site_id = cs.id and o.company_id = v_demo and o.status <> 'canceled') o on o.last_date is not null
   where cs.company_id = v_demo and cs.active
   order by o.last_date desc, cs.id
   limit 1;
  if v_site is not null then
    insert into public.site_delivery_towns (company_id, site_id, town_id)
    select v_demo, v_site, t.id from public.delivery_towns t where t.company_id = v_demo and t.name = v_names[2];
    v_n := v_n + 1;
  end if;
  end if;

  -- Automatic (sample) road miles for one more job site, once per demo (also for demos that got their towns before
  -- this update): a recent site with a location and no town, from its order's base. Straight-line distance x 1.25
  -- when the base has a location, otherwise a fictional 22 miles; both stored as source 'sample' (the routing provider
  -- is never called for a demo). Later sites stay without miles: the "Miles missing" case.
  if not exists (select 1 from public.site_road_miles where company_id = v_demo) then
    select cs.id, cs.latitude, cs.longitude, bb.id as base_id, bb.latitude as blat, bb.longitude as blng into s
      from public.customer_sites cs
      join lateral (select o.base_id, max(o.order_date) as last_date from public.orders o
                     where o.site_id = cs.id and o.company_id = v_demo and o.status <> 'canceled' group by o.base_id
                     order by max(o.order_date) desc limit 1) o on true
      join public.dispatch_bases bb on bb.company_id = v_demo
           and (bb.id = o.base_id or (o.base_id is null and bb.is_default))
     where cs.company_id = v_demo and cs.active and cs.latitude is not null
       and not exists (select 1 from public.site_delivery_towns sdt where sdt.site_id = cs.id)
     order by o.last_date desc, cs.id
     limit 1;
    if s.id is not null then
      insert into public.site_road_miles (company_id, site_id, base_id, miles, source, site_latitude, site_longitude, base_latitude, base_longitude)
      values (v_demo, s.id, s.base_id,
              case when s.blat is null then 22.0
                   else greatest(1, round(private.straight_miles(s.blat, s.blng, s.latitude, s.longitude) * 1.25, 1)) end,
              'sample', s.latitude, s.longitude, s.blat, s.blng);
      v_n := v_n + 1;
    end if;
  end if;
  return v_n;
end;
$$;

revoke all on function public.demo_delivery_samples() from public, anon, authenticated;
grant execute on function public.demo_delivery_samples() to authenticated;
