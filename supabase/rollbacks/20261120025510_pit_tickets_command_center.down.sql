-- Rollback of 20261120025510_pit_tickets_command_center (PT1). Run with psql -v ON_ERROR_STOP=1 -1 -f, before the
-- rollback of 20261120025500. The Command Center loses the "Hauled but not ticketed" kind; each function gets back its
-- text without the pit additions (whatever else was added to it since stays). Assignments and hidden marks of pit items
-- end (they point at an item that no longer exists). No other rows change.
begin;

do $$
declare
  r record;
  v_def text;
  v_new text;
begin
  for r in select * from (values
      ('private.operational_exceptions_all(uuid)'::regprocedure,
       E'\\n\\n  -- Hauled but not ticketed \\(PT1, 20261120025510\\).*?\\n  end if;\\n(end;\\s*\\$function\\$)',
       E'\n\\1'),
      ('private.visible_exception_kinds()'::regprocedure, E', ''pit_not_ticketed''\\]\\) k', E']) k'),
      ('public.exception_assignee_options()'::regprocedure, E', ''pit_not_ticketed''\\]\\) kind', E']) kind'),
      ('private.exception_visible(text)'::regprocedure, E'\\n    when ''pit_not_ticketed'' +then private.has_permission\\(''tickets.review''\\)', ''),
      ('private.exception_resolve_permission(text)'::regprocedure, E'\\n    when ''pit_not_ticketed'' +then ''tickets.review''', '')) as t(fn, pattern, replacement)
  loop
    v_def := pg_get_functiondef(r.fn);
    if (select count(*) from regexp_matches(v_def, r.pattern, 'g')) <> 1 then
      raise exception 'The text of % is not as expected; nothing was rolled back.', r.fn;
    end if;
    v_new := regexp_replace(v_def, r.pattern, r.replacement);
    if v_new like '%pit_not_ticketed%' then
      raise exception 'The pit kind is still in %; nothing was rolled back.', r.fn;
    end if;
    execute v_new;
  end loop;
end;
$$;

update public.exception_assignments set ended_at = now() where exception_key like 'pit_not_ticketed:%' and ended_at is null;
delete from public.exception_dismissals where exception_key like 'pit_not_ticketed:%';

notify pgrst, 'reload schema';

commit;
