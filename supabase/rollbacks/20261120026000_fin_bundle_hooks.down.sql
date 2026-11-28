-- Rollback of 20261120026000_fin_bundle_hooks. Run with psql -v ON_ERROR_STOP=1 -1 -f.
-- Restores the definitions before it: private.money_permissions() as 20261120025700 left it (costs.* still money through
-- private.is_money_permission's costs.% prefix) and private.pit_costs_ok() as 20261120025500 (billing.view).
-- Roll back together with the app's MONEY_PERMISSIONS / canSeePitCosts() change, or tests/db/money-two-step.test.ts
-- reports the difference.
begin;

create or replace function private.money_permissions()
returns text[] language sql immutable set search_path = '' as $$
  select array[
    'billing.view', 'billing.manage', 'accounting.view', 'payroll.manage', 'employees.compensation',
    'pricing.edit', 'pricing.override', 'maintenance.costs', 'audit.view',
    'settings.manage', 'users.manage',
    'taviron_billing.manage'
  ]::text[]
$$;
revoke all on function private.money_permissions() from public, anon, authenticated;

create or replace function private.pit_costs_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_permission('billing.view');
$$;
revoke all on function private.pit_costs_ok() from public, anon;
grant execute on function private.pit_costs_ok() to authenticated;

commit;
