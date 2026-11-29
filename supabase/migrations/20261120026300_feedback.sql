-- =============================================================================
-- FB1 (owner 2026-11-28, for Top Line's beta): "Something's wrong / Suggest something" from every app screen.
--
-- public.feedback_reports: one report per row, for the reporter's own company (company_id) and the person (user_id).
--   * Filed only through public.feedback_submit(): the company, the person, their role and whether the company is a
--     demo come from the session and the database, never from the caller. The caller gives the kind, the text and the
--     context the app attaches (the page path without any query, the app mode, the app version, a demo view).
--     Never passwords, tokens or form contents: there is no column for them.
--   * Rate limit (accidental floods): at most 5 reports in 10 minutes and 30 in a day per person.
--   * The reporter reads their own reports (row-level security, own rows only, listed columns only) with the status
--     and the reply Taviron wrote; nobody else in the company reads them.
--   * The Taviron team (Admin and Support, private.require_platform_staff) lists every report and sets the status
--     (New, Looking, Fixed, Won't fix) and a short reply (public.platform_feedback_list / platform_feedback_update);
--     each change is in the platform audit log.
--   * One optional screenshot per report in the private feedback-screenshots bucket, at <company>/feedback/<id>.<ext>
--     (JPEG, PNG or WebP, at most 4 MB). The database reserves the path (reporter only, within 10 minutes, once); the
--     server's service role stores the file there and signs one-minute links for the reporter or the Taviron team.
--   * Email to the Taviron team (FEEDBACK_NOTIFY_EMAIL, else LEAD_NOTIFY_EMAIL) is sent by the server after the report
--     is saved and recorded here by the service role only (public.feedback_record_delivery). Reports from demo
--     companies are recorded as not sent at once and are never emailed.
-- Open while a company is read-only over an unpaid Taviron bill (private.billing_open_table), like help requests.
-- Additive. Reversible: supabase/rollbacks/20261120026300_feedback.down.sql
-- =============================================================================

create table public.feedback_reports (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies (id) on delete cascade,
  user_id        uuid not null references auth.users (id) on delete cascade,
  kind           text not null check (kind in ('problem', 'suggestion')),
  message        text not null check (length(btrim(message)) between 5 and 4000),
  -- The page path only (no query or fragment, which could hold personal data).
  page           text not null default '' check (page = '' or page ~ '^/[A-Za-z0-9/_.~%-]{0,199}$'),
  role           text not null default '' check (length(role) <= 40),
  viewing_as     text check (viewing_as is null or viewing_as in ('owner', 'dispatcher', 'multi', 'office', 'driver', 'mechanic')),
  app_mode       text not null default 'desktop' check (app_mode in ('phone', 'desktop', 'app')),
  app_version    text not null default '' check (app_version ~ '^[A-Za-z0-9._-]{0,40}$'),
  is_demo        boolean not null default false,
  screenshot_path text unique check (screenshot_path is null or screenshot_path ~ '^[0-9a-f-]{36}/feedback/[0-9a-f-]{36}\.(jpg|png|webp)$'),
  screenshot_mime text check (screenshot_mime is null or screenshot_mime in ('image/jpeg', 'image/png', 'image/webp')),
  screenshot_size integer check (screenshot_size is null or screenshot_size between 1 and 4194304),
  has_screenshot boolean generated always as (screenshot_path is not null) stored,
  status         text not null default 'new' check (status in ('new', 'looking', 'fixed', 'wont_fix')),
  reply          text not null default '' check (length(reply) <= 1000),
  email_status   text not null default 'pending' check (email_status in ('pending', 'sent', 'failed', 'not_sent')),
  email_detail   text not null default '' check (length(email_detail) <= 300),
  handled_by     uuid references auth.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz
);
create index feedback_reports_recent on public.feedback_reports (created_at desc);
create index feedback_reports_person on public.feedback_reports (user_id, created_at desc);
alter table public.feedback_reports enable row level security;
create policy feedback_reports_own_read on public.feedback_reports for select to authenticated
  using (company_id = (select private.current_company_id()) and user_id = (select auth.uid()));
revoke all on public.feedback_reports from public, anon, authenticated;
-- The reporter's own rows, without the Taviron team's bookkeeping (email delivery, who handled it, the file path).
grant select (id, company_id, user_id, kind, message, page, has_screenshot, status, reply, created_at, updated_at)
  on public.feedback_reports to authenticated;

-- Read-only guard (PAY1, 20261120025710) on the new company table, and the table kept open like help requests.
select private.billing_guard_attach();
create or replace function private.billing_open_table(p_table text)
returns boolean language sql immutable set search_path = '' as $$
  select p_table = any (array['audit_events', 'user_preferences', 'user_presence', 'announcement_receipts', 'comm_notifications',
    'help_searches', 'help_feedback', 'help_support_requests', 'support_access_grants', 'support_settings', 'ai_usage_events',
    'email_deliveries', 'daily_summary_log', 'comm_housekeeping_runs', 'vehicle_positions', 'push_devices', 'feedback_reports'])
$$;
revoke all on function private.billing_open_table(text) from public, anon;
grant execute on function private.billing_open_table(text) to authenticated;

-- File a report for the caller's own company. Returns the new id and whether it is a demo (never emailed).
create or replace function public.feedback_submit(p_kind text, p_message text, p_page text, p_app_mode text, p_app_version text, p_viewing_as text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_company();
  v_me uuid := auth.uid();
  v_demo boolean;
  v_role text;
  v_page text := coalesce(p_page, '');
  v_message text := btrim(coalesce(p_message, ''));
  v_id uuid;
begin
  if v_me is null then raise exception 'Sign in again.' using errcode = '42501'; end if;
  if coalesce(p_kind, '') not in ('problem', 'suggestion') then
    raise exception 'Choose Something''s wrong or Suggestion.' using errcode = '22023';
  end if;
  if length(v_message) < 5 then raise exception 'Write a few words (at least 5 characters).' using errcode = '22023'; end if;
  if length(v_message) > 4000 then raise exception 'Keep it under 4000 characters.' using errcode = '22023'; end if;
  -- Only the path: anything after ? or # is dropped, and an unusual path is not stored at all.
  v_page := split_part(split_part(v_page, '?', 1), '#', 1);
  if v_page !~ '^/[A-Za-z0-9/_.~%-]{0,199}$' then v_page := ''; end if;
  -- Accidental floods (a stuck button, a double tap): per person, across companies.
  if (select count(*) from public.feedback_reports r where r.user_id = v_me and r.created_at > now() - interval '10 minutes') >= 5
     or (select count(*) from public.feedback_reports r where r.user_id = v_me and r.created_at > now() - interval '1 day') >= 30 then
    raise exception 'You sent several reports just now. Wait a few minutes, then send this one again.' using errcode = 'P0001';
  end if;
  select c.is_demo into v_demo from public.companies c where c.id = v_company;
  -- The role is read here, never sent by the app. A Taviron support visit has no membership.
  select m.role into v_role from public.company_memberships m where m.company_id = v_company and m.user_id = v_me and m.active;
  if v_role is null and private.support_company() is not null then v_role := 'taviron_support'; end if;
  insert into public.feedback_reports (company_id, user_id, kind, message, page, role, viewing_as, app_mode, app_version, is_demo, email_status, email_detail)
  values (v_company, v_me, p_kind, v_message, v_page, left(coalesce(v_role, ''), 40),
          -- A demo view (role preview) only exists in demo companies.
          case when coalesce(v_demo, false) and p_viewing_as in ('owner', 'dispatcher', 'multi', 'office', 'driver', 'mechanic') then p_viewing_as end,
          case when p_app_mode in ('phone', 'desktop', 'app') then p_app_mode else 'desktop' end,
          case when coalesce(p_app_version, '') ~ '^[A-Za-z0-9._-]{0,40}$' then coalesce(p_app_version, '') else '' end,
          coalesce(v_demo, false),
          case when coalesce(v_demo, false) then 'not_sent' else 'pending' end,
          case when coalesce(v_demo, false) then 'Demo company: nothing is emailed.' else '' end)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'is_demo', coalesce(v_demo, false));
end;
$$;
revoke all on function public.feedback_submit(text, text, text, text, text, text) from public, anon;
grant execute on function public.feedback_submit(text, text, text, text, text, text) to authenticated;

-- Reserve the path for the report's one screenshot: the reporter, within 10 minutes of sending it, once.
create or replace function public.feedback_screenshot_begin(p_id uuid, p_mime text, p_size integer)
returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.feedback_reports%rowtype;
  v_path text;
begin
  select * into r from public.feedback_reports
   where id = p_id and company_id = private.require_company() and user_id = auth.uid() for update;
  if not found then raise exception 'Report not found.' using errcode = 'P0002'; end if;
  if r.screenshot_path is not null then raise exception 'This report already has a screenshot.' using errcode = '22023'; end if;
  if r.created_at < now() - interval '10 minutes' then
    raise exception 'Add the screenshot when you send the report.' using errcode = '22023';
  end if;
  if p_mime not in ('image/jpeg', 'image/png', 'image/webp') or p_size is null or p_size < 1 or p_size > 4194304 then
    raise exception 'Screenshots must be JPEG, PNG or WebP and at most 4 MB.' using errcode = '22023';
  end if;
  v_path := format('%s/feedback/%s.%s', r.company_id, gen_random_uuid(), case p_mime when 'image/png' then 'png' when 'image/webp' then 'webp' else 'jpg' end);
  update public.feedback_reports set screenshot_path = v_path, screenshot_mime = p_mime, screenshot_size = p_size where id = r.id;
  return v_path;
end;
$$;
revoke all on function public.feedback_screenshot_begin(uuid, text, integer) from public, anon;
grant execute on function public.feedback_screenshot_begin(uuid, text, integer) to authenticated;

-- The screenshot's path for the reporter (in their company) or the Taviron team; the server signs a short link.
create or replace function public.feedback_screenshot_path(p_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select r.screenshot_path from public.feedback_reports r
   where r.id = p_id
     and ((r.company_id = private.current_company_id() and r.user_id = auth.uid())
          or (private.is_platform_staff() and (not private.platform_mfa_enforced() or private.aal2())));
$$;
revoke all on function public.feedback_screenshot_path(uuid) from public, anon;
grant execute on function public.feedback_screenshot_path(uuid) to authenticated;

-- The server's own record (service role only): how the email went, and a screenshot that could not be stored.
create or replace function public.feedback_record_delivery(p_id uuid, p_email_status text, p_email_detail text, p_screenshot_stored boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_email_status is not null and p_email_status not in ('sent', 'failed', 'not_sent') then
    raise exception 'Unknown email status.' using errcode = '22023';
  end if;
  update public.feedback_reports
     set email_status = case when is_demo then 'not_sent' else coalesce(p_email_status, email_status) end,
         email_detail = case when is_demo then 'Demo company: nothing is emailed.'
                             when p_email_status is null then email_detail else left(coalesce(p_email_detail, ''), 300) end,
         screenshot_path = case when p_screenshot_stored is false then null else screenshot_path end,
         screenshot_mime = case when p_screenshot_stored is false then null else screenshot_mime end,
         screenshot_size = case when p_screenshot_stored is false then null else screenshot_size end
   where id = p_id;
end;
$$;
revoke all on function public.feedback_record_delivery(uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.feedback_record_delivery(uuid, text, text, boolean) to service_role;

-- What the email needs (service role only): the company and the person's name, read by id after the report is saved.
create or replace function public.feedback_for_email(p_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', r.id, 'company', c.name, 'is_demo', r.is_demo, 'kind', r.kind, 'message', r.message, 'page', r.page,
                            'role', r.role, 'viewing_as', r.viewing_as, 'app_mode', r.app_mode, 'app_version', r.app_version,
                            'has_screenshot', r.has_screenshot, 'created_at', r.created_at,
                            'from_name', coalesce(private.person_name(r.user_id), 'Someone'))
  from public.feedback_reports r join public.companies c on c.id = r.company_id
  where r.id = p_id;
$$;
revoke all on function public.feedback_for_email(uuid) from public, anon, authenticated;
grant execute on function public.feedback_for_email(uuid) to service_role;

-- The Taviron team's list (Admin and Support): open = New and Looking.
create or replace function public.platform_feedback_list(p_status text default '')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_status text := coalesce(nullif(btrim(p_status), ''), 'open');
begin
  perform private.require_platform_staff();
  if v_status not in ('open', 'new', 'looking', 'fixed', 'wont_fix', 'all') then
    raise exception 'Unknown status.' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'counts', (select jsonb_build_object('new', count(*) filter (where r.status = 'new'), 'looking', count(*) filter (where r.status = 'looking'),
                                         'fixed', count(*) filter (where r.status = 'fixed'), 'wont_fix', count(*) filter (where r.status = 'wont_fix'),
                                         'all', count(*))
               from public.feedback_reports r),
    'items', coalesce((select jsonb_agg(to_jsonb(x) order by x.status = 'new' desc, x.created_at desc) from (
        select r.id, r.company_id, c.name as company, r.is_demo, r.kind, r.message, r.page, r.role, r.viewing_as, r.app_mode, r.app_version,
               r.has_screenshot, r.status, r.reply, r.email_status, r.email_detail, r.created_at, r.updated_at,
               coalesce(private.person_name(r.user_id), 'Someone no longer at the company') as from_name,
               coalesce((select p.email from public.profiles p where p.id = r.user_id), '') as from_email,
               private.person_name(r.handled_by) as handled_by
        from public.feedback_reports r join public.companies c on c.id = r.company_id
        where case v_status when 'all' then true when 'open' then r.status in ('new', 'looking') else r.status = v_status end
        order by r.created_at desc limit 200) x), '[]'::jsonb));
end;
$$;
revoke all on function public.platform_feedback_list(text) from public, anon;
grant execute on function public.platform_feedback_list(text) to authenticated;

-- Set the status and/or the reply the reporter sees under Help (Admin and Support; audited). p_status null or '' keeps it.
create or replace function public.platform_feedback_update(p_id uuid, p_status text, p_reply text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := private.require_platform_staff();
  r public.feedback_reports%rowtype;
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_reply text;
begin
  select * into r from public.feedback_reports where id = p_id for update;
  if not found then raise exception 'Report not found.' using errcode = 'P0002'; end if;
  -- A null reply keeps the current one; '' clears it.
  v_reply := case when p_reply is null then r.reply else btrim(p_reply) end;
  if v_status is not null and v_status not in ('new', 'looking', 'fixed', 'wont_fix') then
    raise exception 'Choose New, Looking, Fixed or Won''t fix.' using errcode = '22023';
  end if;
  if length(v_reply) > 1000 then raise exception 'Keep the reply under 1000 characters.' using errcode = '22023'; end if;
  if coalesce(v_status, r.status) = r.status and v_reply = r.reply then
    raise exception 'Nothing to save: change the status or the reply.' using errcode = '22023';
  end if;
  update public.feedback_reports
     set status = coalesce(v_status, status), reply = v_reply, updated_at = now(), handled_by = v_me
   where id = r.id;
  perform private.platform_log('feedback_update', 'feedback_report', r.id::text,
    case when coalesce(v_status, r.status) <> r.status then 'Marked ' || coalesce(v_status, r.status) else 'Reply changed' end,
    jsonb_build_object('company_id', r.company_id, 'from', r.status, 'to', coalesce(v_status, r.status), 'reply_changed', v_reply <> r.reply));
end;
$$;
revoke all on function public.platform_feedback_update(uuid, text, text) from public, anon;
grant execute on function public.platform_feedback_update(uuid, text, text) to authenticated;

-- The private bucket (no policies: only the server's service role reads and writes it).
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('feedback-screenshots', 'feedback-screenshots', false, 4194304, array['image/jpeg', 'image/png', 'image/webp'])
    on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
  end if;
end;
$$;
