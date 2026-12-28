"use server";

import { revalidatePath } from "next/cache";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { LATE_MINUTES, validLateMinutes } from "@/lib/dispatch/trip-times";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Running-late notes (CYC1): how many minutes past the usual time for a part of the trip dispatch gets a note.
// settings.manage, checked here and again in the database (trip_time_save_settings, audited).
export async function saveTripTimeSettings(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const minutes = validLateMinutes(String(formData.get("late_minutes") ?? ""));
    if (minutes === null) return fail(`Choose ${LATE_MINUTES.min} to ${LATE_MINUTES.max} minutes.`);
    const { error } = await (await createClient()).rpc("trip_time_save_settings", { p_late_minutes: minutes });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    revalidatePath("/reports/trip-times");
    return ok(undefined, `Dispatch gets a note when a truck is ${minutes} minutes past its usual time.`);
  });
}
