import "server-only";
import { customerFacingCompanyName } from "@/server/data/company-name";
import { moneyOwed, overdueNeverSent, type InvoiceLite, type InvoiceStatus, type MoneyOwed, type PaymentMethod } from "@/lib/billing/invoices";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";

// Invoices and receivables (B99, migration 20261120004800), read through the person's session (billing.view, RLS).
// Before the migration is installed the loaders say so instead of failing the page.

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202"]);

export type Issuer = "quickbooks" | "taviron";
/**
 * chosen: the company answered "Who sends your invoices?" (INV1, 20261120024710). A company that never did is asked in
 * Getting started and on the billing pages; until then QuickBooks is only the default, not a choice. Before that update
 * is installed every company counts as having chosen (nothing is asked, as before).
 */
export interface InvoicingSettings { installed: boolean; issuer: Issuer; termsDays: number; footer: string; chosen: boolean }

export async function invoicingSettings(): Promise<InvoicingSettings> {
  const supabase = await createClient();
  let res = await supabase.from("invoicing_settings").select("issuer, terms_days, footer, issuer_chosen_at").maybeSingle();
  let chosenKnown = true;
  if (res.error?.code === "42703" || res.error?.code === "PGRST204") {
    chosenKnown = false;
    res = await supabase.from("invoicing_settings").select("issuer, terms_days, footer").maybeSingle();
  }
  const { data, error } = res;
  if (error) return { installed: !MISSING.has(error.code ?? ""), issuer: "quickbooks", termsDays: 30, footer: "", chosen: true };
  const d = data as { issuer: Issuer; terms_days: number; footer: string; issuer_chosen_at?: string | null } | null;
  return {
    installed: true, issuer: d?.issuer ?? "quickbooks", termsDays: d?.terms_days ?? 30, footer: d?.footer ?? "",
    chosen: chosenKnown ? Boolean(d?.issuer_chosen_at) : true,
  };
}

export interface InvoiceLine {
  line_no: number; kind: string; description: string; unit_code: string | null; quantity: string | null; unit_rate_cents: number | null;
  amount_cents: number; delivered_quantity: string | null; calc_method: string; taxable: boolean;
  /** Invoices made from tickets (TKINV1, 20261120027900): the ticket a line bills and its details. */
  ticket_number?: string | null; delivered_on?: string | null; job_site?: string | null; material?: string | null;
  order_number?: string | null; billed_from?: string | null; for_ticket?: string | null;
}
export interface InvoicePayment { id: string; amount_cents: number; received_on: string; method: PaymentMethod; reference: string; note: string; created_at: string; voided_at: string | null; void_reason: string; recorded_by: string | null; customer_payment_id?: string | null }
export interface Invoice extends InvoiceLite {
  number: string | null;
  /** Null for an invoice made from picked tickets (TKINV1), which has no handoff. */
  handoff_order_id: string | null;
  order_id: string;
  order_number: string;
  customer_po: string;
  /** "Load #" for a freight broker's load number (MK2, 20261120009600), "PO" otherwise. */
  po_label: "PO" | "Load #";
  project_name: string;
  service_start: string | null;
  service_end: string | null;
  bill_to: { name: string; customer_number: string; email: string | null; line1: string | null; line2: string | null; city: string | null; state: string | null; postal_code: string | null };
  issued_by_entity: { name: string; address_line1: string; address_line2: string; city: string; region: string; postal_code: string; phone: string; email: string } | null;
  lines: InvoiceLine[];
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  terms_days: number;
  footer: string;
  issue_date: string | null;
  sent_at: string | null;
  sent_to: string[];
  void_reason: string;
  created_at: string;
  payments: InvoicePayment[];
}

const COLUMNS = "id, number, status, handoff_order_id, order_id, customer_id, order_number, customer_po, project_name, service_start, service_end, bill_to, issued_by_entity, lines, subtotal_cents, discount_cents, tax_cents, total_cents, terms_days, footer, issue_date, due_date, sent_at, sent_to, void_reason, created_at, invoice_payments(id, amount_cents, received_on, method, reference, note, created_at, voided_at, void_reason, recorded_by, customer_payment_id)";

type Raw = Omit<Invoice, "payments" | "customer_name" | "po_label"> & { invoice_payments: InvoicePayment[] };
const shape = (r: Raw): Invoice => ({
  ...r,
  po_label: "PO",
  total_cents: Number(r.total_cents), subtotal_cents: Number(r.subtotal_cents), discount_cents: Number(r.discount_cents), tax_cents: Number(r.tax_cents),
  customer_name: r.bill_to?.name ?? "Customer",
  payments: (r.invoice_payments ?? []).map((p) => ({ ...p, amount_cents: Number(p.amount_cents) })).sort((a, b) => a.received_on.localeCompare(b.received_on)),
});

/** Every invoice of the company (newest first), with payments. Null before the migration is installed. */
export async function listInvoices(): Promise<Invoice[] | null> {
  // Read in pages: the API returns at most 1000 rows per request, and money owed, aging and the accountant's year must
  // count every invoice (an old unpaid invoice is the one that matters most), not only the newest 1000.
  const supabase = await createClient();
  const { data, error } = await allRows<Raw>(() => supabase.from("invoices").select(COLUMNS).order("created_at", { ascending: false }).order("id"));
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error(`Invoices: ${error.message}`);
  }
  return (data ?? []).map(shape);
}

export async function getInvoice(id: string): Promise<Invoice | null> {
  const { data, error } = await (await createClient()).from("invoices").select(COLUMNS).eq("id", id).maybeSingle();
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error(`Invoice: ${error.message}`);
  }
  if (!data) return null;
  const inv = shape(data as unknown as Raw);
  // The broker mark is read from the customer; before 20261120009600 there is none and the label stays "PO".
  const broker = await (await createClient()).from("customers").select("is_broker").eq("id", inv.customer_id).maybeSingle();
  return { ...inv, po_label: (broker.data as { is_broker?: boolean } | null)?.is_broker ? "Load #" : "PO" };
}

export type SentHow = "mail" | "own_email" | "handed_over";
export const SENT_HOW_LABELS: Record<SentHow, string> = { mail: "by mail", own_email: "from your own email", handed_over: "handed over" };

/**
 * How an invoice was sent (migration 20261120011200): by Taviron's email, or by hand ("I sent it myself"). available is
 * false before that update is installed, so the page offers no "Mark as sent".
 */
export async function invoiceSentHow(id: string): Promise<{ available: boolean; via: "email" | "manual" | null; how: SentHow | null }> {
  const { data, error } = await (await createClient()).from("invoices").select("sent_via, sent_how").eq("id", id).maybeSingle();
  if (error) return { available: false, via: null, how: null };
  const d = data as { sent_via: "email" | "manual" | null; sent_how: SentHow | "" } | null;
  return { available: true, via: d?.sent_via ?? null, how: d?.sent_how || null };
}

/** Active invoices by handed-off order, for the Billing board's Handed off view. */
export async function invoicesByHandoff(handoffOrderIds: string[]): Promise<Record<string, { id: string; number: string | null; status: InvoiceStatus }>> {
  if (!handoffOrderIds.length) return {};
  const supabase = await createClient();
  // Every order an invoice bills, alone or combined (UX10, migration 20261120007000); before it, the invoice's own order.
  const linked = await supabase.from("invoice_orders").select("handoff_order_id, invoice:invoices(id, number, status)").in("handoff_order_id", handoffOrderIds).eq("active", true);
  if (!linked.error) {
    const rows = (linked.data ?? []) as unknown as Array<{ handoff_order_id: string; invoice: { id: string; number: string | null; status: InvoiceStatus } | null }>;
    return Object.fromEntries(rows.filter((r) => r.invoice).map((r) => [r.handoff_order_id, r.invoice!]));
  }
  const { data, error } = await supabase.from("invoices").select("id, number, status, handoff_order_id").in("handoff_order_id", handoffOrderIds).neq("status", "void");
  if (error) return {};
  return Object.fromEntries(((data ?? []) as Array<{ id: string; number: string | null; status: InvoiceStatus; handoff_order_id: string }>).map((r) => [r.handoff_order_id, r]));
}

/** The orders an invoice bills, in invoice order (one for most invoices; several for a combined one). */
export async function invoiceOrders(invoiceId: string): Promise<Array<{ order_id: string; order_number: string; total_cents: number }>> {
  const { data, error } = await (await createClient()).from("invoice_orders").select("order_id, order_number, total_cents").eq("invoice_id", invoiceId).order("position");
  if (error) return [];
  return ((data ?? []) as Array<{ order_id: string; order_number: string; total_cents: number }>).map((r) => ({ ...r, total_cents: Number(r.total_cents) }));
}

export interface CombineCandidate {
  handoff_order_id: string; order_id: string; order_number: string; customer_id: string; customer_name: string;
  customer_po: string; project_name: string; service_start: string | null; service_end: string | null; total_cents: number;
}
/** Handed-off orders not invoiced yet, grouped by customer (customers with at least two only). Null before the migration. */
export async function combineCandidates(): Promise<Array<{ customerId: string; customerName: string; orders: CombineCandidate[] }> | null> {
  const { data, error } = await (await createClient()).rpc("invoice_combine_candidates");
  if (error) return null;
  const groups = new Map<string, { customerId: string; customerName: string; orders: CombineCandidate[] }>();
  for (const r of (data ?? []) as CombineCandidate[]) {
    const g = groups.get(r.customer_id) ?? { customerId: r.customer_id, customerName: r.customer_name, orders: [] };
    g.orders.push({ ...r, total_cents: Number(r.total_cents) });
    groups.set(r.customer_id, g);
  }
  return [...groups.values()].filter((g) => g.orders.length >= 2);
}

/** Who the invoice comes from: the default billing business when there is one, else the company. Logo and colour
 * are the company's own branding (owner 2026-10-28: Taviron invoices carry the company's branding). */
export async function invoiceSender(inv: Invoice): Promise<{ name: string; addressLines: string[]; contactLine: string; logo: string; color: string }> {
  const { data } = await (await createClient()).from("company_settings")
    .select("company_name, address_line1, address_line2, city, state, postal_code, phone, email, brand_logo, brand_color").maybeSingle();
  const s = (data ?? {}) as Record<string, string | null>;
  const e = inv.issued_by_entity;
  const join = (...p: Array<string | null | undefined>) => p.filter((x) => x && String(x).trim()).join(" ");
  const city = (c?: string | null, st?: string | null, z?: string | null) => [c, join(st, z)].filter((x) => x && x.trim()).join(", ");
  const addressLines = e
    ? [e.address_line1, e.address_line2, city(e.city, e.region, e.postal_code)].filter((l) => l && l.trim())
    : [s.address_line1, s.address_line2, city(s.city, s.state, s.postal_code)].filter((l): l is string => Boolean(l && l.trim()));
  return {
    // A billing business's own name, else the company's name as the app shows it (customerFacingCompanyName).
    name: e?.name || (await customerFacingCompanyName(s.company_name)) || "Company",
    addressLines,
    contactLine: [e?.phone || s.phone, e?.email || s.email].filter(Boolean).join(" · "),
    logo: /^data:image\/(png|jpeg);base64,/.test(s.brand_logo ?? "") ? (s.brand_logo as string) : "",
    color: /^#[0-9a-f]{6}$/i.test(s.brand_color ?? "") ? (s.brand_color as string) : "#1F2328",
  };
}

/**
 * Money owed (owner first): open receivables from issued invoices, as the Command Center and the app's Today screen show
 * them, from the same records and rules as Billing → Invoices. Callers ask only for people who see billing (the page
 * checks billing.view; RLS checks it again). `installed` is false before the invoicing update; null when it cannot be read.
 */
export async function loadMoneyOwed(today: string): Promise<{ installed: boolean; issuer: Issuer; owed: MoneyOwed; neverSent: number } | null> {
  try {
    const [inv, set] = await Promise.all([listInvoices(), invoicingSettings()]);
    return { installed: Boolean(inv) && set.installed, issuer: set.issuer, owed: moneyOwed(inv ?? [], today), neverSent: (inv ?? []).filter((i) => overdueNeverSent(i, today)).length };
  } catch {
    return null;
  }
}
