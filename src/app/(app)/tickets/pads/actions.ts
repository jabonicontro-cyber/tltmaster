"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { parsePadCount, parsePadStart } from "@/lib/tickets/pads";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Blank ticket pads (TKP1). Printing reserves numbers: tickets.edit (the people who enter delivery tickets), checked
// here and again by public.ticket_pad_reserve, which locks the company's counter so two prints never share a number.
// The starting number is a company setting: settings.manage, once, before the first print.

const MISSING = new Set(["PGRST202", "42883", "42P01"]);
const NOT_YET = "Printing blank tickets is not available yet: it needs a database update. Ask your Taviron contact.";

/** Reserve the next numbers; the printable page opens with the returned range. Sent twice: the same range. */
export async function reservePad(formData: FormData): Promise<ActionResult<{ id: string }>> {
  return guard(async () => {
    await assertPermission("tickets.edit");
    const count = parsePadCount(formData.get("count"));
    if (!count.ok) return fail(count.error, { count: count.error });
    const key = z.uuid().safeParse(formData.get("request_key"));
    if (!key.success) return fail("Refresh the page and try again.");
    const { data, error } = await (await createClient()).rpc("ticket_pad_reserve", { p_count: count.count, p_request_key: key.data });
    if (error) return fail(MISSING.has(error.code ?? "") ? NOT_YET : dbErrorMessage(error));
    revalidatePath("/tickets/pads");
    return ok({ id: (data as { id: string }).id });
  });
}

/** The number the first printed ticket gets, for a company moving from existing paper books. Once only. */
export async function setPadStart(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const start = parsePadStart(formData.get("first"));
    if (!start.ok) return fail(start.error, { first: start.error });
    const { error } = await (await createClient()).rpc("ticket_pad_set_start", { p_first: start.first });
    if (error) return fail(MISSING.has(error.code ?? "") ? NOT_YET : dbErrorMessage(error));
    revalidatePath("/tickets/pads");
    return ok(undefined, `The first printed ticket will be number ${start.first}.`);
  });
}
