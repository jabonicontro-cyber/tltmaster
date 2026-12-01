import "server-only";
import type { TicketStatus } from "@/lib/tickets/rules";
import { uuid } from "@/lib/schemas/common";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";
import type { AssignmentRow, OrderLoadRow } from "./dispatch";
import { getUserNames } from "./quotes";
import { referenceKey } from "@/lib/search";
import { idsClause, ilikePattern, REF_KEYS, referenceMatches } from "./search";
import { businessToday } from "./settings";
import { ORDER_LINE_COLUMNS } from "./sales-money";
import type { OrderLineRow, OrderListRow, UnitRow } from "./types";

export interface TicketSnapshot {
  order_number: string;
  load_number: number;
  load_date: string;
  customer_name: string;
  line_description: string;
  line_unit_code: string | null;
  /** Empty (null) on a ticket entered without dispatch that names no truck or driver (MOD1). */
  truck_unit: string | null;
  trailer_unit: string | null;
  driver_name: string | null;
  planned_quantity: number | null;
  planned_unit_code: string | null;
  /** Entered against the job while the company had Dispatch off (MOD1, 20261120023100). */
  without_dispatch?: boolean;
  /** false when the paper ticket showed no time (the date is what counts). */
  time_entered?: boolean;
}

export interface TicketRow {
  id: string;
  ticket_number: string;
  revision: number;
  supersedes_id: string | null;
  status: TicketStatus;
  order_id: string;
  load_id: string;
  /** Empty for a ticket entered without dispatch (MOD1); truck and driver are then optional. */
  assignment_id: string | null;
  order_line_id: string;
  material_id: string | null;
  truck_id: string | null;
  trailer_id: string | null;
  driver_id: string | null;
  delivered_at: string;
  quantity: number | string;
  unit_code: string;
  external_reference: string;
  /** The company's own printed pad number (TKP1, 20261120026100); absent before that migration. */
  pad_number?: number | string | null;
  notes: string;
  review_reasons: string[];
  snapshot: TicketSnapshot;
  correction_reason: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string;
  voided_by: string | null;
  voided_at: string | null;
  void_reason: string;
  created_by: string | null;
  created_at: string;
}

export interface TicketEventRow {
  id: string;
  ticket_id: string;
  ticket_number: string;
  action: "submitted" | "flagged" | "accepted" | "voided" | "corrected" | "photo_added";
  from_status: TicketStatus | null;
  to_status: TicketStatus;
  note: string;
  details: { changes?: Record<string, { from: unknown; to: unknown }>; review_reasons?: string[]; revision?: number };
  actor_id: string | null;
  occurred_at: string;
}

export interface TicketPhotoRow {
  id: string;
  ticket_id: string;
  ticket_number: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  attached_at: string;
  created_by: string | null;
}

/** Attached paper-ticket photos of a ticket number (all revisions). RLS: tickets.view, same company. */
export async function ticketPhotos(ticketNumber: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("ticket_attachments")
    .select("id, ticket_id, ticket_number, mime_type, size_bytes, created_at, attached_at, created_by")
    .eq("ticket_number", ticketNumber)
    .order("attached_at");
  return (data ?? []) as TicketPhotoRow[];
}

/** Photo counts for a set of ticket numbers (list badges). */
export async function photoCounts(ticketNumbers: string[]) {
  if (!ticketNumbers.length) return new Map<string, number>();
  const supabase = await createClient();
  const { data } = await supabase.from("ticket_attachments").select("ticket_number").in("ticket_number", ticketNumbers);
  const m = new Map<string, number>();
  for (const r of (data ?? []) as Array<{ ticket_number: string }>) m.set(r.ticket_number, (m.get(r.ticket_number) ?? 0) + 1);
  return m;
}

/**
 * The list's tabs. "To check" is the office's queue (first-day office walkthrough 2026-11-09: "Needs review" and
 * "Submitted" side by side did not say which was the office's work): every ticket waiting for the office, flagged or
 * not, in the same order as the review queue, with sub-filters for the two statuses.
 */
export const TICKET_VIEWS = {
  awaiting: "Loads awaiting a ticket",
  check: "To check",
  accepted: "Accepted",
  voided: "Voided",
  all: "All tickets",
} as const;
export type TicketView = keyof typeof TICKET_VIEWS;

/** Sub-filters of "To check": flagged (status needs_review) or not flagged (status submitted). */
export const CHECK_FILTERS = {
  all: { label: "All to check", statuses: ["needs_review", "submitted"] as TicketStatus[] },
  flagged: { label: "Flagged: needs review", statuses: ["needs_review"] as TicketStatus[] },
  new: { label: "Not flagged: submitted", statuses: ["submitted"] as TicketStatus[] },
} as const;
export type CheckFilter = keyof typeof CHECK_FILTERS;

/** Old links (?view=review, ?view=submitted) open the matching "To check" filter. */
export function ticketViewFromParams(view: string | undefined, show: string | undefined): { view: TicketView; show: CheckFilter } {
  if (view === "review") return { view: "check", show: "flagged" };
  if (view === "submitted") return { view: "check", show: "new" };
  const v = view && view in TICKET_VIEWS ? (view as TicketView) : "awaiting";
  return { view: v, show: show && show in CHECK_FILTERS ? (show as CheckFilter) : "all" };
}

/** The queue a ticket was opened from (?queue=): the whole "To check" list or one of its filters. */
export function queueFilter(queue: string | undefined): CheckFilter | null {
  if (queue === "review" || queue === "all") return "all";
  if (queue === "flagged" || queue === "new") return queue;
  return null;
}

const IN_WORK = ["scheduled", "dispatched", "in_progress", "partially_completed", "completed"];

/** Assigned loads up to today without a live ticket — the paperwork still to enter. */
export async function listLoadsAwaitingTickets() {
  const supabase = await createClient();
  const { today } = await businessToday();
  const loads = await supabase.from("order_loads").select("*").eq("status", "planned").lte("load_date", today).order("load_date", { ascending: false }).order("start_time").limit(300);
  if (loads.error) throw new Error(`Could not load loads: ${loads.error.message}`);
  const loadRows = (loads.data ?? []) as OrderLoadRow[];
  if (!loadRows.length) return { rows: [], today };
  const ids = loadRows.map((l) => l.id);
  const [assignments, tickets, orders] = await Promise.all([
    supabase.from("dispatch_assignments").select("*").eq("status", "active").in("load_id", ids),
    supabase.from("delivery_tickets").select("load_id").in("load_id", ids).not("status", "in", "(voided,superseded)"),
    supabase.from("order_list").select("*").in("id", [...new Set(loadRows.map((l) => l.order_id))]),
  ]);
  const ticketed = new Set(((tickets.data ?? []) as Array<{ load_id: string }>).map((t) => t.load_id));
  const byLoad = new Map(((assignments.data ?? []) as AssignmentRow[]).map((a) => [a.load_id, a]));
  const orderById = new Map(((orders.data ?? []) as OrderListRow[]).map((o) => [o.id, o]));
  const names = await resourceNames();
  const rows = loadRows
    // Unassigned past loads are included too, so this list matches the "missing ticket" counts in Billing and the
    // Command Center; they are marked as not assigned and link to Dispatch.
    .filter((l) => !ticketed.has(l.id) && IN_WORK.includes(orderById.get(l.order_id)?.status ?? ""))
    .map((l) => {
      const a = byLoad.get(l.id) ?? null;
      return {
        load: l,
        order: orderById.get(l.order_id)!,
        assignment: a,
        truck: a ? names.trucks.get(a.truck_id) ?? "–" : null,
        trailer: a?.trailer_id ? names.trailers.get(a.trailer_id) ?? "–" : null,
        driver: a ? names.drivers.get(a.driver_id) ?? "–" : null,
      };
    });
  return { rows, today };
}

export async function resourceNames() {
  const supabase = await createClient();
  const [trucks, trailers, drivers] = await Promise.all([
    // Every row, past the 1000-row page (a company with more trucks saw "–" for some names).
    allRows<{ id: string; unit_number: string }>(() => supabase.from("trucks").select("id, unit_number").order("id")),
    allRows<{ id: string; unit_number: string }>(() => supabase.from("trailers").select("id, unit_number").order("id")),
    allRows<{ id: string; display_name: string }>(() => supabase.from("driver_list").select("id, display_name").order("id")),
  ]);
  return {
    trucks: new Map(((trucks.data ?? []) as Array<{ id: string; unit_number: string }>).map((t) => [t.id, t.unit_number])),
    trailers: new Map(((trailers.data ?? []) as Array<{ id: string; unit_number: string }>).map((t) => [t.id, t.unit_number])),
    drivers: new Map(((drivers.data ?? []) as Array<{ id: string; display_name: string }>).map((d) => [d.id, d.display_name])),
  };
}

/** Current revisions (superseded ones are history). */
export async function listTickets(view: TicketView, q?: string, show: CheckFilter = "all") {
  const supabase = await createClient();
  // "To check" works like the review queue: oldest entry first, the same order as reviewQueuePosition (and the
  // Command Center), so "3 of 7" on a ticket is its row in this list. Others: newest delivery first.
  const queue = view === "check";
  let query = supabase.from("delivery_tickets").select("*").neq("status", "superseded");
  query = (queue ? query.order("created_at").order("id") : query.order("delivered_at", { ascending: false })).limit(300);
  if (queue) query = query.in("status", CHECK_FILTERS[show].statuses);
  else if (view === "accepted") query = query.eq("status", "accepted");
  else if (view === "voided") query = query.eq("status", "voided");
  const pattern = ilikePattern(q);
  if (pattern) {
    const refIds = await referenceMatches(supabase, REF_KEYS.tickets, referenceKey(q));
    // The company's printed pad number (TKP1): digits typed as on the paper ("1001", or "#1001").
    const pad = (q ?? "").trim().replace(/^#\s*/, "");
    const padClause = /^[1-9]\d{0,8}$/.test(pad) ? `,pad_number.eq.${pad}` : "";
    query = query.or(`ticket_number.ilike.${pattern},external_reference.ilike.${pattern},snapshot->>order_number.ilike.${pattern},snapshot->>customer_name.ilike.${pattern},snapshot->>truck_unit.ilike.${pattern},snapshot->>driver_name.ilike.${pattern}${padClause}${idsClause(refIds)}`);
  }
  const { data, error } = await query;
  if (error) throw new Error(`Could not load tickets: ${error.message}`);
  return (data ?? []) as TicketRow[];
}

/** Counts for the tabs and the dashboard. */
export async function ticketCounts() {
  const supabase = await createClient();
  const count = async (status: TicketStatus) => {
    const { count: n } = await supabase.from("delivery_tickets").select("id", { count: "exact", head: true }).eq("status", status);
    return n ?? 0;
  };
  const [review, submitted] = await Promise.all([count("needs_review"), count("submitted")]);
  return { review, submitted };
}

/** A revision with its ticket's full history (all revisions and events). */
export async function getTicket(id: string) {
  if (!uuid.safeParse(id).success) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.from("delivery_tickets").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(`Could not load ticket: ${error.message}`);
  if (!data) return null;
  const t = data as TicketRow;
  const [revisions, events, units, names, people, photos] = await Promise.all([
    supabase.from("delivery_tickets").select("*").eq("ticket_number", t.ticket_number).order("revision", { ascending: false }),
    supabase.from("delivery_ticket_events").select("*").eq("ticket_number", t.ticket_number).order("occurred_at", { ascending: false }),
    supabase.from("units_of_measure").select("*").order("sort_order"),
    resourceNames(),
    getUserNames(),
    ticketPhotos(t.ticket_number),
  ]);
  return {
    photos,
    ticket: t,
    revisions: (revisions.data ?? []) as TicketRow[],
    events: (events.data ?? []) as TicketEventRow[],
    units: (units.data ?? []) as UnitRow[],
    names,
    people,
  };
}

/** Everything the ticket form needs for a load. */
export async function getLoadForTicket(loadId: string) {
  if (!uuid.safeParse(loadId).success) return null;
  const supabase = await createClient();
  const { data: load } = await supabase.from("order_loads").select("*").eq("id", loadId).maybeSingle();
  if (!load) return null;
  const l = load as OrderLoadRow;
  const [order, assignment, lines, units, trucks, trailers, drivers, tickets, { today }] = await Promise.all([
    supabase.from("order_list").select("*").eq("id", l.order_id).single(),
    supabase.from("dispatch_assignments").select("*").eq("load_id", l.id).eq("status", "active").maybeSingle(),
    supabase.from("order_lines").select(ORDER_LINE_COLUMNS).eq("order_id", l.order_id).eq("calc_method", "per_unit").neq("kind", "discount").order("line_no"),
    supabase.from("units_of_measure").select("*").order("sort_order"),
    supabase.from("trucks").select("id, unit_number, active").order("unit_number"),
    supabase.from("trailers").select("id, unit_number, active").order("unit_number"),
    supabase.from("driver_list").select("id, display_name, active").order("display_name"),
    supabase.from("delivery_tickets").select("id, ticket_number, status").eq("load_id", l.id).not("status", "in", "(voided,superseded)"),
    businessToday(),
  ]);
  return {
    load: l,
    order: order.data as OrderListRow,
    assignment: (assignment.data ?? null) as AssignmentRow | null,
    lines: ((lines.data ?? []) as unknown as OrderLineRow[]).map((ln) => ({ ...ln, amount_cents: null })),
    units: (units.data ?? []) as UnitRow[],
    trucks: (trucks.data ?? []) as Array<{ id: string; unit_number: string; active: boolean }>,
    trailers: (trailers.data ?? []) as Array<{ id: string; unit_number: string; active: boolean }>,
    drivers: (drivers.data ?? []) as Array<{ id: string; display_name: string; active: boolean }>,
    existing: (tickets.data ?? []) as Array<{ id: string; ticket_number: string; status: TicketStatus }>,
    today,
  };
}

export type LoadForTicket = NonNullable<Awaited<ReturnType<typeof getLoadForTicket>>>;

/** Live tickets of the given loads (dispatch board, order page). */
export async function liveTicketsForLoads(loadIds: string[]) {
  if (!loadIds.length) return [] as Array<Pick<TicketRow, "id" | "load_id" | "ticket_number" | "status" | "quantity" | "unit_code">>;
  const supabase = await createClient();
  const { data } = await supabase
    .from("delivery_tickets")
    .select("id, load_id, ticket_number, status, quantity, unit_code")
    .in("load_id", loadIds)
    .not("status", "in", "(voided,superseded)")
    .order("ticket_number");
  return (data ?? []) as Array<Pick<TicketRow, "id" | "load_id" | "ticket_number" | "status" | "quantity" | "unit_code">>;
}


/** Tickets waiting for verification (received or flagged), oldest first — the same order as the Command Center. */
export const REVIEW_QUEUE_STATUSES: TicketStatus[] = ["needs_review", "submitted"];

/** Where a ticket sits in the review queue (or one of its filters): its position, and the tickets before and after it. */
export async function reviewQueuePosition(ticketId: string, filter: CheckFilter = "all"): Promise<{ position: number | null; total: number; prevId: string | null; nextId: string | null } | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("delivery_tickets")
    .select("id")
    .in("status", filter === "all" ? REVIEW_QUEUE_STATUSES : CHECK_FILTERS[filter].statuses)
    .order("created_at")
    .order("id")
    .limit(500);
  if (error) return null;
  const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
  const i = ids.indexOf(ticketId);
  if (i === -1) return { position: null, total: ids.length, prevId: null, nextId: ids[0] ?? null };
  return { position: i + 1, total: ids.length, prevId: ids[i - 1] ?? null, nextId: ids[i + 1] ?? (ids.length > 1 ? ids[0] : null) };
}

/**
 * Where to go after a ticket was accepted (owner walkthrough 2026-11-30: accepting was a dead end): its order, whether
 * that order is now ready to bill (only for people with billing access; read from billing_order_status, RLS applies),
 * and the first ticket still to check. Nothing is changed here.
 */
export async function afterAcceptSteps(ticketId: string, billingAccess: boolean, filter: CheckFilter = "all"): Promise<{ orderId: string; orderNumber: string; readyToBill: boolean; nextId: string | null } | null> {
  if (!uuid.safeParse(ticketId).success) return null;
  const supabase = await createClient();
  const { data } = await supabase.from("delivery_tickets").select("order_id, snapshot").eq("id", ticketId).maybeSingle();
  const row = data as { order_id: string; snapshot: TicketSnapshot | null } | null;
  if (!row) return null;
  const [readiness, queue] = await Promise.all([
    billingAccess ? supabase.from("billing_order_status").select("readiness").eq("order_id", row.order_id).maybeSingle() : Promise.resolve({ data: null }),
    reviewQueuePosition(ticketId, filter),
  ]);
  return {
    orderId: row.order_id,
    orderNumber: row.snapshot?.order_number ?? "the order",
    readyToBill: (readiness.data as { readiness: string } | null)?.readiness === "ready",
    nextId: queue?.nextId && queue.nextId !== ticketId ? queue.nextId : null,
  };
}

export interface TicketContext {
  line: { description: string; unit_code: string; quantity: number | string; unit_rate_cents: number } | null;
  /** Live tickets on the same order line, by status and unit (this ticket included). */
  lineTickets: Array<Pick<TicketRow, "id" | "ticket_number" | "status" | "quantity" | "unit_code" | "load_id">>;
  /** What dispatch assigned to the load (truck, trailer, driver), for comparison with the ticket. */
  assignment: { truck_id: string; trailer_id: string | null; driver_id: string; status: string } | null;
  order: { customer_po: string; site_label: string; site_city: string; status: string } | null;
}

/** Everything a reviewer needs next to the ticket, read from the same records billing uses (RLS applies). */
export async function getTicketContext(t: TicketRow): Promise<TicketContext> {
  const supabase = await createClient();
  const [line, lineTickets, assignment, order] = await Promise.all([
    supabase.from("order_lines").select("description, unit_code, quantity, unit_rate_cents").eq("id", t.order_line_id).maybeSingle(),
    supabase.from("delivery_tickets").select("id, ticket_number, status, quantity, unit_code, load_id").eq("order_line_id", t.order_line_id).not("status", "in", "(voided,superseded)").order("ticket_number").limit(500),
    supabase.from("dispatch_assignments").select("truck_id, trailer_id, driver_id, status").eq("id", t.assignment_id).maybeSingle(),
    supabase.from("orders").select("customer_po, site_label, site_city, status").eq("id", t.order_id).maybeSingle(),
  ]);
  return {
    line: (line.data ?? null) as TicketContext["line"],
    lineTickets: (lineTickets.data ?? []) as TicketContext["lineTickets"],
    assignment: (assignment.data ?? null) as TicketContext["assignment"],
    order: (order.data ?? null) as TicketContext["order"],
  };
}

/** Live tickets of an order with their order line (for delivered-so-far per line). RLS applies (tickets.view). */
export async function orderLineTickets(orderId: string) {
  if (!uuid.safeParse(orderId).success) return [];
  const supabase = await createClient();
  const { data } = await allRows(() => supabase
    .from("delivery_tickets")
    .select("id, order_line_id, status, quantity, unit_code")
    .eq("order_id", orderId)
    .in("status", ["submitted", "needs_review", "accepted"])
    .order("id"));
  return (data ?? []) as Array<Pick<TicketRow, "id" | "order_line_id" | "status" | "quantity" | "unit_code">>;
}
