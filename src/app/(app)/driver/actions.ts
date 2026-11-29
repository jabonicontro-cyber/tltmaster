"use server";

import { pushSoon } from "@/server/push";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { OPERATIONAL_DATE_MESSAGE, isOperationalDate } from "@/lib/dates";
import { REPORT_KINDS } from "@/lib/driver/rules";
import { quantityError } from "@/lib/tickets/rules";
import { padNumberError } from "@/lib/tickets/pads";
import { MISTAKE_FIELDS, mistakeError } from "@/lib/tickets/mistakes";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

const ticketInput = z
  .object({
    assignmentId: z.uuid("This load is no longer available. Go back to My Day."),
    orderLineId: z.uuid("Choose what you delivered."),
    deliveredDate: z.string().refine(isOperationalDate, OPERATIONAL_DATE_MESSAGE),
    deliveredTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter the delivery time."),
    quantity: z.string().trim(),
    unitCode: z.string().min(1, "Tap the unit on the paper ticket."),
    externalReference: z.string().trim().max(60).default(""),
    /** The red number on the company's printed blank ticket (TKP1): "" for none. */
    padNumber: z.string().trim().max(9, "Digits only.").default(""),
    notes: z.string().trim().max(2000).default(""),
    /** Made when the form opens and kept for retries: a repeated send returns the same ticket. */
    submissionKey: z.uuid(),
    confirmDuplicate: z.boolean().default(false),
    /** Photos already uploaded and confirmed (attached in the same transaction as the ticket). */
    photoIds: z.array(z.uuid()).max(3, "At most 3 photos per ticket.").default([]),
  })
  .superRefine((t, ctx) => {
    const q = quantityError(t.quantity, t.unitCode);
    if (q) ctx.addIssue({ code: "custom", message: q, path: ["quantity"] });
    const pad = padNumberError(t.padNumber);
    if (pad) ctx.addIssue({ code: "custom", message: pad, path: ["padNumber"] });
  });

type Sent = { ticketId: string; ticketNumber: string; status: string; created: boolean };
type Outcome = ActionResult<Sent> | { ok: false; error: string; needsConfirmation: true };

/** Driver ticket: the server checks the load is the driver's own and applies every office rule. */
export async function submitDriverTicket(input: z.input<typeof ticketInput>): Promise<Outcome> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const parsed = ticketInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const t = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("driver_submit_ticket", {
      p_payload: {
        assignment_id: t.assignmentId,
        order_line_id: t.orderLineId,
        delivered_date: t.deliveredDate,
        delivered_time: t.deliveredTime,
        quantity: t.quantity,
        unit_code: t.unitCode,
        external_reference: t.externalReference,
        pad_number: t.padNumber,
        notes: t.notes,
        submission_key: t.submissionKey,
        confirm_duplicate: t.confirmDuplicate,
        photo_ids: t.photoIds,
      },
    });
    if (error) {
      if (error.code === "PT422") return { ok: false as const, error: error.message, needsConfirmation: true as const };
      return fail(dbErrorMessage(error));
    }
    const r = data as { ticket_id: string; ticket_number: string; status: string; created: boolean };
    pushSoon(); // a ticket ends the delivery: anything held while driving goes out as one catch-up
    revalidatePath("/driver");
    return ok({ ticketId: r.ticket_id, ticketNumber: r.ticket_number, status: r.status, created: r.created }, `Ticket ${r.ticket_number} sent to the office.`);
  }) as Promise<Outcome>;
}

const locationInput = z.object({
  ticketId: z.uuid(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100000).nullable(),
});

/**
 * Where the ticket was submitted (B98, owner 2026-10-27): the phone's position once, right after the driver sent the
 * ticket, for the customer's proof of delivery. Never tracked; the database accepts it only from the ticket's own
 * driver within 15 minutes, once. A refusal or failure changes nothing about the ticket.
 */
export async function recordTicketLocation(input: z.input<typeof locationInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const parsed = locationInput.safeParse(input);
    if (!parsed.success) return fail("That position is not valid.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("driver_record_ticket_location", { p_ticket: parsed.data.ticketId, p_lat: parsed.data.latitude, p_lng: parsed.data.longitude, p_accuracy: parsed.data.accuracy });
    if (error) return fail(dbErrorMessage(error));
    return ok(undefined, "Position saved with the ticket.");
  });
}

const reportInput = z.object({
  assignmentId: z.uuid("This load is no longer available. Go back to My Day."),
  kind: z.enum(REPORT_KINDS, "Choose what you are reporting."),
  equipment: z.enum(["", "truck", "trailer"]).default(""),
  description: z.string().trim().min(3, "Say in a few words what happened.").max(2000),
  submissionKey: z.uuid(),
});

export async function submitFieldReport(input: z.input<typeof reportInput>): Promise<ActionResult<{ created: boolean; reportId: string }>> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const parsed = reportInput.safeParse(input);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the report.");
    const r = parsed.data;
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("driver_submit_field_report", {
      p_payload: { assignment_id: r.assignmentId, kind: r.kind, equipment: r.equipment, description: r.description, submission_key: r.submissionKey },
    });
    if (error) return fail(dbErrorMessage(error));
    pushSoon(); // a breakdown is a critical alert for the office
    revalidatePath("/driver");
    revalidatePath("/field-reports");
    const d = data as { created: boolean; report_id: string };
    return ok({ created: d.created, reportId: d.report_id }, "Report sent to the office.");
  }) as Promise<ActionResult<{ created: boolean; reportId: string }>>;
}

const mistakeInput = z.object({
  ticketId: z.uuid("Choose the ticket."),
  field: z.enum(MISTAKE_FIELDS, "Choose what is wrong."),
  correctValue: z.string().trim().max(200, "Keep the correct value under 200 characters."),
  note: z.string().trim().max(1000, "Keep the note under 1000 characters."),
  submissionKey: z.uuid(),
});

/**
 * "Mistake on my ticket" (TM1, 20261120024720): the driver's own sent ticket only; the report goes to the office's
 * ticket review, never to dispatch. The database checks the driver, the ticket and the submission key again; the phone's
 * outbox sends the same key until it is in, so a retry never records twice.
 */
export async function reportTicketMistake(input: z.input<typeof mistakeInput>): Promise<ActionResult<{ created: boolean; reportId: string }>> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const parsed = mistakeInput.safeParse(input);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the report.");
    const r = parsed.data;
    const problem = mistakeError(r.field, r.correctValue, r.note);
    if (problem) return fail(problem);
    const { data, error } = await (await createClient()).rpc("ticket_mistake_report", {
      p_payload: { ticket_id: r.ticketId, field: r.field, correct_value: r.correctValue, note: r.note, submission_key: r.submissionKey },
    });
    if (error) return fail(error.code === "42883" || error.code === "PGRST202" ? "Reporting a mistake on a ticket is not available yet. Call the office." : dbErrorMessage(error));
    revalidatePath("/driver");
    revalidatePath("/tickets");
    const d = data as { created: boolean; report_id: string };
    return ok({ created: d.created, reportId: d.report_id }, "Sent to the office.");
  }) as Promise<ActionResult<{ created: boolean; reportId: string }>>;
}
