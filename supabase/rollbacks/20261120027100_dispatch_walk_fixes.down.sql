-- Rollback of 20261120027100_dispatch_walk_fixes (not a migration; run by hand after a backup, with
-- psql -v ON_ERROR_STOP=1 -1 -f). Standing-job drafts copy the order's quantities again (repeat_order_core as in
-- 20261120025100) and "Move to another day" is removed (the app then says it is not available yet). No data changes:
-- drafts already prepared keep their quantities, and orders already moved stay where they are.
begin;

do $$
declare
  v_def text := pg_get_functiondef('private.repeat_order_core(uuid, date, uuid, text, text)'::regprocedure);
  v_new text := '''unit_code'', l.unit_code, ''quantity'', l.quantity, ''unit_rate_cents''';
  v_old text := '''unit_code'', l.unit_code, ''quantity'', private.standing_line_quantity(p_standing, l), ''unit_rate_cents''';
begin
  if position(v_old in v_def) = 0 then
    if position(v_new in v_def) > 0 then return; end if; -- already rolled back
    raise exception 'private.repeat_order_core is not the version this rollback expects; nothing was rolled back.';
  end if;
  execute replace(v_def, v_old, v_new);
end;
$$;

drop function if exists private.standing_line_quantity(uuid, public.order_lines);
drop function if exists public.move_order_to_day(uuid, date, integer);

commit;
