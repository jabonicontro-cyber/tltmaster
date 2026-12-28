import "server-only";
import { shapeCandidates, type TicketCandidate } from "@/lib/billing/ticket-invoice";
import { createClient } from "@/server/supabase/server";

// Tickets ready to invoice (TKINV1, migration 20261120027900), read with the person's own session: the database checks
// billing.view, the company and the person's dispatch bases, and decides what each ticket bills or why it cannot be
// picked (public.ticket_invoice_candidates). Before the migration is installed the page says so instead of failing.

const MISSING = new Set(["42P01", "PGRST202", "PGRST205", "42883"]);
/** The database returns at most this many tickets (oldest first); the page asks to filter when it is reached. */
export const CANDIDATE_LIMIT = 1000;

export interface TicketFilters { customer?: string; from?: string; to?: string; order?: string; site?: string }

export type TicketCandidates =
  | { state: "ok"; tickets: TicketCandidate[]; customers: Array<{ id: string; name: string }>; orders: Array<{ id: string; number: string }>; limited: boolean }
  | { state: "not_installed" };

/**
 * One read for the whole page: dates and job site filter in the database; customer and order filter the result, so the
 * customer list shows every customer with tickets to invoice and the order list every order of the chosen customer.
 */
export async function ticketCandidates(f: TicketFilters): Promise<TicketCandidates> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("ticket_invoice_candidates", {
    p_customer: null, p_from: f.from ?? null, p_to: f.to ?? null, p_order: null, p_site: f.site?.trim() ? f.site.trim().slice(0, 100) : null,
  });
  if (error) {
    if (MISSING.has(error.code ?? "")) return { state: "not_installed" };
    throw new Error(`Tickets ready to invoice: ${error.message}`);
  }
  const all = shapeCandidates((data ?? []) as Array<Record<string, unknown>>);
  const customers = new Map<string, string>();
  for (const t of all) customers.set(t.customer_id, t.customer_name);
  const ofCustomer = f.customer ? all.filter((t) => t.customer_id === f.customer) : all;
  const orders = new Map<string, string>();
  for (const t of ofCustomer) orders.set(t.order_id, t.order_number);
  const tickets = f.order ? ofCustomer.filter((t) => t.order_id === f.order) : ofCustomer;
  return {
    state: "ok",
    tickets,
    customers: [...customers].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    orders: [...orders].map(([id, number]) => ({ id, number })).sort((a, b) => a.number.localeCompare(b.number)),
    limited: all.length >= CANDIDATE_LIMIT,
  };
}

/** The tickets an invoice made from tickets bills, in invoice order (empty for other invoices or before the update). */
export async function invoiceTickets(invoiceId: string): Promise<Array<{ ticket_id: string; ticket_number: string; order_id: string }>> {
  const { data, error } = await (await createClient()).from("invoice_tickets").select("ticket_id, ticket_number, order_id").eq("invoice_id", invoiceId).order("position");
  if (error) return [];
  return (data ?? []) as Array<{ ticket_id: string; ticket_number: string; order_id: string }>;
}
