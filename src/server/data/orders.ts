import "server-only";
import { CUSTOMER_COLUMNS } from "./customers";
import { createClient } from "@/server/supabase/server";
import { parseBaseFilter } from "@/server/data/bases";
import { addDays } from "@/lib/dates";
import { OPEN_ORDER_STATUSES, ORDER_STATUSES } from "@/lib/orders/status";
import { uuid } from "@/lib/schemas/common";
import { referenceKey } from "@/lib/search";
import type { OrderStop } from "@/lib/orders/stops";
import { idsClause, ilikePattern, PAGE_SIZE, REF_KEYS, referenceMatches } from "./search";
import { getUserNames } from "./quotes";
import { ORDER_COLUMNS, ORDER_LINE_COLUMNS, orderLineAmounts, orderTotals, salesHistory, withAmounts, withTotals, type SalesTotalsOrNull } from "./sales-money";
import { businessToday } from "./settings";
import type { AuditEventRow, CustomerRow, OrderLineRow, OrderListRow, OrderRow, OrderStatusEventRow, OrderStatus, SiteRow } from "./types";

export const ORDER_SCHEDULE_FILTERS = {
  today: "Scheduled today",
  week: "Next 7 days",
  unscheduled: "Not scheduled yet",
} as const;
export type OrderScheduleFilter = keyof typeof ORDER_SCHEDULE_FILTERS;

export interface OrderFilters {
  q?: string;
  /** "open", or one order status */
  status?: string;
  customer?: string;
  /** "quote" or "direct" */
  source?: string;
  when?: string;
  /** A dispatch base id. */
  base?: string;
  page: number;
  /** Only the number of matching orders (the Orders page's view tiles). */
  countOnly?: boolean;
  /** Only orders with a typed price waiting to be checked (ids from pendingPriceChecks). */
  priceCheckIds?: string[];
}

export interface PendingPriceCheck {
  id: string;
  order_number: string;
  customer_name: string | null;
  price_check_requested_at: string;
}

/**
 * Orders with a typed price waiting to be checked ("Price to be checked", 20261120016100): requested, not yet checked,
 * not canceled; oldest first. Null when it cannot be read (before that update), so callers show nothing rather than
 * "none". The office's lists only (pricing.edit, pricing.override or billing.manage; the caller checks).
 */
export async function pendingPriceChecks(): Promise<PendingPriceCheck[] | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("orders")
    .select("id, order_number, price_check_requested_at, customers(name)")
    .not("price_check_requested_at", "is", null).is("price_checked_at", null).neq("status", "canceled")
    .order("price_check_requested_at", { ascending: true }).limit(200);
  if (error) return null;
  return ((data ?? []) as unknown as Array<{ id: string; order_number: string; price_check_requested_at: string; customers: { name: string } | Array<{ name: string }> | null }>).map((o) => ({
    id: o.id,
    order_number: o.order_number,
    price_check_requested_at: o.price_check_requested_at,
    customer_name: (Array.isArray(o.customers) ? o.customers[0]?.name : o.customers?.name) ?? null,
  }));
}

export async function listOrders(filters: OrderFilters) {
  const supabase = await createClient();
  const when = filters.when && filters.when in ORDER_SCHEDULE_FILTERS ? (filters.when as OrderScheduleFilter) : null;
  let query = filters.countOnly ? supabase.from("order_list").select("id", { count: "exact", head: true }) : supabase.from("order_list").select("*", { count: "exact" });
  query =
    when === "today" || when === "week"
      ? query.order("scheduled_start", { ascending: true }).order("window_start", { ascending: true, nullsFirst: false }).order("order_number")
      : query.order("created_at", { ascending: false });
  const pattern = ilikePattern(filters.q);
  if (pattern) {
    // A reference typed any way (ORD1042, o-2026-0001) also matches, through the stored search key.
    const refIds = await referenceMatches(supabase, REF_KEYS.orders, referenceKey(filters.q));
    query = query.or(
      `order_number.ilike.${pattern},customer_name.ilike.${pattern},source_quote_number.ilike.${pattern},project_name.ilike.${pattern},site_label.ilike.${pattern},site_line1.ilike.${pattern},site_city.ilike.${pattern},customer_po.ilike.${pattern},contact_name.ilike.${pattern},material_summary.ilike.${pattern}${idsClause(refIds)}`,
    );
  }
  if (filters.status === "open") query = query.in("status", OPEN_ORDER_STATUSES);
  else if (filters.status && (ORDER_STATUSES as string[]).includes(filters.status)) query = query.eq("status", filters.status as OrderStatus);
  if (filters.customer && uuid.safeParse(filters.customer).success) query = query.eq("customer_id", filters.customer);
  const base = parseBaseFilter(filters.base);
  if (base) query = query.eq("base_id", base);
  // No order has the nil id: an empty list matches nothing.
  if (filters.priceCheckIds) query = query.in("id", filters.priceCheckIds.length ? filters.priceCheckIds : ["00000000-0000-0000-0000-000000000000"]);
  if (filters.source === "quote") query = query.not("source_quote_id", "is", null);
  else if (filters.source === "direct") query = query.is("source_quote_id", null);
  if (when) {
    const { today } = await businessToday();
    if (when === "today") {
      query = query.lte("scheduled_start", today).or(`scheduled_end.gte.${today},and(scheduled_end.is.null,scheduled_start.eq.${today})`).neq("status", "canceled");
    } else if (when === "week") {
      query = query.gte("scheduled_start", today).lte("scheduled_start", addDays(today, 6)).neq("status", "canceled");
    } else {
      query = query.is("scheduled_start", null).in("status", OPEN_ORDER_STATUSES);
    }
  }
  if (filters.countOnly) {
    const { error, count } = await query;
    if (error) throw new Error(`Could not count orders: ${error.message}`);
    return { rows: [] as OrderListRow[], total: count ?? 0 };
  }
  const from = (filters.page - 1) * PAGE_SIZE;
  const { data, error, count } = await query.range(from, from + PAGE_SIZE - 1);
  if (error) throw new Error(`Could not load orders: ${error.message}`);
  return { rows: (data ?? []) as OrderListRow[], total: count ?? 0 };
}

/** The order created from a quote, if any (null also when the user cannot view orders). */
export async function getOrderForQuote(quoteId: string) {
  const supabase = await createClient();
  const { data } = await supabase.from("orders").select("id, order_number, status").eq("source_quote_id", quoteId).maybeSingle();
  return (data ?? null) as Pick<OrderRow, "id" | "order_number" | "status"> | null;
}

export async function getOrderDetail(id: string) {
  if (!uuid.safeParse(id).success) return null;
  const supabase = await createClient();
  const { data: order, error } = await supabase.from("orders").select(ORDER_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw new Error(`Could not load order: ${error.message}`);
  if (!order) return null;
  // Totals and line amounts only for billing or pricing access (SEC7); everyone sees the per-unit rates. Read together
  // with the rest (they need only the order's id and its own columns).
  const base = order as unknown as Omit<OrderRow, keyof SalesTotalsOrNull>;
  const [totals, amounts, customer, lines, events, audit, quote, version, names, site] = await Promise.all([
    orderTotals([id]),
    orderLineAmounts([id]),
    supabase.from("customers").select(CUSTOMER_COLUMNS).eq("id", base.customer_id).single(),
    supabase.from("order_lines").select(ORDER_LINE_COLUMNS).eq("order_id", id).order("line_no"),
    supabase.from("order_status_events").select("*").eq("order_id", id).order("occurred_at", { ascending: false }),
    salesHistory("order", id).then((data) => ({ data, error: null })),
    base.source_quote_id ? supabase.from("quotes").select("id, quote_number, accepted_at").eq("id", base.source_quote_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
    base.source_quote_version_id ? supabase.from("quote_versions").select("id, version_no").eq("id", base.source_quote_version_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
    getUserNames(),
    base.site_id ? supabase.from("customer_sites").select("*").eq("id", base.site_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
  ]);
  const o = withTotals(base, totals) as OrderRow;
  for (const r of [customer, lines, events]) {
    if (r.error) throw new Error(`Could not load order: ${r.error.message}`);
  }
  return {
    order: o,
    customer: customer.data as unknown as CustomerRow,
    lines: withAmounts((lines.data ?? []) as unknown as Array<Omit<OrderLineRow, "amount_cents">>, amounts) as OrderLineRow[],
    events: (events.data ?? []) as OrderStatusEventRow[],
    // Edits and status changes recorded in the audit log (status changes also appear in events).
    audit: (audit.data ?? []) as AuditEventRow[],
    // null when the user lacks quotes.view (RLS) — the link is still recorded on the order.
    sourceQuote: quote.data as { id: string; quote_number: string; accepted_at: string | null } | null,
    sourceVersion: version.data as { id: string; version_no: number } | null,
    names,
    // The saved customer site, for its directions verification (B51); null for one-off addresses.
    site: site.data as SiteRow | null,
  };
}

/** The order's pickup and the company's active locations to choose from. Empty and `installed: false` before migration 20261120006600. */
/** How the order runs (UX11, 20261120008600); installed=false on a database without it. */
export async function getOrderJobType(id: string): Promise<{ installed: boolean; jobType: "loads" | "truck_day"; billing: "tickets" | "hours" }> {
  const none = { installed: false, jobType: "loads" as const, billing: "tickets" as const };
  if (!uuid.safeParse(id).success) return none;
  const supabase = await createClient();
  const { data, error } = await supabase.from("orders").select("job_type, truck_billing").eq("id", id).maybeSingle();
  if (error || !data) return none;
  const r = data as { job_type: "loads" | "truck_day"; truck_billing: "tickets" | "hours" };
  return { installed: true, jobType: r.job_type, billing: r.truck_billing };
}

export async function getOrderPickup(id: string): Promise<{ installed: boolean; pickupId: string | null; locations: Array<{ id: string; name: string; kind: "yard" | "terminal" | "quarry" | "plant" | "pickup" | "other"; address: string }> }> {
  if (!uuid.safeParse(id).success) return { installed: false, pickupId: null, locations: [] };
  const supabase = await createClient();
  const [order, locs] = await Promise.all([
    supabase.from("orders").select("pickup_location_id").eq("id", id).maybeSingle(),
    supabase.from("company_locations").select("id, name, kind, address_line1, city, state").eq("active", true).order("kind").order("name"),
  ]);
  if (order.error) return { installed: false, pickupId: null, locations: [] };
  const rows = (locs.data ?? []) as Array<{ id: string; name: string; kind: "yard" | "terminal" | "quarry" | "plant" | "pickup" | "other"; address_line1: string | null; city: string | null; state: string | null }>;
  // Loading points first (quarries, plants, pickups), then terminals and yards.
  const rank = { quarry: 0, plant: 1, pickup: 2, terminal: 3, other: 4, yard: 5 } as const;
  return {
    installed: true,
    pickupId: (order.data as { pickup_location_id: string | null } | null)?.pickup_location_id ?? null,
    locations: rows
      .map((r) => ({ id: r.id, name: r.name, kind: r.kind, address: [r.address_line1, r.city, r.state].filter(Boolean).join(", ") }))
      .sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name)),
  };
}

/**
 * The order's current stops in order (MK2, migration 20261120007800). `installed` is false before the migration is
 * applied, so the page hides the stops section instead of failing.
 */
export async function getOrderStops(id: string): Promise<{ installed: boolean; stops: OrderStop[] }> {
  if (!uuid.safeParse(id).success) return { installed: false, stops: [] };
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("order_stops")
    .select("id, seq, kind, name, address_line1, city, state, postal_code, appointment_date, window_start, window_end, reference, notes")
    .eq("order_id", id)
    .is("removed_at", null)
    .order("seq");
  if (error) return { installed: false, stops: [] };
  const hm = (t: string | null) => (t ? t.slice(0, 5) : "");
  return {
    installed: true,
    stops: ((data ?? []) as Array<Record<string, string | number | null>>).map((r) => ({
      id: String(r.id), seq: Number(r.seq), kind: r.kind === "pickup" ? "pickup" : "delivery", name: String(r.name ?? ""),
      address_line1: String(r.address_line1 ?? ""), city: String(r.city ?? ""), state: String(r.state ?? ""), postal_code: String(r.postal_code ?? ""),
      appointment_date: r.appointment_date ? String(r.appointment_date) : "", window_start: hm(r.window_start as string | null), window_end: hm(r.window_end as string | null),
      reference: String(r.reference ?? ""), notes: String(r.notes ?? ""),
    })),
  };
}

export type OrderDocumentKind = "rate_confirmation" | "bill_of_lading" | "proof_of_delivery" | "other";
export interface OrderDocument {
  id: string; kind: OrderDocumentKind; stop_id: string | null; file_name: string; mime_type: string; size_bytes: number; created_at: string; uploaded_by: string | null;
  /** The load a driver added it for from My Day (20261120020800); null for the office's documents and before that update. */
  load_number: number | null;
}

/** An order's documents (MK2, 20261120009500), newest first; installed false before the migration. */
export async function getOrderDocuments(id: string): Promise<{ installed: boolean; documents: OrderDocument[] }> {
  if (!uuid.safeParse(id).success) return { installed: false, documents: [] };
  const sb = await createClient();
  // Every column, so the load a driver's document belongs to (20261120020800) is read where that update is installed
  // and the list still works where it is not; only the fields below leave the server.
  const { data, error } = await sb.from("order_documents").select("*").eq("order_id", id).is("removed_at", null).order("created_at", { ascending: false });
  if (error) return { installed: false, documents: [] };
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const loadIds = [...new Set(rows.map((r) => r.load_id).filter((v): v is string => typeof v === "string"))];
  const loads = loadIds.length ? (((await sb.from("order_loads").select("id, load_number").in("id", loadIds)).data ?? []) as Array<{ id: string; load_number: number }>) : [];
  const numberOf = new Map(loads.map((l) => [l.id, l.load_number]));
  return {
    installed: true,
    documents: rows.map((r) => ({
      id: String(r.id), kind: r.kind as OrderDocumentKind, stop_id: (r.stop_id as string | null) ?? null, file_name: String(r.file_name), mime_type: String(r.mime_type),
      size_bytes: Number(r.size_bytes), created_at: String(r.created_at), uploaded_by: (r.uploaded_by as string | null) ?? null,
      load_number: typeof r.load_id === "string" ? numberOf.get(r.load_id) ?? null : null,
    })),
  };
}
