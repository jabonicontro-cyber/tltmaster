-- Rollback of 20261120025430_export_costs (FIN1): the data download returns to its tables and functions of
-- 20261120024500 (no costs, markups or fuel figures). Run before the rollbacks of 025420 .. 025200.
begin;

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
    'time_off_requests', 'pto_ledger'
  ]::text[]
$$;
revoke all on function private.data_export_tables() from public, anon, authenticated;

create or replace function public.data_export_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.data_export_company();
  v_counts jsonb := '{}'::jsonb;
  v_table text;
  v_n bigint;
begin
  foreach v_table in array private.data_export_tables() loop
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

drop function if exists private.data_export_cost_table(text);
notify pgrst, 'reload schema';
commit;
