-- Rollback of 20261120025300_material_costs_markups (FIN1): material costs, markups and their price and warning
-- functions. The entered costs and markups are deleted with their tables (their history stays in the audit log). Run
-- after the rollbacks of 025420 .. 025400, before 025200.
begin;
drop function if exists public.orders_below_markup(integer);
drop function if exists public.cost_warnings(jsonb);
drop function if exists public.material_prices(jsonb);
drop function if exists public.set_markup(uuid, uuid, integer);
drop function if exists public.remove_material_cost(uuid, text);
drop function if exists public.set_material_cost(uuid, uuid, text, integer, date, text);
drop function if exists private.order_rate_date(public.orders);
drop function if exists private.cost_lines(jsonb);
drop function if exists private.safe_date(text);
drop function if exists private.cost_line_check(uuid, jsonb);
drop function if exists private.markup_at(uuid, uuid, uuid);
drop function if exists private.material_cost_at(uuid, uuid, text, uuid, date);
drop function if exists private.margin_bp(bigint, bigint);
drop function if exists private.calc_price_cents(bigint, integer);
drop table if exists public.markup_entries;
drop table if exists public.material_costs;
notify pgrst, 'reload schema';
commit;
