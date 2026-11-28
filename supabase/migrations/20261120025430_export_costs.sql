-- =============================================================================
-- "Download all your data" (EX1, 20261120024500) includes costs, markups and fuel figures (FIN1), only with Costs and
-- profit.
--
-- The export is the owner's (an active owner membership, aal2, never a support visit, billing.view). The owner role holds
-- costs.view by default, so the owner's download now also has material_costs, markup_entries, fuel_price_entries and
-- truck_mpg_entries (every entry, removed ones included: the history). An owner whose role no longer holds costs.view
-- gets every other spreadsheet as before and not these four: data_export_summary leaves them out and data_export_rows
-- refuses them (42501). company_cost_rates (one row per company, no id) is not part of the export, as before.
--
-- How the functions change: data_export_tables() lists the four tables; data_export_summary and data_export_rows are
-- the definitions of 20261120024500 plus the costs check. Nothing else changes.
-- Reversible: supabase/rollbacks/20261120025430_export_costs.down.sql
-- =============================================================================

create or replace function private.data_export_tables()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array[
    'customers', 'customer_contacts', 'customer_sites', 'materials', 'charge_items', 'price_lists', 'price_list_entries',
    'quotes', 'quote_lines', 'orders', 'order_lines', 'order_stops', 'order_loads', 'dispatch_assignments',
    'delivery_tickets', 'ticket_attachments', 'order_documents', 'invoices', 'invoice_orders', 'invoice_payments',
    'customer_payments', 'ticket_payment_applications', 'trucks', 'trailers', 'drivers', 'driver_qualifications',
    'haulers', 'employees', 'company_memberships', 'work_orders', 'work_order_tasks', 'fuel_purchases',
    'time_off_requests', 'pto_ledger',
    -- FIN1 (20261120025300, 20261120025400): only with Costs and profit (private.data_export_cost_table).
    'material_costs', 'markup_entries', 'fuel_price_entries', 'truck_mpg_entries'
  ]::text[]
$$;
revoke all on function private.data_export_tables() from public, anon, authenticated;

create or replace function private.data_export_cost_table(p_table text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_table = any (array['material_costs', 'markup_entries', 'fuel_price_entries', 'truck_mpg_entries']), false);
$$;
revoke all on function private.data_export_cost_table(text) from public, anon, authenticated;

create or replace function public.data_export_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.data_export_company();
  v_costs boolean := private.costs_ok();
  v_counts jsonb := '{}'::jsonb;
  v_table text;
  v_n bigint;
begin
  foreach v_table in array private.data_export_tables() loop
    continue when private.data_export_cost_table(v_table) and not v_costs;
    execute format('select count(*) from public.%I where company_id = $1', v_table) into v_n using v_company;
    v_counts := v_counts || jsonb_build_object(v_table, v_n);
  end loop;
  return jsonb_build_object(
    'counts', v_counts,
    'files', (select count(*) from public.ticket_attachments a where a.company_id = v_company and a.uploaded_at is not null and a.discarded_at is null)
           + (select count(*) from public.order_documents d where d.company_id = v_company and d.removed_at is null));
end;
$$;
revoke all on function public.data_export_summary() from public, anon;
grant execute on function public.data_export_summary() to authenticated;

create or replace function public.data_export_rows(p_table text, p_after uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.data_export_company();
  v_rows jsonb;
  v_columns jsonb;
begin
  if p_table is null or not (p_table = any (private.data_export_tables())) then
    raise exception 'That is not part of the data download.' using errcode = '22023';
  end if;
  if private.data_export_cost_table(p_table) and not private.costs_ok() then
    raise exception 'Costs and markups are part of the download only with Costs and profit.' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(a.attname order by a.attnum), '[]'::jsonb) into v_columns
    from pg_attribute a
   where a.attrelid = ('public.' || quote_ident(p_table))::regclass and a.attnum > 0 and not a.attisdropped;
  execute format(
    'select coalesce(jsonb_agg(to_jsonb(t) order by t.id), ''[]''::jsonb)
       from (select * from public.%I x where x.company_id = $1 and ($2::uuid is null or x.id > $2) order by x.id limit 1000) t',
    p_table) into v_rows using v_company, p_after;
  return jsonb_build_object('columns', v_columns, 'rows', v_rows);
end;
$$;
revoke all on function public.data_export_rows(text, uuid) from public, anon;
grant execute on function public.data_export_rows(text, uuid) to authenticated;

notify pgrst, 'reload schema';
