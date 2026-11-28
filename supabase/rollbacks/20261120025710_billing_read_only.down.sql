-- Rollback of 20261120025710_billing_read_only (not a migration; run by hand after a backup). Removes the read-only
-- guard from every company table and its functions: a company with an unpaid bill can work normally again. No rows
-- change. The billing records of 20261120025700 stay.
begin;

do $$
declare
  t text;
begin
  for t in select c.relname from pg_trigger g join pg_class c on c.oid = g.tgrelid join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and g.tgname = 'a_billing_read_only' order by c.relname loop
    execute format('drop trigger if exists a_billing_read_only on public.%I', t);
  end loop;
end
$$;
drop function if exists public.company_billing_notice();
drop function if exists private.billing_guard_attach();
drop function if exists private.billing_write_guard();
drop function if exists private.billing_drives_for(uuid);
drop function if exists private.billing_only_changed(jsonb, jsonb, text[]);
drop function if exists private.billing_open_table(text);
drop function if exists private.billing_open_path(text);

commit;
