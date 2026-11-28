-- =============================================================================
-- "Costs and profit" permission (FIN1 decision 1, owner 2026-11-28; CLAUDE.md "Security first, above all for financial
-- data").
--
-- Owner: "costs, markups, margins and profit are shown only with it, on the server and in the database; dispatchers and
-- drivers never see costs; people who make quotes still get the calculated price without the cost or markup behind it."
--
--   * costs.view    "Costs and profit": see material costs, markups, cost rates, fuel cost, margins and profit.
--   * costs.manage  change material costs, markups, cost rates and the fuel price / miles per gallon. Only together
--                   with costs.view (nobody edits a figure they may not see) and never during a Taviron support visit
--                   (a money decision stays with the company's own people, as for confirming a typed price, M1).
--   Both: owners by default (new companies and every existing company); an owner can grant them to other roles in
--   Settings -> Roles and permissions. Both are money permissions (two-step verification required, no QR or face
--   sign-in; private.money_permissions(), src/lib/permissions.ts MONEY_PERMISSIONS). The outside accountant's role can
--   never hold them (private.accountant_permissions_guard allows only accounting.view and billing.view).
--
-- What moves behind costs.view (until now billing.view, which the office holds): the company's cost rates
-- (company_cost_rates, B104/B113), so the profit report, the most profitable customers, the what-if planner, the cost
-- per load in quote pricing help and Smart Dispatch's cost per empty mile. Changing those rates moves from
-- billing.manage to costs.manage. The office keeps billing; it no longer sees costs unless an owner grants them.
--
-- History: audit entries about costs (actions costs.* and the earlier cost_rates.*) carry the figures, so they are
-- readable only with costs.view, also for people with the full audit log (audit.view).
--
--   private.costs_ok()            costs.view (one-time filter inside policies and functions)
--   private.require_costs_view()  refuses without costs.view; returns the company
--   private.require_costs_manage() refuses without costs.view + costs.manage, or during a support visit
--   private.cost_audit_action(t)  whether an audit action carries costs
-- Reversible: supabase/rollbacks/20261120025200_costs_permission.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The permissions and their defaults
-- -----------------------------------------------------------------------------
insert into public.permissions (code, category, description) values
  ('costs.view', 'Costs and profit', 'Costs and profit: see material costs, markups, cost rates, fuel cost, margins and profit'),
  ('costs.manage', 'Costs and profit', 'Change material costs, markups, cost rates and fuel prices (together with Costs and profit)')
on conflict (code) do nothing;

insert into public.role_permission_defaults (role, permission) values
  ('owner', 'costs.view'),
  ('owner', 'costs.manage')
on conflict do nothing;

insert into public.role_permissions (company_id, role, permission)
select c.id, 'owner'::public.app_role, p.code
  from public.companies c
 cross join (values ('costs.view'), ('costs.manage')) as p(code)
on conflict do nothing;

-- Money permissions (SEC4): the same list as src/lib/permissions.ts MONEY_PERMISSIONS.
create or replace function private.money_permissions()
returns text[] language sql immutable set search_path = '' as $$
  select array[
    'billing.view', 'billing.manage', 'accounting.view', 'payroll.manage', 'employees.compensation',
    'pricing.edit', 'pricing.override', 'maintenance.costs', 'audit.view',
    -- Company settings set the default sales tax rate; user management can hand any of these to any account.
    'settings.manage', 'users.manage',
    -- Costs, markups and profit (FIN1, 20261120025200).
    'costs.view', 'costs.manage'
  ]::text[]
$$;
revoke all on function private.money_permissions() from public, anon, authenticated;

-- Every costs.* permission counts as money, like billing.* and pricing.* (including future ones), so the two-step rule
-- holds even if a later migration rewrites the list above without them. Latest definition before this: 20261120018000.
create or replace function private.is_money_permission(p_permission text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_permission like 'billing.%' or p_permission like 'pricing.%' or p_permission like 'costs.%'
                  or p_permission = any (private.money_permissions()), false);
$$;
revoke all on function private.is_money_permission(text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. The helpers
-- -----------------------------------------------------------------------------
create or replace function private.costs_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_permission('costs.view');
$$;
revoke all on function private.costs_ok() from public, anon, authenticated;
-- Row-level security policies call it as the reading person (it answers only for the caller's own permissions).
grant execute on function private.costs_ok() to authenticated;

create or replace function private.require_costs_view()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  if not private.has_permission('costs.view') then
    raise exception 'You do not have permission to perform this action (costs.view).' using errcode = '42501';
  end if;
  return v_company;
end;
$$;
revoke all on function private.require_costs_view() from public, anon, authenticated;

create or replace function private.require_costs_manage()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_company();
begin
  if private.support_company() is not null then
    raise exception 'Costs, markups and fuel prices are changed by the company''s own people, not during a Taviron support visit.' using errcode = '42501';
  end if;
  if not (private.has_permission('costs.view') and private.has_permission('costs.manage')) then
    raise exception 'You do not have permission to perform this action (costs.manage).' using errcode = '42501';
  end if;
  return v_company;
end;
$$;
revoke all on function private.require_costs_manage() from public, anon, authenticated;

create or replace function private.cost_audit_action(p_action text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_action like 'costs.%' or p_action like 'cost_rates.%', false);
$$;
revoke all on function private.cost_audit_action(text) from public, anon, authenticated;
-- Policies call it as the reading person: execute is needed, it reads nothing.
grant execute on function private.cost_audit_action(text) to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Cost rates (B104, B113) behind costs.view / costs.manage
-- -----------------------------------------------------------------------------
drop policy if exists company_cost_rates_read on public.company_cost_rates;
create policy company_cost_rates_read on public.company_cost_rates for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.costs_ok()));

-- set_cost_rates and set_empty_mile_cost: only their permission line changes (patched from the installed definition).
do $$
declare
  v_fn regprocedure;
  v_def text;
  v_old constant text := 'perform private.require_permission(''billing.manage'');';
  v_new constant text := 'perform private.require_costs_manage();';
begin
  foreach v_fn in array array['public.set_cost_rates(integer, integer, integer)'::regprocedure, 'public.set_empty_mile_cost(integer)'::regprocedure] loop
    v_def := pg_get_functiondef(v_fn);
    if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
      raise exception '% does not have exactly one billing.manage line to replace', v_fn;
    end if;
    execute replace(v_def, v_old, v_new);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. History: cost entries only with costs.view
-- -----------------------------------------------------------------------------
drop policy if exists audit_read on public.audit_events;
create policy audit_read on public.audit_events for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('audit.view'))
         and (not private.cost_audit_action(action) or (select private.costs_ok())));

notify pgrst, 'reload schema';

-- -----------------------------------------------------------------------------
-- Verification
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from public.companies c where not exists (
       select 1 from public.role_permissions rp where rp.company_id = c.id and rp.role = 'owner' and rp.permission = 'costs.view')) then
    raise exception 'Every company''s owner role should hold costs.view';
  end if;
  if exists (select 1 from public.role_permissions where permission like 'costs.%' and role <> 'owner') then
    raise exception 'costs.* should be granted to owners only by this migration';
  end if;
  if position('require_costs_manage' in pg_get_functiondef('public.set_cost_rates(integer, integer, integer)'::regprocedure)) = 0
     or position('require_costs_manage' in pg_get_functiondef('public.set_empty_mile_cost(integer)'::regprocedure)) = 0 then
    raise exception 'Cost rate functions were not switched to costs.manage';
  end if;
  if not ('costs.view' = any (private.money_permissions())) then
    raise exception 'costs.view is not a money permission';
  end if;
end;
$$;
