-- Rollback of 20261120025400_fuel_costs (FIN1): entered fuel prices, typed miles per gallon and the fuel functions. The
-- entries are deleted with their tables (their history stays in the audit log); fuel receipts are not touched. Run after
-- the rollbacks of 025420 and 025410.
begin;
drop function if exists public.fuel_cost_status(date);
drop function if exists public.set_truck_mpg(uuid, numeric);
drop function if exists public.set_fuel_price(integer, date, text);
drop function if exists private.fuel_cost_cents(numeric, integer, numeric);
drop function if exists private.truck_mpg_at(uuid, uuid, date);
drop function if exists private.fuel_price_at(uuid, date);
drop table if exists public.truck_mpg_entries;
drop table if exists public.fuel_price_entries;
notify pgrst, 'reload schema';
commit;
