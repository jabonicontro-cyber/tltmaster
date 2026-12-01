import "server-only";
import { normalizeRef, padCandidate } from "@/lib/ai/ticket-reading";
import { can, type Access } from "@/lib/permissions";
import type { ExistingTicket, OfficeScanLoad } from "@/lib/tickets/office-scan-match";
import { createClient } from "@/server/supabase/server";
import type { AssignmentRow, OrderLoadRow } from "./dispatch";
import { businessToday } from "./settings";
import type { OrderListRow, UnitRow } from "./types";

// SCAN2 "Scan ticket" for owners and the office: what Taviron needs to match a scanned paper ticket to a load
// (src/lib/tickets/office-scan-match.ts), read with the person's own session, so the database's company and dispatch
// base rules decide what is seen (20261120000200, 20261120001800). Read only.

/** Orders whose loads take tickets (as the "Loads awaiting a ticket" list). */
const IN_WORK = new Set(["scheduled", "dispatched", "in_progress", "partially_completed", "completed"]);
const LIVE = "(voided,superseded)";

export interface OfficeScanData {
  today: string;
  timezone: string;
  /** The person's dispatch bases; null: every base. */
  bases: string[] | null;
  loads: OfficeScanLoad[];
  existing: ExistingTicket[];
  pit: { locationId: string; name: string } | null;
  units: UnitRow[];
}

type Client = Awaited<ReturnType<typeof createClient>>;

/** The person's dispatch bases as the database applies them (private.my_bases): owners and people without a list see every base. */
async function myBases(supabase: Client, access: Access): Promise<string[] | null> {
  if (access.role === "owner") return null;
  const { data, error } = await supabase.from("base_members").select("base_id").eq("user_id", access.userId);
  if (error) return null; // before the bases update: no base rule at all
  const ids = ((data ?? []) as Array<{ base_id: string }>).map((r) => r.base_id);
  return ids.length ? ids : null;
}

/** Whether a number read from the photo is one of the company's own printed pad numbers (TKP1). */
export async function isPrintedPadNumber(value: string | null | undefined): Promise<boolean> {
  const n = padCandidate(value ?? null);
  if (n === null) return false;
  const { data, error } = await (await createClient()).from("ticket_pad_ranges").select("id").lte("first_number", n).gte("last_number", n).limit(1);
  return !error && (data ?? []).length > 0;
}

export async function officeScanData(access: Access, input: { date: string | null; paper: string; pad: string }): Promise<OfficeScanData> {
  const supabase = await createClient();
  const { today, timezone } = await businessToday();
  const days = [...new Set([today, ...(input.date ? [input.date] : [])])];
  const paperKey = normalizeRef(input.paper);

  const [bases, loadsRes, unitsRes, existing, pit] = await Promise.all([
    myBases(supabase, access),
    supabase.from("order_loads").select("*").eq("status", "planned").in("load_date", days).order("load_date").order("start_time").limit(300),
    supabase.from("units_of_measure").select("*").order("sort_order"),
    existingTickets(supabase, paperKey, input.pad),
    // The pit's own file (PT1) is read by ticket reviewers only (its read rule); others match without it.
    paperKey && can(access, "tickets.review") ? pitRow(supabase, paperKey) : Promise.resolve(null),
  ]);
  if (loadsRes.error) throw new Error(`Could not load loads: ${loadsRes.error.message}`);
  const units = (unitsRes.data ?? []) as UnitRow[];
  const loadRows = (loadsRes.data ?? []) as OrderLoadRow[];
  if (!loadRows.length) return { today, timezone, bases, loads: [], existing, pit, units };

  const loadIds = loadRows.map((l) => l.id);
  const orderIds = [...new Set(loadRows.map((l) => l.order_id))];
  const assignRes = await supabase.from("dispatch_assignments").select("id, load_id, truck_id, trailer_id, driver_id").eq("status", "active").in("load_id", loadIds);
  const assigned = (assignRes.data ?? []) as Array<Pick<AssignmentRow, "id" | "load_id" | "truck_id" | "trailer_id" | "driver_id">>;
  const [orders, orderExtras, lines, tickets, stops, trucks, drivers] = await Promise.all([
    supabase.from("order_list").select("id, order_number, status, customer_name, project_name, base_id").in("id", orderIds),
    orderPickups(supabase, orderIds),
    supabase.from("order_lines").select("id, order_id, description, unit_code, line_no").in("order_id", orderIds).eq("calc_method", "per_unit").neq("kind", "discount").order("line_no"),
    supabase.from("delivery_tickets").select("id, load_id, ticket_number").in("load_id", loadIds).not("status", "in", LIVE),
    supabase.from("order_stops").select("order_id, seq, name, reference").in("order_id", orderIds).is("removed_at", null).neq("reference", ""),
    // Only the trucks and drivers on these loads (a company's full lists can pass the API's row limit).
    assigned.length ? supabase.from("trucks").select("id, unit_number").in("id", [...new Set(assigned.map((a) => a.truck_id))]) : Promise.resolve({ data: [] }),
    assigned.length ? supabase.from("driver_list").select("id, display_name").in("id", [...new Set(assigned.map((a) => a.driver_id))]) : Promise.resolve({ data: [] }),
  ]);
  const names = {
    trucks: new Map(((trucks.data ?? []) as Array<{ id: string; unit_number: string }>).map((t) => [t.id, t.unit_number])),
    drivers: new Map(((drivers.data ?? []) as Array<{ id: string; display_name: string }>).map((d) => [d.id, d.display_name])),
  };
  const byLoad = new Map(assigned.map((a) => [a.load_id, a]));
  const orderById = new Map(((orders.data ?? []) as Array<Pick<OrderListRow, "id" | "order_number" | "status" | "customer_name" | "project_name" | "base_id">>).map((o) => [o.id, o]));
  const linesBy = new Map<string, OfficeScanLoad["lines"]>();
  for (const l of (lines.data ?? []) as Array<{ id: string; order_id: string; description: string; unit_code: string }>) linesBy.set(l.order_id, [...(linesBy.get(l.order_id) ?? []), { id: l.id, description: l.description, unit_code: l.unit_code }]);
  const ticketsBy = new Map<string, OfficeScanLoad["tickets"]>();
  for (const t of (tickets.data ?? []) as Array<{ id: string; load_id: string; ticket_number: string }>) ticketsBy.set(t.load_id, [...(ticketsBy.get(t.load_id) ?? []), { id: t.id, number: t.ticket_number }]);
  const refsBy = new Map<string, OfficeScanLoad["refs"]>();
  for (const s of (stops.error ? [] : (stops.data ?? [])) as Array<{ order_id: string; seq: number; name: string; reference: string }>) {
    refsBy.set(s.order_id, [...(refsBy.get(s.order_id) ?? []), { number: s.reference.trim(), label: `the reference of stop ${s.seq} (${s.name})` }]);
  }

  const loads: OfficeScanLoad[] = [];
  for (const l of loadRows) {
    const a = byLoad.get(l.id);
    const o = orderById.get(l.order_id);
    // A load takes its ticket once it has a truck and driver (as the normal entry), on an order in work.
    if (!a || !o || !IN_WORK.has(o.status)) continue;
    const extra = orderExtras.get(l.order_id);
    loads.push({
      loadId: l.id, loadNumber: l.load_number, date: l.load_date, start: l.start_time, end: l.end_time,
      orderId: o.id, orderNumber: o.order_number, customer: o.customer_name || null, project: o.project_name ?? "",
      baseId: o.base_id ?? null,
      truck: names.trucks.get(a.truck_id) ?? null, driver: names.drivers.get(a.driver_id) ?? null,
      lines: linesBy.get(l.order_id) ?? [],
      planned: { quantity: l.planned_quantity, unit: l.unit_code },
      pickupId: extra?.pickupId ?? null, pickup: extra?.pickup ?? null,
      tickets: ticketsBy.get(l.id) ?? [],
      perTrip: extra?.truckDay ?? false,
      refs: refsBy.get(l.order_id) ?? [],
    });
  }
  return { today, timezone, bases, loads, existing, pit, units };
}

/** The orders' pickup (UX7) and whether each is a truck-day job (UX11); empty on a database without them. */
async function orderPickups(supabase: Client, orderIds: string[]) {
  const out = new Map<string, { pickupId: string | null; pickup: string | null; truckDay: boolean }>();
  const { data, error } = await supabase.from("orders").select("id, job_type, pickup_location_id").in("id", orderIds);
  if (error) return out;
  const rows = (data ?? []) as Array<{ id: string; job_type: string | null; pickup_location_id: string | null }>;
  const ids = [...new Set(rows.map((r) => r.pickup_location_id).filter((x): x is string => Boolean(x)))];
  const locs = ids.length ? await supabase.from("company_locations").select("id, name").in("id", ids) : { data: [] };
  const name = new Map(((locs.data ?? []) as Array<{ id: string; name: string }>).map((l) => [l.id, l.name]));
  for (const r of rows) out.set(r.id, { pickupId: r.pickup_location_id, pickup: r.pickup_location_id ? name.get(r.pickup_location_id) ?? null : null, truckDay: r.job_type === "truck_day" });
  return out;
}

/**
 * A database pattern for "the same ticket number as `key`" (normalizeRef: letters and digits only, any case): the
 * characters of the key in order with only separators (spaces, dashes, dots…) around and between them. Exact, so no
 * row cap can hide the matching ticket behind look-alikes. `key` is already letters and digits only.
 */
export function sameRefPattern(key: string): string {
  const sep = "[^A-Za-z0-9]*";
  return `^${sep}${key.split("").join(sep)}${sep}$`;
}

/** Live tickets that already carry the number: the pad number, the paper / scale number, or Taviron's own number. */
async function existingTickets(supabase: Client, paperKey: string, pad: string): Promise<ExistingTicket[]> {
  const padNo = /^[1-9]\d{0,8}$/.test(pad.trim()) ? pad.trim() : "";
  const ors = [
    ...(paperKey ? [`external_reference.imatch."${sameRefPattern(paperKey)}"`, `ticket_number.imatch."${sameRefPattern(paperKey)}"`] : []),
    ...(padNo ? [`pad_number.eq.${padNo}`] : []),
  ];
  if (!ors.length) return [];
  const { data, error } = await supabase.from("delivery_tickets").select("id, ticket_number, external_reference, pad_number, snapshot").not("status", "in", LIVE).or(ors.join(",")).limit(200);
  if (error) return [];
  return ((data ?? []) as Array<{ id: string; ticket_number: string; external_reference: string | null; pad_number: number | string | null; snapshot: { order_number?: string; load_number?: number; customer_name?: string } | null }>)
    // The pattern already matches the same number only; the check here keeps the rule in one place (normalizeRef).
    .filter((t) => (padNo && String(t.pad_number ?? "") === padNo) || (paperKey && (normalizeRef(t.external_reference ?? "") === paperKey || normalizeRef(t.ticket_number) === paperKey)))
    .map((t) => ({
      id: t.id, number: t.ticket_number, paper: t.external_reference || null, pad: t.pad_number === null || t.pad_number === undefined ? null : String(t.pad_number),
      where: `${t.snapshot?.order_number ?? "an order"} load ${t.snapshot?.load_number ?? "?"}${t.snapshot?.customer_name ? ` for ${t.snapshot.customer_name}` : ""}`,
    }));
}

/** The pit's file row with this ticket number (one pit only), for its pickup. */
async function pitRow(supabase: Client, paperKey: string): Promise<{ locationId: string; name: string } | null> {
  const { data, error } = await supabase.from("pit_tickets").select("location_id").eq("ticket_key", paperKey).limit(5);
  if (error) return null;
  const ids = [...new Set(((data ?? []) as Array<{ location_id: string }>).map((r) => r.location_id))];
  if (ids.length !== 1) return null;
  const loc = await supabase.from("company_locations").select("id, name").eq("id", ids[0]).maybeSingle();
  return loc.data ? { locationId: ids[0], name: (loc.data as { name: string }).name } : null;
}
