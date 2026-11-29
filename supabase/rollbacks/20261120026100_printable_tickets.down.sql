-- Rollback of 20261120026100_printable_tickets.sql (not a migration; run by hand after a backup). Removes the blank
-- ticket pad counter and ranges (the record of which numbers were printed is lost: export it first if pads were
-- printed), the prefix guard on document_sequences and the print functions. The app then says printing blank tickets
-- is not available yet, and the printed ticket copy shows no pit ticket number. History entries already written
-- (audit_events ticket_pads.*) are kept.
begin;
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
