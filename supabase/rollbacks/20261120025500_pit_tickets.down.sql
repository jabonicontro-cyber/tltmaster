-- Rollback of 20261120025500_pit_tickets (PT1). Run with psql -v ON_ERROR_STOP=1 -1 -f.
-- Roll back 20261120025510_pit_tickets_command_center first (it reads these tables).
--   * The pit ticket functions, the tables (with the uploaded pit tickets, their prices, layouts and decisions) and the
--     matching index on delivery_tickets go. The delivery tickets themselves are never touched (matching never changed
--     them). The audit lines of uploads and decisions stay in audit_events.
begin;

drop function if exists public.demo_pit_ticket_samples();
drop function if exists public.pit_ticket_for_entry(uuid);
drop function if exists public.pit_ticket_keep_difference(uuid, text);
drop function if exists public.pit_ticket_not_ours_undo(uuid);
drop function if exists public.pit_ticket_not_ours(uuid, text);
drop function if exists public.pit_ticket_reject(uuid, uuid);
drop function if exists public.pit_ticket_confirm(uuid, uuid);
drop function if exists public.pit_ticket_differences(text);
drop function if exists public.pit_ticket_list(jsonb);
drop function if exists public.pit_ticket_upload(jsonb);
drop function if exists public.pit_ticket_locations();
drop function if exists private.pit_state_of(public.pit_tickets);
drop function if exists private.pit_row_for_change(uuid);
drop function if exists private.pit_row_json(uuid, uuid, text, uuid, text, jsonb, boolean);
drop function if exists private.pit_person(uuid, uuid);
drop function if exists private.pit_ticket_brief(uuid, uuid);
drop function if exists private.pit_ticket_states(uuid, uuid, uuid, date, date);
drop function if exists private.pit_same_load(text, uuid, date, uuid, timestamptz);

drop table if exists public.pit_ticket_rejections;
drop table if exists public.pit_ticket_prices;
drop table if exists public.pit_tickets;
drop table if exists public.pit_ticket_uploads;
drop table if exists public.pit_file_layouts;

drop index if exists public.delivery_tickets_pit_ref;
drop function if exists private.pit_unit_code(uuid, text);
drop function if exists private.pit_costs_ok();
drop function if exists private.pit_suggest_tolerance();
drop function if exists private.pit_truck_key(text);
drop function if exists private.pit_key(text);

notify pgrst, 'reload schema';

commit;
