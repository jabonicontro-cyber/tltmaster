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
--   expect    the candidate counts a person approved from the inspect output, "table=n,table=n" (dry-run and apply)
--   restore_settings  yes: also put back the portal entitlement, portal settings and payroll settings the samples
--             changed in the window, each only if nobody changed it since; no: leave them
--
-- Only rows that are BOTH created inside the window AND carry the demo sample's own marks are candidates (names ending
-- "(demo)", "Paid time off", "Demo sample" notes, the "(Sample article in a demo company.)" text). Anything outside the
-- expected counts, or any other record pointing at a candidate, stops the run before anything is deleted.
\set ON_ERROR_STOP on
begin;
select set_config('cleanup.company', :'company', true), set_config('cleanup.win_from', :'win_from', true),
       set_config('cleanup.win_to', :'win_to', true), set_config('cleanup.mode', :'mode', true),
       set_config('cleanup.expect', :'expect', true), set_config('cleanup.restore_settings', :'restore_settings', true) \gset
do $$
declare
  v_mode text := current_setting('cleanup.mode');
  v_from timestamptz := current_setting('cleanup.win_from')::timestamptz;
  v_to timestamptz := current_setting('cleanup.win_to')::timestamptz;
  v_co uuid;
  v_n int;
  v_bad int := 0;
  v_seen text;
  v_want text;
  v_before jsonb;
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
  -- Details (yes/no and counts only) to decide how each one goes back to how it was.
  raise notice '--- details';
  raise notice 'portal entitlement: entitled now %, unchanged since the window %',
    (select e.entitled from private.portal_entitlements e where e.company_id = v_co),
    (select e.set_at < v_to from private.portal_entitlements e where e.company_id = v_co);
  raise notice 'portal settings: enabled now %, unchanged since the window %',
    (select s.enabled from public.portal_settings s where s.company_id = v_co),
    (select s.updated_at < v_to from public.portal_settings s where s.company_id = v_co);
  raise notice 'payroll settings: enabled now %, unchanged since the window %, had settings before the window %',
    (select s.enabled from public.payroll_settings s where s.company_id = v_co),
    (select s.updated_at < v_to from public.payroll_settings s where s.company_id = v_co),
    (select bool_or(a.details -> 'before' is not null and jsonb_typeof(a.details -> 'before') = 'object') from public.audit_events a
      where a.company_id = v_co and a.occurred_at >= v_from and a.occurred_at < v_to and a.entity_type = 'payroll_settings');
  for r in select (b.name ilike '%demo%') as demo_name, (b.city = 'Fictional City' and b.region = 'ZZ') as fictional_address,
                  (b.updated_at >= v_to) as edited_since, b.is_default, b.active, count(*) as n
             from public.billing_entities b where b.company_id = v_co and b.created_at >= v_from and b.created_at < v_to
            group by 1, 2, 3, 4, 5 loop
    raise notice 'business created in window: demo name %, fictional address %, edited since %, default %, active % | %',
      r.demo_name, r.fictional_address, r.edited_since, r.is_default, r.active, r.n;
  end loop;
  raise notice 'businesses in the company: % (created in window %)',
    (select count(*) from public.billing_entities where company_id = v_co),
    (select count(*) from public.billing_entities where company_id = v_co and created_at >= v_from and created_at < v_to);

  -- Candidates: created in the window and carrying the sample's marks.
  create temp table cand (tbl text not null, id uuid not null, primary key (tbl, id)) on commit drop;
  -- The samples' businesses carry the fictional address "Fictional City, ZZ" (their name may not end in "(demo)": the
  -- default one takes the company's name). A business someone edited since is theirs now: only untouched ones count.
  insert into cand select 'billing_entities', id from public.billing_entities
    where company_id = v_co and created_at >= v_from and created_at < v_to
      and city = 'Fictional City' and region = 'ZZ' and updated_at < v_to;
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

  -- The counts a person read in the inspect run and approved (psql variable expect, "table=n,..."): any difference stops.
  select string_agg(tbl || '=' || n, ',' order by tbl) into v_seen from (
    select tbl, count(*)::text as n from cand group by tbl
    union all select 'billing_entity_rules', count(*)::text from public.billing_entity_rules
     where company_id = v_co and entity_id in (select id from cand where tbl = 'billing_entities')) x where n <> '0';
  select string_agg(p, ',' order by p) into v_want from unnest(string_to_array(replace(current_setting('cleanup.expect'), ' ', ''), ',')) p where p <> '';
  if v_seen is distinct from v_want then
    raise exception 'The candidates (%) differ from the approved counts (%); nothing was deleted', v_seen, v_want;
  end if;
  if v_bad > 0 then raise exception 'Other records point at the candidates; nothing was deleted'; end if;

  -- Settings the samples changed go back to how they were, each only if nobody changed it since the window.
  if current_setting('cleanup.restore_settings') = 'yes' then
    select a.details -> 'before' into v_before from public.audit_events a
     where a.company_id = v_co and a.occurred_at >= v_from and a.occurred_at < v_to and a.entity_type = 'payroll_settings'
     order by a.occurred_at limit 1;
    if exists (select 1 from public.payroll_settings s where s.company_id = v_co and s.updated_at >= v_from and s.updated_at < v_to) then
      if v_before is null or jsonb_typeof(v_before) <> 'object' then
        delete from public.payroll_settings where company_id = v_co;
      else
        update public.payroll_settings set enabled = coalesce((v_before ->> 'enabled')::boolean, false),
          period_length = v_before ->> 'period_length', period_anchor = (v_before ->> 'period_anchor')::date,
          updated_at = now() where company_id = v_co;
      end if;
      raise notice 'payroll settings: put back';
    else
      raise notice 'payroll settings: not in the window or changed since, left as they are';
    end if;
    delete from public.portal_settings where company_id = v_co and updated_at >= v_from and updated_at < v_to
      and welcome like '%(Demo company: all records are fictional.)%';
    get diagnostics v_n = row_count;
    raise notice 'portal settings: % put back (removed the demo settings)', v_n;
    delete from private.portal_entitlements where company_id = v_co and note = 'Demo company (sample data)' and set_at >= v_from and set_at < v_to;
    get diagnostics v_n = row_count;
    raise notice 'portal entitlement: % put back (portal off, as before)', v_n;
  end if;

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
