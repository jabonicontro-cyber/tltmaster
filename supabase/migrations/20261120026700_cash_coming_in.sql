-- =============================================================================
-- CASH1 "Cash coming in" (owner decisions 2026-11-28, docs/TAVIRON_MASTER_PLAN.md §12).
--
-- 1. Payment reminders are drafted; the office sends them.
--    * Issued Taviron invoices with money still owed get a reminder draft when they reach a step of the company's
--      schedule (default 3 days before the due date, then 7, 15 and 30 days late; Settings → Invoicing). Only the
--      latest step reached is drafted, and never one at or below a step already reminded.
--    * Nothing is ever sent on its own: no schedule, job or trigger sends. A reminder is sent only by a signed-in person
--      with billing.manage (payment_reminder_begin / _finish); the email goes out from the app's server between the two.
--    * The recipients are the customer's active billing contacts with an email, decided here, never by the caller. No
--      billing contact: the draft says so and cannot be sent until one is added.
--    * Per customer "Don't remind" (customer_reminder_settings): its invoices are never drafted and the database refuses
--      to record a reminder for them.
--    * Every send is recorded (payment_reminders): who, when, to which addresses, the mode and the status. A send is
--      recorded as sent (or sent to the test inbox) only with the server's proof that the email service took it
--      (verified deliveries, 20261120009300; new kind reminder.sent).
--    * Demo companies never send: only a labelled simulated send is recorded there, and a real company can never record
--      one. A support visit to a real company cannot send reminders.
-- 2. 30-day cash view: cash_coming_in() gives the open invoices with their balances, the overdue totals by customer,
--    each customer's paying habit (customer_paying_habits(): the median days late of invoices paid in full in the last
--    365 days; unknown with fewer than 3) and delivered work not invoiced yet, in one JSON value (never cut at the
--    API's 1000 rows). The weekly estimate itself is computed by the app (src/lib/billing/cash-projection.ts).
--
-- Money is read with billing.view only (row-level security on the tables, and an explicit check in every function).
-- Additive (no drop, truncate or delete). Reversible: supabase/rollbacks/20261120026700_cash_coming_in.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table public.payment_reminder_settings (
  company_id  uuid primary key references public.companies (id) on delete cascade,
  -- Days from the due date: negative = before it. Empty = no reminder drafts.
  schedule    integer[] not null default '{-3,7,15,30}',
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  check (cardinality(schedule) <= 6)
);

create table public.customer_reminder_settings (
  company_id   uuid not null references public.companies (id) on delete cascade,
  customer_id  uuid not null,
  dont_remind  boolean not null default false,
  note         text not null default '' check (length(note) <= 200),
  updated_by   uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at   timestamptz not null default now(),
  primary key (company_id, customer_id),
  foreign key (company_id, customer_id) references public.customers (company_id, id) on delete cascade
);

create table public.payment_reminders (
  id                  uuid primary key default gen_random_uuid(),
  company_id          uuid not null references public.companies (id) on delete cascade,
  invoice_id          uuid not null,
  customer_id         uuid not null,
  stage               integer not null check (stage between -60 and 365),
  mode                text not null check (mode in ('live', 'test', 'preview', 'demo')),
  status              text not null check (status in ('sending', 'sent', 'test_sent', 'preview', 'demo_simulated', 'failed')),
  to_emails           text[] not null check (cardinality(to_emails) between 1 and 10),
  balance_cents       bigint not null check (balance_cents >= 0),
  provider_message_id text not null default '' check (length(provider_message_id) <= 200),
  error               text not null default '' check (length(error) <= 500),
  sent_by             uuid not null references auth.users (id),
  created_at          timestamptz not null default now(),
  finished_at         timestamptz,
  foreign key (company_id, invoice_id) references public.invoices (company_id, id) on delete cascade,
  check ((status = 'sending') = (finished_at is null)),
  check (mode = 'demo' or status <> 'demo_simulated'),
  check (mode <> 'demo' or status = 'demo_simulated')
);
-- One reminder per invoice and step: a second send (a double click, two people) is refused while one is going out or
-- after it went. Test sends and previews do not count as reminded.
create unique index payment_reminders_once on public.payment_reminders (invoice_id, stage)
  where status in ('sending', 'sent', 'demo_simulated');
create index payment_reminders_company_idx on public.payment_reminders (company_id, created_at desc);
create index payment_reminders_invoice_idx on public.payment_reminders (invoice_id);

alter table public.payment_reminder_settings enable row level security;
alter table public.customer_reminder_settings enable row level security;
alter table public.payment_reminders enable row level security;
revoke all on public.payment_reminder_settings, public.customer_reminder_settings, public.payment_reminders from public, anon, authenticated;
grant select on public.payment_reminder_settings, public.customer_reminder_settings, public.payment_reminders to authenticated;
create policy payment_reminder_settings_read on public.payment_reminder_settings for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('billing.view')));
create policy customer_reminder_settings_read on public.customer_reminder_settings for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('billing.view')));
create policy payment_reminders_read on public.payment_reminders for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('billing.view')));

-- Read-only guard (PAY1, 20261120025710) on the new company tables.
select private.billing_guard_attach();

-- Verified deliveries: a new kind of proof for a reminder recorded as sent.
alter table private.delivery_proofs drop constraint delivery_proofs_kind_check;
alter table private.delivery_proofs add constraint delivery_proofs_kind_check
  check (kind in ('invoice.sent', 'quote.sent', 'accounting.sent', 'reminder.sent'));

create or replace function private.payment_reminder_sent_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status in ('sent', 'test_sent') then
    perform private.require_delivery_proof(new.company_id, 'reminder.sent', new.id);
  end if;
  return new;
end;
$$;
revoke all on function private.payment_reminder_sent_guard() from public, anon, authenticated;
create trigger payment_reminder_sent_guard before insert or update of status on public.payment_reminders
  for each row execute function private.payment_reminder_sent_guard();

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- The company's reminder schedule (the default until it saves one), sorted.
create or replace function private.payment_reminder_schedule(p_company uuid)
returns integer[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select array(select x from unnest(s.schedule) x order by x) from public.payment_reminder_settings s where s.company_id = p_company),
                  '{-3,7,15,30}'::integer[]);
$$;
revoke all on function private.payment_reminder_schedule(uuid) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Settings (billing.manage)
-- -----------------------------------------------------------------------------
create or replace function public.payment_reminder_save_schedule(p_schedule integer[])
returns integer[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_clean integer[];
begin
  perform private.require_permission('billing.manage');
  if p_schedule is null then
    raise exception 'Choose when reminders are prepared.' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p_schedule) x where x is null or x not between -30 and 120) then
    raise exception 'Each step is up to 30 days before the due date or up to 120 days after it.' using errcode = '22023';
  end if;
  v_clean := array(select distinct x from unnest(p_schedule) x order by x);
  if cardinality(v_clean) > 6 then
    raise exception 'Choose at most 6 reminder steps.' using errcode = '22023';
  end if;
  insert into public.payment_reminder_settings (company_id, schedule) values (v_company, v_clean)
  on conflict (company_id) do update set schedule = excluded.schedule, updated_by = auth.uid(), updated_at = now();
  perform private.log_event('payment_reminders.schedule', 'company', v_company,
    case when cardinality(v_clean) = 0 then 'Payment reminder drafts turned off'
         else format('Payment reminders prepared at %s days from the due date', array_to_string(v_clean, ', ')) end,
    jsonb_build_object('schedule', to_jsonb(v_clean)));
  return v_clean;
end;
$$;

create or replace function public.payment_reminder_set_customer(p_customer uuid, p_dont_remind boolean, p_note text default '')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_name text;
  v_note text := private.clean_text(p_note, 200, 'Note');
begin
  perform private.require_permission('billing.manage');
  select c.name into v_name from public.customers c where c.id = p_customer and c.company_id = v_company;
  if not found then
    raise exception 'Customer not found.' using errcode = 'P0002';
  end if;
  insert into public.customer_reminder_settings (company_id, customer_id, dont_remind, note)
  values (v_company, p_customer, coalesce(p_dont_remind, false), v_note)
  on conflict (company_id, customer_id) do update set dont_remind = excluded.dont_remind, note = excluded.note,
    updated_by = auth.uid(), updated_at = now();
  perform private.log_event('payment_reminders.customer', 'customer', p_customer,
    format(case when coalesce(p_dont_remind, false) then 'No payment reminders for %s' else 'Payment reminders turned back on for %s' end, v_name),
    jsonb_build_object('dont_remind', coalesce(p_dont_remind, false)));
end;
$$;

-- -----------------------------------------------------------------------------
-- Reminder drafts (billing.view to read). One row per issued invoice with money owed that has reached a step of the
-- schedule and was not reminded at that step or a later one. Don't-remind customers and invoices without a billing
-- email are listed with the reason, so the page can say why they wait.
-- -----------------------------------------------------------------------------
create or replace function public.payment_reminder_drafts()
returns table (invoice_id uuid, invoice_number text, customer_id uuid, customer_name text, order_number text, customer_po text,
               issue_date date, due_date date, total_cents bigint, balance_cents bigint, days_from_due integer, stage integer,
               to_emails text[], dont_remind boolean, invoice_sent boolean, last_sent_at timestamptz, last_stage integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_today date;
  v_schedule integer[];
begin
  if not private.has_permission('billing.view') then
    raise exception 'You do not have permission to perform this action (billing.view).' using errcode = '42501';
  end if;
  v_today := private.company_today(v_company);
  v_schedule := private.payment_reminder_schedule(v_company);
  return query
  with open as (
    select i.id, i.number, i.customer_id, coalesce(c.name, i.bill_to ->> 'name') as cname, i.order_number, i.customer_po,
           i.issue_date, i.due_date, i.total_cents, i.sent_at,
           (i.total_cents - coalesce((select sum(p.amount_cents) from public.invoice_payments p where p.invoice_id = i.id and p.voided_at is null), 0))::bigint as bal
      from public.invoices i
      left join public.customers c on c.id = i.customer_id and c.company_id = i.company_id
     where i.company_id = v_company and i.status = 'issued' and i.due_date is not null
  ), staged as (
    select o.*, (v_today - o.due_date) as d,
           (select max(x) from unnest(v_schedule) x where x <= v_today - o.due_date) as st
      from open o where o.bal > 0
  )
  select s.id, s.number, s.customer_id, s.cname, s.order_number, s.customer_po, s.issue_date, s.due_date, s.total_cents, s.bal,
         s.d, s.st,
         array(select distinct lower(btrim(cc.email)) from public.customer_contacts cc
                where cc.customer_id = s.customer_id and cc.company_id = v_company and cc.active and cc.is_billing and btrim(cc.email) <> ''
                order by 1 limit 10),
         coalesce((select rs.dont_remind from public.customer_reminder_settings rs where rs.company_id = v_company and rs.customer_id = s.customer_id), false),
         s.sent_at is not null,
         (select max(coalesce(r.finished_at, r.created_at)) from public.payment_reminders r where r.invoice_id = s.id and r.status in ('sent', 'demo_simulated')),
         (select max(r.stage) from public.payment_reminders r where r.invoice_id = s.id and r.status in ('sent', 'demo_simulated'))
    from staged s
   where s.st is not null
     and not exists (select 1 from public.payment_reminders r
                      where r.invoice_id = s.id and r.stage >= s.st and r.status in ('sending', 'sent', 'demo_simulated'))
   order by s.due_date, s.id;
end;
$$;

-- -----------------------------------------------------------------------------
-- Sending (billing.manage, a signed-in person only). begin checks everything again right before the send — the draft
-- is still due at that step, the customer may be reminded, the recipients — and holds the step (a second begin for it
-- is refused). The server then sends (or, in a demo or without email set up, does not) and calls finish.
--   p_mode: 'live' or 'test' (the email service is set up; 'test' sends to the test inbox), 'preview' (not set up:
--   nothing is sent, recorded as a preview), 'demo' (demo companies only: recorded as a simulated send).
-- -----------------------------------------------------------------------------
create or replace function public.payment_reminder_begin(p_invoice uuid, p_stage integer, p_mode text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  v_demo boolean;
  v_draft record;
  v_id uuid;
  v_status text;
begin
  perform private.require_permission('billing.manage');
  if auth.uid() is null then
    raise exception 'A reminder is sent only by a person.' using errcode = '42501';
  end if;
  select c.is_demo into v_demo from public.companies c where c.id = v_company;
  if private.support_company() is not null and not coalesce(v_demo, false) then
    raise exception 'Taviron support cannot send payment reminders. Ask someone in the company to send them.' using errcode = '42501';
  end if;
  if p_mode is null or p_mode not in ('live', 'test', 'preview', 'demo') then
    raise exception 'Unknown sending mode.' using errcode = '22023';
  end if;
  if coalesce(v_demo, false) and p_mode <> 'demo' then
    raise exception 'A demo company never sends email.' using errcode = '42501';
  end if;
  if not coalesce(v_demo, false) and p_mode = 'demo' then
    raise exception 'Only a demo company records simulated reminders.' using errcode = '42501';
  end if;
  -- One at a time per invoice.
  perform 1 from public.invoices i where i.id = p_invoice and i.company_id = v_company for update;
  if not found then
    raise exception 'Invoice not found.' using errcode = 'P0002';
  end if;
  -- A send that never finished (the server stopped) frees its step after 10 minutes.
  update public.payment_reminders r set status = 'failed', error = 'Interrupted before the email service answered.', finished_at = now()
   where r.invoice_id = p_invoice and r.status = 'sending' and r.created_at < now() - interval '10 minutes';
  select * into v_draft from public.payment_reminder_drafts() d where d.invoice_id = p_invoice;
  if not found or v_draft.stage is distinct from p_stage then
    raise exception 'This reminder is no longer due (the invoice was paid, reminded or changed). Reload the page.' using errcode = 'PT409';
  end if;
  if v_draft.dont_remind then
    raise exception 'This customer is on "Don''t remind". Turn reminders back on for them first.' using errcode = '22023';
  end if;
  if cardinality(v_draft.to_emails) = 0 then
    raise exception 'This customer has no billing email. Add a billing contact with an email first.' using errcode = '22023';
  end if;
  v_status := case p_mode when 'demo' then 'demo_simulated' when 'preview' then 'preview' else 'sending' end;
  begin
    insert into public.payment_reminders (company_id, invoice_id, customer_id, stage, mode, status, to_emails, balance_cents, sent_by, finished_at)
    values (v_company, p_invoice, v_draft.customer_id, p_stage, p_mode, v_status, v_draft.to_emails, v_draft.balance_cents, auth.uid(),
            case when v_status = 'sending' then null else now() end)
    returning id into v_id;
  exception when unique_violation then
    raise exception 'This reminder is already being sent or was sent.' using errcode = 'PT409';
  end;
  if v_status <> 'sending' then
    perform private.log_event(case p_mode when 'demo' then 'invoice.reminder_simulated' else 'invoice.reminder_preview' end, 'invoice', p_invoice,
      format(case p_mode when 'demo' then 'Payment reminder for invoice %s simulated (demo, not sent) for %s'
                         else 'Payment reminder for invoice %s previewed (email not set up, not sent) for %s' end,
             v_draft.invoice_number, array_to_string(v_draft.to_emails, ', ')),
      jsonb_build_object('reminder_id', v_id, 'stage', p_stage, 'mode', p_mode));
  end if;
  return jsonb_build_object('id', v_id, 'status', v_status, 'to', to_jsonb(v_draft.to_emails), 'balance_cents', v_draft.balance_cents,
                            'days_from_due', v_draft.days_from_due);
end;
$$;

create or replace function public.payment_reminder_finish(p_reminder uuid, p_ok boolean, p_message_id text default '', p_error text default '')
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
  r public.payment_reminders%rowtype;
  v_status text;
  v_number text;
begin
  perform private.require_permission('billing.manage');
  if auth.uid() is null then
    raise exception 'A reminder is sent only by a person.' using errcode = '42501';
  end if;
  select * into r from public.payment_reminders x where x.id = p_reminder and x.company_id = v_company for update;
  if not found then
    raise exception 'Reminder not found.' using errcode = 'P0002';
  end if;
  if r.status <> 'sending' or r.sent_by <> auth.uid() then
    raise exception 'This reminder is not being sent by you.' using errcode = '22023';
  end if;
  v_status := case when coalesce(p_ok, false) then case r.mode when 'test' then 'test_sent' else 'sent' end else 'failed' end;
  -- sent and test_sent need the server's proof (trigger payment_reminder_sent_guard).
  update public.payment_reminders set status = v_status, finished_at = now(),
         provider_message_id = left(coalesce(p_message_id, ''), 200), error = case when v_status = 'failed' then left(coalesce(nullif(p_error, ''), 'Not sent.'), 500) else '' end
   where id = r.id;
  select i.number into v_number from public.invoices i where i.id = r.invoice_id;
  perform private.log_event(case v_status when 'sent' then 'invoice.reminder_sent' when 'test_sent' then 'invoice.reminder_test' else 'invoice.reminder_failed' end,
    'invoice', r.invoice_id,
    format(case v_status when 'sent' then 'Payment reminder for invoice %s emailed to %s'
                         when 'test_sent' then 'Payment reminder for invoice %s sent to the test inbox (intended for %s)'
                         else 'Payment reminder for invoice %s not sent to %s' end, v_number, array_to_string(r.to_emails, ', ')),
    jsonb_build_object('reminder_id', r.id, 'stage', r.stage, 'status', v_status));
  return v_status;
end;
$$;

-- -----------------------------------------------------------------------------
-- Cash coming in (billing.view): run with the caller's own rights, so row-level security applies to every row read.
-- -----------------------------------------------------------------------------

-- Each customer's paying habit: invoices paid in full in the last 365 days (the day the last payment arrived), and
-- the median days between the due date and that day (negative = early). Unknown (null) with fewer than 3.
create or replace function public.customer_paying_habits()
returns table (customer_id uuid, customer_name text, paid_count integer, typical_days_late integer, earliest_days_late integer, latest_days_late integer)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
  v_today date;
begin
  if v_company is null or not private.has_permission('billing.view') then
    raise exception 'You do not have permission to perform this action (billing.view).' using errcode = '42501';
  end if;
  v_today := (now() at time zone coalesce((select cs.timezone from public.company_settings cs where cs.company_id = v_company), 'America/Chicago'))::date;
  return query
  with paid as (
    select i.id, i.customer_id, i.bill_to ->> 'name' as cname, i.due_date, max(p.received_on) as paid_on
      from public.invoices i
      join public.invoice_payments p on p.invoice_id = i.id and p.voided_at is null
     where i.company_id = v_company and i.status = 'issued' and i.total_cents > 0 and i.due_date is not null
     group by i.id
    having sum(p.amount_cents) >= i.total_cents
  )
  select p.customer_id, (array_agg(p.cname order by p.paid_on desc, p.id))[1], count(*)::integer,
         case when count(*) >= 3 then round(percentile_cont(0.5) within group (order by (p.paid_on - p.due_date)))::integer end,
         min(p.paid_on - p.due_date)::integer, max(p.paid_on - p.due_date)::integer
    from paid p
   where p.paid_on > v_today - 365
   group by p.customer_id;
end;
$$;

create or replace function public.cash_coming_in()
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_company uuid := private.current_company_id();
  v_today date;
  v_issuer text;
  v jsonb;
begin
  if v_company is null or not private.has_permission('billing.view') then
    raise exception 'You do not have permission to perform this action (billing.view).' using errcode = '42501';
  end if;
  v_today := (now() at time zone coalesce((select cs.timezone from public.company_settings cs where cs.company_id = v_company), 'America/Chicago'))::date;
  v_issuer := coalesce((select s.issuer from public.invoicing_settings s where s.company_id = v_company), 'quickbooks');
  with open as (
    select x.* from (
      select i.id, i.number, i.customer_id, i.bill_to ->> 'name' as cname, i.due_date, i.total_cents, i.sent_at,
             i.total_cents - coalesce((select sum(p.amount_cents) from public.invoice_payments p where p.invoice_id = i.id and p.voided_at is null), 0) as bal
        from public.invoices i
       where i.company_id = v_company and i.status = 'issued' and i.due_date is not null
    ) x where x.bal > 0
  ),
  delivered as (
    -- Accepted and entered deliveries per order at the order's own rates (per-unit lines in the line's unit only): an estimate.
    select b.order_id, sum(round(b.delivered_quantity * b.unit_rate_cents))::bigint as value_cents
      from public.billing_line_status b
     where b.company_id = v_company and b.delivered_quantity is not null and b.other_unit_count = 0
     group by b.order_id
  ),
  review as (
    select s.order_id, s.customer_id, s.customer_name, d.value_cents
      from public.billing_order_status s
      left join delivered d on d.order_id = s.order_id
     where s.company_id = v_company and s.readiness <> 'handed_off' and s.tickets_accepted > 0
  ),
  handed as (
    select h.id, (h.snapshot -> 'order' ->> 'customer_name') as cname, o.customer_id, coalesce((h.snapshot -> 'order' ->> 'total_cents')::bigint, 0) as cents
      from public.billing_handoff_orders h
      join public.orders o on o.id = h.order_id and o.company_id = h.company_id
     where h.company_id = v_company and h.reverted_at is null and v_issuer = 'taviron'
       and not exists (select 1 from public.invoice_orders io join public.invoices i on i.id = io.invoice_id
                        where io.handoff_order_id = h.id and io.active and i.status = 'issued')
       and not exists (select 1 from public.invoices i where i.handoff_order_id = h.id and i.status = 'issued')
  )
  select jsonb_build_object(
    'today', v_today,
    'issuer', v_issuer,
    'min_history', 3,
    'open', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'number', o.number, 'customer_id', o.customer_id, 'customer_name', o.cname,
                                                          'due_date', o.due_date, 'total_cents', o.total_cents, 'balance_cents', o.bal, 'sent', o.sent_at is not null)
                                       order by o.due_date, o.id) from open o), '[]'::jsonb),
    'open_cents', coalesce((select sum(o.bal) from open o), 0),
    'open_count', (select count(*) from open),
    'overdue_cents', coalesce((select sum(o.bal) from open o where o.due_date < v_today), 0),
    'overdue_count', (select count(*) from open o where o.due_date < v_today),
    'overdue_by_customer', coalesce((select jsonb_agg(q.j order by q.cents desc, q.cid) from (
        select o.customer_id as cid, sum(o.bal) as cents,
               jsonb_build_object('customer_id', o.customer_id, 'customer_name', (array_agg(o.cname order by o.due_date))[1], 'cents', sum(o.bal),
                                  'count', count(*), 'oldest_due', min(o.due_date)) as j
          from open o where o.due_date < v_today group by o.customer_id) q), '[]'::jsonb),
    'habits', coalesce((select jsonb_agg(to_jsonb(h) order by h.customer_id) from public.customer_paying_habits() h), '[]'::jsonb),
    'not_invoiced', jsonb_build_object(
      'handed_off_cents', case when v_issuer = 'taviron' then coalesce((select sum(h.cents) from handed h), 0) end,
      'handed_off_count', case when v_issuer = 'taviron' then (select count(*) from handed) end,
      'in_review_cents', coalesce((select sum(r.value_cents) from review r), 0),
      'in_review_count', (select count(*) from review),
      'in_review_unpriced', (select count(*) from review r where r.value_cents is null),
      'by_customer', coalesce((select jsonb_agg(q.j order by q.cents desc, q.cid) from (
          select c.cid, sum(c.handed) + sum(c.review) as cents,
                 jsonb_build_object('customer_id', c.cid, 'customer_name', max(c.cname), 'handed_off_cents', sum(c.handed), 'in_review_cents', sum(c.review),
                                    'orders', count(*)) as j
            from (select h.customer_id as cid, h.cname, h.cents as handed, 0::bigint as review from handed h
                  union all
                  select r.customer_id, r.customer_name, 0::bigint, coalesce(r.value_cents, 0) from review r) c
           group by c.cid) q), '[]'::jsonb))
  ) into v;
  return v;
end;
$$;

-- -----------------------------------------------------------------------------
-- Demo sample timings. The cash samples (src/server/demo/samples.ts) deliver a few small orders up to 90 days back
-- through the real paths, so their tickets are entered and accepted at the moment the samples run. As the demo speed
-- history does for the last 28 days (20261120003600), their times are spread realistically: trucks assigned the
-- afternoon before, tickets entered within the hour and accepted in the next Tuesday or Friday review sitting. Only
-- times change, only on the cash sample orders (their job note), only in a demo, by its owner; a second run moves
-- nothing (only records still stamped at seed time move).
-- -----------------------------------------------------------------------------
create or replace function public.demo_cash_sample_timing()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_demo uuid := private.demo_owner_company();
  v_tz text;
  v_today date;
  v_assignments int := 0;
  v_tickets int := 0;
begin
  if v_demo is null then
    raise exception 'Demo timings are only added to a demo company, by its owner.' using errcode = '42501';
  end if;
  select s.timezone into v_tz from public.company_settings s where s.company_id = v_demo;
  v_tz := coalesce(nullif(v_tz, ''), 'America/Chicago');
  v_today := (now() at time zone v_tz)::date;
  perform set_config('tlt.demo_timing', 'on', true);

  with targets as (
    select a.id, (a.starts_at at time zone v_tz)::date as d,
           row_number() over (partition by (a.starts_at at time zone v_tz)::date order by a.starts_at, a.id) as rn
      from public.dispatch_assignments a
      join public.orders o on o.id = a.order_id and o.company_id = a.company_id
     where a.company_id = v_demo and a.status = 'active'
       and o.job_instructions like 'Demo: cash coming in sample (%'
       and (a.starts_at at time zone v_tz)::date between v_today - 100 and v_today - 1
       and (a.created_at at time zone v_tz)::date >= (a.starts_at at time zone v_tz)::date
  )
  update public.dispatch_assignments a
     set created_at = ((t.d - 1) + time '13:30' + make_interval(secs => t.rn * 220)) at time zone v_tz
    from targets t
   where a.id = t.id;
  get diagnostics v_assignments = row_count;

  with targets as (
    select t.id, t.delivered_at,
           t.delivered_at + make_interval(mins => 25 + (row_number() over (order by t.delivered_at, t.id))::int % 5 * 9) as entered,
           (select min(x)::date
              from generate_series(case when (t.delivered_at at time zone v_tz)::time < time '15:00'
                                        then (t.delivered_at at time zone v_tz)::date
                                        else (t.delivered_at at time zone v_tz)::date + 1 end::timestamp,
                                   (t.delivered_at at time zone v_tz)::date + 8, interval '1 day') x
             where extract(dow from x) in (2, 5)) as review_day
      from public.delivery_tickets t
      join public.orders o on o.id = t.order_id and o.company_id = t.company_id
     where t.company_id = v_demo and t.status = 'accepted' and t.revision = 1
       and o.job_instructions like 'Demo: cash coming in sample (%'
       and (t.delivered_at at time zone v_tz)::date between v_today - 100 and v_today - 1
       and t.created_at > t.delivered_at + interval '1 day'
       and not exists (select 1 from public.delivery_ticket_events e where e.ticket_id = t.id and e.action in ('flagged', 'corrected'))
  ), timed as (
    select x.*, row_number() over (partition by x.review_day order by x.delivered_at, x.id) as rn from targets x
  ), moved as (
    update public.delivery_tickets t
       set created_at = m.entered,
           reviewed_at = greatest(((m.review_day + time '15:45') at time zone v_tz) + make_interval(secs => m.rn * 70), m.entered + interval '5 minutes')
      from timed m
     where t.id = m.id
    returning t.id, t.created_at, t.reviewed_at
  ), ev as (
    update public.delivery_ticket_events e
       set occurred_at = case e.action when 'submitted' then m.created_at else m.reviewed_at end
      from moved m
     where e.ticket_id = m.id and e.action in ('submitted', 'accepted')
    returning 1
  )
  select count(*) into v_tickets from moved;
  return v_assignments + v_tickets;
end;
$$;
revoke all on function public.demo_cash_sample_timing() from public, anon;
grant execute on function public.demo_cash_sample_timing() to authenticated;

-- -----------------------------------------------------------------------------
-- Grants: functions are for signed-in people; each checks the permission itself.
-- -----------------------------------------------------------------------------
revoke all on function public.payment_reminder_save_schedule(integer[]), public.payment_reminder_set_customer(uuid, boolean, text),
  public.payment_reminder_drafts(), public.payment_reminder_begin(uuid, integer, text), public.payment_reminder_finish(uuid, boolean, text, text),
  public.customer_paying_habits(), public.cash_coming_in() from public, anon;
grant execute on function public.payment_reminder_save_schedule(integer[]), public.payment_reminder_set_customer(uuid, boolean, text),
  public.payment_reminder_drafts(), public.payment_reminder_begin(uuid, integer, text), public.payment_reminder_finish(uuid, boolean, text, text),
  public.customer_paying_habits(), public.cash_coming_in() to authenticated;
