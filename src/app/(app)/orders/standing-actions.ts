"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { isOperationalDate } from "@/lib/dates";
import { can, canCreateOrders } from "@/lib/permissions";
import { MAX_REPEAT_DATES, repeatDatesProblem } from "@/lib/orders/standing-jobs";
import { creditHoldSentence } from "@/lib/dispatch/board";
import { assertAnyPermission, getAccess } from "@/server/auth";
import { creditGate, creditHolds, holdSummary, recordCreditOverride } from "@/server/credit";
import { businessToday } from "@/server/data/settings";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { moduleIsOn } from "@/server/modules";
import { createClient } from "@/server/supabase/server";
import { closedDayFailure } from "@/server/closed-days";
import { isClosedDayError } from "@/lib/closed-days";
import { setOrderStatus } from "./actions";
import type { StandingScheduleResult } from "@/server/orders/standing-schedule";

// Repeat an order and standing jobs (RO1, owner decisions 2026-11-28; migration 20261120025100). Each action checks
// orders.create or orders.edit and that Orders is switched on here; the database checks both again and saves every draft
// through save_order_draft (its permission, credit hold, tax and price rules). Confirming and skipping are the normal
// order status changes (setOrderStatus), with their checks.

const NOT_INSTALLED = "Standing jobs need a database update that is not installed yet.";
const missingFn = (e: { code?: string } | null) => Boolean(e && (e.code === "PGRST202" || e.code === "42883" || e.code === "PGRST205" || e.code === "42P01"));

async function requireOrdersOn() {
  if (!(await moduleIsOn("orders"))) return fail("Orders are switched off for this company (Settings, What you use).");
  return null;
}

/**
 * "Repeat this order" also copies where the loads are picked up and the daily time window (owner walkthrough
 * 2026-11-30), set on each new draft through the normal calls with their own permission checks and history:
 * set_order_pickup (orders.edit) and update_order_schedule (orders.schedule; the window only, no delivery date).
 * Returns what could not be copied, in plain words; the drafts are kept either way.
 */
async function copyPickupAndWindow(supabase: Awaited<ReturnType<typeof createClient>>, access: Awaited<ReturnType<typeof assertAnyPermission>>, sourceId: string, orderIds: string[]): Promise<string[]> {
  if (orderIds.length === 0) return [];
  const missed: string[] = [];
  const src = (await supabase.from("orders").select("window_start, window_end").eq("id", sourceId).maybeSingle()).data as { window_start: string | null; window_end: string | null } | null;
  // The pickup column arrives with 20261120006600; without it there is nothing to copy.
  const pickup = await supabase.from("orders").select("pickup_location_id").eq("id", sourceId).maybeSingle();
  const pickupId = pickup.error ? null : ((pickup.data as { pickup_location_id: string | null } | null)?.pickup_location_id ?? null);
  if (pickupId) {
    let done = can(access, "orders.edit");
    for (const id of orderIds) {
      if (!done) break;
      const { error } = await supabase.rpc("set_order_pickup", { p_order: id, p_location: pickupId });
      if (error) done = false;
    }
    if (!done) missed.push("pickup location");
  }
  if (src?.window_start && src.window_end) {
    let done = can(access, "orders.schedule");
    for (const id of orderIds) {
      if (!done) break;
      const { error } = await supabase.rpc("update_order_schedule", {
        p_order_id: id,
        p_expected_edit_seq: null,
        p_payload: { scheduled_start: null, scheduled_end: null, window_start: src.window_start, window_end: src.window_end, scheduling_notes: "" },
      });
      if (error) done = false;
    }
    if (!done) missed.push("time window");
  }
  return missed;
}

function revalidateStanding() {
  revalidatePath("/orders");
  revalidatePath("/orders/standing");
  revalidatePath("/orders/standing/confirm");
  revalidatePath("/command-center");
}

const repeatInput = z.object({
  orderId: z.uuid("Order not found."),
  dates: z.array(z.string().trim()).min(1, "Choose a date for the new order.").max(MAX_REPEAT_DATES * 2),
  creditReason: z.string().trim().max(500).optional(),
  /** Why the new orders go ahead on a closed day (CD1); only after the closed day was shown, with Schedule on closed days. */
  closedDayReason: z.string().trim().max(500).optional(),
});

/**
 * "Repeat this order": one new draft per date, copying the order's customer, contact, site, instructions, terms, lines
 * and rates (never the PO). The person lands on the (first) new draft to review and confirm it.
 */
export async function repeatOrder(input: z.input<typeof repeatInput>): Promise<ActionResult<{ orders: Array<{ id: string; number: string; date: string; priceCheck: boolean }> }>> {
  return guard(async () => {
    const access = await assertAnyPermission("orders.create", "orders.edit");
    const off = await requireOrdersOn();
    if (off) return off;
    const parsed = repeatInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const { today } = await businessToday();
    const problem = repeatDatesProblem(parsed.data.dates, today);
    if (problem) return fail(problem, { dates: problem });
    const dates = [...new Set(parsed.data.dates.filter((d) => isOperationalDate(d)))].sort();
    const supabase = await createClient();
    // Credit hold (B128), as for any new order: someone who can change orders goes ahead with a recorded reason;
    // everyone else is told who decides (the database refuses them too).
    const src = (await supabase.from("orders").select("customer_id").eq("id", parsed.data.orderId).maybeSingle()).data as { customer_id: string } | null;
    if (!src) return fail("Order not found.");
    const mayGoAhead = can(access, "orders.edit");
    if (!mayGoAhead) {
      const hold = (await creditHolds([src.customer_id])).get(src.customer_id);
      if (hold) return fail(`${creditHoldSentence(`${hold.name} is ${holdSummary(hold)}`)} A new order for a customer on hold needs someone who can change orders.`);
    }
    const gate = mayGoAhead ? await creditGate(src.customer_id, parsed.data.creditReason) : null;
    if (gate) return fail(gate.message, { creditReason: "Give a reason to go ahead." });
    // Closed days (CD1): refused by the database; with a reason and Schedule on closed days, made and kept (recorded).
    const closedReason = parsed.data.closedDayReason && parsed.data.closedDayReason.length >= 3 && can(access, "dispatch.closed_days") ? parsed.data.closedDayReason : null;
    const { data, error } = closedReason
      ? await supabase.rpc("repeat_order_closed_day", { p_order_id: parsed.data.orderId, p_dates: dates, p_reason: closedReason })
      : await supabase.rpc("repeat_order", { p_order_id: parsed.data.orderId, p_dates: dates });
    if (error && isClosedDayError(error)) return closedDayFailure(error, access);
    if (error) return fail(missingFn(error) ? "Repeating an order needs a database update that is not installed yet." : dbErrorMessage(error));
    const made = ((data as { orders: Array<{ order_id: string; order_number: string; date: string; price_check: boolean }> }).orders ?? []).map((o) => ({ id: o.order_id, number: o.order_number, date: o.date, priceCheck: o.price_check }));
    if (mayGoAhead && parsed.data.creditReason) for (const o of made) await recordCreditOverride(src.customer_id, "order", o.id, parsed.data.creditReason);
    const missed = await copyPickupAndWindow(supabase, access, parsed.data.orderId, made.map((o) => o.id));
    revalidatePath("/orders");
    revalidatePath(`/orders/${parsed.data.orderId}`);
    revalidatePath("/command-center");
    const names = made.map((o) => o.number).join(", ");
    const notCopied = missed.length ? ` The ${missed.join(" and ")} could not be copied: add ${missed.length === 1 ? "it" : "them"} on the new order.` : "";
    return ok({ orders: made }, `${made.length === 1 ? `Draft ${names} made. Check it, then confirm it.` : `${made.length} drafts made: ${names}. Check each, then confirm it.`}${notCopied}`);
  });
}

const time = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter a time, for example 07:00.");
const standingInput = z.object({
  id: z.uuid().optional(),
  expectedEditSeq: z.number().int().optional(),
  name: z.string().trim().min(1, "Give the standing job a name, for example “Weekly gravel to Riverside”.").max(120),
  sourceOrderId: z.uuid("Choose the order to copy each week."),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1, "Choose the days of the week it runs.").max(7),
  jobType: z.enum(["loads", "truck_day"]),
  loadsPerDay: z.number().int().min(1, "Enter the number of loads a day (1 to 200).").max(200, "Enter the number of loads a day (1 to 200).").nullable(),
  startTimes: z.array(time).max(50, "At most 50 trucks."),
  startDate: z.string().trim().refine(isOperationalDate, "Choose the first day it runs."),
  endDate: z.string().trim().refine((v) => v === "" || isOperationalDate(v), "Enter the last day in full, or leave it empty.").default(""),
  paused: z.boolean().default(false),
  skippedDates: z.array(z.string().trim().refine(isOperationalDate, "Enter each day to skip in full.")).max(366).default([]),
});
export type StandingJobInput = z.input<typeof standingInput>;

/** Set up or change a standing job (audited in the database). Then prepares what is due now, so the drafts appear. */
export async function saveStandingJob(input: StandingJobInput): Promise<ActionResult<{ id: string; prepared: number }>> {
  return guard(async () => {
    await assertAnyPermission("orders.create", "orders.edit");
    const off = await requireOrdersOn();
    if (off) return off;
    const parsed = standingInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const f = parsed.data;
    if (f.jobType === "loads" && f.loadsPerDay === null) return fail("Enter the number of loads a day (1 to 200).", { loadsPerDay: "Enter the number of loads a day." });
    if (f.jobType === "loads" && f.startTimes.length > 1) return fail("Enter one start time for the first load, or none.");
    if (f.jobType === "truck_day" && f.startTimes.length === 0) return fail("Enter a start time for each truck.", { startTimes: "Add at least one truck with its start time." });
    if (f.endDate && f.endDate < f.startDate) return fail("The last day must be on or after the first day.", { endDate: "The last day must be on or after the first day." });
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("save_standing_job", { p_payload: {
      id: f.id ?? null, expected_edit_seq: f.expectedEditSeq ?? null, name: f.name, source_order_id: f.sourceOrderId, weekdays: f.weekdays,
      job_type: f.jobType, loads_per_day: f.jobType === "loads" ? f.loadsPerDay : null, start_times: f.startTimes,
      start_date: f.startDate, end_date: f.endDate || null, paused: f.paused, skipped_dates: f.skippedDates,
    } });
    if (error) return fail(missingFn(error) ? NOT_INSTALLED : dbErrorMessage(error));
    const id = (data as { id: string }).id;
    const prep = await supabase.rpc("prepare_standing_jobs");
    const prepared = prep.error ? 0 : Number((prep.data as { prepared?: number } | null)?.prepared ?? 0);
    revalidateStanding();
    revalidatePath(`/orders/standing/${id}`);
    const tail = prepared ? ` ${prepared} draft ${prepared === 1 ? "order" : "orders"} prepared to confirm.` : f.paused ? " It is paused: no drafts are prepared until you resume it." : "";
    return ok({ id, prepared }, `Standing job saved.${tail}`);
  });
}

/**
 * Prepare the coming week's drafts now (idempotent; nothing happens when they exist). Called when someone who can create
 * orders opens the Command Center or the standing jobs pages, so drafts appear on the company's chosen day.
 */
export async function prepareStandingJobs(): Promise<ActionResult<{ prepared: number }>> {
  return guard(async () => {
    const access = await getAccess();
    if (!canCreateOrders(access) || !(await moduleIsOn("orders"))) return ok({ prepared: 0 });
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("prepare_standing_jobs");
    if (error) return ok({ prepared: 0 });
    const prepared = Number((data as { prepared?: number } | null)?.prepared ?? 0);
    if (prepared) revalidateStanding();
    return ok({ prepared }, prepared ? `${prepared} standing job ${prepared === 1 ? "order" : "orders"} prepared for next week, to confirm.` : undefined);
  });
}

const draftsInput = z.array(z.object({ orderId: z.uuid(), editSeq: z.number().int() })).min(1).max(200);

/** Confirm prepared drafts through the normal confirm path, one after another; says which ones could not be. */
export async function confirmStandingDrafts(drafts: Array<{ orderId: string; editSeq: number }>): Promise<ActionResult<{ confirmed: string[]; failed: Array<{ orderId: string; error: string }>; left: StandingScheduleResult[] }>> {
  return guard(async () => {
    await assertAnyPermission("orders.create", "orders.edit");
    const parsed = draftsInput.safeParse(drafts);
    if (!parsed.success) return fail("Choose the orders to confirm.");
    const confirmed: string[] = [];
    const failed: Array<{ orderId: string; error: string }> = [];
    // Confirmed orders that could not be scheduled with their loads (the reason, and the closed-day prompt).
    const left: StandingScheduleResult[] = [];
    let lastMessage = "";
    for (const d of parsed.data) {
      const r = await setOrderStatus({ orderId: d.orderId, from: "draft", status: "confirmed", note: "", expectedEditSeq: d.editSeq });
      if (r.ok) {
        confirmed.push(d.orderId);
        lastMessage = r.message ?? "";
        if (r.data.standing && !r.data.standing.done) left.push(r.data.standing);
      } else failed.push({ orderId: d.orderId, error: r.error });
    }
    revalidateStanding();
    revalidatePath("/dispatch");
    if (!confirmed.length) return fail(failed.length === 1 ? failed[0].error : `None confirmed. ${failed[0]?.error ?? ""}`.trim());
    const ready = confirmed.length - left.length;
    const message = confirmed.length === 1 && !failed.length
      ? lastMessage || "Order confirmed."
      : [
          `${confirmed.length} confirmed`,
          ready ? `${ready} scheduled on ${ready === 1 ? "its day" : "their days"} with ${ready === 1 ? "its" : "their"} loads` : "",
          left.length ? `${left.length} still to schedule or plan (see each order below)` : "",
          failed.length ? `${failed.length} not confirmed (see each order)` : "",
        ].filter(Boolean).join("; ") + ".";
    return ok({ confirmed, failed, left }, message);
  });
}

/** Skip one day: the prepared draft is canceled through the normal path (with its reason); it is never prepared again. */
export async function skipStandingDraft(orderId: string, editSeq: number): Promise<ActionResult> {
  return guard(async () => {
    await assertAnyPermission("orders.create", "orders.edit");
    const r = await setOrderStatus({ orderId, from: "draft", status: "canceled", note: "Skipped: not needed this day (standing job)", expectedEditSeq: editSeq });
    revalidateStanding();
    if (!r.ok) return fail(r.error);
    return ok(undefined, "Day skipped. The draft is canceled and is not prepared again.");
  });
}
