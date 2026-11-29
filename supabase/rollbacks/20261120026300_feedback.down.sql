-- Rollback of 20261120026300_feedback (not a migration; run by hand after a backup). Removes the feedback reports
-- (FB1): their table, functions and the read-only exception. Stored screenshots stay in the feedback-screenshots
-- bucket (remove them from storage separately if they are not needed). Works with the code before and after the
-- migration: the app shows "not available yet" without the table.
begin;

drop function if exists public.platform_feedback_update(uuid, text, text);
drop function if exists public.platform_feedback_list(text);
drop function if exists public.feedback_for_email(uuid);
drop function if exists public.feedback_record_delivery(uuid, text, text, boolean);
drop function if exists public.feedback_screenshot_path(uuid);
drop function if exists public.feedback_screenshot_begin(uuid, text, integer);
drop function if exists public.feedback_submit(text, text, text, text, text, text);
drop table if exists public.feedback_reports;

-- The read-only exception list as 20261120025710 left it.
create or replace function private.billing_open_table(p_table text)
returns boolean language sql immutable set search_path = '' as $$
  select p_table = any (array['audit_events', 'user_preferences', 'user_presence', 'announcement_receipts', 'comm_notifications',
    'help_searches', 'help_feedback', 'help_support_requests', 'support_access_grants', 'support_settings', 'ai_usage_events',
    'email_deliveries', 'daily_summary_log', 'comm_housekeeping_runs', 'vehicle_positions', 'push_devices'])
$$;
revoke all on function private.billing_open_table(text) from public, anon;
grant execute on function private.billing_open_table(text) to authenticated;

commit;
