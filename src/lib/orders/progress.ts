// Where an order stands across the modules that share its records: dispatch
// (loads and assignments), delivery tickets and billing readiness. Everything is
// derived from those records — nothing here is stored or copied — so a ticket
// correction or a new assignment shows up the next time the page loads.
// Driver pay is not tracked yet and is never inferred from billing.

import { READINESS_LABELS, readinessExplanation, type Readiness, type ReadinessCounts } from "@/lib/billing/rules";

export type StepState = "done" | "attention" | "waiting" | "not_started" | "unavailable";

export interface ProgressStep {
  key: "dispatch" | "tickets" | "billing";
  label: string;
  state: StepState;
  summary: string;
  /** Who handles the next action, when there is one. */
  owner?: string;
  next?: { label: string; href: string };
}

export interface ProgressLoad {
  id: string;
  status: "planned" | "canceled";
  load_date: string;
  ends_at: string;
  assigned: boolean;
  /** Live (not voided or superseded) tickets on the load. */
  tickets: Array<{ id: string; status: "submitted" | "needs_review" | "accepted" | "voided" | "superseded" }>;
}

export interface ProgressInput {
  orderId: string;
  orderStatus: string;
  loads: ProgressLoad[];
  /** The order's billing readiness, or null when the viewer may not see billing. */
  billing: (ReadinessCounts & { readiness: Readiness }) | null;
  /** The viewer may see billing (billing.view): a missing readiness record then means "not started", not "hidden". */
  billingAccess?: boolean;
  now: Date;
  /** Workflow modules switched off (MOD1): their steps are left out; with Dispatch off tickets are entered per job. */
  modulesOff?: readonly string[];
  /** The order's scheduled days: "Plan loads" opens the first of them still without a load (from today on). */
  schedule?: { start: string | null; end: string | null; today: string };
  /**
   * What the loads carry (the order line they follow, planLine) and how much of it is on planned loads. Without it, or
   * for trucks for the day (their slots carry no quantity), the step counts loads only.
   */
  quantity?: { ordered: number; planned: number; unit: string; loadsWithoutQuantity: number } | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Quantities are numeric(12,3): shown without trailing zeros. */
const qty = (n: number) => String(Number(n.toFixed(3)));
const UNIT_WORDS: Record<string, string> = { ton: "t", cu_yd: "yd³" };
const withUnit = (n: number, unit: string) => (unit === "load" ? plural(Number(qty(n)), "load") : `${qty(n)} ${UNIT_WORDS[unit] ?? unit.replace(/_/g, " ")}`);

/**
 * The day "Plan loads" opens on the board: the first scheduled day, from today on, that has no planned load yet; else
 * the first scheduled day from today on; else the scheduled start (an order whose days have passed). Null without a date.
 */
export function planDay(schedule: { start: string | null; end: string | null; today: string } | undefined, loadDays: readonly string[]): string | null {
  if (!schedule?.start) return null;
  const last = schedule.end && schedule.end > schedule.start ? schedule.end : schedule.start;
  const from = schedule.today > schedule.start ? schedule.today : schedule.start;
  if (from > last) return schedule.start;
  const taken = new Set(loadDays);
  const d = new Date(`${from}T00:00:00Z`);
  for (let n = 0; n < 366; n++) {
    const day = d.toISOString().slice(0, 10);
    if (day > last) break;
    if (!taken.has(day)) return day;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return from;
}

export function orderProgress(i: ProgressInput): ProgressStep[] {
  const planned = i.loads.filter((l) => l.status === "planned");
  const unassigned = planned.filter((l) => !l.assigned);
  // Same rule as billing readiness (billing_load_status.is_due): the load has ended, or the order is completed.
  const due = planned.filter((l) => i.orderStatus === "completed" || new Date(l.ends_at).getTime() <= i.now.getTime());
  const live = (l: ProgressLoad) => l.tickets.filter((t) => t.status !== "voided" && t.status !== "superseded");
  // A load past its window with no truck never ran as far as anyone knows: dispatch assigns or cancels it (the Dispatch
  // step says so). Only loads that had a truck are asked for a ticket, and they are called "past their window", not
  // "delivered": a breakdown can stop a load too (walkthrough D10, honest data).
  const ran = due.filter((l) => l.assigned || live(l).length > 0);
  const missing = ran.filter((l) => live(l).length === 0);
  const pending = planned.flatMap(live).filter((t) => t.status === "submitted" || t.status === "needs_review");
  const accepted = planned.flatMap(live).filter((t) => t.status === "accepted");
  const closed = i.orderStatus === "canceled";
  const openDay = planDay(i.schedule, planned.map((l) => l.load_date));
  const board = (l?: ProgressLoad) => `/dispatch?${new URLSearchParams(l ? { date: l.load_date, load: l.id } : openDay ? { date: openDay } : {})}`;
  // Planned against ordered (owner walkthrough 2026-11-30: "Done, 1 load, all assigned" with 22 of 220 t planned).
  // A completed order is not asked for more loads: what ran is what was delivered.
  const q = i.quantity && i.quantity.ordered > 0 ? i.quantity : null;
  const short = q !== null && i.orderStatus !== "completed" && Math.round(q.planned * 1000) < Math.round(q.ordered * 1000);
  const quantityText = q
    ? `${withUnit(q.planned, q.unit)} of ${withUnit(q.ordered, q.unit)} planned${q.loadsWithoutQuantity ? ` (${plural(q.loadsWithoutQuantity, "load")} without a quantity not counted)` : ""}.`
    : "";

  const steps: ProgressStep[] = [];

  // Dispatch
  if (closed) {
    steps.push({ key: "dispatch", label: "Dispatch", state: "unavailable", summary: "Order canceled." });
  } else if (planned.length === 0) {
    steps.push({
      key: "dispatch", label: "Dispatch", state: "not_started",
      summary: i.orderStatus === "draft" || i.orderStatus === "confirmed" ? "No loads yet. Schedule the order, then plan its loads." : "No loads planned yet.",
      owner: "Dispatch", next: ["scheduled", "dispatched", "in_progress", "partially_completed"].includes(i.orderStatus) ? { label: "Plan loads", href: board() } : undefined,
    });
  } else if (unassigned.length > 0) {
    steps.push({
      key: "dispatch", label: "Dispatch", state: "attention",
      summary: `${plural(unassigned.length, "load")} of ${planned.length} without a truck and driver.${q ? ` ${quantityText}` : ""}`,
      owner: "Dispatch", next: { label: "Assign", href: board(unassigned[0]) },
    });
  } else if (short) {
    // Every load has a truck, but the loads do not cover the order yet: not done.
    steps.push({
      key: "dispatch", label: "Dispatch", state: "attention",
      summary: `${quantityText} ${plural(planned.length, "load")}, all assigned. Plan loads for the other ${withUnit(q!.ordered - q!.planned, q!.unit)}.`,
      owner: "Dispatch", next: { label: "Plan loads", href: board() },
    });
  } else {
    steps.push({ key: "dispatch", label: "Dispatch", state: "done", summary: `${q ? `${quantityText} ` : ""}${plural(planned.length, "load")}, all assigned.` });
  }

  const off = i.modulesOff ?? [];
  // Delivery tickets
  if (off.includes("dispatch") && !closed && planned.length === 0) {
    // Dispatch off (MOD1): each ticket is entered against the job and records its own delivery.
    steps.push({ key: "tickets", label: "Delivery tickets", state: "not_started", summary: "No tickets yet. Enter each ticket as it comes in.", owner: "Office", next: { label: "Enter a ticket", href: "/tickets/new" } });
  } else if (closed || planned.length === 0) {
    steps.push({ key: "tickets", label: "Delivery tickets", state: closed ? "unavailable" : "not_started", summary: closed ? "Order canceled." : "Tickets follow delivered loads." });
  } else if (missing.length > 0) {
    steps.push({
      key: "tickets", label: "Delivery tickets", state: "attention",
      summary: `${missing.length === 1 ? "1 load past its window" : `${missing.length} loads past their window`} without a ticket.${pending.length ? ` ${plural(pending.length, "ticket")} to review.` : ""}`,
      owner: "Office or dispatch", next: { label: "Enter the ticket", href: `/tickets/new?load=${missing[0].id}` },
    });
  } else if (pending.length > 0) {
    steps.push({
      key: "tickets", label: "Delivery tickets", state: "attention",
      summary: `${plural(pending.length, "ticket")} received, not verified yet (accept, correct or void).`,
      owner: "Office (ticket review)", next: { label: "Review", href: `/tickets/${pending[0].id}?queue=review&order=${i.orderId}` },
    });
  } else if (ran.length < planned.length) {
    steps.push({
      key: "tickets", label: "Delivery tickets", state: "waiting",
      summary: `${plural(accepted.length, "ticket")} verified; ${plural(planned.length - ran.length, "load")} not delivered yet.`,
    });
  } else {
    steps.push({ key: "tickets", label: "Delivery tickets", state: "done", summary: `All ${plural(planned.length, "load")} have verified tickets.` });
  }

  // Billing readiness (separate from payroll; nothing is invoiced here)
  if (!i.billing && i.billingAccess) {
    // Billing readiness is kept only for scheduled and later orders (billing_order_status); before that it has not
    // started (owner walkthrough 2026-11-30: the owner was told it was hidden from them).
    steps.push(
      closed
        ? { key: "billing", label: "Billing readiness", state: "unavailable", summary: "Order canceled." }
        : i.orderStatus === "draft" || i.orderStatus === "confirmed"
          ? { key: "billing", label: "Billing readiness", state: "not_started", summary: "Not started yet: it starts when the order is scheduled." }
          : { key: "billing", label: "Billing readiness", state: "unavailable", summary: "Could not be loaded right now. Open Billing to see this order." },
    );
  } else if (!i.billing) {
    steps.push({ key: "billing", label: "Billing readiness", state: "unavailable", summary: "Shown to people with billing access." });
  } else {
    const r = i.billing.readiness;
    const exp = readinessExplanation(r, i.billing);
    steps.push({
      key: "billing", label: "Billing readiness",
      state: r === "ready" ? "attention" : r === "handed_off" ? "done" : r === "in_progress" ? "waiting" : "attention",
      summary: `${READINESS_LABELS[r]}: ${exp.why}`,
      owner: r === "handed_off" ? undefined : r === "in_progress" ? "Office: mark the order completed when all work is done" : "Office (billing)",
      next: r === "handed_off" || r === "in_progress" ? undefined : { label: r === "ready" ? "Hand off" : "Open billing", href: `/billing/orders/${i.orderId}` },
    });
  }
  return steps.filter((st) => !off.includes(st.key));
}
