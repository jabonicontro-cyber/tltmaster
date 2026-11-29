import "server-only";
import { feedbackEmail, type FeedbackFilter, type FeedbackForEmail, type FeedbackKind, type FeedbackStatus } from "@/lib/feedback";
import { getEmailMode, type EmailMode } from "@/server/email/provider";
import { env } from "@/server/env";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// "Something's wrong / Suggest something" (FB1, 20261120026300). Reports are filed with the person's own session (the
// database decides company, person, role and demo); the email to the Taviron team and its record are the server's
// (service role). Before the migration is installed the functions are missing and every caller says "not available yet".

const MISSING = ["PGRST202", "PGRST205", "42883", "42P01"];
export const isFeedbackMissing = (code: string | undefined) => MISSING.includes(code ?? "");

export interface MyFeedbackReport {
  id: string; kind: FeedbackKind; message: string; page: string; has_screenshot: boolean; status: FeedbackStatus; reply: string;
  created_at: string; updated_at: string | null;
}

/** The person's own reports (row-level security: their own rows in this company), newest first. Null when not installed. */
export async function myFeedbackReports(limit = 50): Promise<MyFeedbackReport[] | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("feedback_reports")
    .select("id, kind, message, page, has_screenshot, status, reply, created_at, updated_at")
    .order("created_at", { ascending: false }).limit(limit);
  if (error) {
    if (!isFeedbackMissing(error.code)) console.error("Feedback reports could not be read", { code: error.code });
    return null;
  }
  return (data ?? []) as MyFeedbackReport[];
}

export interface FeedbackItem {
  id: string; company_id: string; company: string; is_demo: boolean; kind: FeedbackKind; message: string; page: string; role: string;
  viewing_as: string | null; app_mode: "phone" | "desktop" | "app"; app_version: string; has_screenshot: boolean; status: FeedbackStatus;
  reply: string; email_status: "pending" | "sent" | "failed" | "not_sent"; email_detail: string; created_at: string; updated_at: string | null;
  from_name: string; from_email: string; handled_by: string | null;
}
export interface FeedbackInbox { counts: Record<"new" | "looking" | "fixed" | "wont_fix" | "all", number>; items: FeedbackItem[] }

/** The Taviron team's list (Admin and Support; the database checks the staff level). */
export async function feedbackInbox(filter: FeedbackFilter): Promise<{ ok: true; data: FeedbackInbox } | { ok: false; reason: "not_installed" | "error"; message: string }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_feedback_list", { p_status: filter });
  if (error) {
    if (isFeedbackMissing(error.code)) return { ok: false, reason: "not_installed", message: "Feedback from the app is not available on this database yet. The rest of the console works as before." };
    console.error("Feedback list failed", { code: error.code });
    return { ok: false, reason: "error", message: "Feedback from the app could not be loaded right now. Nothing was changed; try again in a moment." };
  }
  return { ok: true, data: data as FeedbackInbox };
}

/** Where reports are emailed: FEEDBACK_NOTIFY_EMAIL, else the team's lead inbox. */
export function feedbackRecipient(): string | undefined {
  const e = env();
  return e.FEEDBACK_NOTIFY_EMAIL ?? e.LEAD_NOTIFY_EMAIL;
}

type Delivery = { status: "sent" | "failed" | "not_sent"; detail: string };

/**
 * Email the Taviron team about one saved report and record how it went (service role). Demo reports are never emailed
 * (the database already recorded them "not sent"). Preview mode sends nothing and records why; test mode sends to the
 * test inbox. `screenshotStored` false clears a screenshot whose file could not be stored.
 */
export async function deliverFeedback(id: string, opts: { screenshotStored?: boolean; mode?: EmailMode } = {}): Promise<Delivery | null> {
  if (!adminAvailable()) {
    console.error("Feedback email skipped: the server cannot record it (no service role).", { id });
    return null;
  }
  const db = createAdminClient();
  const record = async (d: Delivery | null) => {
    const { error } = await db.rpc("feedback_record_delivery", { p_id: id, p_email_status: d?.status ?? null, p_email_detail: d?.detail ?? "", p_screenshot_stored: opts.screenshotStored ?? null });
    if (error) console.error("Feedback delivery could not be recorded", { id, code: error.code });
  };
  const { data, error } = await db.rpc("feedback_for_email", { p_id: id });
  const r = data as (FeedbackForEmail & { is_demo: boolean }) | null;
  if (error || !r) {
    console.error("Feedback report not found for email", { id, code: error?.code });
    return null;
  }
  if (r.is_demo) {
    await record(null);
    return { status: "not_sent", detail: "Demo company: nothing is emailed." };
  }
  if (opts.screenshotStored === false) r.has_screenshot = false;
  const mode = opts.mode ?? getEmailMode();
  const to = feedbackRecipient();
  let d: Delivery;
  if (!to) d = { status: "not_sent", detail: "No team inbox is configured (FEEDBACK_NOTIFY_EMAIL or LEAD_NOTIFY_EMAIL)." };
  else if (mode.mode === "preview") d = { status: "not_sent", detail: mode.reason.slice(0, 300) };
  else {
    const m = feedbackEmail(r, { consoleUrl: `${env().APP_BASE_URL.replace(/\/$/, "")}/admin/support#feedback` });
    const target = mode.mode === "test" ? mode.testRecipient : to;
    const sent = await mode.provider.send(
      { to: [target], cc: [], subject: mode.mode === "test" ? `[TEST] ${m.subject}` : m.subject, text: m.text, html: m.html, attachments: [] },
      { idempotencyKey: `feedback-${id}` },
    );
    d = sent.ok
      ? { status: "sent", detail: mode.mode === "test" ? "Test mode: sent to the test inbox." : "" }
      : { status: "failed", detail: sent.error.slice(0, 300) };
  }
  await record(d);
  return d;
}
