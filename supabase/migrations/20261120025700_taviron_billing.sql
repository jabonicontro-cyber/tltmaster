-- =============================================================================
-- PAY1: Taviron billing its customer companies through Stripe, card and ACH bank debit (owner 2026-11-28; explicit
-- authorization for payment code, Stripe TEST MODE ONLY until the owner approves going live; docs/BILLING.md).
--
-- What this stores: Stripe ids (customer, subscription), statuses, the plan's price lookup key, dates, amounts Stripe
-- reported as paid, and the founding discount an Admin set. Never card or bank numbers: those are only ever typed on
-- Stripe-hosted pages (Checkout, Customer Portal, hosted invoice page).
--
-- 1. Permission taviron_billing.manage: owners only. A trigger refuses it for any other role, so the permission editor
--    cannot hand it to a dispatcher. A money permission (two-step verification, private.money_permissions()).
-- 2. private.company_billing: one row per customer company (created on first use). Stripe ids are written only by the
--    service role (the server after it called Stripe, and the signature-verified webhook), never by a company user.
-- 3. private.stripe_events: every webhook event id once (idempotent handling; a replay is a no-op).
-- 4. private.billing_payments: what Stripe reported as paid ("collected"), one row per Stripe payment.
-- 5. Who may do what:
--    * the company's owner (a real owner membership, never a Taviron support visit; a demo role preview only narrows
--      in the app): sees the plan and bill, accepts the service agreement, starts Stripe Checkout / the Customer
--      Portal, confirms a move to the next plan when the company has grown past its plan (decision 3);
--    * a Taviron Admin (console, require_platform_admin): sees everything, marks the agreement signed, marks a company
--      "never bill", sets a founding discount (password entered again in the last 5 minutes); every change audited;
--    * Taviron Support: the status word only (platform_billing_statuses), no amounts;
--    * the service role: Stripe ids, statuses and payments from the server and the webhook.
-- 6. Never billed: demo and practice companies, a company an Admin marked "never bill" (Top Line's beta arrangement)
--    and any company on the Free beta offer. Every billing step refuses them.
-- 7. Billing start (decision 1): the onboarding fee is charged at signing; the monthly plan starts at go-live or day 30
--    after signing, whichever comes first (private.billing_start_on). In Stripe this is the subscription's trial_end:
--    nothing is charged before it, and the billing cycle is anchored on it.
-- 8. Failed payment (decision 2): payment_failed_at marks the first failed subscription payment; 14 days of normal use
--    (private.billing_grace()), then read-only (migration 20261120025710). A paid invoice clears it at once.
-- 9. Growing past the plan (decision 3): the owner confirms the next plan (audited); nothing is charged without it.
--    Unconfirmed after 30 days, the existing SUB1 run (20261120008800) proposes it to the Taviron team (console note).
-- Sales tax (decision 4) is a server setting (STRIPE_TAX_ENABLED), off by default; nothing here.
-- Test and live mode (security review 2026-11-28): Preview (test keys) and Production (live keys) share one database.
-- company_billing.stripe_mode says which Stripe mode its ids belong to; a call from the other mode treats them as none
-- (private.billing_mode_reset). Payments record their mode; only live payments change the lifecycle (fee paid, stage)
-- and count as collected; test payments are labelled "Test".
-- Reversible: supabase/rollbacks/20261120025700_taviron_billing.down.sql (removes billing records; back up first).
-- =============================================================================

-- 1. Permission ---------------------------------------------------------------------------------------------------

insert into public.permissions (code, category, description) values
  ('taviron_billing.manage', 'Taviron plan', 'See and manage your Taviron plan, payment method and bills (owners only)')
on conflict (code) do nothing;
insert into public.role_permission_defaults (role, permission) values ('owner', 'taviron_billing.manage') on conflict do nothing;
insert into public.role_permissions (company_id, role, permission)
select c.id, 'owner', 'taviron_billing.manage' from public.companies c
on conflict do nothing;

create or replace function private.taviron_billing_permission_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.permission = 'taviron_billing.manage' and new.role::text <> 'owner' then
    raise exception 'The Taviron plan and billing stay with the company''s owners; this cannot be given to another role.' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger role_permissions_taviron_billing_guard before insert or update on public.role_permissions
  for each row execute function private.taviron_billing_permission_guard();

-- Money permission: two-step verification in a real company (latest definition 20261120018000, plus this one).
create or replace function private.money_permissions()
returns text[] language sql immutable set search_path = '' as $$
  select array[
    'billing.view', 'billing.manage', 'accounting.view', 'payroll.manage', 'employees.compensation',
    'pricing.edit', 'pricing.override', 'maintenance.costs', 'audit.view',
    -- Company settings set the default sales tax rate; user management can hand any of these to any account.
    'settings.manage', 'users.manage',
    -- Taviron's own bill (PAY1, 20261120025700).
    'taviron_billing.manage'
  ]::text[]
$$;
revoke all on function private.money_permissions() from public, anon, authenticated;

-- 2-4. Tables -----------------------------------------------------------------------------------------------------

create table private.company_billing (
  company_id             uuid primary key references public.companies (id) on delete cascade,
  never_bill             boolean not null default false,
  never_bill_reason      text not null default '' check (length(never_bill_reason) <= 300),
  agreement_signed_on    date,
  agreement_signed_at    timestamptz,
  agreement_signed_by    uuid references auth.users (id) on delete set null,
  agreement_signed_via   text check (agreement_signed_via in ('console', 'owner')),
  stripe_customer_id     text unique check (stripe_customer_id ~ '^cus_[A-Za-z0-9_]{6,80}$'),
  stripe_subscription_id text unique check (stripe_subscription_id ~ '^sub_[A-Za-z0-9_]{6,80}$'),
  subscription_status    text not null default 'none' check (subscription_status in
                           ('none', 'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'unpaid', 'canceled', 'paused')),
  price_lookup_key       text check (price_lookup_key ~ '^taviron_[a-z]+_(monthly|annual)_[0-9]+$'),
  billing_starts_at      timestamptz,
  current_period_end     timestamptz,
  cancel_at_period_end   boolean not null default false,
  onboarding_paid_at     timestamptz,
  onboarding_failed_at   timestamptz,
  payment_failed_at      timestamptz,
  open_invoice_url       text check (open_invoice_url ~ '^https://(invoice\.stripe\.com|pay\.stripe\.com|billing\.stripe\.com)/'),
  last_payment_at        timestamptz,
  founding_percent_off   numeric(5, 2) check (founding_percent_off > 0 and founding_percent_off <= 100),
  founding_coupon_id     text check (founding_coupon_id ~ '^[A-Za-z0-9_-]{3,80}$'),
  founding_set_at        timestamptz,
  founding_set_by        uuid references auth.users (id) on delete set null,
  upgrade_plan_key       text,
  upgrade_confirmed_at   timestamptz,
  upgrade_confirmed_by   uuid references auth.users (id) on delete set null,
  upgrade_stripe_status  text check (upgrade_stripe_status in ('pending', 'applied', 'failed', 'not_needed')),
  stripe_synced_at       timestamptz,
  -- Which Stripe mode the ids above belong to (null: none yet).
  stripe_mode            text check (stripe_mode in ('test', 'live')),
  -- The Checkout session the owner was last sent to: reused while open, expired before a new one (no double charge).
  checkout_session_id    text check (checkout_session_id ~ '^cs_[A-Za-z0-9_]{6,200}$'),
  checkout_kind          text check (checkout_kind in ('onboarding', 'setup')),
  -- A second onboarding payment in the same mode: flagged for the Taviron team (never refunded automatically).
  duplicate_onboarding_at timestamptz,
  updated_at             timestamptz not null default now(),
  check (not never_bill or length(btrim(never_bill_reason)) >= 3)
);
alter table private.company_billing enable row level security;

create table private.stripe_events (
  id          text primary key check (id ~ '^evt_[A-Za-z0-9_]{6,120}$'),
  type        text not null check (length(type) between 3 and 100),
  status      text not null default 'processing' check (status in ('processing', 'done', 'failed')),
  company_id  uuid references public.companies (id) on delete set null,
  attempts    integer not null default 1,
  outcome     text not null default '' check (length(outcome) <= 300),
  received_at timestamptz not null default now(),
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);
alter table private.stripe_events enable row level security;

create table private.billing_payments (
  stripe_ref        text primary key check (stripe_ref ~ '^(in|pi|ch)_[A-Za-z0-9_]{6,120}$'),
  company_id        uuid not null references public.companies (id) on delete cascade,
  kind              text not null check (kind in ('onboarding', 'subscription')),
  amount_paid_cents bigint not null check (amount_paid_cents >= 0),
  currency          text not null default 'usd' check (currency ~ '^[a-z]{3}$'),
  paid_at           timestamptz not null,
  -- Stripe's livemode: test payments are labelled "Test" and never counted as collected.
  livemode          boolean not null default false,
  recorded_at       timestamptz not null default now()
);
create index billing_payments_company on private.billing_payments (company_id, paid_at);
alter table private.billing_payments enable row level security;

-- 5. Rules --------------------------------------------------------------------------------------------------------

-- 14 days of normal use after the first failed payment (owner decision 2, 2026-11-28). src/lib/payments/rules.ts has
-- the same number (tests/unit/billing-rules.test.ts reads this line).
create or replace function private.billing_grace()
returns interval language sql immutable set search_path = '' as $$ select interval '14 days' $$;
revoke all on function private.billing_grace() from public, anon;
grant execute on function private.billing_grace() to authenticated;

-- Why a company is never billed, or null when it is billable.
create or replace function private.billing_exempt(p_company uuid)
returns text language sql stable security definer set search_path = '' as $$
  select case
    when c.id is null then 'missing'
    when c.is_demo then 'demo'
    when c.classification <> 'production' then 'practice'
    when coalesce(b.never_bill, false) then 'never_bill'
    when l.offer = 'free_beta' then 'free_beta'
  end
  from (select 1) o
  left join public.companies c on c.id = p_company
  left join private.company_billing b on b.company_id = p_company
  left join private.company_lifecycle l on l.company_id = p_company
$$;
revoke all on function private.billing_exempt(uuid) from public, anon, authenticated;

-- The first day of the monthly plan: the day the company actually went live, or day 30 after signing, whichever comes
-- first (decision 1). A scheduled go-live date does not count until the company is live.
create or replace function private.billing_start_on(p_company uuid)
returns date language sql stable security definer set search_path = '' as $$
  select case when b.agreement_signed_on is null then null else
    least(b.agreement_signed_on + 30,
          coalesce((l.live_at at time zone coalesce((select s.timezone from public.company_settings s where s.company_id = p_company), 'UTC'))::date, 'infinity'::date)) end
  from private.company_billing b left join private.company_lifecycle l on l.company_id = b.company_id
  where b.company_id = p_company
$$;
revoke all on function private.billing_start_on(uuid) from public, anon, authenticated;

-- Midnight of a company day, in the company's time zone.
create or replace function private.company_day_start(p_company uuid, p_day date)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select (p_day::timestamp at time zone coalesce((select s.timezone from public.company_settings s where s.company_id = p_company), 'UTC'))
$$;
revoke all on function private.company_day_start(uuid, date) from public, anon, authenticated;

create or replace function private.billing_row(p_company uuid)
returns private.company_billing language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
begin
  insert into private.company_billing (company_id) values (p_company) on conflict (company_id) do nothing;
  select * into v from private.company_billing where company_id = p_company for update;
  return v;
end;
$$;
revoke all on function private.billing_row(uuid) from public, anon, authenticated;

-- Read-only: grace over and still unpaid, for a billable company (enforced by 20261120025710).
create or replace function private.billing_read_only(p_company uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select b.payment_failed_at <= now() - private.billing_grace()
    from private.company_billing b
    where b.company_id = p_company and b.payment_failed_at is not null
      and b.subscription_status in ('past_due', 'unpaid', 'canceled')
      and private.billing_exempt(p_company) is null), false)
$$;
revoke all on function private.billing_read_only(uuid) from public, anon;
grant execute on function private.billing_read_only(uuid) to authenticated;

-- Where the company stands, in one word (the app words it; src/lib/payments/rules.ts).
create or replace function private.billing_status(p_company uuid)
returns text language sql stable security definer set search_path = '' as $$
  select case
    when private.billing_exempt(p_company) is not null then 'exempt'
    when l.company_id is null or l.plan_version_id is null then 'no_plan'
    when l.stage = 'canceled' then 'canceled'
    when v.plan_key = 'custom' then 'custom_plan'
    when b.payment_failed_at is not null and b.subscription_status in ('past_due', 'unpaid', 'canceled')
      then case when private.billing_read_only(p_company) then 'read_only' else 'payment_failed' end
    when b.subscription_status in ('active') then 'active'
    when b.subscription_status in ('trialing') then 'scheduled'
    when b.subscription_status = 'canceled' then 'canceled'
    when b.agreement_signed_on is null then 'awaiting_agreement'
    when l.onboarding_fee_status = 'due' and b.onboarding_paid_at is null then 'onboarding_fee_due'
    else 'payment_setup_due'
  end
  from (select 1) o
  left join private.company_lifecycle l on l.company_id = p_company
  left join private.platform_plan_versions v on v.id = l.plan_version_id
  left join private.company_billing b on b.company_id = p_company
$$;
revoke all on function private.billing_status(uuid) from public, anon, authenticated;

-- The plan the company should move to when it has grown past its plan (null when it fits, or no limits apply).
create or replace function private.billing_next_plan(p_company uuid)
returns text language sql stable security definer set search_path = '' as $$
  -- 'custom' when the fleet is larger than every listed plan (priced per company).
  select coalesce((select v2.plan_key from private.platform_plan_versions v2 where v2.id = private.lowest_fitting_plan(u.trucks, u.bases, private.company_today(p_company))), 'custom')
  from private.company_lifecycle l
  join private.platform_plan_versions v on v.id = l.plan_version_id and v.plan_key <> 'custom'
  cross join lateral private.subscription_usage(p_company) u
  where l.company_id = p_company and l.stage <> 'canceled'
    and ((v.trucks is not null and u.trucks > v.trucks) or (v.bases is not null and u.bases > v.bases))
$$;
revoke all on function private.billing_next_plan(uuid) from public, anon, authenticated;

-- The whole picture. p_level: 'owner' (no Stripe ids), 'admin' (everything), 'service' (everything + owner email).
create or replace function private.billing_json(p_company uuid, p_level text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'company_id', c.id, 'company_name', c.name, 'demo', c.is_demo,
    'status', private.billing_status(c.id), 'exempt', private.billing_exempt(c.id),
    'read_only', private.billing_read_only(c.id),
    'stage', l.stage, 'terms', l.terms, 'offer', l.offer, 'agreed_monthly_cents', l.agreed_monthly_cents,
    'onboarding_fee_cents', l.onboarding_fee_cents, 'onboarding_fee_status', l.onboarding_fee_status,
    'go_live_on', l.go_live_on, 'live_at', l.live_at,
    'plan', (select jsonb_build_object('key', v.plan_key, 'name', v.name, 'version', v.version, 'monthly_cents', v.monthly_cents,
                                       'onboarding_cents', v.onboarding_cents, 'trucks', v.trucks, 'bases', v.bases, 'from_price', v.from_price)
             from private.platform_plan_versions v where v.id = l.plan_version_id),
    'agreement_signed_on', b.agreement_signed_on, 'agreement_signed_via', b.agreement_signed_via,
    'billing_starts_on', private.billing_start_on(c.id),
    'billing_starts_at', case when private.billing_start_on(c.id) is not null then private.company_day_start(c.id, private.billing_start_on(c.id)) end,
    'subscription_status', coalesce(b.subscription_status, 'none'), 'subscription_starts_at', b.billing_starts_at,
    'current_period_end', b.current_period_end, 'cancel_at_period_end', coalesce(b.cancel_at_period_end, false),
    'onboarding_paid_at', b.onboarding_paid_at, 'onboarding_failed_at', b.onboarding_failed_at,
    'payment_failed_at', b.payment_failed_at,
    'grace_ends_at', case when b.payment_failed_at is not null then b.payment_failed_at + private.billing_grace() end,
    'open_invoice_url', b.open_invoice_url, 'last_payment_at', b.last_payment_at,
    'has_customer', b.stripe_customer_id is not null, 'has_subscription', b.stripe_subscription_id is not null,
    'price_lookup_key', b.price_lookup_key,
    'founding_percent_off', b.founding_percent_off,
    'usage', (select jsonb_build_object('trucks', u.trucks, 'bases', u.bases) from private.subscription_usage(c.id) u),
    'next_plan_key', private.billing_next_plan(c.id),
    'upgrade', case when b.upgrade_confirmed_at is not null then jsonb_build_object('plan_key', b.upgrade_plan_key, 'confirmed_at', b.upgrade_confirmed_at,
                    'stripe_status', b.upgrade_stripe_status) end,
    'today', private.company_today(c.id),
    'stripe_mode', b.stripe_mode
  ) || case when p_level in ('admin', 'service') then jsonb_build_object(
    'never_bill', coalesce(b.never_bill, false), 'never_bill_reason', coalesce(b.never_bill_reason, ''),
    'stripe_customer_id', b.stripe_customer_id, 'stripe_subscription_id', b.stripe_subscription_id,
    'founding_coupon_id', b.founding_coupon_id, 'stripe_synced_at', b.stripe_synced_at, 'agreement_signed_at', b.agreement_signed_at,
    'collected', (select jsonb_build_object('total_cents', coalesce(sum(p.amount_paid_cents) filter (where p.livemode), 0), 'count', count(*) filter (where p.livemode),
                                            'last_at', max(p.paid_at) filter (where p.livemode), 'test_cents', coalesce(sum(p.amount_paid_cents) filter (where not p.livemode), 0))
                  from private.billing_payments p where p.company_id = c.id),
    'duplicate_onboarding_at', b.duplicate_onboarding_at, 'checkout_session_id', b.checkout_session_id, 'checkout_kind', b.checkout_kind,
    'payments', (select coalesce(jsonb_agg(jsonb_build_object('ref', x.stripe_ref, 'kind', x.kind, 'amount_paid_cents', x.amount_paid_cents, 'paid_at', x.paid_at, 'livemode', x.livemode) order by x.paid_at desc), '[]')
                 from (select * from private.billing_payments p where p.company_id = c.id order by p.paid_at desc limit 12) x),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('type', e.type, 'status', e.status, 'outcome', e.outcome, 'at', e.received_at) order by e.received_at desc), '[]')
               from (select * from private.stripe_events e where e.company_id = c.id order by e.received_at desc limit 12) e)
  ) else '{}'::jsonb end
  || case when p_level = 'service' then jsonb_build_object(
    'owner_email', (select u.email from public.company_memberships m join auth.users u on u.id = m.user_id
                    where m.company_id = c.id and m.active and m.role = 'owner' order by m.created_at limit 1),
    'timezone', coalesce((select s.timezone from public.company_settings s where s.company_id = c.id), 'UTC')
  ) else '{}'::jsonb end
  from public.companies c
  left join private.company_lifecycle l on l.company_id = c.id
  left join private.company_billing b on b.company_id = c.id
  where c.id = p_company
$$;
revoke all on function private.billing_json(uuid, text) from public, anon, authenticated;

-- Company audit entry written by the service role or a platform function (no current company in that session).
create or replace function private.billing_company_log(p_company uuid, p_action text, p_summary text, p_details jsonb default '{}'::jsonb)
returns void language sql security definer set search_path = '' as $$
  insert into public.audit_events (company_id, actor_id, action, entity_type, entity_id, summary, details)
  values (p_company, auth.uid(), p_action, 'company', p_company, left(coalesce(p_summary, ''), 300), coalesce(p_details, '{}'::jsonb));
$$;
revoke all on function private.billing_company_log(uuid, text, text, jsonb) from public, anon, authenticated;

-- 6. The owner ----------------------------------------------------------------------------------------------------

-- The company's real owner; never a Taviron support visit (support visits act as owner elsewhere, not here).
create or replace function private.require_billing_owner()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare
  v_company uuid := private.require_company();
begin
  if private.support_company() is not null then
    raise exception 'Only the company''s owner can see or change the Taviron plan and billing. A Taviron support visit cannot.' using errcode = '42501';
  end if;
  if not private.has_permission('taviron_billing.manage')
     or not exists (select 1 from public.company_memberships m where m.company_id = v_company and m.user_id = auth.uid() and m.active and m.role = 'owner') then
    raise exception 'Only the company''s owner can see or change the Taviron plan and billing.' using errcode = '42501';
  end if;
  return v_company;
end;
$$;
revoke all on function private.require_billing_owner() from public, anon, authenticated;

-- Refuses every billing step for a company that is never billed, without a plan, or on a custom plan.
create or replace function private.require_billable(p_company uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
declare
  v_exempt text := private.billing_exempt(p_company);
  v_status text := private.billing_status(p_company);
begin
  if v_exempt = 'demo' then raise exception 'Demo companies are never billed.' using errcode = 'P0001'; end if;
  if v_exempt is not null then raise exception 'This company is not billed through Taviron.' using errcode = 'P0001'; end if;
  if v_status = 'no_plan' then raise exception 'Taviron has not set up a plan for this company yet.' using errcode = 'P0001'; end if;
  if v_status = 'custom_plan' then raise exception 'A custom plan is billed by Taviron directly, not through this page.' using errcode = 'P0001'; end if;
  if v_status = 'canceled' then raise exception 'This subscription is canceled.' using errcode = 'P0001'; end if;
end;
$$;
revoke all on function private.require_billable(uuid) from public, anon, authenticated;

create or replace function public.taviron_billing()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_company uuid := private.require_billing_owner();
begin
  return private.billing_json(v_company, 'owner');
end;
$$;
revoke all on function public.taviron_billing() from public, anon;
grant execute on function public.taviron_billing() to authenticated;

-- The owner accepts the service agreement for the plan Taviron set (the plan key guards against a stale page).
create or replace function public.taviron_billing_accept_agreement(p_plan_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_billing_owner();
  v private.company_billing;
  v_plan text;
begin
  perform private.require_billable(v_company);
  select v2.plan_key into v_plan from private.company_lifecycle l join private.platform_plan_versions v2 on v2.id = l.plan_version_id where l.company_id = v_company;
  if v_plan is distinct from p_plan_key then
    raise exception 'The plan changed since this page was opened. Reload and check it again.' using errcode = 'P0001';
  end if;
  v := private.billing_row(v_company);
  if v.agreement_signed_on is not null then
    return private.billing_json(v_company, 'owner');
  end if;
  update private.company_billing set agreement_signed_on = private.company_today(v_company), agreement_signed_at = now(), agreement_signed_by = auth.uid(),
         agreement_signed_via = 'owner', updated_at = now()
   where company_id = v_company;
  perform private.log_event('billing.agreement_accepted', 'company', v_company, 'Service agreement accepted by the owner', jsonb_build_object('plan', v_plan));
  perform private.platform_log('billing_agreement_signed', 'company', v_company::text, 'Accepted by the owner in Taviron', jsonb_build_object('company_id', v_company, 'via', 'owner', 'plan', v_plan));
  return private.billing_json(v_company, 'owner');
end;
$$;
revoke all on function public.taviron_billing_accept_agreement(text) from public, anon;
grant execute on function public.taviron_billing_accept_agreement(text) to authenticated;

-- Before the server opens Stripe Checkout or the Customer Portal for the owner: checks and records it; returns the
-- company id the server then reads with the service role (Stripe ids never reach the browser).
create or replace function public.taviron_billing_begin(p_kind text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_billing_owner();
  v_status text;
  b private.company_billing;
begin
  if p_kind not in ('checkout', 'portal', 'pay_invoice') then raise exception 'Unknown billing step.' using errcode = '22023'; end if;
  perform private.require_billable(v_company);
  v_status := private.billing_status(v_company);
  select * into b from private.company_billing where company_id = v_company;
  if p_kind = 'checkout' then
    if v_status = 'awaiting_agreement' then raise exception 'Accept the service agreement first.' using errcode = 'P0001'; end if;
    if v_status not in ('onboarding_fee_due', 'payment_setup_due') then
      raise exception 'Payments are already set up. Use Manage billing to change the card or bank account.' using errcode = 'P0001';
    end if;
  elsif p_kind = 'portal' then
    if b.stripe_customer_id is null then raise exception 'There is nothing to manage yet: set up payment first.' using errcode = 'P0001'; end if;
  elsif p_kind = 'pay_invoice' then
    if b.open_invoice_url is null then raise exception 'There is no unpaid bill to pay.' using errcode = 'P0001'; end if;
  end if;
  perform private.log_event('billing.stripe_opened', 'company', v_company,
    case p_kind when 'checkout' then 'Opened Stripe to set up payment' when 'portal' then 'Opened Stripe billing management' else 'Opened the unpaid Taviron bill' end,
    jsonb_build_object('kind', p_kind, 'status', v_status));
  return jsonb_build_object('company_id', v_company, 'status', v_status, 'kind', p_kind);
end;
$$;
revoke all on function public.taviron_billing_begin(text) from public, anon;
grant execute on function public.taviron_billing_begin(text) to authenticated;

-- Decision 3: the owner confirms the move to the next plan that fits. Nothing is charged without this. The lifecycle
-- records the new plan and agreed amount (the published price for the terms, less a founding discount); the server
-- then changes the Stripe subscription from the next bill (no proration).
create or replace function public.taviron_billing_confirm_upgrade(p_plan_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_billing_owner();
  l private.company_lifecycle;
  v_from private.platform_plan_versions;
  v_to private.platform_plan_versions;
  b private.company_billing;
  v_next text;
  v_agreed integer;
  v_today date;
begin
  perform private.require_billable(v_company);
  v_next := private.billing_next_plan(v_company);
  if v_next is null then raise exception 'Your company fits its plan; there is nothing to change.' using errcode = 'P0001'; end if;
  if v_next is distinct from p_plan_key then raise exception 'The plan that fits changed since this page was opened. Reload and check it again.' using errcode = 'P0001'; end if;
  v_today := private.company_today(v_company);
  select * into l from private.company_lifecycle where company_id = v_company for update;
  select * into v_from from private.platform_plan_versions where id = l.plan_version_id;
  select * into v_to from private.platform_plan_versions v
   where v.plan_key = v_next and v.effective_from <= v_today order by v.effective_from desc, v.version desc limit 1;
  if v_to.monthly_cents is null then raise exception 'That plan is priced per company; Taviron will contact you.' using errcode = 'P0001'; end if;
  b := private.billing_row(v_company);
  v_agreed := case when l.terms = 'annual' then round(v_to.monthly_cents * 90 / 100.0)::integer else v_to.monthly_cents end;
  if b.founding_percent_off is not null then v_agreed := round(v_agreed * (100 - b.founding_percent_off) / 100.0)::integer; end if;
  update private.company_lifecycle set plan_version_id = v_to.id, agreed_monthly_cents = v_agreed, updated_by = auth.uid(), updated_at = now()
   where company_id = v_company;
  update private.subscription_grace set resolved_on = v_today, updated_at = now() where company_id = v_company and resolved_on is null;
  update private.tier_changes set status = 'canceled', cancel_reason = 'The owner confirmed the move to ' || v_to.name || '.', decided_by = auth.uid(), decided_at = now()
   where company_id = v_company and status in ('due', 'scheduled');
  -- The revenue view reads applied plan changes from here (private.agreed_monthly_on). The owner confirmed it: no email.
  insert into private.subscription_events (company_id, kind, period_key, detail, notice_status)
  values (v_company, 'tier_change_applied', 'owner:' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS'),
          jsonb_build_object('to_plan_version_id', v_to.id, 'effective_on', v_today, 'agreed_monthly_cents', v_agreed, 'confirmed_by_owner', true), 'not_needed');
  update private.company_billing set upgrade_plan_key = v_to.plan_key, upgrade_confirmed_at = now(), upgrade_confirmed_by = auth.uid(),
         upgrade_stripe_status = case when stripe_subscription_id is null then 'not_needed' else 'pending' end, updated_at = now()
   where company_id = v_company;
  perform private.log_event('billing.plan_upgrade_confirmed', 'company', v_company,
    format('Plan changed from %s to %s, confirmed by the owner', v_from.name, v_to.name),
    jsonb_build_object('from', v_from.plan_key, 'to', v_to.plan_key, 'agreed_monthly_cents', v_agreed));
  perform private.platform_log('billing_upgrade_confirmed', 'company', v_company::text, v_from.name || ' to ' || v_to.name,
    jsonb_build_object('company_id', v_company, 'from', v_from.plan_key, 'to', v_to.plan_key, 'agreed_monthly_cents', v_agreed,
                       'previous_agreed_monthly_cents', l.agreed_monthly_cents));
  return private.billing_json(v_company, 'owner');
end;
$$;
revoke all on function public.taviron_billing_confirm_upgrade(text) from public, anon;
grant execute on function public.taviron_billing_confirm_upgrade(text) to authenticated;

-- 7. The Taviron team (console) -----------------------------------------------------------------------------------

create or replace function public.platform_billing(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_platform_admin();
  if not exists (select 1 from public.companies c where c.id = p_company) then raise exception 'Company not found.' using errcode = 'P0002'; end if;
  return private.billing_json(p_company, 'admin');
end;
$$;
revoke all on function public.platform_billing(uuid) from public, anon;
grant execute on function public.platform_billing(uuid) to authenticated;

-- Support level (and Admin): the status word of every customer company with a billing state, never amounts or
-- Stripe ids. For the company access desk, so Support knows why a company may be read-only.
create or replace function public.platform_billing_statuses()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_platform_staff();
  return (select coalesce(jsonb_object_agg(c.id, jsonb_build_object('status', private.billing_status(c.id), 'read_only', private.billing_read_only(c.id),
                                                 'grace_ends_at', case when b.payment_failed_at is not null then b.payment_failed_at + private.billing_grace() end)), '{}')
          from public.companies c left join private.company_billing b on b.company_id = c.id left join private.company_lifecycle l on l.company_id = c.id
          where not c.is_demo and (b.company_id is not null or l.company_id is not null));
end;
$$;
revoke all on function public.platform_billing_statuses() from public, anon;
grant execute on function public.platform_billing_statuses() to authenticated;

-- The signed service agreement, as recorded by an Admin (date of signing; never in the future).
create or replace function public.platform_billing_mark_signed(p_company uuid, p_signed_on date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
begin
  perform private.require_platform_admin();
  perform private.require_billable(p_company);
  if p_signed_on is null or p_signed_on > private.company_today(p_company) or p_signed_on < private.company_today(p_company) - 60 then
    raise exception 'Enter the day the agreement was signed (today or in the last 60 days).' using errcode = '22023';
  end if;
  v := private.billing_row(p_company);
  if v.agreement_signed_on is not null then
    raise exception 'The agreement is already recorded as signed on %.', to_char(v.agreement_signed_on, 'Mon FMDD, YYYY') using errcode = 'P0001';
  end if;
  update private.company_billing set agreement_signed_on = p_signed_on, agreement_signed_at = now(), agreement_signed_by = auth.uid(),
         agreement_signed_via = 'console', updated_at = now()
   where company_id = p_company;
  perform private.platform_log('billing_agreement_signed', 'company', p_company::text, 'Signed ' || to_char(p_signed_on, 'Mon FMDD, YYYY'),
    jsonb_build_object('company_id', p_company, 'via', 'console', 'signed_on', p_signed_on));
  perform private.billing_company_log(p_company, 'billing.agreement_signed', 'Service agreement recorded as signed by Taviron', jsonb_build_object('signed_on', p_signed_on));
  return private.billing_json(p_company, 'admin');
end;
$$;
revoke all on function public.platform_billing_mark_signed(uuid, date) from public, anon;
grant execute on function public.platform_billing_mark_signed(uuid, date) to authenticated;

-- Never bill this company (Top Line's beta arrangement, or another written arrangement), with the reason. Audited.
create or replace function public.platform_billing_set_never_bill(p_company uuid, p_never boolean, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_admin uuid;
  v_signed timestamptz;
begin
  v_admin := private.require_platform_admin();
  if not exists (select 1 from public.companies c where c.id = p_company and not c.is_demo) then
    raise exception 'Demo companies are never billed.' using errcode = 'P0001';
  end if;
  -- Billing or not billing a company is a money decision: password entered again in the last 5 minutes (both ways).
  select u.last_sign_in_at into v_signed from auth.users u where u.id = v_admin;
  if v_signed is null or v_signed < now() - interval '5 minutes' then
    raise exception 'Enter your password again to change whether this company is billed.' using errcode = '42501';
  end if;
  if length(v_reason) < 3 then raise exception 'Enter the reason.' using errcode = '22023'; end if;
  v := private.billing_row(p_company);
  update private.company_billing set never_bill = coalesce(p_never, false), never_bill_reason = left(v_reason, 300), updated_at = now() where company_id = p_company;
  perform private.platform_log(case when p_never then 'billing_never_bill_on' else 'billing_never_bill_off' end, 'company', p_company::text, left(v_reason, 300),
    jsonb_build_object('company_id', p_company, 'has_subscription', v.stripe_subscription_id is not null));
  return private.billing_json(p_company, 'admin');
end;
$$;
revoke all on function public.platform_billing_set_never_bill(uuid, boolean, text) from public, anon;
grant execute on function public.platform_billing_set_never_bill(uuid, boolean, text) to authenticated;

-- A founding discount (percent off the plan, applied by Stripe as a coupon on the subscription). Admin only, password
-- entered again in the last 5 minutes; the value lives here and in Stripe, never in site code. Null removes it.
create or replace function public.platform_billing_set_founding(p_company uuid, p_percent numeric)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_admin uuid;
  v_signed timestamptz;
  v private.company_billing;
begin
  v_admin := private.require_platform_admin();
  perform private.require_billable(p_company);
  select u.last_sign_in_at into v_signed from auth.users u where u.id = v_admin;
  if v_signed is null or v_signed < now() - interval '5 minutes' then
    raise exception 'Enter your password again to change a founding price.' using errcode = '42501';
  end if;
  if p_percent is not null and (p_percent <= 0 or p_percent > 100 or p_percent <> round(p_percent, 2)) then
    raise exception 'Enter a discount between 0.01 and 100 percent.' using errcode = '22023';
  end if;
  v := private.billing_row(p_company);
  update private.company_billing set founding_percent_off = p_percent, founding_coupon_id = null, founding_set_at = now(), founding_set_by = v_admin, updated_at = now()
   where company_id = p_company;
  perform private.platform_log(case when p_percent is null then 'billing_founding_removed' else 'billing_founding_set' end, 'company', p_company::text,
    case when p_percent is null then 'Founding discount removed' else 'Founding discount set' end,
    jsonb_build_object('company_id', p_company, 'percent_off', p_percent, 'previous_percent_off', v.founding_percent_off));
  return private.billing_json(p_company, 'admin');
end;
$$;
revoke all on function public.platform_billing_set_founding(uuid, numeric) from public, anon;
grant execute on function public.platform_billing_set_founding(uuid, numeric) to authenticated;

-- Every customer company's billing at a glance: status, plan, agreed and collected (from Stripe webhooks).
create or replace function public.platform_billing_overview()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_month date := date_trunc('month', current_date)::date;
begin
  perform private.require_platform_admin();
  return jsonb_build_object(
    'as_of', now(),
    'companies', (select coalesce(jsonb_agg(x order by x ->> 'name'), '[]') from (
      select jsonb_build_object(
        'id', c.id, 'name', c.name, 'status', private.billing_status(c.id), 'exempt', private.billing_exempt(c.id),
        'read_only', private.billing_read_only(c.id), 'stage', l.stage, 'terms', l.terms, 'plan', v.name,
        'agreed_monthly_cents', l.agreed_monthly_cents, 'founding_percent_off', b.founding_percent_off,
        'subscription_status', coalesce(b.subscription_status, 'none'),
        'payment_failed_at', b.payment_failed_at,
        'collected_this_month_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p where p.company_id = c.id and p.livemode and p.paid_at >= v_month),
        'collected_total_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p where p.company_id = c.id and p.livemode),
        'test_total_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p where p.company_id = c.id and not p.livemode),
        'stripe_mode', b.stripe_mode,
        'duplicate_onboarding_at', b.duplicate_onboarding_at,
        'last_payment_at', b.last_payment_at,
        'next_plan_key', private.billing_next_plan(c.id),
        -- Decision 3: over the plan for 30 days without the owner's yes (the SUB1 run proposed it to the team).
        'upgrade_unconfirmed', exists (select 1 from private.tier_changes t where t.company_id = c.id and t.status = 'due'),
        'upgrade_stripe_failed', b.upgrade_stripe_status = 'failed') as x
      from public.companies c
      left join private.company_lifecycle l on l.company_id = c.id
      left join private.platform_plan_versions v on v.id = l.plan_version_id
      left join private.company_billing b on b.company_id = c.id
      where not c.is_demo and c.classification = 'production' and c.archived_at is null and (l.company_id is not null or b.company_id is not null)) s),
    'totals', (select jsonb_build_object(
        'agreed_live_cents', coalesce(sum(l.agreed_monthly_cents) filter (where l.stage = 'live'), 0),
        'collected_this_month_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p join public.companies c2 on c2.id = p.company_id
                                       where not c2.is_demo and p.livemode and p.paid_at >= v_month),
        'collected_last_month_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p join public.companies c2 on c2.id = p.company_id
                                       where not c2.is_demo and p.livemode and p.paid_at >= (v_month - interval '1 month') and p.paid_at < v_month),
        'test_this_month_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p join public.companies c2 on c2.id = p.company_id
                                  where not c2.is_demo and not p.livemode and p.paid_at >= v_month),
        'payment_failed', count(*) filter (where b.payment_failed_at is not null),
        'read_only', count(*) filter (where private.billing_read_only(c.id)))
      from public.companies c left join private.company_lifecycle l on l.company_id = c.id left join private.company_billing b on b.company_id = c.id
      where not c.is_demo and c.classification = 'production' and c.archived_at is null)
  );
end;
$$;
revoke all on function public.platform_billing_overview() from public, anon;
grant execute on function public.platform_billing_overview() to authenticated;

-- Collected through Stripe, month by month (what the webhook recorded as paid), next to the agreed figures of
-- /admin/revenue. Demo and practice companies never count.
create or replace function public.platform_billing_collected_by_month(p_months integer default 12)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_months integer := coalesce(p_months, 12);
  v_this date := date_trunc('month', current_date)::date;
begin
  perform private.require_platform_admin();
  if v_months < 1 or v_months > 36 then raise exception 'Choose between 1 and 36 months.' using errcode = '22023'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('month', to_char(g, 'YYYY-MM'),
            'collected_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p join public.companies c on c.id = p.company_id
                                where not c.is_demo and c.classification = 'production' and p.livemode and p.paid_at >= g and p.paid_at < g + interval '1 month'),
            'onboarding_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p join public.companies c on c.id = p.company_id
                                 where not c.is_demo and c.classification = 'production' and p.livemode and p.kind = 'onboarding' and p.paid_at >= g and p.paid_at < g + interval '1 month'),
            -- Stripe test mode (Preview): shown labelled "Test", never in the totals.
            'test_cents', (select coalesce(sum(p.amount_paid_cents), 0) from private.billing_payments p join public.companies c on c.id = p.company_id
                           where not c.is_demo and not p.livemode and p.paid_at >= g and p.paid_at < g + interval '1 month'))
          order by g), '[]')
          from generate_series(v_this - make_interval(months => v_months - 1), v_this::timestamp, interval '1 month') g);
end;
$$;
revoke all on function public.platform_billing_collected_by_month(integer) from public, anon;
grant execute on function public.platform_billing_collected_by_month(integer) to authenticated;

-- 8. The service role (server after a Stripe call; the signature-verified webhook) ------------------------------------
-- Every call says which Stripe mode it comes from (p_live: Stripe's livemode). Ids stored from the other mode are
-- treated as none: private.billing_mode_reset clears the Stripe state (never the agreement, the founding percentage or
-- never-bill) before anything is written for the new mode.

create or replace function private.billing_mode_reset(p_company uuid, p_live boolean)
returns private.company_billing language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
  v_mode text := case when p_live then 'live' else 'test' end;
begin
  if p_live is null then raise exception 'The Stripe mode is required.' using errcode = '22023'; end if;
  v := private.billing_row(p_company);
  if v.stripe_mode is null then
    -- Nothing from Stripe stored yet: this mode it is.
    update private.company_billing set stripe_mode = v_mode where company_id = p_company returning * into v;
  elsif v.stripe_mode <> v_mode then
    update private.company_billing
       set stripe_customer_id = null, stripe_subscription_id = null, subscription_status = 'none', price_lookup_key = null,
           billing_starts_at = null, current_period_end = null, cancel_at_period_end = false, onboarding_paid_at = null,
           onboarding_failed_at = null, payment_failed_at = null, open_invoice_url = null, founding_coupon_id = null,
           checkout_session_id = null, checkout_kind = null, duplicate_onboarding_at = null,
           upgrade_stripe_status = case when upgrade_stripe_status in ('pending', 'failed') then 'not_needed' else upgrade_stripe_status end,
           stripe_mode = v_mode, updated_at = now()
     where company_id = p_company
    returning * into v;
    if v_mode = 'live' then
      perform private.platform_log('billing_mode_live', 'company', p_company::text, 'Stripe test records set aside for live billing', jsonb_build_object('company_id', p_company));
    end if;
  end if;
  return v;
end;
$$;
revoke all on function private.billing_mode_reset(uuid, boolean) from public, anon, authenticated;

create or replace function public.billing_service_context(p_company uuid, p_live boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if private.billing_exempt(p_company) is null then perform private.billing_mode_reset(p_company, p_live); end if;
  return private.billing_json(p_company, 'service');
end;
$$;

create or replace function public.billing_service_company_for_customer(p_customer text, p_live boolean)
returns uuid language sql stable security definer set search_path = '' as $$
  select b.company_id from private.company_billing b
  where b.stripe_customer_id = p_customer and b.stripe_mode = case when p_live then 'live' else 'test' end
$$;

create or replace function public.billing_service_set_customer(p_company uuid, p_customer text, p_live boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
begin
  perform private.require_billable(p_company);
  v := private.billing_mode_reset(p_company, p_live);
  if v.stripe_customer_id is not null and v.stripe_customer_id <> p_customer then
    raise exception 'This company already has a different Stripe customer.' using errcode = 'P0001';
  end if;
  update private.company_billing set stripe_customer_id = p_customer, updated_at = now() where company_id = p_company;
end;
$$;

-- The Checkout session the owner was sent to (null clears it): reused while open, expired before a new one.
create or replace function public.billing_service_set_checkout(p_company uuid, p_session text, p_kind text, p_live boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.billing_mode_reset(p_company, p_live);
  update private.company_billing set checkout_session_id = p_session, checkout_kind = case when p_session is null then null else p_kind end, updated_at = now()
   where company_id = p_company;
end;
$$;

-- Webhook idempotency: 'new' (process it), 'done' (already processed: answer 200, do nothing), 'busy' (another
-- delivery is processing it right now: answer 409 so Stripe retries later). A failed or stuck event is retried.
create or replace function public.billing_service_event_begin(p_id text, p_type text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  e private.stripe_events;
begin
  insert into private.stripe_events (id, type) values (p_id, left(p_type, 100)) on conflict (id) do nothing;
  if found then return 'new'; end if;
  select * into e from private.stripe_events where id = p_id for update;
  if e.status = 'done' then return 'done'; end if;
  if e.status = 'processing' and e.started_at > now() - interval '2 minutes' then return 'busy'; end if;
  update private.stripe_events set status = 'processing', attempts = attempts + 1, started_at = now() where id = p_id;
  return 'new';
end;
$$;

create or replace function public.billing_service_event_finish(p_id text, p_ok boolean, p_outcome text, p_company uuid)
returns void language sql security definer set search_path = '' as $$
  update private.stripe_events set status = case when p_ok then 'done' else 'failed' end, outcome = left(coalesce(p_outcome, ''), 300),
         company_id = coalesce(p_company, company_id), finished_at = now()
   where id = p_id;
$$;

-- The onboarding fee was paid through Stripe Checkout (card at once; ACH when the bank debit succeeded). Idempotent per
-- payment. Only a LIVE payment marks the lifecycle's fee paid. A second onboarding payment in the same mode is
-- recorded and flagged for the Taviron team (never refunded automatically). Returns 'recorded', 'duplicate' or 'seen'.
create or replace function public.billing_service_onboarding_paid(p_company uuid, p_ref text, p_amount_cents bigint, p_paid_at timestamptz, p_live boolean)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
  l private.company_lifecycle;
  v_dup boolean;
begin
  v := private.billing_mode_reset(p_company, p_live);
  v_dup := exists (select 1 from private.billing_payments p where p.company_id = p_company and p.kind = 'onboarding' and p.livemode = p_live and p.stripe_ref <> p_ref);
  insert into private.billing_payments (stripe_ref, company_id, kind, amount_paid_cents, paid_at, livemode)
  values (p_ref, p_company, 'onboarding', p_amount_cents, coalesce(p_paid_at, now()), p_live)
  on conflict (stripe_ref) do nothing;
  if not found then return 'seen'; end if;
  update private.company_billing set onboarding_paid_at = coalesce(onboarding_paid_at, p_paid_at, now()), onboarding_failed_at = null,
         duplicate_onboarding_at = case when v_dup then now() else duplicate_onboarding_at end,
         last_payment_at = greatest(coalesce(last_payment_at, '-infinity'), coalesce(p_paid_at, now())), updated_at = now()
   where company_id = p_company;
  if v_dup then
    perform private.platform_log('billing_duplicate_onboarding', 'company', p_company::text, 'A second onboarding fee was paid: check and refund in Stripe',
      jsonb_build_object('company_id', p_company, 'ref', p_ref, 'amount_cents', p_amount_cents, 'live', p_live));
    perform private.billing_company_log(p_company, 'billing.onboarding_paid_twice', 'A second onboarding payment was received; Taviron was told', jsonb_build_object('amount_cents', p_amount_cents));
    return 'duplicate';
  end if;
  if p_live then
    select * into l from private.company_lifecycle where company_id = p_company for update;
    if l.onboarding_fee_status = 'due' then
      update private.company_lifecycle set onboarding_fee_status = 'paid', onboarding_fee_note = left('Paid through Stripe (' || p_ref || ')', 300),
             stage = case when stage = 'fee_due' then 'onboarding' else stage end, updated_at = now()
       where company_id = p_company;
      perform private.platform_log('onboarding_fee_paid', 'company', p_company::text, 'Paid through Stripe', jsonb_build_object('company_id', p_company, 'amount_cents', p_amount_cents, 'stripe', true));
    end if;
  end if;
  perform private.billing_company_log(p_company, 'billing.onboarding_paid', case when p_live then 'Onboarding fee paid' else 'Onboarding fee paid (Stripe test mode)' end,
    jsonb_build_object('amount_cents', p_amount_cents, 'live', p_live));
  return 'recorded';
end;
$$;

create or replace function public.billing_service_onboarding_failed(p_company uuid, p_at timestamptz, p_live boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.billing_mode_reset(p_company, p_live);
  update private.company_billing set onboarding_failed_at = coalesce(p_at, now()), updated_at = now() where company_id = p_company and onboarding_paid_at is null;
  perform private.billing_company_log(p_company, 'billing.onboarding_failed', 'The onboarding payment did not go through', '{}');
end;
$$;

-- The subscription as Stripe has it now (the server reads it from Stripe, so event order does not matter). The ONLY
-- place a failed payment is cleared: when Stripe says the subscription is active or trialing again (decision 2).
create or replace function public.billing_service_sync_subscription(p_company uuid, p jsonb, p_live boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
  v_status text := p ->> 'status';
  v_was_read_only boolean := private.billing_read_only(p_company);
begin
  if v_status is null or v_status not in ('incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'unpaid', 'canceled', 'paused') then
    raise exception 'Unknown subscription status.' using errcode = '22023';
  end if;
  v := private.billing_mode_reset(p_company, p_live);
  if v.stripe_subscription_id is not null and v.stripe_subscription_id <> (p ->> 'id') and v.subscription_status not in ('canceled', 'incomplete_expired') then
    raise exception 'This company already has another live subscription.' using errcode = 'P0001';
  end if;
  update private.company_billing
     set stripe_subscription_id = p ->> 'id', subscription_status = v_status,
         price_lookup_key = coalesce(nullif(p ->> 'lookup_key', ''), price_lookup_key),
         billing_starts_at = coalesce((p ->> 'trial_end')::timestamptz, billing_starts_at),
         current_period_end = (p ->> 'current_period_end')::timestamptz,
         cancel_at_period_end = coalesce((p ->> 'cancel_at_period_end')::boolean, false),
         payment_failed_at = case when v_status in ('active', 'trialing') then null else payment_failed_at end,
         open_invoice_url = case when v_status in ('active', 'trialing') then null else open_invoice_url end,
         -- The Checkout that set up payment is done once a subscription exists.
         checkout_session_id = null, checkout_kind = null,
         stripe_synced_at = now(), updated_at = now()
   where company_id = p_company;
  if v_was_read_only and not private.billing_read_only(p_company) then
    perform private.billing_company_log(p_company, 'billing.read_only_lifted', 'Payment received: full use restored', '{}');
  end if;
  return private.billing_json(p_company, 'service');
end;
$$;

-- A subscription invoice failed (the server checked the invoice is still open and the subscription is not active):
-- the 14 days start at the first failure and do not move on later retries.
create or replace function public.billing_service_invoice_failed(p_company uuid, p_invoice text, p_url text, p_at timestamptz, p_live boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v private.company_billing;
begin
  v := private.billing_mode_reset(p_company, p_live);
  update private.company_billing
     set payment_failed_at = coalesce(payment_failed_at, p_at, now()),
         open_invoice_url = case when p_url ~ '^https://(invoice\.stripe\.com|pay\.stripe\.com|billing\.stripe\.com)/' then p_url else open_invoice_url end,
         updated_at = now()
   where company_id = p_company;
  if v.payment_failed_at is null then
    perform private.billing_company_log(p_company, 'billing.payment_failed', 'A Taviron payment did not go through', jsonb_build_object('invoice', p_invoice));
  end if;
end;
$$;

-- A subscription invoice was paid: recorded once, with its mode ("collected" counts live ones only). Full use comes
-- back through billing_service_sync_subscription, which the webhook calls right after with Stripe's current state.
create or replace function public.billing_service_invoice_paid(p_company uuid, p_invoice text, p_amount_cents bigint, p_paid_at timestamptz, p_live boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.billing_mode_reset(p_company, p_live);
  if p_amount_cents > 0 then
    insert into private.billing_payments (stripe_ref, company_id, kind, amount_paid_cents, paid_at, livemode)
    values (p_invoice, p_company, 'subscription', p_amount_cents, coalesce(p_paid_at, now()), p_live)
    on conflict (stripe_ref) do nothing;
    update private.company_billing set last_payment_at = greatest(coalesce(last_payment_at, '-infinity'), coalesce(p_paid_at, now())), updated_at = now()
     where company_id = p_company;
  end if;
end;
$$;

-- Live companies whose subscription (in this Stripe mode) still waits for its start: go-live came before day 30.
create or replace function public.billing_service_starts_due(p_live boolean)
returns table (company_id uuid, subscription_id text) language sql stable security definer set search_path = '' as $$
  select b.company_id, b.stripe_subscription_id from private.company_billing b
  where b.subscription_status = 'trialing' and b.stripe_subscription_id is not null and b.billing_starts_at > now() + interval '5 minutes'
    and b.stripe_mode = case when p_live then 'live' else 'test' end
    and private.billing_start_on(b.company_id) <= private.company_today(b.company_id)
    and private.billing_exempt(b.company_id) is null
$$;

create or replace function public.billing_service_store_coupon(p_company uuid, p_coupon text, p_percent numeric, p_live boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.billing_mode_reset(p_company, p_live);
  update private.company_billing set founding_coupon_id = p_coupon, updated_at = now()
   where company_id = p_company and founding_percent_off is not distinct from p_percent;
  if not found then raise exception 'The founding discount changed meanwhile; apply it again.' using errcode = 'P0001'; end if;
end;
$$;

create or replace function public.billing_service_upgrade_result(p_company uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_status not in ('applied', 'failed') then raise exception 'Invalid result.' using errcode = '22023'; end if;
  update private.company_billing set upgrade_stripe_status = p_status, updated_at = now() where company_id = p_company and upgrade_stripe_status in ('pending', 'failed');
  if p_status = 'failed' then
    perform private.billing_company_log(p_company, 'billing.upgrade_stripe_failed', 'The plan change could not be sent to Stripe yet; Taviron was told', '{}');
  end if;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.billing_service_context(uuid, boolean)', 'public.billing_service_company_for_customer(text, boolean)', 'public.billing_service_set_customer(uuid, text, boolean)',
    'public.billing_service_set_checkout(uuid, text, text, boolean)',
    'public.billing_service_event_begin(text, text)', 'public.billing_service_event_finish(text, boolean, text, uuid)',
    'public.billing_service_onboarding_paid(uuid, text, bigint, timestamptz, boolean)', 'public.billing_service_onboarding_failed(uuid, timestamptz, boolean)',
    'public.billing_service_sync_subscription(uuid, jsonb, boolean)', 'public.billing_service_invoice_failed(uuid, text, text, timestamptz, boolean)',
    'public.billing_service_invoice_paid(uuid, text, bigint, timestamptz, boolean)', 'public.billing_service_starts_due(boolean)',
    'public.billing_service_store_coupon(uuid, text, numeric, boolean)', 'public.billing_service_upgrade_result(uuid, text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end
$$;
