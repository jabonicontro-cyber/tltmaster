import { describe, expect, it } from "vitest";
import { blockedReason, byCustomer, isTicketInvoice, selectAllOf, selectionSummary, shapeCandidates, ticketIdsFromForm, type TicketCandidate } from "@/lib/billing/ticket-invoice";

// TKINV1: the page's picking rules. The database decides and refuses; these keep the page and its running total honest.
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
function ticket(over: Partial<TicketCandidate> = {}): TicketCandidate {
  return {
    ticket_id: id(), ticket_number: `T-${n}`, delivered_on: "2026-12-20", order_id: "o1", order_number: "SO-1", customer_id: "c1", customer_name: "Acme",
    customer_po: "", job_site: "Main St", material: "Gravel", quantity: "20", unit_code: "ton", unit_rate_cents: 1500, ticket_cents: 30000,
    load_id: id(), delivery_load_id: null, delivery_cents: null, lines: [], delivery: null, entity_ids: ["e1"], pickable: true, reason: null, note: "",
    ...over,
  };
}

describe("ticket invoice selection", () => {
  it("adds up the ticked tickets and counts a load's delivery once", () => {
    const load = id();
    const a = ticket({ delivery_load_id: load, delivery_cents: 7200 });
    const b = ticket({ delivery_load_id: load, delivery_cents: 7200, ticket_cents: 10000 });
    const c = ticket({ order_id: "o2" });
    const s = selectionSummary([a, b, c], new Set([a.ticket_id, b.ticket_id, c.ticket_id]));
    expect(s).toEqual({ count: 3, totalCents: 30000 + 10000 + 30000 + 7200, deliveryCents: 7200, customerId: "c1", orders: 2, twoBusinesses: false });
  });

  it("ignores tickets that cannot be picked, even when their id is sent", () => {
    const bad = ticket({ pickable: false, reason: "This ticket is not accepted yet. Review it first.", ticket_cents: null });
    expect(selectionSummary([bad], new Set([bad.ticket_id]))).toMatchObject({ count: 0, totalCents: 0, customerId: null });
  });

  it("flags two billing businesses", () => {
    const a = ticket({ entity_ids: ["e1"] });
    const b = ticket({ entity_ids: ["e2"] });
    expect(selectionSummary([a, b], new Set([a.ticket_id, b.ticket_id])).twoBusinesses).toBe(true);
    expect(selectionSummary([a, b], new Set([a.ticket_id])).twoBusinesses).toBe(false);
  });

  it("explains why a box is not available: the reason, or another customer once one is ticked", () => {
    const other = ticket({ customer_id: "c2", customer_name: "Bolt" });
    expect(blockedReason(other, null)).toBeNull();
    expect(blockedReason(other, "c1")).toMatch(/^Another customer\. One invoice bills one customer/);
    expect(blockedReason(other, "c2")).toBeNull();
    expect(blockedReason(ticket({ pickable: false, reason: "No price for Gravel on the order yet." }), null)).toBe("No price for Gravel on the order yet.");
  });

  it("selects all within one customer only, and groups by customer in the database's order", () => {
    const a = ticket();
    const b = ticket({ pickable: false, reason: "x" });
    const c = ticket({ customer_id: "c2", customer_name: "Bolt" });
    const d = ticket({ order_id: "o9" });
    expect([...selectAllOf([a, b, c, d], "c1")].sort()).toEqual([a.ticket_id, d.ticket_id].sort());
    expect(byCustomer([a, b, c, d]).map((g) => [g.customerName, g.tickets.length])).toEqual([["Acme", 3], ["Bolt", 1]]);
  });

  it("accepts only well-formed ticket ids from the form, without repeats", () => {
    const a = id();
    expect(ticketIdsFromForm([a, a, "x'; drop table", "", a.toUpperCase()])).toEqual([a]);
    expect(ticketIdsFromForm(Array.from({ length: 600 }, id))).toHaveLength(501);
  });

  it("shapes the API rows (numbers as strings, missing arrays) into numbers", () => {
    const [t] = shapeCandidates([{ ...ticket(), quantity: 20, unit_rate_cents: "1500", ticket_cents: "30000", delivery_cents: null, lines: null, entity_ids: null, note: null }]);
    expect(t).toMatchObject({ quantity: "20", unit_rate_cents: 1500, ticket_cents: 30000, delivery_cents: null, lines: [], entity_ids: [], note: "" });
  });

  it("recognises an invoice made from tickets by its lines", () => {
    expect(isTicketInvoice([{ ticket_number: "T-1", billed_from: "ticket" }])).toBe(true);
    expect(isTicketInvoice([{ ticket_number: null }, {}])).toBe(false);
  });
});
