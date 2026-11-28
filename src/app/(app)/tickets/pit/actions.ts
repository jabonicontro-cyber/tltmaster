"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// People's decisions on pit tickets (PT1). Each one is checked and audited by the database (tickets.review); nothing
// here changes a delivery ticket: corrections go through the ticket's own correction page.

const id = z.uuid();

function refresh() {
  revalidatePath("/tickets", "layout");
  revalidatePath("/command-center");
}

async function run(fn: string, args: Record<string, unknown>, message: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("tickets.review");
    const { error } = await (await createClient()).rpc(fn, args);
    if (error) return fail(dbErrorMessage(error));
    refresh();
    return ok(undefined, message);
  });
}

/** A person confirms that this pit ticket is this delivery ticket (a suggestion, or a pick among tickets with its number). */
export async function confirmPitMatch(pitId: string, ticketId: string): Promise<ActionResult> {
  if (!id.safeParse(pitId).success || !id.safeParse(ticketId).success) return fail("Refresh the page and try again.");
  return run("pit_ticket_confirm", { p_pit: pitId, p_ticket: ticketId }, "Matched. The pit ticket now counts as ticketed.");
}

/** "Not this ticket": a suggestion, or a match, is not this pit ticket. */
export async function rejectPitMatch(pitId: string, ticketId: string): Promise<ActionResult> {
  if (!id.safeParse(pitId).success || !id.safeParse(ticketId).success) return fail("Refresh the page and try again.");
  return run("pit_ticket_reject", { p_pit: pitId, p_ticket: ticketId }, "Noted: not this ticket.");
}

export async function markPitNotOurs(pitId: string, reason: string): Promise<ActionResult> {
  if (!id.safeParse(pitId).success) return fail("Refresh the page and try again.");
  const r = reason.trim();
  if (!r) return fail("Say why it is not yours, for example \"Another hauler's truck\".", { reason: "Say why it is not yours." });
  if (r.length > 300) return fail("Keep the reason under 300 characters.", { reason: "At most 300 characters." });
  return run("pit_ticket_not_ours", { p_pit: pitId, p_reason: r }, "Marked as not ours.");
}

export async function undoPitNotOurs(pitId: string): Promise<ActionResult> {
  if (!id.safeParse(pitId).success) return fail("Refresh the page and try again.");
  return run("pit_ticket_not_ours_undo", { p_pit: pitId }, "Back in the list.");
}

/** "Keep the ticket's figure": the office checked the difference and the ticket is right (nothing changes on the ticket). */
export async function keepTicketFigure(pitId: string, note: string): Promise<ActionResult> {
  if (!id.safeParse(pitId).success) return fail("Refresh the page and try again.");
  const n = note.trim();
  if (!n) return fail("Say why the ticket's figure is right, for example \"Checked the scale ticket\".", { note: "Say why the ticket is right." });
  if (n.length > 500) return fail("Keep the note under 500 characters.", { note: "At most 500 characters." });
  return run("pit_ticket_keep_difference", { p_pit: pitId, p_note: n }, "Kept the ticket's figure.");
}
