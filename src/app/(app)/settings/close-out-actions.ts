"use server";

import { revalidatePath } from "next/cache";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { formatTime } from "@/lib/orders/schedule";
import { assertPermission } from "@/server/auth";
import { notInstalled } from "@/server/data/bases";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// End-of-day close-out times (EOD1, owner decision 2026-11-28): when the day should be closed by (owners get one
// reminder after it) and when the Command Center starts showing "Close today". settings.manage, checked here and again
// by the database (save_close_out_settings), which records the change in the history.

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function saveCloseOutTimes(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const remindAt = String(formData.get("remind_at") ?? "");
    const showFrom = String(formData.get("show_from") ?? "");
    if (!TIME.test(remindAt) || !TIME.test(showFrom)) return fail("Choose both times.");
    if (showFrom > remindAt) return fail("Show “Close today” at or before the time the day should be closed by.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("save_close_out_settings", { p_remind_at: remindAt, p_show_from: showFrom });
    if (error) return fail(notInstalled(error) || error.code === "42883" ? "The close-out needs a database update that is not installed yet." : dbErrorMessage(error));
    revalidatePath("/settings");
    revalidatePath("/close-out");
    revalidatePath("/command-center");
    return ok(undefined, `Saved. Close the day by ${formatTime(remindAt)}; the Command Center shows “Close today” from ${formatTime(showFrom)}.`);
  });
}
