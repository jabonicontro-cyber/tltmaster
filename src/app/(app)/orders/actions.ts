"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { uuid } from "@/lib/schemas/common";
import {
  orderDetailsInput,
  orderDraftInput,
  orderScheduleInput,
  orderStatusInput,
  toOrderDetailsPayload,
  toOrderDraftPayload,
  toOrderSchedulePayload,
  type OrderDetailsInput,
  type OrderDraftInput,
  type OrderScheduleInput,
  type OrderStatusInput,
} from "@/lib/schemas/order";
import { ORDER_STATUS_LABELS, orderReasonMissing, orderTransitionPermissions } from "@/lib/orders/status";
import { NOTE_REQUIRED, URGENCY_LABELS, URGENCY_STATES } from "@/lib/orders/urgency";
import { OPERATIONAL_DATE_MESSAGE, formatDate, isOperationalDate, zonedTimeToUtc } from "@/lib/dates";
import { pushSoon } from "@/server/push";
import { priceConfirmedMessage } from "@/lib/orders/price-check";
import { businessToday } from "@/server/data/settings";
import { can, canSeeSalesTotals } from "@/lib/permissions";
import { rolesPhrase } from "@/lib/permission-words";
import { assertAnyPermission, assertPermission } from "@/server/auth";
import { rolesWith } from "@/server/permission-holders";
import { getCustomerQuoteContext } from "@/server/data/customers";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { closedDayFailure, withClosedDayKeep } from "@/server/closed-days";
import { isClosedDayError } from "@/lib/closed-days";
import { createClient } from "@/server/supabase/server";
import { creditGate, creditHolds, holdSummary, recordCreditOverride } from "@/server/credit";
import { creditHoldSentence } from "@/lib/dispatch/board";
import { deliveryLocationMessage, orderHasDeliveryLocation } from "@/server/orders/delivery-location";
import { scheduleStandingOrder, type StandingScheduleResult } from "@/server/orders/standing-schedule";
import type { EffectivePrice, OrderStatus } from "@/server/data/types";

function revalidateOrder(id: string) {
  revalidatePath("/orders");
  revalidatePath(`/orders/${id}`);
  revalidatePath("/command-center");
}

/**
 * Convert an accepted quote into an order. Safe to repeat: if the quote was
 * already converted (double click, retry, another user), the existing order
 * is returned with created = false. The database function enforces the
 * permission and the accepted status as well.
 */
export async function convertQuoteToOrder(quoteId: string, creditReason?: string): Promise<ActionResult<{ orderId: string; orderNumber: string; created: boolean }>> {
  return guard(async () => {
    await assertPermission("orders.edit");
    if (!uuid.safeParse(quoteId).success) return fail("Invalid quote.");
    const supabase = await createClient();
    // Credit hold (B128): a new order for a customer on hold needs a reason (an existing order just opens).
    const quote = (await supabase.from("quotes").select("customer_id").eq("id", quoteId).maybeSingle()).data as { customer_id: string } | null;
    const existing = (await supabase.from("orders").select("id").eq("source_quote_id", quoteId).limit(1)).data ?? [];
    const reason = creditReason?.trim().slice(0, 500);
    const gate = quote && !existing.length ? await creditGate(quote.customer_id, reason) : null;
    if (gate) return fail(gate.message, { creditReason: "Give a reason to go ahead." });
    const { data, error } = await supabase.rpc("convert_quote_to_order", { p_quote_id: quoteId });
    if (error) return fail(dbErrorMessage(error));
    const r = data as { order_id: string; order_number: string; created: boolean };
    if (quote && r.created && reason) await recordCreditOverride(quote.customer_id, "order", r.order_id, reason);
    revalidatePath("/orders");
    revalidatePath(`/quotes/${quoteId}`);
    revalidatePath("/command-center");
    return ok(
      { orderId: r.order_id, orderNumber: r.order_number, created: r.created },
      r.created ? `Order ${r.order_number} created.` : `This quote was already converted. Opening order ${r.order_number}.`,
    );
  });
}

/**
 * Who decides about a new order for a customer on credit hold, for people who may create orders but not go ahead for
 * a customer on hold (orders.create without orders.edit).
 */
async function creditHoldDecider(): Promise<string> {
  return `A new order for a customer on hold needs someone in ${rolesPhrase(await rolesWith("orders.edit"))}: ask one of them to enter it (they record why), or ask billing to release the hold. Loads of existing orders can still be dispatched with a reason.`;
}

/**
 * Create or edit a direct order (no quote) while it is a Draft. The database
 * prices every line (customer list → standard list → manual) and refuses
 * overrides and discounts without pricing.override.
 *
 * orders.edit: any draft, as before. orders.create (owner 2026-11-09, dispatchers take phoned-in orders): a new order
 * and the person's own draft only, never for a customer on credit hold (checked again in the database,
 * private.require_order_draft_save).
 */
export async function saveOrderDraft(input: OrderDraftInput): Promise<ActionResult<{ orderId: string; editSeq: number; orderNumber: string; totalCents: number | null }>> {
  return guard(async () => {
    const access = await assertAnyPermission("orders.create", "orders.edit");
    const parsed = orderDraftInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const isNew = !parsed.data.orderId;
    // Credit hold (B128): a new order for a customer on hold needs a reason, which is recorded; only people who can
    // change orders may give one. Everyone else is told who decides.
    const mayGoAhead = can(access, "orders.edit");
    if (isNew && !mayGoAhead) {
      const hold = (await creditHolds([parsed.data.customerId])).get(parsed.data.customerId);
      if (hold) return fail(`${creditHoldSentence(`${hold.name} is ${holdSummary(hold)}`)} ${await creditHoldDecider()}`);
    }
    const gate = isNew && mayGoAhead ? await creditGate(parsed.data.customerId, parsed.data.creditReason) : null;
    if (gate) return fail(gate.message, { creditReason: "Give a reason to go ahead." });
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("save_order_draft", { p_payload: toOrderDraftPayload(parsed.data) });
    if (error) return fail(dbErrorMessage(error));
    // The total comes back only for billing or pricing access (SEC7); a demo role preview without it gets none either.
    const r = data as { order_id: string; edit_seq: number; order_number: string; total_cents: number | null };
    if (!canSeeSalesTotals(access)) r.total_cents = null;
    if (isNew && mayGoAhead && parsed.data.creditReason) await recordCreditOverride(parsed.data.customerId, "order", r.order_id, parsed.data.creditReason);
    revalidateOrder(r.order_id);
    if (parsed.data.saveSite) revalidatePath(`/customers/${parsed.data.customerId}`);
    return ok({ orderId: r.order_id, editSeq: r.edit_seq, orderNumber: r.order_number, totalCents: r.total_cents === null ? null : Number(r.total_cents) }, `Order ${r.order_number} saved.`);
  });
}

/** Customer contacts, sites and configured prices for the direct-order editor. */
export async function loadOrderCustomerContext(customerId: string, onDate: string) {
  return guard(async () => {
    const access = await assertAnyPermission("orders.create", "orders.edit");
    if (!uuid.safeParse(customerId).success || !/^\d{4}-\d{2}-\d{2}$/.test(onDate)) return fail("Invalid request.");
    const context = await getCustomerQuoteContext(customerId);
    if (!context) return fail("Customer not found.");
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("effective_prices", { p_customer_id: customerId, p_on: onDate });
    if (error) return fail(dbErrorMessage(error));
    const hold = (await creditHolds([customerId])).get(customerId);
    return ok({
      ...context,
      prices: (data ?? []) as EffectivePrice[],
      creditHold: hold ? creditHoldSentence(`${hold.name} is ${holdSummary(hold)}`) : null,
      // People who may create orders but not go ahead for a customer on hold are told who decides (no reason field).
      creditDecider: hold && !can(access, "orders.edit") ? await creditHoldDecider() : null,
    });
  });
}

/**
 * Confirm a price typed on an order line without a price-list rate ("Price to be checked", financial review M1, owner
 * 2026-11-10). pricing.edit, pricing.override or billing.manage confirm; billing.manage may also correct each typed
 * per-unit price in the same step, with a reason (20261120016400), even on a confirmed order. Checked again in the
 * database, which recomputes the totals, records the old and new prices in the order's history, and refuses an order on
 * an issued invoice or a handed-off one, and any of it during a Taviron support visit.
 */
export async function confirmOrderPrice(orderId: string, note: string, corrections: Array<{ line_id: string; unit_rate_cents: number }> = []): Promise<ActionResult<{ confirmed: boolean; corrected: number }>> {
  return guard(async () => {
    if (corrections.length) await assertPermission("billing.manage");
    else await assertAnyPermission("pricing.edit", "pricing.override", "billing.manage");
    if (!uuid.safeParse(orderId).success) return fail("Order not found.");
    const parsed = z.array(z.object({ line_id: z.uuid(), unit_rate_cents: z.number().int().min(0).max(100_000_000) })).max(200).safeParse(corrections);
    if (!parsed.success) return fail("Enter each corrected price in dollars, for example 95 or 12.50.");
    const reason = note.trim().slice(0, 500);
    if (parsed.data.length && reason.length < 3) return fail("Say why the price is corrected.", { note: "Say why the price is corrected." });
    const supabase = await createClient();
    const args: Record<string, unknown> = { p_order_id: orderId, p_note: reason };
    if (parsed.data.length) args.p_corrections = parsed.data;
    const { data, error } = await supabase.rpc("order_confirm_price", args);
    if (error) return fail(dbErrorMessage(error));
    const r = data as { confirmed: boolean; corrected?: number };
    revalidateOrder(orderId);
    revalidatePath("/billing");
    revalidatePath(`/billing/orders/${orderId}`);
    const corrected = r.corrected ?? 0;
    // Say what billing still waits for; readiness is read with the person's own rights (null if they cannot see it).
    const [{ data: billing }, { data: o }] = await Promise.all([
      supabase.from("billing_order_status").select("readiness, tickets_accepted").eq("order_id", orderId).maybeSingle(),
      supabase.from("orders").select("status").eq("id", orderId).maybeSingle(),
    ]);
    return ok({ confirmed: r.confirmed, corrected }, priceConfirmedMessage({ confirmed: r.confirmed, corrected }, (billing as { readiness: string; tickets_accepted: number } | null) ?? null, (o as { status: string } | null)?.status));
  });
}

/** Contact, job site, PO, instructions, notes and requested date of an open order. Prices never change here. */
export async function updateOrderDetails(input: OrderDetailsInput): Promise<ActionResult<{ editSeq: number }>> {
  return guard(async () => {
    await assertPermission("orders.edit");
    const parsed = orderDetailsInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("update_order_details", {
      p_order_id: parsed.data.orderId,
      p_expected_edit_seq: parsed.data.expectedEditSeq,
      p_payload: toOrderDetailsPayload(parsed.data),
    });
    if (error) return fail(dbErrorMessage(error));
    const r = data as { edit_seq: number; changed: boolean };
    revalidateOrder(parsed.data.orderId);
    return ok({ editSeq: r.edit_seq }, r.changed ? "Order details saved." : "No changes to save.");
  });
}

/**
 * Planned loads that would fall outside the order's new dates (dispatcher walkthrough 2026-11-29: changing the order's
 * date left its loads on the old, closed day). Refused with the loads named and where to move them; null when none.
 */
async function loadsOutsideNewDates(supabase: Awaited<ReturnType<typeof createClient>>, orderId: string, start: string, end: string) {
  if (!start) return null;
  const last = end || start;
  const { data, error } = await supabase.from("order_loads").select("load_number, load_date").eq("order_id", orderId).eq("status", "planned").or(`load_date.lt.${start},load_date.gt.${last}`).order("load_date").order("load_number");
  const rows = (data ?? []) as Array<{ load_number: number; load_date: string }>;
  if (error || !rows.length) return null;
  const names = rows.length === 1 ? `Load ${rows[0].load_number} is` : `Loads ${rows.slice(0, -1).map((r) => r.load_number).join(", ")} and ${rows[rows.length - 1].load_number} are`;
  const days = [...new Set(rows.map((r) => formatDate(r.load_date)))].join(", ");
  const message = `${names} on ${days}, outside the new dates. Use Move to another day to move the order with its loads, or move or cancel ${rows.length === 1 ? "that load" : "those loads"} on the board first. Nothing was saved.`;
  return fail(message, { loadsOutside: `/dispatch?date=${rows[0].load_date}`, scheduledStart: "Outside the dates of planned loads." });
}

export async function updateOrderSchedule(input: OrderScheduleInput): Promise<ActionResult<{ editSeq: number }>> {
  return guard(async () => {
    const access = await assertPermission("orders.schedule");
    const parsed = orderScheduleInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const outside = await loadsOutsideNewDates(supabase, parsed.data.orderId, parsed.data.scheduledStart, parsed.data.scheduledEnd);
    if (outside) return outside;
    // A closed day (CD1): refused by the database; with a reason (Schedule on closed days) the day is kept and saved.
    const { data, error } = await withClosedDayKeep(supabase, parsed.data.orderId, parsed.data.closedDayReason, () => supabase.rpc("update_order_schedule", {
      p_order_id: parsed.data.orderId,
      p_expected_edit_seq: parsed.data.expectedEditSeq,
      p_payload: toOrderSchedulePayload(parsed.data),
    }));
    if (error && isClosedDayError(error)) return closedDayFailure(error, access);
    if (error) return fail(dbErrorMessage(error));
    const r = data as { edit_seq: number; changed: boolean };
    revalidateOrder(parsed.data.orderId);
    return ok({ editSeq: r.edit_seq }, r.changed ? "Schedule saved." : "No changes to save.");
  });
}

/**
 * Set the schedule and then move the order on ("Mark scheduled" on an order without a date). The delivery location is
 * checked first, by the database's rule, so a refusal never leaves the date saved while the status stays behind
 * (walkthrough D9). The two database calls keep their own checks; if the status change is still refused, the result
 * says plainly that the schedule was saved.
 */
export async function scheduleOrderThenStatus(input: OrderScheduleInput & { from: OrderStatus; then: OrderStatus }): Promise<ActionResult<{ status: OrderStatus; editSeq: number }>> {
  return guard(async () => {
    const access = await assertPermission("orders.schedule");
    const parsed = orderScheduleInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const then = orderStatusInput.shape.status.safeParse(input.then);
    if (!then.success) return fail("Invalid status.");
    const to = then.data as OrderStatus;
    await assertAnyPermission(...orderTransitionPermissions(input.from, to));
    if (!parsed.data.scheduledStart) return fail("Choose a date.", { scheduledStart: "Choose a date." });
    const supabase = await createClient();
    const outside = await loadsOutsideNewDates(supabase, parsed.data.orderId, parsed.data.scheduledStart, parsed.data.scheduledEnd);
    if (outside) return outside;
    if (to === "scheduled") {
      const where = await orderHasDeliveryLocation(supabase, parsed.data.orderId);
      if (where && !where.has) return fail(deliveryLocationMessage(where.orderNumber));
    }
    const saved = await withClosedDayKeep(supabase, parsed.data.orderId, parsed.data.closedDayReason, () => supabase.rpc("update_order_schedule", {
      p_order_id: parsed.data.orderId,
      p_expected_edit_seq: parsed.data.expectedEditSeq,
      p_payload: toOrderSchedulePayload(parsed.data),
    }));
    if (saved.error && isClosedDayError(saved.error)) return closedDayFailure(saved.error, access);
    if (saved.error) return fail(dbErrorMessage(saved.error));
    const seq = (saved.data as { edit_seq: number }).edit_seq;
    const { data, error } = await supabase.rpc("set_order_status", { p_order_id: parsed.data.orderId, p_status: to, p_note: "", p_expected_edit_seq: seq });
    revalidateOrder(parsed.data.orderId);
    revalidatePath("/dispatch");
    if (error) return fail(`The schedule was saved, but the order was not marked ${ORDER_STATUS_LABELS[to].toLowerCase()}: ${dbErrorMessage(error)}`);
    const r = data as { status: OrderStatus; edit_seq: number };
    return ok({ status: r.status, editSeq: r.edit_seq }, `Schedule saved. Order marked ${ORDER_STATUS_LABELS[r.status].toLowerCase()}.`);
  });
}

/**
 * Move an order to another status. `from` is the status the user saw; the
 * database re-checks the transition, the permission and the requirements
 * against the current row.
 */
export async function setOrderStatus(input: OrderStatusInput & { from: OrderStatus }): Promise<ActionResult<{ status: OrderStatus; editSeq: number; standing?: StandingScheduleResult }>> {
  return guard(async () => {
    const parsed = orderStatusInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const to = parsed.data.status as OrderStatus;
    const missing = orderReasonMissing(to, parsed.data.note ?? "");
    if (missing) return fail(missing, { note: missing });
    // Confirming or canceling a draft also takes orders.create, for the person's own new order only (the database
    // checks whose).
    const access = await assertAnyPermission(...orderTransitionPermissions(input.from, to));
    const supabase = await createClient();
    // Confirming one's own draft without orders.edit (SEC3): the customer may have been put on credit hold since the
    // draft was saved. Say who decides, as when saving a new order (the database refuses it as well).
    if (input.from === "draft" && to === "confirmed" && !can(access, "orders.edit")) {
      const draft = (await supabase.from("orders").select("customer_id").eq("id", parsed.data.orderId).maybeSingle()).data as { customer_id: string } | null;
      const hold = draft ? (await creditHolds([draft.customer_id])).get(draft.customer_id) : undefined;
      if (hold) return fail(`${creditHoldSentence(`${hold.name} is ${holdSummary(hold)}`)} ${await creditHoldDecider()}`);
    }
    const { data, error } = await supabase.rpc("set_order_status", {
      p_order_id: parsed.data.orderId,
      p_status: to,
      p_note: parsed.data.note,
      p_expected_edit_seq: parsed.data.expectedEditSeq,
    });
    if (error) return fail(dbErrorMessage(error));
    const r = data as { status: OrderStatus; edit_seq: number };
    revalidateOrder(parsed.data.orderId);
    // A standing-job draft, once confirmed, is scheduled on its day with its loads (dispatcher walkthrough 2026-11-29),
    // through the normal scheduling and load paths; what could not be done is said plainly.
    if (input.from === "draft" && r.status === "confirmed") {
      const standing = await scheduleStandingOrder(supabase, access, parsed.data.orderId);
      if (standing) {
        revalidatePath("/dispatch");
        const now = (await supabase.from("orders").select("status, edit_seq").eq("id", parsed.data.orderId).maybeSingle()).data as { status: OrderStatus; edit_seq: number } | null;
        return ok({ status: now?.status ?? r.status, editSeq: now?.edit_seq ?? r.edit_seq, standing }, standing.done ? standing.message : `${standing.message} Still to do: ${standing.left}`);
      }
    }
    return ok({ status: r.status, editSeq: r.edit_seq }, `Order marked ${ORDER_STATUS_LABELS[r.status].toLowerCase()}.`);
  });
}

const moveInput = z.object({
  orderId: z.uuid("Invalid order."),
  expectedEditSeq: z.number().int().nonnegative(),
  date: z.string().refine(isOperationalDate, OPERATIONAL_DATE_MESSAGE),
  /** Why the work goes ahead on a closed day (CD1); only after the closed day was shown. */
  closedDayReason: z.string().trim().max(500).optional(),
});

/**
 * "Move to another day" (dispatcher walkthrough 2026-11-29): the order's dates and its planned loads move together, by
 * the same number of days, in one database step (public.move_order_to_day: orders.schedule and dispatch.edit, closed
 * days, assignments re-checked at the new time; a load with a delivery ticket is never moved).
 */
export async function moveOrderToDay(input: z.input<typeof moveInput>): Promise<ActionResult<{ moved: number; editSeq: number }>> {
  return guard(async () => {
    await assertPermission("orders.schedule");
    const access = await assertPermission("dispatch.edit");
    const parsed = moveInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const { orderId, expectedEditSeq, date, closedDayReason } = parsed.data;
    const supabase = await createClient();
    const { data, error } = await withClosedDayKeep(supabase, orderId, closedDayReason, () => supabase.rpc("move_order_to_day", { p_order_id: orderId, p_date: date, p_expected_edit_seq: expectedEditSeq }));
    if (error && isClosedDayError(error)) return closedDayFailure(error, access);
    if (error) return fail(error.code === "PGRST202" || error.code === "42883" ? "Moving an order needs a database update that is not installed yet. Change the dates and move each load on the board for now." : dbErrorMessage(error));
    const r = data as { moved: number; changed: boolean; edit_seq: number };
    pushSoon(); // a changed day tells the drivers already assigned
    revalidateOrder(orderId);
    revalidatePath("/dispatch");
    if (!r.changed) return ok({ moved: 0, editSeq: r.edit_seq }, "It is already on that day.");
    return ok({ moved: r.moved, editSeq: r.edit_seq }, `Moved to ${formatDate(date)}${r.moved ? ` with ${r.moved} ${r.moved === 1 ? "load" : "loads"}` : ""}.`);
  });
}

/**
 * Finish a confirmed standing-job order that could not be scheduled when it was confirmed (a closed day: with a reason
 * from someone who may schedule on closed days). The same path as on confirming.
 */
export async function scheduleStandingAfterConfirm(input: { orderId: string; closedDayReason?: string }): Promise<ActionResult<StandingScheduleResult>> {
  return guard(async () => {
    const access = await assertAnyPermission("orders.schedule", "dispatch.edit");
    if (!uuid.safeParse(input.orderId).success) return fail("Order not found.");
    const reason = typeof input.closedDayReason === "string" ? input.closedDayReason.trim().slice(0, 500) : undefined;
    const supabase = await createClient();
    const r = await scheduleStandingOrder(supabase, access, input.orderId, reason);
    revalidateOrder(input.orderId);
    revalidatePath("/dispatch");
    revalidatePath("/orders/standing/confirm");
    if (!r) return fail("This order is not waiting to be scheduled from a standing job.");
    if (!r.done) return fail(`${r.message} ${r.left ?? ""}`.trim(), r.closedDay ? { closedDay: r.closedDay.message, ...(r.closedDay.canKeep ? { closedDayKeep: "yes" } : {}) } : undefined);
    return ok(r, r.message);
  });
}

const urgencyFlagInput = z.object({
  orderId: z.uuid("Invalid order."),
  reason: z.string().trim().min(3, "Say why the order is urgent.").max(500),
  /** Optional needed-by time in the business time zone. */
  neededDate: z.string().trim().default(""),
  neededTime: z.string().trim().default(""),
});

/**
 * Flag an order as urgent (or update the reason/deadline of its open flag).
 * Safe to repeat: one open flag per order. It never assigns a truck, changes an
 * assignment or promises the customer a time. orders.edit on any order; orders.create on a direct order the person
 * entered themselves (owner 2026-11-09, MD1; the database checks whose, private.require_own_order_change).
 */
export async function flagOrderUrgent(input: z.input<typeof urgencyFlagInput>): Promise<ActionResult<{ created: boolean }>> {
  return guard(async () => {
    await assertAnyPermission("orders.edit", "orders.create");
    const parsed = urgencyFlagInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const f = parsed.data;
    let neededBy: string | null = null;
    if (f.neededDate || f.neededTime) {
      const { timezone } = await businessToday();
      neededBy = zonedTimeToUtc(f.neededDate, f.neededTime || "23:59", timezone);
      if (!neededBy) return fail("Enter a valid needed-by date and time.", { neededDate: "Enter a valid date and time." });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("flag_order_urgent", { p_order_id: f.orderId, p_reason: f.reason, p_needed_by: neededBy });
    if (error) return fail(dbErrorMessage(error));
    const r = data as { created: boolean; changed: boolean };
    revalidateOrder(f.orderId);
    revalidatePath("/dispatch");
    return ok({ created: r.created }, r.created ? "Flagged urgent. Dispatch sees it on the board and in the Command Center." : r.changed ? "Urgent flag updated." : "Already flagged with these details.");
  });
}

const urgencyUpdateInput = z.object({
  urgencyId: z.uuid("Invalid flag."),
  orderId: z.uuid("Invalid order."),
  state: z.enum(URGENCY_STATES),
  note: z.string().trim().max(500).default(""),
});

/** Move an urgent flag on (acknowledge, evaluating, waiting, blocked, assigned, resolve, withdraw). The database checks permission and state. */
export async function updateOrderUrgency(input: z.input<typeof urgencyUpdateInput>): Promise<ActionResult> {
  return guard(async () => {
    const parsed = urgencyUpdateInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const f = parsed.data;
    if (NOTE_REQUIRED.includes(f.state) && !f.note) return fail("Add a note.", { note: "Required for this step." });
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("update_order_urgency", { p_urgency_id: f.urgencyId, p_state: f.state, p_note: f.note });
    if (error) return fail(dbErrorMessage(error));
    revalidateOrder(f.orderId);
    revalidatePath("/dispatch");
    const r = data as { changed: boolean };
    return ok(undefined, r.changed ? `Urgent order: ${URGENCY_LABELS[f.state].toLowerCase()}.` : "No change.");
  });
}
