// Delivery ticket rules shared by the UI. The database is authoritative
// (private.prepare_ticket, private.unit_requires_whole); tests/db/tickets.test.ts
// checks the shared parts agree.

export const TICKET_STATUSES = ["submitted", "needs_review", "accepted", "voided", "superseded"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  submitted: "Submitted",
  needs_review: "Needs review",
  accepted: "Accepted",
  voided: "Voided",
  superseded: "Superseded",
};

/** Units counted in whole numbers. */
export const WHOLE_NUMBER_UNITS = ["load", "each"] as const;

export function unitRequiresWhole(code: string): boolean {
  return (WHOLE_NUMBER_UNITS as readonly string[]).includes(code);
}

/** Reasons the database attaches to a ticket that needs office review. */
export const REVIEW_REASON_LABELS: Record<string, string> = {
  unit_differs_from_order_line: "Unit differs from the order line's unit (no conversion is made. Check the quantity).",
  delivered_on_other_day: "Delivered on a different day than the load was planned.",
  equipment_differs_from_assignment: "Truck, trailer or driver differs from the dispatch assignment.",
  missing_external_reference: "No paper / scale ticket number was entered.",
  additional_ticket_for_load: "Another ticket already exists for this load.",
  duplicate_external_reference: "The paper / scale ticket number is already used on another ticket.",
  pad_number_not_printed: "The pad ticket number is not one of the blank tickets this company printed.",
  duplicate_pad_number: "The pad ticket number is already used on another ticket.",
};

/**
 * Not stored by the database (so not a list filter): shown on the ticket page when the line's verified tickets plus
 * this one come to more than was ordered (walkthrough 2026-11-14, T4: a BOL for 2 loads on an order for 1 said
 * "Nothing was flagged" and offered Accept first).
 */
export const OVER_ORDER = "over_order_quantity";
/**
 * Also page-only: the ticket's quantity is far from the load's planned quantity, same unit (owner walkthrough
 * 2026-11-30: 2.24 t on a load planned for 22 t said "Nothing was flagged"). Below half or above one and a half times
 * the plan. A plan is only a plan: this asks a reviewer to look, it never changes or refuses the ticket.
 */
export const FAR_FROM_PLAN = "far_from_planned_quantity";
/** Under this share of the planned quantity, the ticket is flagged in review (and the driver is asked before sending). */
export const PLANNED_QUANTITY_LOW = 0.5;
/** Over this multiple of the planned quantity, the ticket is flagged in review. */
export const PLANNED_QUANTITY_HIGH = 1.5;
const PAGE_REASON_LABELS: Record<string, string> = {
  [OVER_ORDER]: "More than the order line asks for (over the order).",
  [FAR_FROM_PLAN]: "Far from the quantity planned for the load.",
};

/**
 * "under" / "over" when a ticket's quantity is far from the load's planned quantity in the same unit; null when it is
 * close, the units differ (nothing is converted) or there is no plan to compare with.
 */
export function plannedQuantityGap(quantity: number | string | null, unit: string | null, planned: { quantity: number | string | null; unit: string | null }): "under" | "over" | null {
  const q = quantity === null || quantity === "" ? NaN : Number(quantity);
  const p = planned.quantity === null || planned.quantity === "" ? NaN : Number(planned.quantity);
  if (!Number.isFinite(q) || !Number.isFinite(p) || p <= 0 || q <= 0 || !unit || !planned.unit || unit !== planned.unit) return null;
  if (q < p * PLANNED_QUANTITY_LOW) return "under";
  if (q > p * PLANNED_QUANTITY_HIGH) return "over";
  return null;
}

export function reviewReasonLabel(code: string): string {
  return REVIEW_REASON_LABELS[code] ?? PAGE_REASON_LABELS[code] ?? code;
}

export interface ReasonHelp {
  /** Why it matters downstream. */
  why: string;
  /** What has to happen next. */
  next: string;
  /** Who normally handles it (the permission that can resolve it). */
  who: string;
}

/** For each review reason: why it matters, the next step and who handles it. Shown on the ticket. */
export const REVIEW_REASON_HELP: Record<string, ReasonHelp> = {
  unit_differs_from_order_line: {
    why: "Billing compares and prices quantities only in the order line's unit; a ticket in another unit is never converted.",
    next: "Check the paper ticket. Correct the unit or quantity if it was typed wrong; otherwise accept it. Billing will show a difference to acknowledge.",
    who: "Office reviewer",
  },
  delivered_on_other_day: {
    why: "The delivery may belong to another load or day; billing and future driver pay use the delivered date.",
    next: "Confirm the date on the paper ticket. Correct the date or the load if needed, then accept.",
    who: "Office reviewer",
  },
  equipment_differs_from_assignment: {
    why: "The truck or driver on the ticket is not the one dispatch assigned; driver-pay inputs and equipment records follow the ticket.",
    next: "Confirm who actually hauled it. Correct the ticket if it was mistyped; the dispatch assignment is never changed automatically.",
    who: "Office reviewer, with dispatch if needed",
  },
  missing_external_reference: {
    why: "Without the paper or scale ticket number, the ticket cannot be matched to the supplier's or customer's paperwork, and duplicates are harder to catch.",
    next: "Add the number from the paper ticket (Correct), or accept without it if the paper ticket has none.",
    who: "Office reviewer",
  },
  additional_ticket_for_load: {
    why: "Two tickets on one load are added together for billing; a duplicate entry would bill twice.",
    next: "Compare with the load's other ticket. Void this one if it is the same delivery; accept it if it is a separate delivery.",
    who: "Office reviewer",
  },
  duplicate_external_reference: {
    why: "The same paper ticket number on two tickets usually means the delivery was entered twice.",
    next: "Open the other ticket with that number. Void the duplicate, or correct the number if it was mistyped.",
    who: "Office reviewer",
  },
  pad_number_not_printed: {
    why: "Taviron printed and recorded every blank ticket number; a number outside them is usually mistyped or from another company's pad.",
    next: "Check the red number on the paper ticket. Correct it if it was typed wrong; accept it if the paper really shows this number.",
    who: "Office reviewer",
  },
  duplicate_pad_number: {
    why: "Each printed blank ticket has its own number, so the same number on two tickets usually means the delivery was entered twice.",
    next: "Open the other ticket with that number. Void the duplicate, or correct the number if it was mistyped.",
    who: "Office reviewer",
  },
  over_order_quantity: {
    why: "Billing uses the delivered quantity; a typing mistake here bills the customer for more than they ordered.",
    next: "Check the quantity on the paper ticket. Correct it if it was typed wrong; accept it only if more was really delivered.",
    who: "Office reviewer",
  },
  far_from_planned_quantity: {
    why: "Billing uses the delivered quantity. A typing mistake (2.24 for 22.4) bills the customer the wrong amount.",
    next: "Compare it with the paper ticket or photo. Correct it if it was typed wrong; accept it if that is really what was delivered.",
    who: "Office reviewer",
  },
};


/**
 * Validate a delivered quantity typed by a person. Returns an error message,
 * or null when valid. Never defaults or converts.
 */
export function quantityError(quantity: string, unitCode: string | null | undefined): string | null {
  const q = quantity.trim();
  if (!q) return "Enter the delivered quantity.";
  if (!/^\d{1,6}(\.\d{1,3})?$/.test(q)) return "Enter a number greater than 0 with at most 3 decimals.";
  if (Number(q) <= 0) return "Must be greater than 0.";
  if (!unitCode) return null;
  if (unitRequiresWhole(unitCode) && !/^\d+(\.0{1,3})?$/.test(q)) return `Quantities in ${unitCode} must be whole numbers.`;
  return null;
}

/** Statuses that count as a live ticket for a load. */
export function isLiveTicket(status: TicketStatus): boolean {
  return status !== "voided" && status !== "superseded";
}
