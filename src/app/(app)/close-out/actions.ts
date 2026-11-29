"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { isOperationalDate } from "@/lib/dates";
import { NOTE_MAX, NOTE_MIN } from "@/lib/close-out";
import { assertAnyPermission } from "@/server/auth";
import { notInstalled } from "@/server/data/bases";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// End-of-day close-out (EOD1, owner decisions 2026-11-28). Dispatch (dispatch.edit) or ticket review (tickets.review),
// checked here and again by the database (close_out_carry / close_out_close), which also checks the base and the day
// and records each step in the history. Nothing here changes a load, a ticket or a truck: fixing goes through the
// screen that owns the record.

const NOT_INSTALLED = "The close-out needs a database update that is not installed yet.";

const scope = {
  baseId: z.uuid("Choose a base."),
  day: z.string().trim().refine(isOperationalDate, "Choose the day."),
};

const carryInput = z.object({
  ...scope,
  itemKey: z.string().trim().regex(/^[a-z_]+:[A-Za-z0-9:-]{1,120}$/, "That item is no longer open. Refresh the list."),
  note: z.string().trim().min(NOTE_MIN, "Add a short note: why it waits, and who picks it up.").max(NOTE_MAX, `Keep the note to ${NOTE_MAX} characters.`),
});

export async function carryOver(input: z.input<typeof carryInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertAnyPermission("dispatch.edit", "tickets.review");
    const parsed = carryInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { error } = await supabase.rpc("close_out_carry", { p_base: parsed.data.baseId, p_day: parsed.data.day, p_item_key: parsed.data.itemKey, p_note: parsed.data.note });
    if (error) return fail(notInstalled(error) || error.code === "42883" ? NOT_INSTALLED : dbErrorMessage(error));
    revalidatePath("/close-out");
    return ok(undefined, "Carried over to tomorrow, with your note.");
  });
}

const closeInput = z.object(scope);

export async function closeDay(input: z.input<typeof closeInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertAnyPermission("dispatch.edit", "tickets.review");
    const parsed = closeInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("close_out_close", { p_base: parsed.data.baseId, p_day: parsed.data.day });
    if (error) return fail(notInstalled(error) || error.code === "42883" ? NOT_INSTALLED : dbErrorMessage(error));
    revalidatePath("/close-out");
    revalidatePath("/command-center");
    return ok(undefined, (data as { closed?: boolean } | null)?.closed === false ? "This day was already closed." : "Day closed. Thank you.");
  });
}
