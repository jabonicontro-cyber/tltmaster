-- Financial bundle hooks (FIN1 + PT1 + PAY1 merged; 2026-11-28).
--   1. private.money_permissions(): FIN1 (20261120025200) and PAY1 (20261120025700) each rewrote the list with only their
--      own addition, so after both the newest definition (PAY1's) lacked costs.view / costs.manage. It is now the union,
--      the same list as src/lib/permissions.ts MONEY_PERMISSIONS (tests/db/money-two-step.test.ts). costs.* stayed
--      money in between through private.is_money_permission's costs.% prefix rule (20261120025200), which is unchanged.
--   2. private.pit_costs_ok() (PT1's placeholder, billing.view) becomes FIN1's "Costs and profit" (costs.view): who may
--      see and record pit prices, the load's actual material cost (PT1 decision 4). The app's mirror is canSeePitCosts()
--      in src/lib/tickets/pit.ts.
-- Additive (two function bodies). Works with the code before it (the pit page asks the database, which decides).
-- Reversible: supabase/rollbacks/20261120026000_fin_bundle_hooks.down.sql

create or replace function private.money_permissions()
returns text[] language sql immutable set search_path = '' as $$
  select array[
    'billing.view', 'billing.manage', 'accounting.view', 'payroll.manage', 'employees.compensation',
    'pricing.edit', 'pricing.override', 'maintenance.costs', 'audit.view',
    -- Company settings set the default sales tax rate; user management can hand any of these to any account.
    'settings.manage', 'users.manage',
    -- Costs, markups and profit (FIN1, 20261120025200).
    'costs.view', 'costs.manage',
    -- Taviron's own bill (PAY1, 20261120025700).
    'taviron_billing.manage'
  ]::text[]
$$;
revoke all on function private.money_permissions() from public, anon, authenticated;

-- PT1 decision 4 with FIN1: pit prices only with Costs and profit. Every read and write of pit prices goes through it.
create or replace function private.pit_costs_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_permission('costs.view');
$$;
-- Read by the row policy of pit_ticket_prices, so signed-in people may call it (it only answers about the caller).
revoke all on function private.pit_costs_ok() from public, anon;
grant execute on function private.pit_costs_ok() to authenticated;
