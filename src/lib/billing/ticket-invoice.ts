// Make an invoice draft from the tickets you pick (TKINV1, owner decisions 2026-12-28). The database decides what each
// ticket bills and whether it can be picked (private.ticket_invoice_rows, migration 20261120027900) and refuses mixed
// customers, two billing businesses and tickets already invoiced. This file only shapes the list for the page and
// keeps the running total honest: a load's delivery is counted once, however many of its tickets are ticked.

export interface TicketLine {
  description: string;
  kind: string;
  quantity: number | string;
  unit_code: string | null;
  unit_rate_cents: number;
  amount_cents: number;
  billed_from: "ticket" | "follows_material" | "delivery";
}

export interface TicketCandidate {
  ticket_id: string;
  ticket_number: string;
  delivered_on: string;
  order_id: string;
  order_number: string;
  customer_id: string;
  customer_name: string;
  customer_po: string;
  job_site: string;
  material: string;
  quantity: string;
  unit_code: string;
  unit_rate_cents: number | null;
  /** The ticket's own line plus lines tied to it (a hauling line that follows the material). Null when not pickable. */
  ticket_cents: number | null;
  load_id: string;
  /** Set when the ticket's load has a delivery charge to bill (shown on each ticket of the load, billed once). */
  delivery_load_id: string | null;
  delivery_cents: number | null;
  lines: TicketLine[];
  delivery: TicketLine | null;
  entity_ids: string[];
  pickable: boolean;
  reason: string | null;
  /** Something to know that does not stop the ticket (for example no delivery charge because miles are missing). */
  note: string;
}

/** The candidates as the API returns them (bigints and numerics as strings), with numbers where the page adds up. */
export function shapeCandidates(rows: Array<Record<string, unknown>>): TicketCandidate[] {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({
    ...(r as unknown as TicketCandidate),
    quantity: String(r.quantity ?? ""),
    unit_rate_cents: num(r.unit_rate_cents),
    ticket_cents: num(r.ticket_cents),
    delivery_cents: num(r.delivery_cents),
    lines: Array.isArray(r.lines) ? (r.lines as TicketLine[]) : [],
    delivery: (r.delivery as TicketLine | null) ?? null,
    entity_ids: Array.isArray(r.entity_ids) ? (r.entity_ids as string[]) : [],
    note: String(r.note ?? ""),
  }));
}

export interface Selection {
  count: number;
  /** Before tax: the tickets' lines and each load's delivery once. */
  totalCents: number;
  deliveryCents: number;
  customerId: string | null;
  orders: number;
  /** More than one billing business among the selected lines: the database refuses such an invoice. */
  twoBusinesses: boolean;
}

/** What the ticked tickets add up to. Tickets that cannot be picked are ignored. */
export function selectionSummary(all: TicketCandidate[], selected: ReadonlySet<string>): Selection {
  const picked = all.filter((t) => t.pickable && selected.has(t.ticket_id));
  const loads = new Set<string>();
  let total = 0;
  let delivery = 0;
  const entities = new Set<string>();
  for (const t of picked) {
    total += t.ticket_cents ?? 0;
    if (t.delivery_load_id && t.delivery_cents && !loads.has(t.delivery_load_id)) {
      loads.add(t.delivery_load_id);
      delivery += t.delivery_cents;
    }
    for (const e of t.entity_ids) entities.add(e);
  }
  return {
    count: picked.length,
    totalCents: total + delivery,
    deliveryCents: delivery,
    customerId: picked[0]?.customer_id ?? null,
    orders: new Set(picked.map((t) => t.order_id)).size,
    twoBusinesses: entities.size > 1,
  };
}

/**
 * Why a ticket's box is not available right now, in plain words, or null when it can be ticked. One customer per
 * invoice: once a ticket is ticked, other customers' tickets wait for their own invoice.
 */
export function blockedReason(t: TicketCandidate, selectedCustomer: string | null): string | null {
  if (!t.pickable) return t.reason ?? "This ticket cannot be invoiced yet.";
  if (selectedCustomer && t.customer_id !== selectedCustomer) return "Another customer. One invoice bills one customer: make a separate invoice for this one.";
  return null;
}

/** Group the list by customer, keeping the database's order (customer, then delivery date). */
export function byCustomer(all: TicketCandidate[]): Array<{ customerId: string; customerName: string; tickets: TicketCandidate[] }> {
  const groups = new Map<string, { customerId: string; customerName: string; tickets: TicketCandidate[] }>();
  for (const t of all) {
    const g = groups.get(t.customer_id) ?? { customerId: t.customer_id, customerName: t.customer_name, tickets: [] };
    g.tickets.push(t);
    groups.set(t.customer_id, g);
  }
  return [...groups.values()];
}

/** "Select all" within one customer: every pickable ticket of that customer, nothing of anyone else. */
export function selectAllOf(all: TicketCandidate[], customerId: string): Set<string> {
  return new Set(all.filter((t) => t.pickable && t.customer_id === customerId).map((t) => t.ticket_id));
}

/** The ids the server action accepts: only well-formed ids, no repeats, at most 500 (the database limit). */
export function ticketIdsFromForm(values: unknown[]): string[] {
  const ok = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return [...new Set(values.map((v) => String(v).toLowerCase()).filter((v) => ok.test(v)))].slice(0, 501);
}

/** A ticket invoice keeps the ticket on its lines (the invoice page shows date, ticket and job site columns then). */
export function isTicketInvoice(lines: Array<{ ticket_number?: string | null; billed_from?: string | null }>): boolean {
  return lines.some((l) => Boolean(l.ticket_number) && l.billed_from === "ticket");
}
