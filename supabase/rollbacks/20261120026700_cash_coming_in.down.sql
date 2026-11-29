-- Rollback of 20261120026700_cash_coming_in (CASH1). Run with psql -v ON_ERROR_STOP=1 -1 -f.
-- Removes payment reminder drafts and the record of reminders sent, the reminder schedule, the per-customer "Don't
-- remind" list and the cash coming in figures. Invoices and payments are not changed. The reminder history is lost:
-- export it first (select * from public.payment_reminders) if it should be kept.
begin;

drop function if exists public.demo_cash_sample_timing();
drop function if exists public.cash_coming_in();
drop function if exists public.customer_paying_habits();
drop function if exists public.payment_reminder_finish(uuid, boolean, text, text);
drop function if exists public.payment_reminder_begin(uuid, integer, text);
drop function if exists public.payment_reminder_drafts();
drop function if exists public.payment_reminder_set_customer(uuid, boolean, text);
drop function if exists public.payment_reminder_save_schedule(integer[]);
drop function if exists private.payment_reminder_schedule(uuid);

drop table if exists public.payment_reminders;
drop table if exists public.customer_reminder_settings;
drop table if exists public.payment_reminder_settings;
drop function if exists private.payment_reminder_sent_guard();

-- Verified deliveries: back to the three earlier kinds (reminder proofs are of no use without reminders).
delete from private.delivery_proofs where kind = 'reminder.sent';
alter table private.delivery_proofs drop constraint delivery_proofs_kind_check;
alter table private.delivery_proofs add constraint delivery_proofs_kind_check
  check (kind in ('invoice.sent', 'quote.sent', 'accounting.sent'));

commit;
