-- Read-only: when rows were created in one real company, per table and minute (Chicago time). Prints table names,
-- times and counts only, never row contents (the repository and its run logs are public).
-- Used 2026-12-03 to find demo samples a Northfield refresh wrote into Top Line Trucking after a support visit began
-- mid-refresh. Run by .github/workflows/db-audit.yml inside a read-only transaction.
\set ON_ERROR_STOP on
begin transaction read only;
-- The company name comes as a psql variable (-v company=...): the hosted connection pooler drops custom PGOPTIONS.
select set_config('audit.company_name', :'company', true) \gset
do $$
declare
  v_name text := current_setting('audit.company_name');
  v_co uuid;
  v_n int;
  t record;
  r record;
begin
  select count(*) into v_n from public.companies where name = v_name and not is_demo;
  if v_n <> 1 then raise exception 'Expected exactly one real company named %, found %', v_name, v_n; end if;
  select id into v_co from public.companies where name = v_name and not is_demo;
  for t in
    select c.table_name, exists (select 1 from information_schema.columns d where d.table_schema = 'public' and d.table_name = c.table_name and d.column_name = 'created_at') as has_created
      from information_schema.columns c
      join information_schema.tables tt on tt.table_schema = c.table_schema and tt.table_name = c.table_name and tt.table_type = 'BASE TABLE'
     where c.table_schema = 'public' and c.column_name = 'company_id'
     order by c.table_name
  loop
    if t.has_created then
      for r in execute format('select to_char(date_trunc(''minute'', created_at at time zone ''America/Chicago''), ''YYYY-MM-DD HH24:MI'') as m, count(*) as n from public.%I where company_id = $1 group by 1 order by 1', t.table_name) using v_co loop
        raise notice '% | % | %', rpad(t.table_name, 40), r.m, r.n;
      end loop;
    else
      execute format('select count(*) from public.%I where company_id = $1', t.table_name) into v_n using v_co;
      if v_n > 0 then raise notice '% | (no created_at) | %', rpad(t.table_name, 40), v_n; end if;
    end if;
  end loop;
end $$;
rollback;
