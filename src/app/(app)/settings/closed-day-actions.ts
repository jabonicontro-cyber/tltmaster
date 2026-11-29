"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { isOperationalDate } from "@/lib/dates";
import { assertPermission } from "@/server/auth";
import { notInstalled } from "@/server/data/bases";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Closed days (CD1, owner decisions 2026-11-28): Settings → Company. settings.manage, checked here and again by the
// database (closed_days_add / closed_day_remove), which records each change in the history. Adding a closed day over
// existing work lists that work; nothing is moved, canceled or sent to customers.

const NOT_INSTALLED = "Closed days need a database update that is not installed yet.";

export type AffectedWork = { order_id: string; order_number: string; customer_name: string | null; load_numbers: number[]; order_dates: boolean };
export type AddedClosedDay = { id: string; day: string; name: string; affected: AffectedWork[] };

const addInput = z.object({
  items: z.array(z.object({
    day: z.string().trim().refine(isOperationalDate, "Enter the day in full."),
    name: z.string().trim().min(1, "Give the closed day a name, for example Thanksgiving.").max(80, "Use at most 80 characters."),
    holidayKey: z.string().trim().regex(/^[a-z_]{1,40}$/).optional(),
  })).min(1, "Tick at least one day, or enter one.").max(60),
  baseId: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.uuid().nullable()),
});

export async function addClosedDays(input: z.input<typeof addInput>): Promise<ActionResult<{ added: AddedClosedDay[]; skipped: number }>> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const parsed = addInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("closed_days_add", {
      p_items: parsed.data.items.map((i) => ({ day: i.day, name: i.name, holiday_key: i.holidayKey ?? null })),
      p_base: parsed.data.baseId,
    });
    if (error) return fail(notInstalled(error) || error.code === "42883" ? NOT_INSTALLED : dbErrorMessage(error));
    const r = data as { added: AddedClosedDay[]; skipped: number };
    revalidatePath("/settings");
    revalidatePath("/dispatch");
    revalidatePath("/command-center");
    const n = r.added.length;
    const work = r.added.reduce((s, a) => s + a.affected.length, 0);
    const message = n === 0
      ? "Those days were already closed."
      : `${n} closed day${n === 1 ? "" : "s"} added.${work ? ` ${work} order${work === 1 ? " has" : "s have"} work on ${n === 1 ? "it" : "them"}: listed below and on the Command Center. Nothing was moved.` : ""}`;
    return ok(r, message);
  });
}

export async function removeClosedDay(id: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const parsed = z.uuid().safeParse(id);
    if (!parsed.success) return fail("Closed day not found.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("closed_day_remove", { p_id: parsed.data });
    if (error) return fail(notInstalled(error) || error.code === "42883" ? NOT_INSTALLED : dbErrorMessage(error));
    revalidatePath("/settings");
    revalidatePath("/dispatch");
    revalidatePath("/command-center");
    return ok(undefined, "Closed day removed. Work can be scheduled on it again.");
  });
}
