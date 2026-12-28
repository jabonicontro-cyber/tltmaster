-- =============================================================================
-- DLV1 Delivery charge per mile from the dispatch base (owner decisions 2026-12-28, master plan §12).
--
--   1. Delivery is charged per load, per mile from the dispatch base: charge = rate per mile x miles, for each load.
--   2. One way or round trip is a company setting (delivery_settings.trip, default one way; round trip doubles the
--      miles). Changed with settings.manage only (owner), in the history.
--   3. The rate lives in the existing price lists: the company's "Delivery (per mile)" charge item (code DELIVERY_MILE,
--      unit mile, billed without a ticket), priced in the standard list with optional customer lists, resolved by
--      private.resolve_price (customer list, then standard list). No second pricing screen.
--   4. Where the miles come from, most specific first:
--        a. miles typed for the order by the office (order_delivery_miles; billing.manage; in the history);
--        b. the company's town list: towns (delivery_towns) with one-way miles from each dispatch base
--           (delivery_town_miles), and a customer job site assigned to a town (site_delivery_towns); pricing.edit;
--        c. truck road miles from the base to the job site from the routing provider, stored as a number with its
--           source, date and the coordinates it was computed for (site_road_miles; never the provider's answer).
--           Recorded by the server only (service role, record_site_road_miles): a browser can never type "road miles".
--           Coordinates that changed since make the stored number unusable.
--      No source: "Miles missing", no delivery charge, and the next step is named.
--   5. The charge is never added by itself (controlled autonomy; financial): billing (billing.manage) sees the delivery
--      for the delivered loads not charged yet and adds it as one order line ("Delivery: 18 mi one way x 3 loads"),
--      at the amount it was shown (a changed amount is refused), recorded per load (delivery_load_charges) so a load is
--      never charged twice. The line then flows into the billing preview, the handoff and the invoice draft unchanged.
--
-- Money: the rate and the amounts are returned only with sales money access (private.sales_money_ok: billing.view,
-- billing.manage, pricing.edit, pricing.override); miles and towns are not money and are read by company members.
-- Every table has company_id and row-level security; app users only read; every change goes through the functions
-- below and is in the history (audit triggers, plus log_event for charges and typed miles).
-- Additive. Reversible: supabase/rollbacks/20261120027700_delivery_per_mile.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table public.delivery_settings (
  company_id  uuid primary key references public.companies (id) on delete cascade,
  trip        text not null default 'one_way' check (trip in ('one_way', 'round_trip')),
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now()
);

create table public.delivery_towns (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies (id) on delete cascade,
  name        text not null check (length(btrim(name)) between 1 and 80),
  state       text not null default '' check (length(state) <= 40),
  latitude    numeric(9, 6) check (latitude between -90 and 90),
  longitude   numeric(9, 6) check (longitude between -180 and 180),
  active      boolean not null default true,
  is_sample   boolean not null default false,
  created_by  uuid default auth.uid() references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (company_id, id),
  check ((latitude is null) = (longitude is null))
);
create unique index delivery_towns_name_key on public.delivery_towns (company_id, lower(btrim(name)), upper(btrim(state)));

create table public.delivery_town_miles (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies (id) on delete cascade,
  town_id     uuid not null,
  base_id     uuid not null,
  miles       numeric(6, 1) not null check (miles > 0 and miles <= 1000),
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  unique (town_id, base_id),
  foreign key (company_id, town_id) references public.delivery_towns (company_id, id) on delete cascade,
  foreign key (company_id, base_id) references public.dispatch_bases (company_id, id) on delete cascade
);
create index delivery_town_miles_company_idx on public.delivery_town_miles (company_id);

create table public.site_delivery_towns (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies (id) on delete cascade,
  site_id     uuid not null unique,
  town_id     uuid not null,
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  foreign key (company_id, site_id) references public.customer_sites (company_id, id) on delete cascade,
  foreign key (company_id, town_id) references public.delivery_towns (company_id, id) on delete cascade
);
create index site_delivery_towns_town_idx on public.site_delivery_towns (company_id, town_id);

create table public.order_delivery_miles (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies (id) on delete cascade,
  order_id    uuid not null unique,
  miles       numeric(6, 1) not null check (miles > 0 and miles <= 1000),
  note        text not null default '' check (length(note) <= 200),
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  foreign key (company_id, order_id) references public.orders (company_id, id) on delete cascade
);
create index order_delivery_miles_company_idx on public.order_delivery_miles (company_id);

create table public.site_road_miles (
  id              uuid primary key default gen_random_uuid(),
  company_id      uuid not null references public.companies (id) on delete cascade,
  site_id         uuid not null,
  base_id         uuid not null,
  miles           numeric(6, 1) not null check (miles > 0 and miles <= 3000),
  -- 'road': the routing provider's truck road miles; 'sample': fictional miles in a demo company only.
  source          text not null check (source in ('road', 'sample')),
  site_latitude   numeric(9, 6) not null,
  site_longitude  numeric(9, 6) not null,
  base_latitude   numeric(9, 6) not null,
  base_longitude  numeric(9, 6) not null,
  computed_at     timestamptz not null default now(),
  unique (site_id, base_id),
  foreign key (company_id, site_id) references public.customer_sites (company_id, id) on delete cascade,
  foreign key (company_id, base_id) references public.dispatch_bases (company_id, id) on delete cascade
);
create index site_road_miles_company_idx on public.site_road_miles (company_id);

create table public.delivery_load_charges (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies (id) on delete cascade,
  load_id        uuid not null unique,
  order_id       uuid not null,
  order_line_id  uuid not null,
  created_by     uuid default auth.uid() references auth.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  foreign key (company_id, load_id) references public.order_loads (company_id, id) on delete cascade,
  foreign key (company_id, order_id) references public.orders (company_id, id) on delete cascade,
  foreign key (company_id, order_line_id) references public.order_lines (company_id, id) on delete cascade
);
create index delivery_load_charges_order_idx on public.delivery_load_charges (company_id, order_id);

alter table public.delivery_settings enable row level security;
alter table public.delivery_towns enable row level security;
alter table public.delivery_town_miles enable row level security;
alter table public.site_delivery_towns enable row level security;
alter table public.order_delivery_miles enable row level security;
alter table public.site_road_miles enable row level security;
alter table public.delivery_load_charges enable row level security;

revoke all on public.delivery_settings, public.delivery_towns, public.delivery_town_miles, public.site_delivery_towns,
  public.order_delivery_miles, public.site_road_miles, public.delivery_load_charges from public, anon, authenticated;
grant select on public.delivery_settings, public.delivery_towns, public.delivery_town_miles, public.site_delivery_towns,
  public.order_delivery_miles, public.site_road_miles, public.delivery_load_charges to authenticated;

-- Miles, towns and the trip setting are not money: any member of the company reads them.
create policy delivery_settings_read on public.delivery_settings for select to authenticated
  using (company_id = (select private.current_company_id()));
create policy delivery_towns_read on public.delivery_towns for select to authenticated
  using (company_id = (select private.current_company_id()));
create policy delivery_town_miles_read on public.delivery_town_miles for select to authenticated
  using (company_id = (select private.current_company_id()));
create policy site_delivery_towns_read on public.site_delivery_towns for select to authenticated
  using (company_id = (select private.current_company_id()));
create policy site_road_miles_read on public.site_road_miles for select to authenticated
  using (company_id = (select private.current_company_id()));
-- Typed miles and charged loads belong to orders: orders.view or billing.view.
create policy order_delivery_miles_read on public.order_delivery_miles for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('orders.view')) or (select private.has_permission('billing.view'))));
create policy delivery_load_charges_read on public.delivery_load_charges for select to authenticated
  using (company_id = (select private.current_company_id())
         and ((select private.has_permission('orders.view')) or (select private.has_permission('billing.view'))));

create trigger a_company_guard before update of company_id on public.delivery_towns for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.delivery_town_miles for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.site_delivery_towns for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.order_delivery_miles for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.site_road_miles for each row execute function private.forbid_company_change();
create trigger a_company_guard before update of company_id on public.delivery_load_charges for each row execute function private.forbid_company_change();

create trigger delivery_settings_audit after insert or update or delete on public.delivery_settings
  for each row execute function private.audit_row_change('delivery_setting');
create trigger delivery_towns_audit after insert or update or delete on public.delivery_towns
  for each row execute function private.audit_row_change('delivery_town');
create trigger delivery_town_miles_audit after insert or update or delete on public.delivery_town_miles
  for each row execute function private.audit_row_change('delivery_town_miles');
create trigger site_delivery_towns_audit after insert or update or delete on public.site_delivery_towns
  for each row execute function private.audit_row_change('site_delivery_town');
create trigger order_delivery_miles_audit after insert or update or delete on public.order_delivery_miles
  for each row execute function private.audit_row_change('order_delivery_miles');
create trigger site_road_miles_audit after insert or update or delete on public.site_road_miles
  for each row execute function private.audit_row_change('site_road_miles');
create trigger delivery_load_charges_audit after insert or update or delete on public.delivery_load_charges
  for each row execute function private.audit_row_change('delivery_load_charge');

create trigger delivery_towns_touch before update on public.delivery_towns
  for each row execute function private.touch_updated_at();

-- Read-only guard (PAY1, 20261120025710) on the new company tables.
select private.billing_guard_attach();

-- -----------------------------------------------------------------------------
-- The company's delivery charge item (created on request, idempotent)
-- -----------------------------------------------------------------------------
create or replace function private.delivery_charge_item(p_company uuid)
returns uuid
language sql
stable
set search_path = ''
as $$
  select id from public.charge_items
   where company_id = p_company and upper(coalesce(code, '')) = 'DELIVERY_MILE'
   order by created_at limit 1
$$;
revoke all on function private.delivery_charge_item(uuid) from public, anon, authenticated;

create or replace function private.delivery_setup_core(p_company uuid)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_item uuid := private.delivery_charge_item(p_company);
begin
  if v_item is not null then
    update public.charge_items set active = true where id = v_item and not active;
    return v_item;
  end if;
  insert into public.units_of_measure (company_id, code, label, abbreviation, sort_order)
  values (p_company, 'mile', 'Miles', 'mi', 50)
  on conflict do nothing;
  insert into public.charge_items (company_id, code, name, description, kind, calc_method, default_unit_code, taxable_default, ticket_required)
  values (p_company, 'DELIVERY_MILE',
          case when exists (select 1 from public.charge_items where company_id = p_company and lower(name) = 'delivery (per mile)')
               then 'Delivery (per mile, from the base)' else 'Delivery (per mile)' end,
          'Charged per load: the miles from the dispatch base to the job site times the rate per mile. Set the rate in your price lists.',
          'hauling', 'per_unit', 'mile', false, false)
  returning id into v_item;
  return v_item;
end;
$$;
revoke all on function private.delivery_setup_core(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- The rule, in one place: miles (most specific first), trip, rate, loads
-- -----------------------------------------------------------------------------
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
       and r.base_latitude = v_base.latitude and r.base_longitude = v_base.longitude;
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
revoke all on function private.delivery_facts(uuid, uuid) from public, anon, authenticated;

-- The order's delivery, for the order and billing pages: orders.view or billing.view, an order the person may read
-- (company and dispatch base). Rate and amounts only with sales money access.
create or replace function public.order_delivery(p_order uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  o public.orders%rowtype;
  v jsonb;
begin
  if not (private.has_permission('orders.view') or private.has_permission('billing.view')) then
    raise exception 'You do not have permission to see this order.' using errcode = '42501';
  end if;
  select * into o from public.orders where id = p_order and company_id = v_company;
  if not found or not private.order_base_ok(o) then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;
  v := private.delivery_facts(v_company, p_order);
  if private.sales_money_ok() then
    return v || jsonb_build_object('money_visible', true);
  end if;
  return (v - 'rate_cents' - 'per_load_cents' - 'charge_cents' - 'rate_source') || jsonb_build_object('money_visible', false);
end;
$$;

-- -----------------------------------------------------------------------------
-- Changes (each through one function, each in the history)
-- -----------------------------------------------------------------------------
create or replace function public.delivery_setup()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_item uuid;
begin
  perform private.require_permission('materials.edit');
  v_item := private.delivery_setup_core(v_company);
  perform private.log_event('delivery.set_up', 'charge_item', v_item, 'Delivery per mile set up', '{}'::jsonb);
  return v_item;
end;
$$;

create or replace function public.delivery_save_settings(p_trip text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('settings.manage');
  if p_trip is null or p_trip not in ('one_way', 'round_trip') then
    raise exception 'Choose one way or round trip.' using errcode = '22023';
  end if;
  insert into public.delivery_settings (company_id, trip, updated_by, updated_at)
  values (v_company, p_trip, auth.uid(), now())
  on conflict (company_id) do update set trip = excluded.trip, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
end;
$$;

create or replace function public.delivery_town_save(p_id uuid, p_name text, p_state text, p_latitude numeric, p_longitude numeric, p_active boolean)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_name text := btrim(coalesce(p_name, ''));
  v_state text := upper(btrim(coalesce(p_state, '')));
  v_id uuid;
begin
  perform private.require_permission('pricing.edit');
  if length(v_name) < 1 or length(v_name) > 80 then raise exception 'Enter the town''s name (up to 80 characters).' using errcode = '22023'; end if;
  if length(v_state) > 40 then raise exception 'Keep the state under 40 characters.' using errcode = '22023'; end if;
  if (p_latitude is null) <> (p_longitude is null) then raise exception 'Enter both the latitude and the longitude, or neither.' using errcode = '22023'; end if;
  if p_latitude is not null and (p_latitude not between -90 and 90 or p_longitude not between -180 and 180) then
    raise exception 'That location is not on the map.' using errcode = '22023';
  end if;
  begin
    if p_id is null then
      insert into public.delivery_towns (company_id, name, state, latitude, longitude, active)
      values (v_company, v_name, v_state, p_latitude, p_longitude, coalesce(p_active, true))
      returning id into v_id;
    else
      update public.delivery_towns
         set name = v_name, state = v_state, latitude = p_latitude, longitude = p_longitude, active = coalesce(p_active, active)
       where id = p_id and company_id = v_company
      returning id into v_id;
      if v_id is null then raise exception 'Town not found.' using errcode = 'P0002'; end if;
    end if;
  exception when unique_violation then
    raise exception 'A town with this name and state is already on the list.' using errcode = '23505';
  end;
  return v_id;
end;
$$;

create or replace function public.delivery_town_set_miles(p_town uuid, p_base uuid, p_miles numeric)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('pricing.edit');
  if not exists (select 1 from public.delivery_towns where id = p_town and company_id = v_company) then
    raise exception 'Town not found.' using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.dispatch_bases where id = p_base and company_id = v_company) then
    raise exception 'Dispatch base not found.' using errcode = 'P0002';
  end if;
  if p_miles is null then
    delete from public.delivery_town_miles where town_id = p_town and base_id = p_base and company_id = v_company;
    return;
  end if;
  if p_miles <= 0 or p_miles > 1000 then raise exception 'Enter miles above 0 and up to 1,000.' using errcode = '22023'; end if;
  insert into public.delivery_town_miles (company_id, town_id, base_id, miles, updated_by, updated_at)
  values (v_company, p_town, p_base, round(p_miles, 1), auth.uid(), now())
  on conflict (town_id, base_id) do update set miles = excluded.miles, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    where public.delivery_town_miles.miles is distinct from excluded.miles;
end;
$$;

create or replace function public.site_set_delivery_town(p_site uuid, p_town uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  perform private.require_permission('pricing.edit');
  if not exists (select 1 from public.customer_sites where id = p_site and company_id = v_company) then
    raise exception 'Job site not found.' using errcode = 'P0002';
  end if;
  if p_town is null then
    delete from public.site_delivery_towns where site_id = p_site and company_id = v_company;
    return;
  end if;
  if not exists (select 1 from public.delivery_towns where id = p_town and company_id = v_company and active) then
    raise exception 'Choose an active town from your list.' using errcode = '22023';
  end if;
  insert into public.site_delivery_towns (company_id, site_id, town_id, updated_by, updated_at)
  values (v_company, p_site, p_town, auth.uid(), now())
  on conflict (site_id) do update set town_id = excluded.town_id, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    where public.site_delivery_towns.town_id is distinct from excluded.town_id;
end;
$$;

-- Miles typed for one order (most specific source). Money follows from them, so billing.manage.
create or replace function public.order_set_delivery_miles(p_order uuid, p_miles numeric, p_note text default '')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  o public.orders%rowtype;
  v_note text := btrim(coalesce(p_note, ''));
  v_old numeric;
begin
  perform private.require_permission('billing.manage');
  select * into o from public.orders where id = p_order and company_id = v_company;
  if not found or not private.order_base_ok(o) then raise exception 'Order not found.' using errcode = 'P0002'; end if;
  if length(v_note) > 200 then raise exception 'Keep the note under 200 characters.' using errcode = '22023'; end if;
  select miles into v_old from public.order_delivery_miles where order_id = o.id and company_id = v_company;
  if p_miles is null then
    delete from public.order_delivery_miles where order_id = o.id and company_id = v_company;
    if v_old is not null then
      perform private.log_event('delivery.miles_cleared', 'order', o.id, format('Typed delivery miles removed from %s (were %s mi)', o.order_number, v_old), jsonb_build_object('from', v_old));
    end if;
    return;
  end if;
  if p_miles <= 0 or p_miles > 1000 then raise exception 'Enter miles above 0 and up to 1,000.' using errcode = '22023'; end if;
  insert into public.order_delivery_miles (company_id, order_id, miles, note, updated_by, updated_at)
  values (v_company, o.id, round(p_miles, 1), v_note, auth.uid(), now())
  on conflict (order_id) do update set miles = excluded.miles, note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  perform private.log_event('delivery.miles_typed', 'order', o.id,
    format('Delivery miles typed for %s: %s mi one way', o.order_number, round(p_miles, 1)),
    jsonb_build_object('from', v_old, 'to', round(p_miles, 1)));
end;
$$;

-- Road miles worked out by the server from the routing provider. Service role only: the company is the site's, the
-- base must be the same company's, and the coordinates must still be the ones the miles were computed for.
create or replace function public.record_site_road_miles(p_site uuid, p_base uuid, p_miles numeric,
  p_site_latitude numeric, p_site_longitude numeric, p_base_latitude numeric, p_base_longitude numeric)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_site public.customer_sites%rowtype;
  v_base public.dispatch_bases%rowtype;
begin
  select * into v_site from public.customer_sites where id = p_site;
  select * into v_base from public.dispatch_bases where id = p_base and company_id = v_site.company_id;
  if v_site.id is null or v_base.id is null then return false; end if;
  if p_miles is null or p_miles <= 0 or p_miles > 3000 then return false; end if;
  if v_site.latitude is distinct from p_site_latitude or v_site.longitude is distinct from p_site_longitude
     or v_base.latitude is distinct from p_base_latitude or v_base.longitude is distinct from p_base_longitude
     or v_site.latitude is null or v_base.latitude is null then
    return false;
  end if;
  insert into public.site_road_miles (company_id, site_id, base_id, miles, source, site_latitude, site_longitude, base_latitude, base_longitude, computed_at)
  values (v_site.company_id, v_site.id, v_base.id, round(p_miles, 1), 'road', v_site.latitude, v_site.longitude, v_base.latitude, v_base.longitude, now())
  on conflict (site_id, base_id) do update set miles = excluded.miles, source = 'road',
    site_latitude = excluded.site_latitude, site_longitude = excluded.site_longitude,
    base_latitude = excluded.base_latitude, base_longitude = excluded.base_longitude, computed_at = excluded.computed_at;
  return true;
end;
$$;

-- Billing adds the delivery for the delivered loads not charged yet, as one order line, at the amount it was shown.
create or replace function public.delivery_apply(p_order uuid, p_expected_cents bigint)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- -----------------------------------------------------------------------------
-- Extra charges (MK2, 20261120008400): the delivery charge item is refused there (security review DLV1, 2026-12-28)
-- -----------------------------------------------------------------------------
create or replace function public.order_add_charge(p_order uuid, p_charge_item uuid, p_quantity numeric, p_unit_rate_cents bigint, p_note text default '')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_order   public.orders%rowtype;
  v_item    public.charge_items%rowtype;
  v_note    text := btrim(coalesce(p_note, ''));
  v_line    uuid;
  v_no      integer;
  v_amount  bigint;
begin
  perform private.require_permission('billing.manage');
  v_company := private.require_company();
  select * into v_order from public.orders where id = p_order and company_id = v_company for update;
  if not found then raise exception 'Order not found.' using errcode = 'P0002'; end if;
  if v_order.status in ('draft', 'canceled') then raise exception 'Extra charges are added to scheduled or completed orders only.' using errcode = '22023'; end if;
  if exists (select 1 from public.billing_order_status s where s.order_id = v_order.id and s.company_id = v_company and s.readiness = 'handed_off') then
    raise exception 'This order was already handed off for billing. Undo the handoff first.' using errcode = '22023';
  end if;
  select * into v_item from public.charge_items where id = p_charge_item and company_id = v_company;
  if not found or not v_item.active then raise exception 'Choose an active charge.' using errcode = '22023'; end if;
  -- Delivery per mile (DLV1) is added from its own card, which records the loads it charges; added here it would be
  -- billed again for the same loads.
  if v_item.code = 'DELIVERY_MILE' then
    raise exception 'Add the delivery per mile from the "Delivery per mile" card on this page, so each load is charged once.' using errcode = '22023';
  end if;
  if v_item.calc_method <> 'per_unit' or v_item.ticket_required or v_item.kind = 'discount' then
    raise exception 'Only charges billed per occurrence (not from delivery tickets) can be added here.' using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity <= 0 or p_quantity > 10000 then raise exception 'Enter a quantity above 0.' using errcode = '22023'; end if;
  if p_unit_rate_cents is null or p_unit_rate_cents <= 0 or p_unit_rate_cents > 100000000 then raise exception 'Enter a rate above 0.' using errcode = '22023'; end if;
  if length(v_note) > 200 then raise exception 'Keep the note under 200 characters.' using errcode = '22023'; end if;
  v_amount := round(round(p_quantity, 3) * p_unit_rate_cents)::bigint;

  perform set_config('tlt.billed_extra', 'on', true);
  select coalesce(max(line_no), 0) + 1 into v_no from public.order_lines where order_id = v_order.id;
  insert into public.order_lines (company_id, order_id, line_no, kind, calc_method, charge_item_id, description, unit_code,
                                  unit_label, quantity, unit_rate_cents, price_source, taxable, amount_cents)
  values (v_company, v_order.id, v_no, v_item.kind, 'per_unit', v_item.id,
          left(v_item.name || case when v_note <> '' then ': ' || v_note else '' end, 300),
          v_item.default_unit_code, '', round(p_quantity, 3), p_unit_rate_cents, 'manual', v_item.taxable_default, v_amount)
  returning id into v_line;
  perform private.recompute_order_totals(v_order.id);
  update public.orders set edit_seq = edit_seq + 1 where id = v_order.id;
  perform set_config('tlt.billed_extra', 'off', true);

  perform private.log_event('billing.charge_added', 'order', v_order.id,
    format('Charge added: %s, %s x %s', v_item.name, round(p_quantity, 3), to_char(p_unit_rate_cents / 100.0, 'FM999999990.00')),
    jsonb_build_object('order_line_id', v_line, 'charge_item_id', v_item.id, 'amount_cents', v_amount));
  return v_line;
end;
$$;

-- -----------------------------------------------------------------------------
-- Demo samples (shared helper src/server/demo/samples.ts): demo company owners only, once per demo
-- -----------------------------------------------------------------------------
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
  i       integer := 0;
  v_names text[] := array['Cedar Hollow', 'Millbrook', 'Prairie Bend'];
  v_miles numeric[] := array[12, 18, 27];
begin
  if v_demo is null then
    raise exception 'Demo samples are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  if exists (select 1 from public.delivery_towns where company_id = v_demo) then
    return 0;
  end if;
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

  -- Job sites of the demo's delivered orders: the first two get a town, the third sample road miles (straight-line
  -- distance x 1.25, labelled sample; the routing provider is never called for a demo); the next is left without
  -- miles (the "Miles missing" case).
  i := 0;
  for s in
    select cs.id, cs.latitude, cs.longitude, bb.id as base_id, bb.latitude as blat, bb.longitude as blng
      from public.customer_sites cs
      join lateral (select o.base_id, max(o.order_date) as last_date from public.orders o
                     where o.site_id = cs.id and o.company_id = v_demo and o.status <> 'canceled' group by o.base_id
                     order by max(o.order_date) desc limit 1) o on true
      left join public.dispatch_bases bb on bb.company_id = v_demo
           and (bb.id = o.base_id or (o.base_id is null and bb.is_default))
     where cs.company_id = v_demo and cs.active
     order by o.last_date desc, cs.id
     limit 3
  loop
    i := i + 1;
    if i <= 1 then
      insert into public.site_delivery_towns (company_id, site_id, town_id)
      select v_demo, s.id, t.id from public.delivery_towns t where t.company_id = v_demo and t.name = v_names[2];
      v_n := v_n + 1;
    elsif i = 2 and s.latitude is not null and s.blat is not null then
      insert into public.site_road_miles (company_id, site_id, base_id, miles, source, site_latitude, site_longitude, base_latitude, base_longitude)
      values (v_demo, s.id, s.base_id, greatest(1, round(private.straight_miles(s.blat, s.blng, s.latitude, s.longitude) * 1.25, 1)), 'sample',
              s.latitude, s.longitude, s.blat, s.blng);
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end;
$$;

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------
revoke all on function public.order_delivery(uuid), public.delivery_setup(), public.delivery_save_settings(text),
  public.delivery_town_save(uuid, text, text, numeric, numeric, boolean), public.delivery_town_set_miles(uuid, uuid, numeric),
  public.site_set_delivery_town(uuid, uuid), public.order_set_delivery_miles(uuid, numeric, text),
  public.delivery_apply(uuid, bigint), public.demo_delivery_samples(),
  public.record_site_road_miles(uuid, uuid, numeric, numeric, numeric, numeric, numeric) from public, anon, authenticated;
grant execute on function public.order_delivery(uuid), public.delivery_setup(), public.delivery_save_settings(text),
  public.delivery_town_save(uuid, text, text, numeric, numeric, boolean), public.delivery_town_set_miles(uuid, uuid, numeric),
  public.site_set_delivery_town(uuid, uuid), public.order_set_delivery_miles(uuid, numeric, text),
  public.delivery_apply(uuid, bigint), public.demo_delivery_samples() to authenticated;
grant execute on function public.record_site_road_miles(uuid, uuid, numeric, numeric, numeric, numeric, numeric) to service_role;
