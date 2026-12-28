-- Removes the demo samples a Northfield demo refresh wrote into one real company (incident 2026-12-02, fixed in code by
-- 7ca36bb: a support visit began mid-refresh, so the refresh's requests resolved to the visited company). Owner approved
-- the removal on 2026-12-28. Prints table names and counts only, never row contents (the repository and its run logs
-- are public). Run by .github/workflows/db-demo-leak-cleanup.yml.
--
-- psql variables:
--   company   exact name of the real company
--   win_from  start of the refresh window (timestamptz, inclusive)
--   win_to    end of the refresh window (timestamptz, exclusive)
--   mode      inspect (read only: what the window changed, from the history log) | dry-run (delete, then roll back) |
--             apply (delete and commit; the workflow takes an encrypted backup first)
--
-- Only rows that are BOTH created inside the window AND carry the demo sample's own marks are candidates (names ending
-- "(demo)", "Paid time off", "Demo sample" notes, the "(Sample article in a demo company.)" text). Anything outside the
-- expected counts, or any other record pointing at a candidate, stops the run before anything is deleted.
\set ON_ERROR_STOP on
begin;
select set_config('cleanup.company', :'company', true), set_config('cleanup.win_from', :'win_from', true),
       set_config('cleanup.win_to', :'win_to', true), set_config('cleanup.mode', :'mode', true) \gset
do $$
declare
  v_mode text := current_setting('cleanup.mode');
  v_from timestamptz := current_setting('cleanup.win_from')::timestamptz;
  v_to timestamptz := current_setting('cleanup.win_to')::timestamptz;
  v_co uuid;
  v_n int;
  v_bad int := 0;
  r record;
  fk record;
begin
  if v_mode not in ('inspect', 'dry-run', 'apply') then raise exception 'mode must be inspect, dry-run or apply'; end if;
  if v_to <= v_from or v_to - v_from > interval '10 minutes' then raise exception 'The window must be under 10 minutes'; end if;
  select count(*) into v_n from public.companies where name = current_setting('cleanup.company') and not is_demo;
  if v_n <> 1 then raise exception 'Expected exactly one real company with that name, found %', v_n; end if;
  select id into v_co from public.companies where name = current_setting('cleanup.company') and not is_demo;

  -- What the history log recorded for this company in the window (inserts and changes alike).
  raise notice '--- history log in the window (entity | action | count)';
  for r in select entity_type, action, count(*) as n from public.audit_events
            where company_id = v_co and occurred_at >= v_from and occurred_at < v_to group by 1, 2 order by 1, 2 loop
    raise notice '% | % | %', rpad(r.entity_type, 32), rpad(r.action, 12), r.n;
  end loop;
  raise notice '--- settings the samples may have changed';
  raise notice 'portal entitlement set in window by the demo samples: %',
    exists (select 1 from private.portal_entitlements e where e.company_id = v_co and e.note = 'Demo company (sample data)');
  raise notice 'portal settings carry the demo welcome text: %',
    exists (select 1 from public.portal_settings s where s.company_id = v_co and s.welcome like '%(Demo company: all records are fictional.)%');
  raise notice 'payroll settings changed in window: %',
    exists (select 1 from public.payroll_settings s where s.company_id = v_co and s.updated_at >= v_from and s.updated_at < v_to);

  -- Candidates: created in the window and carrying the sample's marks.
  create temp table cand (tbl text not null, id uuid not null, primary key (tbl, id)) on commit drop;
  insert into cand select 'billing_entities', id from public.billing_entities
    where company_id = v_co and created_at >= v_from and created_at < v_to and name like '%(demo)';
  insert into cand select 'pto_banks', id from public.pto_banks
    where company_id = v_co and created_at >= v_from and created_at < v_to and name = 'Paid time off';
  insert into cand select 'pto_policies', p.id from public.pto_policies p
    where p.company_id = v_co and p.created_at >= v_from and p.created_at < v_to and p.bank_id in (select id from cand where tbl = 'pto_banks');
  insert into cand select 'pay_rule_versions', id from public.pay_rule_versions
    where company_id = v_co and created_at >= v_from and created_at < v_to;
  insert into cand select 'pay_rules', id from public.pay_rules
    where company_id = v_co and created_at >= v_from and created_at < v_to and id in (select rule_id from public.pay_rule_versions where id in (select id from cand where tbl = 'pay_rule_versions'));
  insert into cand select 'payroll_periods', id from public.payroll_periods
    where company_id = v_co and created_at >= v_from and created_at < v_to;
  insert into cand select 'portal_help_articles', id from public.portal_help_articles
    where company_id = v_co and created_at >= v_from and created_at < v_to and body like '%(Sample article in a demo company.)%';
  -- Rows hanging off the candidates that the samples themselves wrote.
  insert into cand select 'pto_ledger', id from public.pto_ledger
    where company_id = v_co and bank_id in (select id from cand where tbl = 'pto_banks') and created_at >= v_from and created_at < v_to;
  insert into cand select 'payroll_entries', id from public.payroll_entries
    where company_id = v_co and period_id in (select id from cand where tbl = 'payroll_periods') and calculated_at >= v_from and calculated_at < v_to;
  select count(*) into v_n from public.billing_entity_rules where company_id = v_co and entity_id in (select id from cand where tbl = 'billing_entities');

  raise notice '--- candidates (table | count)';
  for r in select tbl, count(*) as n from cand group by 1 order by 1 loop
    raise notice '% | %', rpad(r.tbl, 32), r.n;
  end loop;
  raise notice '% | % (pointing at the candidate businesses)', rpad('billing_entity_rules', 32), v_n;

  -- Any other record pointing at a candidate (every single-column foreign key in public).
  raise notice '--- other records pointing at candidates (table.column -> table | count)';
  for fk in
    select cl.relname as src, a.attname as col, rc.relname as dst
      from pg_constraint c
      join pg_class cl on cl.oid = c.conrelid join pg_namespace ns on ns.oid = cl.relnamespace
      join pg_class rc on rc.oid = c.confrelid join pg_namespace rns on rns.oid = rc.relnamespace
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
     where c.contype = 'f' and array_length(c.conkey, 1) = 1 and ns.nspname = 'public' and rns.nspname = 'public'
       and rc.relname in (select distinct tbl from cand) and cl.relname <> 'billing_entity_rules'
  loop
    if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = fk.src and column_name = 'id') then
      execute format('select count(*) from public.%I t where t.%I in (select id from cand where tbl = $1) and not exists (select 1 from cand c where c.tbl = $2 and c.id = t.id)', fk.src, fk.col)
        into v_n using fk.dst, fk.src;
    else
      execute format('select count(*) from public.%I t where t.%I in (select id from cand where tbl = $1)', fk.src, fk.col) into v_n using fk.dst;
    end if;
    if v_n > 0 then
      raise notice '%.% -> % | %', fk.src, fk.col, fk.dst, v_n;
      v_bad := v_bad + v_n;
    end if;
  end loop;
  if v_bad = 0 then raise notice '(none)'; end if;

  if v_mode = 'inspect' then raise notice 'inspect: nothing changed'; return; end if;

  -- Expected from the read-only audit of 2026-12-03.
  if (select count(*) from cand where tbl = 'billing_entities') <> 2 or (select count(*) from cand where tbl = 'pto_banks') <> 1
     or (select count(*) from cand where tbl = 'pto_policies') <> 1 or (select count(*) from cand where tbl = 'pay_rules') <> 1
     or (select count(*) from cand where tbl = 'pay_rule_versions') <> 1 or (select count(*) from cand where tbl = 'payroll_periods') <> 1
     or (select count(*) from cand where tbl = 'portal_help_articles') <> 3 then
    raise exception 'The candidates differ from the 2026-12-03 audit; nothing was deleted';
  end if;
  if v_bad > 0 then raise exception 'Other records point at the candidates; nothing was deleted'; end if;

  delete from public.payroll_entries where id in (select id from cand where tbl = 'payroll_entries');
  delete from public.pto_ledger where id in (select id from cand where tbl = 'pto_ledger');
  delete from public.billing_entity_rules where company_id = v_co and entity_id in (select id from cand where tbl = 'billing_entities');
  delete from public.payroll_periods where id in (select id from cand where tbl = 'payroll_periods');
  delete from public.pay_rule_versions where id in (select id from cand where tbl = 'pay_rule_versions');
  delete from public.pay_rules where id in (select id from cand where tbl = 'pay_rules');
  delete from public.pto_policies where id in (select id from cand where tbl = 'pto_policies');
  delete from public.pto_banks where id in (select id from cand where tbl = 'pto_banks');
  delete from public.billing_entities where id in (select id from cand where tbl = 'billing_entities');
  delete from public.portal_help_articles where id in (select id from cand where tbl = 'portal_help_articles');
  raise notice '%: deleted the candidates above', v_mode;
end $$;
select current_setting('cleanup.mode') = 'apply' as do_commit \gset
\if :do_commit
commit;
\echo 'committed'
\else
rollback;
\echo 'rolled back: nothing changed'
\endif
