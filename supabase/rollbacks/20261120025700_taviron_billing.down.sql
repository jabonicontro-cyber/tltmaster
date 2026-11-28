-- Rollback of 20261120025700_taviron_billing (not a migration; run by hand after a backup, and after
-- 20261120025710_billing_read_only.down.sql). DESTRUCTIVE for billing records: removes the Stripe ids, statuses,
-- processed webhook events and the payments Stripe reported. Stripe itself keeps the customers, subscriptions and
-- invoices (cancel them there if billing is being turned off). The lifecycle (plans, agreed amounts, onboarding fee
-- status) is untouched, including changes billing made to it. Restores the earlier money permission list and removes
-- the owner-only permission taviron_billing.manage.
begin;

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
    'public.billing_service_store_coupon(uuid, text, numeric, boolean)', 'public.billing_service_upgrade_result(uuid, text)',
    'private.billing_mode_reset(uuid, boolean)',
    'public.platform_billing_collected_by_month(integer)', 'public.platform_billing_overview()',
    'public.platform_billing_set_founding(uuid, numeric)', 'public.platform_billing_set_never_bill(uuid, boolean, text)',
    'public.platform_billing_mark_signed(uuid, date)', 'public.platform_billing_statuses()', 'public.platform_billing(uuid)',
    'public.taviron_billing_confirm_upgrade(text)', 'public.taviron_billing_begin(text)', 'public.taviron_billing_accept_agreement(text)',
    'public.taviron_billing()', 'private.require_billable(uuid)', 'private.require_billing_owner()', 'private.billing_company_log(uuid, text, text, jsonb)',
    'private.billing_json(uuid, text)', 'private.billing_next_plan(uuid)', 'private.billing_status(uuid)', 'private.billing_read_only(uuid)',
    'private.billing_row(uuid)', 'private.company_day_start(uuid, date)', 'private.billing_start_on(uuid)', 'private.billing_exempt(uuid)',
    'private.billing_grace()'] loop
    execute format('drop function if exists %s', f);
  end loop;
end
$$;

drop table if exists private.billing_payments;
drop table if exists private.stripe_events;
drop table if exists private.company_billing;

drop trigger if exists role_permissions_taviron_billing_guard on public.role_permissions;
drop function if exists private.taviron_billing_permission_guard();
delete from public.role_permissions where permission = 'taviron_billing.manage';
delete from public.role_permission_defaults where permission = 'taviron_billing.manage';
delete from public.permissions where code = 'taviron_billing.manage';

-- The money permission list as 20261120018000 left it.
create or replace function private.money_permissions()
returns text[] language sql immutable set search_path = '' as $$
  select array[
    'billing.view', 'billing.manage', 'accounting.view', 'payroll.manage', 'employees.compensation',
    'pricing.edit', 'pricing.override', 'maintenance.costs', 'audit.view',
    -- Company settings set the default sales tax rate; user management can hand any of these to any account.
    'settings.manage', 'users.manage'
  ]::text[]
$$;
revoke all on function private.money_permissions() from public, anon, authenticated;

commit;
