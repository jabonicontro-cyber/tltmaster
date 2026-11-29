-- Rollback of 20261120026100_printable_tickets.sql (not a migration; run by hand after a backup). Removes the blank
-- ticket pad counter and ranges (the record of which numbers were printed is lost: export it first if pads were
-- printed), the prefix guard on document_sequences, the print functions, and the pad ticket number on delivery tickets
-- (delivery_tickets.pad_number is dropped: the pad numbers entered on tickets are lost; review reasons already stored
-- stay as text). The four ticket entry functions go back to their original definitions (the originals were kept
-- unchanged as private.*_tkp1_base and are moved back). The app then says printing blank tickets is not available yet
-- and hides the pad ticket number. History entries already written (audit_events ticket_pads.*) are kept.
begin;
-- Ticket entry: originals back in place, wrappers gone.
drop function if exists public.driver_submit_ticket(jsonb);
drop function if exists public.submit_ticket_without_dispatch(jsonb);
drop function if exists public.correct_delivery_ticket(uuid, jsonb, text);
alter function private.driver_submit_ticket_tkp1_base(jsonb) set schema public;
alter function public.driver_submit_ticket_tkp1_base(jsonb) rename to driver_submit_ticket;
alter function private.submit_ticket_without_dispatch_tkp1_base(jsonb) set schema public;
alter function public.submit_ticket_without_dispatch_tkp1_base(jsonb) rename to submit_ticket_without_dispatch;
alter function private.correct_delivery_ticket_tkp1_base(uuid, jsonb, text) set schema public;
alter function public.correct_delivery_ticket_tkp1_base(uuid, jsonb, text) rename to correct_delivery_ticket;
grant execute on function public.driver_submit_ticket(jsonb), public.submit_ticket_without_dispatch(jsonb),
  public.correct_delivery_ticket(uuid, jsonb, text) to authenticated, service_role;

create or replace function public.submit_delivery_ticket(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid;
begin
  perform private.require_permission('tickets.edit');
  v_company := private.require_company();
  return private.create_ticket(v_company, p_payload, 'office');
end;
$$;

drop trigger if exists c_ticket_pad_number on public.delivery_tickets;
drop function if exists private.ticket_pad_number_apply();
drop function if exists private.ticket_pad_number_set(jsonb);
drop index if exists public.delivery_tickets_pad_number;
alter table public.delivery_tickets drop column if exists pad_number;

-- Blank pads.
drop trigger if exists document_sequences_ticket_pad_prefix on public.document_sequences;
drop function if exists private.ticket_pad_prefix_guard();
drop function if exists public.ticket_pad_reserve(integer, uuid);
drop function if exists public.ticket_pad_set_start(bigint);
drop function if exists public.ticket_print_details(uuid);
drop function if exists private.ticket_pad_range_json(public.ticket_pad_ranges, boolean);
drop function if exists private.ticket_pad_prefix_ok(uuid);
drop table if exists public.ticket_pad_ranges;
drop table if exists public.ticket_pad_counters;
commit;
