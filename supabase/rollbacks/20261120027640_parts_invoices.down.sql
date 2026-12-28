-- Rollback of 20261120027640_parts_invoices (PINV1): scan a parts invoice.
-- Removes the invoice, line and price tables, the held readings, the functions and the part movement columns added for
-- them. Stock already received stays (the movements remain in the ledger as plain receipts and uses; a use on a truck
-- keeps its quantity, without the truck); work order cost lines added from invoices stay. The audit read rule goes back
-- to the one of 20261120025200. Invoice photos stay in the bucket (no file is deleted by a rollback).
begin;
drop function if exists public.demo_parts_invoice_samples();
drop function if exists public.parts_invoice_photo_release(uuid, text);
drop function if exists public.parts_invoice_photo_path(uuid);
drop function if exists public.parts_invoice_photo_begin(uuid, text, integer);
drop function if exists public.parts_invoice_hold_reading(uuid, uuid, jsonb, boolean);
drop function if exists public.parts_invoice_confirm_prices(uuid, jsonb);
drop function if exists public.parts_invoice_submit(jsonb);
drop function if exists private.parts_invoice_work_order(uuid, uuid);
drop function if exists private.parts_invoice_truck(uuid, uuid);
drop function if exists private.parts_invoice_cents(jsonb, text, bigint);

drop policy if exists audit_read on public.audit_events;
create policy audit_read on public.audit_events for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('audit.view'))
         and (not private.cost_audit_action(action) or (select private.costs_ok())));
drop function if exists private.maintenance_cost_audit_action(text);

drop policy if exists part_movements_truck_access on public.part_movements;
alter table public.part_movements drop constraint if exists part_movements_truck_use;
alter table public.part_movements drop constraint if exists part_movements_invoice_line_fk;
alter table public.part_movements drop constraint if exists part_movements_truck_fk;
alter table public.part_movements drop column if exists invoice_line_id, drop column if exists truck_id;

drop table if exists private.parts_invoice_readings;
drop table if exists public.parts_invoice_prices;
drop table if exists public.parts_invoice_lines;
drop table if exists public.parts_invoices;

notify pgrst, 'reload schema';
commit;
