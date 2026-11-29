import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * End-of-day close-out reminders (EOD1, 20261120026600), from the scheduled jobs with the service-role client. The
 * database decides everything (public.close_out_remind_cron): companies whose set time has passed today or yesterday
 * and that have a base with work not closed get one in-app reminder to their owners, once per company and day. The
 * hosting plan allows only daily jobs, so this rides on both of them and on page opens; it never fails a job.
 */
export async function closeOutReminders(admin: SupabaseClient): Promise<{ reminders: number; failed: number } | string> {
  const r = await admin.rpc("close_out_remind_cron");
  if (r.error) {
    if (r.error.code === "PGRST202") return "not installed";
    console.error("close-out reminders failed", r.error.code);
    return "failed";
  }
  return r.data as { reminders: number; failed: number };
}
