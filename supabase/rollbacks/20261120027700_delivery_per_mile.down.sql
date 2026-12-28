-- Rollback of 20261120027700_delivery_per_mile (DLV1): delivery charge per mile from the dispatch base.
-- Removes the functions, the trip setting, the town list and its miles, the site towns, typed order miles, stored road
-- miles and the record of which loads were charged. Delivery lines already added to orders stay (order lines are the
-- order's record and may be on handoffs and invoices), as do the "Delivery (per mile)" charge items and their price-list
-- rates (ordinary catalog rows the company may keep using by hand). Their history stays in the audit log.
begin;
drop function if exists public.demo_delivery_samples();
drop function if exists public.delivery_apply(uuid, bigint);
drop function if exists public.record_site_road_miles(uuid, uuid, numeric, numeric, numeric, numeric, numeric);
drop function if exists public.order_set_delivery_miles(uuid, numeric, text);
drop function if exists public.site_set_delivery_town(uuid, uuid);
drop function if exists public.delivery_town_set_miles(uuid, uuid, numeric);
drop function if exists public.delivery_town_save(uuid, text, text, numeric, numeric, boolean);
drop function if exists public.delivery_save_settings(text);
drop function if exists public.delivery_setup();
drop function if exists public.order_delivery(uuid);
drop function if exists private.delivery_facts(uuid, uuid);
drop function if exists private.delivery_setup_core(uuid);
drop function if exists private.delivery_charge_item(uuid);
drop table if exists public.delivery_load_charges;
drop table if exists public.site_road_miles;
drop table if exists public.order_delivery_miles;
drop table if exists public.site_delivery_towns;
drop table if exists public.delivery_town_miles;
drop table if exists public.delivery_towns;
drop table if exists public.delivery_settings;
commit;
