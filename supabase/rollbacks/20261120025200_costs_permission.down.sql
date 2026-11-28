-- Rollback of 20261120025200_costs_permission (FIN1): cost rates return to billing.view / billing.manage, the audit
-- policy loses its cost filter, the money list loses costs.*, and the two permissions leave the catalog (their grants go
-- with them through the foreign keys). Run after the later FIN1 rollbacks (025420 .. 025300), which use the helpers.
begin;

drop policy if exists audit_read on public.audit_events;
create policy audit_read on public.audit_events for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('audit.view')));

drop policy if exists company_cost_rates_read on public.company_cost_rates;
create policy company_cost_rates_read on public.company_cost_rates for select to authenticated
  using (company_id = (select private.current_company_id()) and (select private.has_permission('billing.view')));

do $$
declare
  v_fn regprocedure;
  v_def text;
begin
  foreach v_fn in array array['public.set_cost_rates(integer, integer, integer)'::regprocedure, 'public.set_empty_mile_cost(integer)'::regprocedure] loop
    v_def := pg_get_functiondef(v_fn);
    if position('perform private.require_costs_manage();' in v_def) > 0 then
      execute replace(v_def, 'perform private.require_costs_manage();', 'perform private.require_permission(''billing.manage'');');
    end if;
  end loop;
end;
$$;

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

-- As in 20261120018000_money_two_step.sql:
create or replace function private.is_money_permission(p_permission text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_permission like 'billing.%' or p_permission like 'pricing.%' or p_permission = any (private.money_permissions()), false);
$$;
revoke all on function private.is_money_permission(text) from public, anon, authenticated;

drop function if exists private.cost_audit_action(text);
drop function if exists private.require_costs_manage();
drop function if exists private.require_costs_view();
drop function if exists private.costs_ok();

delete from public.role_permissions where permission in ('costs.view', 'costs.manage');
delete from public.role_permission_defaults where permission in ('costs.view', 'costs.manage');
delete from public.permissions where code in ('costs.view', 'costs.manage');

notify pgrst, 'reload schema';
commit;
