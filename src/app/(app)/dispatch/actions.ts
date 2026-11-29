"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { OPERATIONAL_DATE_MESSAGE, isIsoDate, isOperationalDate } from "@/lib/dates";
import { HOS_REQUIRED_MESSAGE, approvalNote, hosApprovalAllowed } from "@/lib/hos";
import { loadHosProvider } from "@/server/data/telematics";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";
import { pushSoon } from "@/server/push";
import { deliveryLocationMessage, orderHasDeliveryLocation } from "@/server/orders/delivery-location";
import { creditGate, creditHolds, holdSummary, orderCustomer, recordCreditOverride, rpcWithCreditReason } from "@/server/credit";
import { checkPair } from "@/lib/dispatch/smart";
import { creditHoldSentence } from "@/lib/dispatch/board";
import { driverNotice } from "./driver-notice";
import { checkAssignment } from "@/lib/optimization/plan";
import { getOptimizationInput } from "@/server/data/optimization";
import { getSmartDispatchInput } from "@/server/data/smart-dispatch";
import { closedDayFailure, withClosedDayKeep } from "@/server/closed-days";
import { isClosedDayError } from "@/lib/closed-days";

const optionalUuid = z.preprocess((v) => (v === "" || v === undefined ? null : v), z.uuid().nullable());
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Enter a valid time.");

function revalidateBoard(orderId?: string) {
  revalidatePath("/dispatch");
  revalidatePath("/command-center");
  if (orderId) revalidatePath(`/orders/${orderId}`);
}

const loadInput = z
  .object({
    loadId: optionalUuid,
    orderId: z.uuid("Invalid order."),
    loadDate: z.string().refine(isOperationalDate, OPERATIONAL_DATE_MESSAGE),
    startTime: time,
    endTime: time,
    plannedQuantity: z
      .string()
      .trim()
      .default("")
      .refine((v) => v === "" || (/^\d{1,6}(\.\d{1,3})?$/.test(v) && Number(v) > 0), "Enter a quantity greater than 0 with up to 3 decimals."),
    unitCode: z.string().default(""),
    notes: z.string().trim().max(1000).default(""),
    /** Why the work goes ahead on a closed day (CD1); only after the closed day was shown, with Schedule on closed days. */
    closedDayReason: z.string().trim().max(500).optional(),
  })
  .superRefine((l, ctx) => {
    if (l.endTime <= l.startTime) ctx.addIssue({ code: "custom", message: "Must be after the start time.", path: ["endTime"] });
    if (Boolean(l.plannedQuantity) !== Boolean(l.unitCode)) ctx.addIssue({ code: "custom", message: "Enter both quantity and unit, or neither.", path: [l.plannedQuantity ? "unitCode" : "plannedQuantity"] });
  });

export async function saveLoad(input: z.input<typeof loadInput>): Promise<ActionResult<{ loadId: string; loadNumber: number }>> {
  return guard(async () => {
    const access = await assertPermission("dispatch.edit");
    const parsed = loadInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const l = parsed.data;
    const supabase = await createClient();
    // A closed day (CD1) is refused by the database; with a reason (and Schedule on closed days) the day is kept for
    // this order and the load saved again.
    const { data, error } = await withClosedDayKeep(supabase, l.orderId, l.closedDayReason, () => supabase.rpc("save_order_load", {
      p_payload: {
        load_id: l.loadId,
        order_id: l.orderId,
        load_date: l.loadDate,
        start_time: l.startTime,
        end_time: l.endTime,
        planned_quantity: l.plannedQuantity || null,
        unit_code: l.unitCode || null,
        notes: l.notes,
      },
    }));
    if (error && isClosedDayError(error)) return closedDayFailure(error, access);
    if (error) return fail(dbErrorMessage(error));
    pushSoon(); // a changed date or time tells the driver (lock screen too, once the keys exist)
    const r = data as { load_id: string; load_number: number };
    revalidateBoard(l.orderId);
    return ok({ loadId: r.load_id, loadNumber: r.load_number }, l.loadId ? `Load ${r.load_number} updated.` : `Load ${r.load_number} added.`);
  });
}

const reasonInput = z.object({ id: z.uuid("Invalid record."), reason: z.string().trim().min(1, "Enter a reason.").max(500), orderId: z.uuid() });

export async function cancelLoad(input: z.input<typeof reasonInput>): Promise<ActionResult> {
  return guard(async () => {
    // Taking a truck off work is not new work: allowed while the company is read-only for an overdue Taviron bill (PAY1).
    await assertPermission("dispatch.edit", { readOnlyOk: true });
    const parsed = reasonInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { error } = await supabase.rpc("cancel_order_load", { p_load_id: parsed.data.id, p_reason: parsed.data.reason });
    if (error) return fail(dbErrorMessage(error));
    revalidateBoard(parsed.data.orderId);
    return ok(undefined, "Load canceled.");
  });
}

const assignInput = z.object({
  loadId: z.uuid("Invalid load."),
  orderId: z.uuid(),
  truckId: z.uuid("Choose a truck."),
  trailerId: optionalUuid,
  driverId: z.uuid("Choose a driver."),
  note: z.string().trim().max(500).default(""),
  /** The assignment the user saw on the board (null when the load was unassigned). */
  replaceAssignmentId: optionalUuid,
  /** Why the driver works outside their scheduled shift (20261120003300); only after the shift check refused it. */
  offShiftReason: z.string().trim().max(500).optional(),
  /** Why the load goes ahead for a customer on credit hold (B128); only after the hold was shown. */
  creditReason: z.string().trim().max(500).optional(),
  /** Why the work goes ahead on a closed day (CD1); only after the closed day was shown. */
  closedDayReason: z.string().trim().max(500).optional(),
});

export async function assignLoad(input: z.input<typeof assignInput>): Promise<ActionResult<{ assignmentId: string; warnings: string[]; notice: string }>> {
  return guard(async () => {
    const access = await assertPermission("dispatch.edit");
    const parsed = assignInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const a = parsed.data;
    // Credit hold (B128): never blocked, but the dialog asks for a reason first (fieldErrors.creditHold).
    const customerId = await orderCustomer(a.orderId);
    const gate = customerId ? await creditGate(customerId, a.creditReason) : null;
    if (gate) return fail(gate.message, { creditHold: gate.message });
    const supabase = await createClient();
    const args = {
      p_load_id: a.loadId,
      p_truck_id: a.truckId,
      p_trailer_id: a.trailerId,
      p_driver_id: a.driverId,
      p_note: a.note,
      p_replace_assignment_id: a.replaceAssignmentId,
    };
    // The database checks the credit hold again and records the reason with the assignment (financial review L2).
    const run = () => (a.offShiftReason
      ? rpcWithCreditReason(supabase, "assign_load_off_shift", { ...args, p_reason: a.offShiftReason }, a.creditReason)
      : rpcWithCreditReason(supabase, "assign_load", args, a.creditReason));
    // A closed day (CD1): with a reason the day is kept for this order and the assignment tried again.
    let recordedByDatabase = false;
    const { data, error } = await withClosedDayKeep(supabase, a.orderId, a.closedDayReason, async () => {
      const r = await run();
      recordedByDatabase = r.recorded;
      return { data: r.data, error: r.error };
    });
    const byDatabase = recordedByDatabase;
    if (error && isClosedDayError(error)) return closedDayFailure(error, access);
    // The driver is scheduled off then: the dialog asks for a reason and tries again (fieldErrors.offShift).
    if (error && error.hint === "off_shift") return fail(error.message, { offShift: error.message });
    // Put on hold since the board was loaded: the dialog asks for a reason (fieldErrors.creditHold).
    if (error && error.hint === "credit_hold") return fail(error.message, { creditHold: error.message });
    if (error) return fail(dbErrorMessage(error));
    pushSoon();
    const r = data as { assignment_id: string; warnings: string[] };
    const recorded = byDatabase || !customerId || !a.creditReason ? true : await recordCreditOverride(customerId, "assignment", r.assignment_id, a.creditReason);
    revalidateBoard(a.orderId);
    const warnings = recorded ? r.warnings : [...(r.warnings ?? []), "The reason for going ahead despite the credit hold could not be recorded."];
    const notice = await driverNotice([a.driverId]);
    return ok({ assignmentId: r.assignment_id, warnings, notice }, `${a.replaceAssignmentId ? "Load reassigned." : "Load assigned."}${notice ? ` ${notice}` : ""}`);
  });
}

export async function cancelAssignment(input: z.input<typeof reasonInput>): Promise<ActionResult> {
  return guard(async () => {
    // Unassigning is not new work: allowed while read-only for an overdue Taviron bill (PAY1).
    await assertPermission("dispatch.edit", { readOnlyOk: true });
    const parsed = reasonInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { error } = await supabase.rpc("cancel_assignment", { p_assignment_id: parsed.data.id, p_reason: parsed.data.reason });
    if (error) return fail(dbErrorMessage(error));
    revalidateBoard(parsed.data.orderId);
    return ok(undefined, "Assignment removed.");
  });
}

const scheduleInput = z
  .object({
    orderId: z.uuid("Invalid order."),
    expectedEditSeq: z.number().int().nonnegative(),
    start: z.string().refine(isOperationalDate, OPERATIONAL_DATE_MESSAGE),
    end: z.string().default("").refine((v) => v === "" || isOperationalDate(v), OPERATIONAL_DATE_MESSAGE),
    /** Why the order goes ahead on a closed day (CD1); only after the closed day was shown. */
    closedDayReason: z.string().trim().max(500).optional(),
  })
  .superRefine((s, ctx) => {
    if (s.end && s.end < s.start) ctx.addIssue({ code: "custom", message: "Must be on or after the delivery date.", path: ["end"] });
  });

/**
 * Give a confirmed order its delivery dates and mark it Scheduled, from the
 * dispatch board's "Needs scheduling" queue. Uses the same database functions
 * (and checks) as the order page: the schedule first (edit-sequence checked,
 * so a stale screen cannot overwrite a newer change), then the status.
 */
export async function scheduleOrderFromQueue(input: z.input<typeof scheduleInput>): Promise<ActionResult<{ date: string }>> {
  return guard(async () => {
    const access = await assertPermission("orders.schedule");
    const parsed = scheduleInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const { orderId, expectedEditSeq, start, end, closedDayReason } = parsed.data;
    const supabase = await createClient();
    // The delivery location first (walkthrough D9), so a refusal never leaves the dates saved on an unscheduled order.
    const where = await orderHasDeliveryLocation(supabase, orderId);
    if (where && !where.has) return fail(deliveryLocationMessage(where.orderNumber));
    const { data, error } = await withClosedDayKeep(supabase, orderId, closedDayReason, () => supabase.rpc("update_order_schedule", {
      p_order_id: orderId,
      p_expected_edit_seq: expectedEditSeq,
      p_payload: { scheduled_start: start, scheduled_end: end || null },
    }));
    if (error && isClosedDayError(error)) return closedDayFailure(error, access);
    if (error) return fail(dbErrorMessage(error));
    const seq = (data as { edit_seq: number }).edit_seq;
    const { error: sErr } = await supabase.rpc("set_order_status", { p_order_id: orderId, p_status: "scheduled", p_note: "Scheduled from the dispatch queue", p_expected_edit_seq: seq });
    revalidateBoard(orderId);
    revalidatePath("/orders");
    if (sErr) return fail(`The dates were saved, but the order could not be marked Scheduled: ${dbErrorMessage(sErr)}`);
    return ok({ date: start }, "Scheduled. It is now on the board for that day.");
  });
}

const pairInput = z.object({ loadId: z.uuid(), truckId: z.uuid(), driverId: z.uuid(), trailerId: z.uuid().nullish(), loadDate: z.string().refine(isIsoDate), hosConfirmed: z.boolean().default(false) });

/**
 * Approve a Smart Dispatch proposal. Re-checks the pair against current data,
 * then assigns through public.assign_load — the same function, permission and
 * database checks as a manual assignment (eligibility, capacity, conflicts,
 * and a refusal if someone else assigned the load meanwhile). Recorded in the
 * order's history as an approved proposal.
 */
export async function approveRecommendation(input: z.input<typeof pairInput>): Promise<ActionResult<{ warnings: string[]; notice: string }>> {
  return guard(async () => {
    await assertPermission("dispatch.edit");
    const parsed = pairInput.safeParse(input);
    if (!parsed.success) return fail("Invalid proposal.");
    const { loadId, truckId, driverId, loadDate, hosConfirmed } = parsed.data;
    const trailerId = parsed.data.trailerId ?? null;
    // Hours of service (lib/hos): current provider-feed hours verify a driver; otherwise the dispatcher confirms them.
    if (!hosApprovalAllowed(await loadHosProvider([driverId]), [driverId], loadDate, hosConfirmed)) return fail(HOS_REQUIRED_MESSAGE);
    // A tractor's proposal carries its trailer: checked with the trailer rules (the same as Plan the day).
    const check = trailerId
      ? checkAssignment(await getOptimizationInput(loadDate), loadId, truckId, trailerId, driverId)
      : checkPair(await getSmartDispatchInput(loadDate, loadDate), loadId, truckId, driverId);
    if (!check.ok) {
      revalidateBoard();
      return fail(`This proposal is no longer valid: ${check.reasons.join(" ")} The proposals have been refreshed; review them again.`);
    }
    const supabase = await createClient();
    // Credit hold (B128): a proposal is not approved in one click; the load is assigned from the board with a reason.
    const held = await loadCreditHold(loadId);
    if (held) return fail(`${creditHoldSentence(`${held.name} is ${holdSummary(held)}`)} Assign this load from the board to give a reason for going ahead.`);
    const { data, error } = await supabase.rpc("assign_load", {
      p_load_id: loadId, p_truck_id: truckId, p_trailer_id: trailerId, p_driver_id: driverId, p_note: approvalNote("Approved Smart Dispatch proposal", hosConfirmed), p_replace_assignment_id: null,
    });
    revalidateBoard();
    if (error) return fail(`Not assigned: ${dbErrorMessage(error)} Review the refreshed proposals.`);
    pushSoon();
    const notice = await driverNotice([driverId]);
    return ok({ warnings: ((data as { warnings: string[] }).warnings ?? []), notice }, `Assigned.${notice ? ` ${notice}` : ""}`);
  });
}

const rejectInput = z.object({ loadId: z.uuid(), truckId: z.uuid(), driverId: z.uuid(), reason: z.string().trim().max(300).default("") });

/** Reject one proposed pair for a load; the next feasible pair is proposed instead. Nothing is assigned or removed. */
export async function rejectRecommendation(input: z.input<typeof rejectInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("dispatch.edit");
    const parsed = rejectInput.safeParse(input);
    if (!parsed.success) return fail("Invalid proposal.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("reject_dispatch_recommendation", { p_load_id: parsed.data.loadId, p_truck_id: parsed.data.truckId, p_driver_id: parsed.data.driverId, p_reason: parsed.data.reason });
    revalidateBoard();
    if (error) return fail(dbErrorMessage(error));
    return ok(undefined, "Rejected. The next option is proposed.");
  });
}

/** Consider a load's rejected pairs again. */
export async function reconsiderRecommendations(loadId: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("dispatch.edit");
    if (!z.uuid().safeParse(loadId).success) return fail("Invalid load.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("reconsider_dispatch_recommendations", { p_load_id: loadId });
    revalidateBoard();
    if (error) return fail(dbErrorMessage(error));
    return ok(undefined, "Rejected options will be proposed again.");
  });
}

/** The credit hold of a load's customer, if any (B128). */
async function loadCreditHold(loadId: string) {
  const supabase = await createClient();
  const { data } = await supabase.from("order_loads").select("orders(customer_id)").eq("id", loadId).maybeSingle();
  const customerId = (data as unknown as { orders: { customer_id: string } | null } | null)?.orders?.customer_id;
  return customerId ? (await creditHolds([customerId])).get(customerId) ?? null : null;
}
