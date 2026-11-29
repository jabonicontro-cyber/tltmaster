// End-of-day close-out (EOD1, owner decisions 2026-11-28): the words, order and next steps of the checklist. The
// database builds the list from the records themselves (public.close_out_state, migration 20261120026600); this file only
// explains each line and links it to the screen that fixes it. Pure, so it is tested without a database.

import { formatTime } from "@/lib/orders/schedule";

export const CLOSE_OUT_KINDS = ["no_ticket", "ticket_review", "not_released", "breakdown", "no_truck"] as const;
export type CloseOutKind = (typeof CLOSE_OUT_KINDS)[number];

export const CLOSE_OUT_SECTIONS: Record<CloseOutKind, { title: string; empty: string }> = {
  no_ticket: { title: "Delivered without a ticket", empty: "Every delivered load has its ticket." },
  ticket_review: { title: "Tickets waiting for review", empty: "No ticket is waiting for review." },
  not_released: { title: "Trucks not released", empty: "Every truck for the day was released." },
  breakdown: { title: "Open breakdowns", empty: "No breakdown is open." },
  no_truck: { title: "Tomorrow's orders with no truck", empty: "Every load tomorrow has a truck." },
};

export interface CloseOutItem {
  key: string;
  kind: CloseOutKind;
  since: string | null;
  order_id: string | null;
  order_number: string | null;
  customer_name: string | null;
  load_id: string | null;
  load_number: number | null;
  load_date: string | null;
  ticket_id: string | null;
  ticket_number: string | null;
  report_id: string | null;
  unit_number: string | null;
  details: Record<string, unknown>;
  /** Carried over on an earlier day and still open: listed first. */
  carried_from: { day: string; note: string; by: string | null } | null;
  /** Carried over today (this day), with the note. */
  carried: { note: string; by: string | null; at: string } | null;
}

export interface CloseOutState {
  day: string;
  today: string;
  timezone: string;
  now_local: string;
  remind_at: string;
  show_from: string;
  base: { id: string; name: string };
  bases: Array<{ id: string; name: string; closed: boolean }>;
  closed: { by: string | null; at: string; carried: number } | null;
  items: CloseOutItem[];
  open: number;
}

export interface CloseOutGlance {
  today: string;
  now_local: string;
  remind_at: string;
  show_from: string;
  bases: Array<{ id: string; name: string; closed: boolean; open: number }>;
}

/** Notes are short: 3 to 300 characters (the database checks the same). */
export const NOTE_MIN = 3;
export const NOTE_MAX = 300;

const loadRef = (i: Pick<CloseOutItem, "order_number" | "load_number">) =>
  `${i.order_number ?? "Order"}${i.load_number !== null && i.load_number !== undefined ? `, load ${i.load_number}` : ""}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The line's headline, naming the record. */
export function itemTitle(i: CloseOutItem): string {
  switch (i.kind) {
    case "no_ticket":
      // "Delivered" only when the driver tapped Left at the site; otherwise only the planned end has passed
      // (dispatcher walkthrough 2026-11-29: the load may not have run at all).
      return i.details.left_site ? `${loadRef(i)}: delivered, no ticket yet` : `${loadRef(i)}: planned to have ended, no ticket yet`;
    case "ticket_review":
      return `Ticket ${i.ticket_number ?? ""} (${loadRef(i)}) is waiting for review`;
    case "not_released":
      return `Truck ${i.unit_number ?? "(not named)"} on ${i.order_number ?? "an order"} has not been released`;
    case "breakdown":
      return `${i.details.equipment === "trailer" ? "Trailer" : "Truck"} ${i.unit_number ?? ""} broke down`.replace("  ", " ");
    case "no_truck": {
      const loads = Array.isArray(i.details.load_numbers) ? (i.details.load_numbers as number[]) : [];
      return `${i.order_number ?? "Order"} tomorrow: ${plural(loads.length || 1, "load", "loads")} with no truck`;
    }
  }
}

/** One plain line under the headline: who, where, since when. */
export function itemDetail(i: CloseOutItem): string {
  const who = i.customer_name ? `${i.customer_name}. ` : "";
  switch (i.kind) {
    case "no_ticket":
      return `${who}${i.unit_number ? `Truck ${i.unit_number}. ` : ""}${i.details.left_site ? "The driver tapped Left at the site." : "The planned end has passed."}`;
    case "ticket_review":
      return `${who}${i.details.status === "needs_review" ? "Flagged for a closer look." : "Sent in, waiting for someone to accept it."}`;
    case "not_released": {
      const driver = typeof i.details.driver_name === "string" && i.details.driver_name ? `Driver ${i.details.driver_name}. ` : "";
      const from = typeof i.details.start_time === "string" ? `Started ${formatTime(i.details.start_time)}. ` : "";
      return `${who}${driver}${from}Release it so its hours are counted.`;
    }
    case "breakdown": {
      const by = typeof i.details.driver_name === "string" && i.details.driver_name ? `${i.details.driver_name}: ` : "";
      const d = typeof i.details.description === "string" ? `“${by}${i.details.description}”` : "";
      return `${d}${i.details.status === "acknowledged" ? " Acknowledged, not resolved yet." : ""}`.trim();
    }
    case "no_truck": {
      const loads = Array.isArray(i.details.load_numbers) ? (i.details.load_numbers as number[]) : [];
      const first = typeof i.details.first_start === "string" ? ` The first starts at ${formatTime(i.details.first_start)}.` : "";
      return `${who}${loads.length ? `Load${loads.length === 1 ? "" : "s"} ${loads.join(", ")}.` : ""}${first}`.trim();
    }
  }
}

/** The button that fixes the line, on the screen that owns the record. */
export function fixAction(i: CloseOutItem, can: { ticketsEdit: boolean; dispatch: boolean; reports: boolean }): { label: string; href: string } | null {
  const board = (date: string | null, load: string | null) => `/dispatch?${new URLSearchParams({ ...(date ? { date } : {}), ...(load ? { load } : {}) })}`;
  switch (i.kind) {
    case "no_ticket":
      if (can.ticketsEdit && i.load_id) return { label: "Enter the ticket", href: `/tickets/new?load=${i.load_id}` };
      return can.dispatch ? { label: "Open the load", href: board(i.load_date, i.load_id) } : null;
    case "ticket_review":
      return i.ticket_id ? { label: "Review the ticket", href: `/tickets/${i.ticket_id}?queue=review` } : null;
    case "not_released":
      return can.dispatch ? { label: "Release the truck", href: board(i.load_date, i.load_id) } : null;
    case "breakdown":
      return can.reports && i.report_id ? { label: "Open the report", href: `/field-reports/${i.report_id}` } : null;
    case "no_truck":
      return can.dispatch ? { label: "Assign a truck", href: board(i.load_date, i.load_id) } : null;
  }
}

/** "Fix or carry over the 3 open items, then close the day." — the next step, in one sentence. */
export function nextStep(s: Pick<CloseOutState, "open" | "closed" | "items">, isToday: boolean): string {
  const day = isToday ? "today" : "the day";
  if (s.closed) return s.open > 0 ? `${plural(s.open, "item", "items")} came in after the day was closed. Fix ${s.open === 1 ? "it" : "them"} here, or tomorrow.` : `Closed. Nothing more to do for ${day}.`;
  if (s.open === 0) return s.items.length ? `Everything left is carried over. Close ${day} to finish.` : `Nothing is open. Close ${day} to finish.`;
  return `Fix or carry over the ${plural(s.open, "open item", "open items")}, then close ${day}.`;
}

/** The items grouped by kind in the checklist's order, carried-over ones first in their own group. */
export function groupItems(items: CloseOutItem[]): { carried: CloseOutItem[]; sections: Array<{ kind: CloseOutKind; items: CloseOutItem[] }> } {
  const carried = items.filter((i) => i.carried_from);
  const rest = items.filter((i) => !i.carried_from);
  return { carried, sections: CLOSE_OUT_KINDS.map((kind) => ({ kind, items: rest.filter((i) => i.kind === kind) })) };
}

/** "Sat, Nov 28" for headings. */
export function dayLabel(day: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" }).format(new Date(`${day}T12:00:00Z`));
}

/** Validates a carry-over note the way the database does; returns the message or null. */
export function noteProblem(note: string): string | null {
  const n = note.trim().length;
  if (n < NOTE_MIN) return "Add a short note: why it waits, and who picks it up.";
  if (n > NOTE_MAX) return `Keep the note to ${NOTE_MAX} characters.`;
  return null;
}

/**
 * The Command Center row "Close today" (an app-level row, like "Price to check"): from the set hour on, while a base of
 * this person is not closed today. Null before the hour, when every base is closed, or without the permission.
 */
export function closeOutRow(g: CloseOutGlance | null): {
  kind: string; label: string; count: number; urgent: number; owner: string; example?: string; href: string;
} | null {
  if (!g || g.now_local < g.show_from) return null;
  const open = g.bases.filter((b) => !b.closed);
  if (!open.length) return null;
  const items = open.reduce((n, b) => n + b.open, 0);
  const late = g.now_local >= g.remind_at;
  const where = g.bases.length > 1 ? `${open.map((b) => b.name).join(", ")}: ` : "";
  return {
    kind: "close_out",
    label: "Close today",
    count: items,
    urgent: 0,
    owner: `Dispatch or ticket review${late ? `: due by ${formatTime(g.remind_at)}, not closed yet` : `: close by ${formatTime(g.remind_at)}`}`,
    example: items ? `${where}${plural(items, "item", "items")} to fix or carry over` : `${where}nothing open, ready to close`,
    href: open.length === 1 && g.bases.length > 1 ? `/close-out?base=${open[0].id}` : "/close-out",
  };
}

/** The end-of-day summary line (B97): null when every base with work closed the day, or none had work. */
export function notClosedLine(c: { bases: number; not_closed: number } | null | undefined): string | null {
  if (!c || !c.bases || !c.not_closed) return null;
  return c.bases > 1 ? `${c.not_closed} of ${c.bases} bases have not closed the day` : "The day has not been closed";
}

