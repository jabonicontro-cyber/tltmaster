import "server-only";
import { customerBalance, type BalanceSummary } from "@/lib/billing/balance";
import { buildInvoiceDraft, type DraftOrderLine, type DraftTicket } from "@/lib/billing/invoice-draft";
import type { InvoiceLite } from "@/lib/billing/invoices";
import { payableCents } from "@/lib/billing/ticket-payments";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";
import { invoicesByHandoff, invoicingSettings, type Issuer } from "./invoices";
import { customerTicketBalances } from "./ticket-payments";
import { billingCharges, orderLineAmounts, orderTotals } from "./sales-money";

export type BalanceInvoiceRow = Pick<InvoiceLite, "status" | "total_cents" | "payments" | "due_date"> & { id: string; number: string | null; issue_date: string | null; sent_at: string | null };

export interface CustomerBalanceView {
  issuer: Issuer;
  summary: BalanceSummary;
  invoices: BalanceInvoiceRow[];
  /** Handed off and not on an issued invoice yet. */
  waiting: Array<{ order_id: string; order_number: string; total_cents: number; invoice: { id: string; number: string | null } | null }>;
  /** Delivered work still in billing review, with its value so far (estimate). */
  /** value_cents null: the order's amounts could not be read. */
  delivered: Array<{ order_id: string; order_number: string; value_cents: number | null; tickets_pending: number }>;
}

/**
 * Everything the customer page's Balance block shows, read through the person's session (billing.view, RLS). Each
 * source is optional: a missing update (invoicing, payments by ticket) leaves its figure out instead of failing.
 */
export async function getCustomerBalance(customerId: string, today: string): Promise<CustomerBalanceView> {
  const supabase = await createClient();
  const [inv, open, handoffs, settings] = await Promise.all([
    // Every invoice (allRows): Owed and Overdue are totals, and the oldest unpaid invoice is the one that matters most.
    allRows(() => supabase.from("invoices")
      .select("id, number, status, total_cents, due_date, issue_date, sent_at, payments:invoice_payments(amount_cents, voided_at)")
      .eq("customer_id", customerId).neq("status", "draft").order("issue_date", { ascending: false }).order("id")),
    supabase.from("billing_order_status")
      .select("order_id, order_number, readiness, tickets_pending, tickets_accepted")
      .eq("customer_id", customerId).neq("readiness", "handed_off").order("order_number").limit(200),
    allRows(() => supabase.from("billing_handoff_orders")
      .select("id, order_id, number:snapshot->order->>order_number, total:snapshot->order->total_cents, orders!billing_handoff_orders_order_fk!inner(customer_id)")
      .is("reverted_at", null).eq("orders.customer_id", customerId).order("id")),
    invoicingSettings(),
  ]);

  const invoices = (inv.error ? [] : (inv.data ?? []) as unknown as BalanceInvoiceRow[])
    .map((r) => ({ ...r, total_cents: Number(r.total_cents), payments: (r.payments ?? []).map((p) => ({ ...p, amount_cents: Number(p.amount_cents) })) }));

  const handed = (handoffs.error ? [] : (handoffs.data ?? []) as unknown as Array<{ id: string; order_id: string; number: string | null; total: number | string | null }>);
  const byHandoff = await invoicesByHandoff(handed.map((h) => h.id));
  const waiting = handed
    .filter((h) => byHandoff[h.id]?.status !== "issued")
    .map((h) => ({ order_id: h.order_id, order_number: h.number ?? "Order", total_cents: Number(h.total ?? 0), invoice: byHandoff[h.id] ? { id: byHandoff[h.id].id, number: byHandoff[h.id].number } : null }));

  // Delivered so far on orders still in billing review: the invoice draft's figure (accepted tickets at the order's
  // approved prices), the same calculation the order's billing page shows.
  const inReview = (open.error ? [] : (open.data ?? []) as Array<{ order_id: string; order_number: string; tickets_pending: number; tickets_accepted: number }>)
    .filter((o) => o.tickets_accepted > 0 || o.tickets_pending > 0)
    .slice(0, 60);
  const priced = inReview.filter((o) => o.tickets_accepted > 0).map((o) => o.order_id);
  const [lines, tickets, orders] = priced.length
    ? await Promise.all([
        supabase.from("order_lines").select("id, order_id, line_no, kind, calc_method, description, unit_code, quantity, unit_rate_cents, percent_bp, taxable").in("order_id", priced),
        allRows(() => supabase.from("delivery_tickets").select("order_id, order_line_id, status, quantity, unit_code").in("order_id", priced).in("status", ["submitted", "needs_review", "accepted"]).order("id")),
        supabase.from("orders").select("id, tax_rate_bp").in("id", priced),
      ])
    : [{ data: [] }, { data: [] }, { data: [] }];
  // Line amounts and order totals through order_line_amounts / order_totals (SEC7, 20261120024700): billing access.
  const [amounts, totals, charges] = priced.length
    ? await Promise.all([orderLineAmounts(priced), orderTotals(priced), billingCharges(priced)])
    : [new Map<string, number>(), new Map(), new Map()];
  // Only amounts actually read (SEC7): an order whose line amounts or total could not be read has no value (null), never
  // one computed on zeros.
  const rawLines = (lines.data ?? []) as Array<Omit<DraftOrderLine, "amount_cents"> & { id: string; order_id: string }>;
  const ticketRows = (tickets.data ?? []) as Array<DraftTicket & { order_id: string }>;
  const orderRows = new Map(((orders.data ?? []) as Array<{ id: string; tax_rate_bp: number }>).map((o) => [o.id, { ...o, total_cents: totals?.get(o.id)?.total_cents ?? null }]));
  const delivered = inReview.map((o) => {
    const order = orderRows.get(o.order_id);
    const own = rawLines.filter((l) => l.order_id === o.order_id);
    const readable = Boolean(amounts) && Boolean(charges) && order?.total_cents !== null && order?.total_cents !== undefined && own.every((l) => amounts!.has(l.id));
    const value = o.tickets_accepted > 0 && order
      ? readable
        ? buildInvoiceDraft({
            lines: own.map((l) => ({ ...l, amount_cents: amounts!.get(l.id)! })) as DraftOrderLine[],
            tickets: ticketRows.filter((t) => t.order_id === o.order_id),
            charges: charges!.get(o.order_id) ?? [],
            taxRateBp: order.tax_rate_bp ?? 0,
            orderTotalCents: Number(order.total_cents),
            readiness: null,
          })?.totalCents ?? null
        : null
      : 0;
    return { order_id: o.order_id, order_number: o.order_number, value_cents: value, tickets_pending: o.tickets_pending };
  });

  // Payments by ticket (TP1): unapplied credit always; what is open on tickets only where QuickBooks issues the
  // invoices (with Taviron invoices the same money is already in the invoice balance).
  const tickets_ = await customerTicketBalances(customerId).catch(() => null);
  const ticketsOpenCents = tickets_ && settings.issuer === "quickbooks" ? tickets_.tickets.reduce((n, t) => n + payableCents(t), 0) : null;

  const summary = customerBalance({
    today,
    invoices,
    handoffs: handed.map((h) => ({ total_cents: Number(h.total ?? 0), invoice_status: byHandoff[h.id]?.status ?? null })),
    delivered,
    ticketsOpenCents,
    creditCents: tickets_?.unapplied_cents ?? 0,
  });
  return { issuer: settings.issuer, summary, invoices: invoices.filter((r) => r.status !== "void"), waiting, delivered: delivered.filter((d) => d.value_cents === null || d.value_cents > 0 || d.tickets_pending > 0) };
}

/** What each listed customer owes on issued invoices (and how much is overdue), for the customer list. One query. */
export async function owedByCustomer(customerIds: string[], today: string): Promise<Map<string, { owed: number; overdue: number }> | null> {
  if (!customerIds.length) return new Map();
  const supabase = await createClient();
  const { data, error } = await allRows(() => supabase.from("invoices")
    .select("customer_id, status, total_cents, due_date, payments:invoice_payments(amount_cents, voided_at)")
    .in("customer_id", customerIds).eq("status", "issued").order("id"));
  if (error) return null;
  const out = new Map<string, { owed: number; overdue: number }>();
  for (const r of (data ?? []) as unknown as Array<{ customer_id: string; status: "issued"; total_cents: number; due_date: string | null; payments: Array<{ amount_cents: number; voided_at: string | null }> }>) {
    const row = { ...r, total_cents: Number(r.total_cents), payments: (r.payments ?? []).map((p) => ({ ...p, amount_cents: Number(p.amount_cents) })) };
    const s = customerBalance({ today, invoices: [row], handoffs: [], delivered: [], ticketsOpenCents: null, creditCents: 0 });
    const cur = out.get(r.customer_id) ?? { owed: 0, overdue: 0 };
    out.set(r.customer_id, { owed: cur.owed + s.owedCents, overdue: cur.overdue + s.overdueCents });
  }
  return out;
}
