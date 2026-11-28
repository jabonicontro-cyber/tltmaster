-- =============================================================================
-- PAY1 decision 2 (owner 2026-11-28): 14 days after a failed Taviron payment the company becomes READ-ONLY until it is
-- paid. Everything stays visible and downloadable; nothing is deleted; paying restores everything at once (the Stripe
-- webhook clears the failure, so private.billing_read_only() is false on the very next request).
--
-- Enforced here for every path into the data, including direct REST table writes and every SECURITY DEFINER function:
-- a BEFORE INSERT/UPDATE/DELETE row trigger (a_billing_read_only, it runs before the other row triggers) on every
-- public table with a company_id column. private.billing_guard_attach() adds it; a migration that creates a company
-- table calls it again (tests/db/billing-read-only.test.ts fails for a company table without it).
--
-- What keeps working while read-only, and why:
--   * Reads, sign-in (auth and private tables are not company tables), two-step verification, the audit log.
--   * Download all your data (data_export_record writes only the audit log).
--   * Writes made without a signed-in person: the service role (Stripe webhook, cron jobs, the server's own records).
--   * Drivers on the road are never stranded. A person who drives for the company (holds driver.portal and is linked to
--     an active driver record) keeps the driver's day: My Day stop arrivals and departures and their undo, delivery
--     tickets and ticket photos and locations, proof of delivery, ticket mistake reports, field reports, vehicle
--     inspections (with the defects and work orders they raise), releasing a truck day. These are open per entry point
--     (the PostgREST path /rpc/<function> of the request, which a client cannot fake), so whatever the function writes
--     on the way (orders, loads, work orders) is written; the same tables stay closed to direct writes and to every
--     other function.
--   * Everyone (each function still checks its own permission): reporting a safety incident (safety first), messages
--     and read marks, acknowledging and resolving alerts, unassigning a truck or cancelling a load (taking work off is
--     not new work), marking notifications read, registering a phone for push, personal preferences and presence, help
--     and support requests, giving Taviron support access, deleting one's own account.
--   * Removing access always works (security first): a membership set inactive or removed, an accountant's or other
--     membership's access ended now or earlier (role and payroll unchanged), a customer portal sign-in revoked, a
--     tracking link turned off. Only changes that reduce access pass; anything else on those rows is refused.
-- Everything else (new orders, dispatch, quotes, invoices, people, settings, prices) is refused with one message.
-- Demo, practice, never-bill and free beta companies are never read-only (private.billing_read_only).
-- Additive. Reversible: supabase/rollbacks/20261120025710_billing_read_only.down.sql.
-- =============================================================================

-- Entry points that stay open, by who may use them ('drivers': holds driver.portal and drives for the company).
create or replace function private.billing_open_path(p_path text)
returns text language sql immutable set search_path = '' as $$
  select case regexp_replace(coalesce(p_path, ''), '^.*/rpc/', '')
    when 'driver_submit_ticket' then 'drivers'
    when 'driver_record_ticket_location' then 'drivers'
    when 'driver_begin_ticket_photo' then 'drivers'
    when 'driver_confirm_ticket_photo' then 'drivers'
    when 'driver_pod_begin' then 'drivers'
    when 'ticket_mistake_report' then 'drivers'
    when 'ticket_mistake_photo_begin' then 'drivers'
    when 'driver_submit_field_report' then 'drivers'
    when 'inspection_submit' then 'drivers'
    when 'load_stop_mark' then 'drivers'
    when 'load_stop_mark_at' then 'drivers'
    when 'load_stop_undo' then 'drivers'
    when 'truck_day_release' then 'drivers'
    -- Taking a truck off work (unassign, cancel a load) is not new work; each function still checks its own
    -- permission (security review 2026-11-28, decided on safety grounds).
    when 'cancel_assignment' then 'everyone'
    when 'cancel_order_load' then 'everyone'
    -- People must be able to talk and handle alerts: messages, read marks, acknowledging and resolving alerts.
    when 'comm_send_files' then 'everyone'
    when 'comm_mark_read' then 'everyone'
    when 'comm_alert_acknowledge' then 'everyone'
    when 'comm_alert_resolve' then 'everyone'
    when 'safety_report' then 'everyone'
    when 'comm_mark_notifications_read' then 'everyone'
    when 'push_register_device' then 'everyone'
    when 'push_unregister_device' then 'everyone'
    when 'data_export_record' then 'everyone'
    when 'delete_my_account' then 'everyone'
  end
  where coalesce(p_path, '') like '/rpc/%' or coalesce(p_path, '') like '%/rpc/%'
$$;
revoke all on function private.billing_open_path(text) from public, anon;
grant execute on function private.billing_open_path(text) to authenticated;

-- Tables that are personal or bookkeeping, never "new work": always open.
create or replace function private.billing_open_table(p_table text)
returns boolean language sql immutable set search_path = '' as $$
  select p_table = any (array['audit_events', 'user_preferences', 'user_presence', 'announcement_receipts', 'comm_notifications',
    'help_searches', 'help_feedback', 'help_support_requests', 'support_access_grants', 'support_settings', 'ai_usage_events',
    'email_deliveries', 'daily_summary_log', 'comm_housekeeping_runs', 'vehicle_positions', 'push_devices'])
$$;
revoke all on function private.billing_open_table(text) from public, anon;
grant execute on function private.billing_open_table(text) to authenticated;

-- Only the listed columns changed between the old and the new row.
create or replace function private.billing_only_changed(p_old jsonb, p_new jsonb, p_cols text[])
returns boolean language sql immutable set search_path = '' as $$
  select (p_old - p_cols) = (p_new - p_cols)
$$;
revoke all on function private.billing_only_changed(jsonb, jsonb, text[]) from public, anon;
grant execute on function private.billing_only_changed(jsonb, jsonb, text[]) to authenticated;

-- Does the signed-in person drive for this company?
create or replace function private.billing_drives_for(p_company uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.has_permission('driver.portal')
     and exists (select 1 from public.drivers d where d.company_id = p_company and d.user_id = auth.uid() and d.active)
$$;
revoke all on function private.billing_drives_for(uuid) from public, anon;
grant execute on function private.billing_drives_for(uuid) to authenticated;

create or replace function private.billing_write_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_company uuid;
  v_open text;
begin
  -- No signed-in person: the service role (Stripe webhook, cron, the server's own records) and migrations.
  if auth.uid() is null then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'DELETE' then v_company := old.company_id; else v_company := new.company_id; end if;
  if v_company is null or not private.billing_read_only(v_company) or private.billing_open_table(tg_table_name) then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  -- Removing access always works (security first); giving or widening it does not.
  if tg_table_name = 'company_memberships' then
    if tg_op = 'DELETE' then return old; end if;
    if tg_op = 'UPDATE' then
      -- Turned off, nothing else changed.
      if old.active and not new.active and private.billing_only_changed(to_jsonb(old), to_jsonb(new), array['active', 'updated_at']) then return new; end if;
      -- Access ended now or earlier than before (an accountant's End access now), role and payroll unchanged.
      if new.access_ends_at is not null and new.access_ends_at <= now() + interval '1 minute'
         and (old.access_ends_at is null or new.access_ends_at <= old.access_ends_at)
         and private.billing_only_changed(to_jsonb(old), to_jsonb(new), array['access_ends_at', 'updated_at']) then return new; end if;
    end if;
  elsif tg_table_name = 'portal_accounts' and tg_op = 'UPDATE' then
    -- A customer's portal sign-in revoked.
    if new.status = 'revoked' and private.billing_only_changed(to_jsonb(old), to_jsonb(new), array['status', 'revoked_at', 'revoked_by', 'invite_hash', 'invite_expires_at']) then
      return new;
    end if;
  elsif tg_table_name = 'portal_tracking_links' and tg_op = 'UPDATE' then
    -- A tracking link turned off.
    if old.revoked_at is null and new.revoked_at is not null and private.billing_only_changed(to_jsonb(old), to_jsonb(new), array['revoked_at']) then
      return new;
    end if;
  end if;
  v_open := private.billing_open_path(current_setting('request.path', true));
  if v_open = 'everyone' or (v_open = 'drivers' and private.billing_drives_for(v_company)) then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception 'Your Taviron account is read-only until the overdue Taviron bill is paid. Nothing was changed. Everything stays visible and downloadable, and drivers can keep working. The owner can pay in Settings, Your Taviron plan.'
    using errcode = '42501', hint = 'billing_read_only';
end;
$$;
revoke all on function private.billing_write_guard() from public, anon;

-- Attach the guard to every public table with a company_id column that does not have it yet. Idempotent.
create or replace function private.billing_guard_attach()
returns integer language plpgsql set search_path = '' as $$
declare
  t text;
  n integer := 0;
begin
  for t in
    select c.relname from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
    where ns.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
      and not exists (select 1 from pg_trigger g where g.tgrelid = c.oid and g.tgname = 'a_billing_read_only')
    order by c.relname
  loop
    execute format('create trigger a_billing_read_only before insert or update or delete on public.%I for each row execute function private.billing_write_guard()', t);
    n := n + 1;
  end loop;
  return n;
end;
$$;
revoke all on function private.billing_guard_attach() from public, anon, authenticated;

select private.billing_guard_attach();

-- For the app's banner and its server-side check: any member of the current company. Owners (never a support visit)
-- also get whether a payment failed and when the grace ends; everyone gets whether the company is read-only.
create or replace function public.company_billing_notice()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_company uuid := private.current_company_id();
  v_owner boolean;
  b private.company_billing;
begin
  if v_company is null then return null; end if;
  v_owner := private.support_company() is null and private.has_permission('taviron_billing.manage')
             and exists (select 1 from public.company_memberships m where m.company_id = v_company and m.user_id = auth.uid() and m.active and m.role = 'owner');
  select * into b from private.company_billing where company_id = v_company;
  return jsonb_build_object(
    'read_only', private.billing_read_only(v_company),
    'drives', private.billing_drives_for(v_company),
    'owner', v_owner,
    'payment_failed', v_owner and b.payment_failed_at is not null and private.billing_exempt(v_company) is null,
    'grace_ends_at', case when v_owner and b.payment_failed_at is not null then b.payment_failed_at + private.billing_grace() end,
    'onboarding_failed', v_owner and b.onboarding_failed_at is not null and b.onboarding_paid_at is null);
end;
$$;
revoke all on function public.company_billing_notice() from public, anon;
grant execute on function public.company_billing_notice() to authenticated;
