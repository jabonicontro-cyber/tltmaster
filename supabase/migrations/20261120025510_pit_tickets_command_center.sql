-- =============================================================================
-- Command Center: "Hauled but not ticketed" (PT1, owner decisions 2026-11-28; master plan §12).
--
-- A new attention kind, pit_not_ticketed, following the existing item rules (docs/IMPLEMENTATION_PLAN.md §5f): derived on
-- every read from the records (private.pit_ticket_states, 20261120025500), never stored; one item per underlying issue,
-- here one per pit with pit tickets nobody has a ticket for (key pit_not_ticketed:<location>), with the count and the
-- oldest and newest dates; priority 3 (normal: hauling to bill or to explain, never a safety issue); seen and resolved
-- by tickets.review (the people who match pit tickets); it goes when every such pit ticket has a ticket (entered,
-- confirmed) or is marked "Not ours". No new dismissal: the usual per-person hiding of normal items applies.
--
-- Each function is changed by a pattern on its current text (so the change composes with other additions to the same
-- lists), and the migration stops, changing nothing, if a pattern is not found exactly once:
--   * private.operational_exceptions_all: the new block, added at the end (computed only for someone with tickets.review,
--     so the Command Center of everyone else does no pit matching).
--   * private.visible_exception_kinds, public.exception_assignee_options: the kind added to their kind lists.
--   * private.exception_visible: tickets.review. private.exception_resolve_permission: tickets.review.
-- Functions only; no rows change. Reversible: supabase/rollbacks/20261120025510_pit_tickets_command_center.down.sql
-- =============================================================================

do $$
declare
  r record;
  v_def text;
  v_new text;
begin
  for r in select * from (values
      ('private.operational_exceptions_all(uuid)'::regprocedure,
       E'\\nend;\\s*\\$function\\$\\s*$',
       E'\n\n  -- Hauled but not ticketed (PT1, 20261120025510): per pit, its pit tickets that no ticket matches, nothing is\n  -- suggested for and nobody marked "Not ours". Only for someone who matches pit tickets (tickets.review).\n  if private.has_permission(''tickets.review'') then\n    return query\n    select ''pit_not_ticketed:'' || p.location_id, ''pit_not_ticketed'', 3, min(p.created_at),\n           null::uuid, null::text, null::text, null::uuid, null::int, null::date,\n           null::uuid, null::text, null::text, null::uuid, null::text, null::uuid,\n           array[''hauled_not_ticketed''],\n           jsonb_build_object(''location_id'', p.location_id, ''location_name'', min(l.name), ''count'', count(*),\n                              ''oldest_date'', min(p.ticket_date), ''newest_date'', max(p.ticket_date))\n      from private.pit_ticket_states(p_company, null, null, null, null) s\n      join public.pit_tickets p on p.id = s.pit_ticket_id and p.company_id = p_company\n      join public.company_locations l on l.id = p.location_id and l.company_id = p.company_id\n     where s.state = ''not_ticketed''\n     group by p.location_id;\n  end if;\nend;\n$function$\n'),
      ('private.visible_exception_kinds()'::regprocedure,
       E'(unnest\\(array\\[[^\\]]*)\\]\\) k',
       E'\\1, ''pit_not_ticketed'']) k'),
      ('public.exception_assignee_options()'::regprocedure,
       E'(unnest\\(array\\[[^\\]]*)\\]\\) kind',
       E'\\1, ''pit_not_ticketed'']) kind'),
      ('private.exception_visible(text)'::regprocedure,
       E'(\\n\\s*else false)',
       E'\n    when ''pit_not_ticketed''         then private.has_permission(''tickets.review'')\\1'),
      ('private.exception_resolve_permission(text)'::regprocedure,
       E'(\\n\\s*end\\s*\\n\\$function\\$)',
       E'\n    when ''pit_not_ticketed''         then ''tickets.review''\\1')) as t(fn, pattern, replacement)
  loop
    v_def := pg_get_functiondef(r.fn);
    if v_def like '%pit_not_ticketed%' then
      raise exception '% already has the pit kind; nothing was changed.', r.fn;
    end if;
    if (select count(*) from regexp_matches(v_def, r.pattern, 'g')) <> 1 then
      raise exception 'The text of % is not as expected; nothing was changed.', r.fn;
    end if;
    v_new := regexp_replace(v_def, r.pattern, r.replacement);
    execute v_new;
  end loop;
end;
$$;

notify pgrst, 'reload schema';

-- Verification
do $$
begin
  if not private.exception_resolve_permission('pit_not_ticketed') = 'tickets.review'
     or pg_get_functiondef('private.visible_exception_kinds()'::regprocedure) not like '%''pit_not_ticketed''%'
     or pg_get_functiondef('public.exception_assignee_options()'::regprocedure) not like '%''pit_not_ticketed''%'
     or pg_get_functiondef('private.exception_visible(text)'::regprocedure) not like '%''pit_not_ticketed''%'
     or pg_get_functiondef('private.operational_exceptions_all(uuid)'::regprocedure) not like '%''pit_not_ticketed:''%' then
    raise exception 'The pit kind was not added everywhere.';
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname, p.proname) in (('private', 'operational_exceptions_all'), ('public', 'exception_assignee_options'))
      and not (p.prosecdef and coalesce(p.proconfig, '{}') @> array['search_path=""'])) then
    raise exception 'A changed function is no longer a pinned security definer function.';
  end if;
end;
$$;
