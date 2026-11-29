"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { FEEDBACK_REPLY_MAX, isFeedbackFilter, isFeedbackStatus } from "@/lib/feedback";
import { dbErrorMessage } from "@/server/errors";
import { assertPlatformStaff } from "@/server/platform";
import { createClient } from "@/server/supabase/server";

// Feedback from the app (FB1, 20261120026300): both staff levels set a report's status (New, Looking, Fixed, Won't
// fix) and a short reply the reporter reads under Help. The database checks the staff level again and records every
// change in the platform audit log. Nothing is emailed from here.

const BASES = new Set(["/admin/support", "/staff/support"]);

export async function updateFeedbackReport(formData: FormData) {
  await assertPlatformStaff();
  const base = String(formData.get("base") ?? "");
  const root = BASES.has(base) ? base : "/staff/support";
  const filter = String(formData.get("filter") ?? "");
  const back = (q: string): never => redirect(`${root}?${isFeedbackFilter(filter) && filter !== "open" ? `feedback=${filter}&` : ""}${q}#feedback`);
  const id = z.uuid().safeParse(formData.get("id"));
  if (!id.success) back(`feedback_error=${encodeURIComponent("Reload the page and try again.")}`);
  const status = String(formData.get("status") ?? "");
  if (status && !isFeedbackStatus(status)) back(`feedback_error=${encodeURIComponent("Choose New, Looking, Fixed or Won't fix.")}`);
  const reply = String(formData.get("reply") ?? "").trim().slice(0, FEEDBACK_REPLY_MAX);
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_feedback_update", { p_id: id.data!, p_status: status || null, p_reply: reply });
  if (error) back(`feedback_error=${encodeURIComponent(dbErrorMessage(error).slice(0, 300))}`);
  revalidatePath(root);
  back("feedback_saved=1");
}
