-- Walkthrough fixes (2026-11-29, portal walkthrough): the customer's booking page called every day it could not book
-- "full", also days the company never opened for booking. portal_booking_state now also says whether the company
-- offers loads that day ('offered': a capacity above zero), so the page can say "full" only when the offered loads are
-- taken and "not available" otherwise. Same checks, same company and customer, same rows; one key added, nothing else
-- changes and no data is touched. The app works with and without it (no key: "not available").
-- Rollback: supabase/rollbacks/20261120026900_walk_fixes.down.sql.

create or replace function public.portal_booking_state(p_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.portal_accounts%rowtype := private.portal_me(p_slug);
  s public.booking_settings%rowtype;
  v_today date;
begin
  select * into s from public.booking_settings where company_id = v.company_id;
  if not found or not s.enabled then
    return jsonb_build_object('enabled', false);
  end if;
  v_today := private.company_today(v.company_id);
  return jsonb_build_object(
    'enabled', true,
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('day', d::date,
               'open', coalesce(c.loads, 0) > private.booking_used(v.company_id, d::date)
                       and private.closed_day_name(v.company_id, null, d::date) is null,
               'closed', private.closed_day_name(v.company_id, null, d::date),
               -- The company offers loads that day (a capacity above zero), whether or not they are taken yet.
               'offered', coalesce(c.loads, 0) > 0) order by d)
      from generate_series(v_today + s.min_days_ahead, v_today + s.horizon_days, interval '1 day') d
      left join public.booking_capacity c on c.company_id = v.company_id and c.day = d::date), '[]'::jsonb),
    'requests', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'day', r.day, 'loads', r.loads, 'material', r.material,
               'time_window', r.time_window, 'notes', r.notes, 'status', r.status, 'decision_note', r.decision_note,
               'site', cs.label, 'order_id', r.order_id, 'order_number', o.order_number, 'created_at', r.created_at)
             order by r.day desc, r.created_at desc)
      from public.booking_requests r
      left join public.customer_sites cs on cs.id = r.site_id
      left join public.orders o on o.id = r.order_id
      where r.company_id = v.company_id and r.customer_id = v.customer_id and r.created_at > now() - interval '120 days'), '[]'::jsonb));
end;
$$;

