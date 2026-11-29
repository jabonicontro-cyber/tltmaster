import "server-only";
import { uuid } from "@/lib/schemas/common";
import { PAD_DEFAULT_FIRST, type PrintedCompany } from "@/lib/tickets/pads";
import { createClient } from "@/server/supabase/server";
import { getUserNames } from "./quotes";
import { getSettings } from "./settings";

// Printable delivery tickets (TKP1, migration 20261120026100). Reads run with the person's own session: row-level
// security keeps each company to its own ranges (tickets.edit or tickets.review). Reserving goes through
// public.ticket_pad_reserve, which locks the company's counter so two prints never share a number.

const MISSING = new Set(["PGRST202", "42883", "42P01", "PGRST205"]);

export interface PadRange {
  id: string;
  first_number: number;
  last_number: number;
  ticket_count: number;
  is_sample: boolean;
  printed_by: string | null;
  printed_at: string;
}

export interface PadStatus {
  /** false before the migration is applied: the page says printing is not available yet. */
  installed: boolean;
  nextNumber: number;
  startSetAt: string | null;
  startSetBy: string | null;
  recent: PadRange[];
  people: Record<string, string>;
}

/** The next number, whether the starting number was set, and the last prints (newest first). */
export async function padStatus(limit = 10): Promise<PadStatus> {
  const supabase = await createClient();
  const [counter, ranges, people] = await Promise.all([
    supabase.from("ticket_pad_counters").select("next_number, start_set_at, start_set_by").maybeSingle(),
    supabase.from("ticket_pad_ranges").select("id, first_number, last_number, ticket_count, is_sample, printed_by, printed_at").order("printed_at", { ascending: false }).limit(limit),
    getUserNames(),
  ]);
  if ((counter.error && MISSING.has(counter.error.code ?? "")) || (ranges.error && MISSING.has(ranges.error.code ?? ""))) {
    return { installed: false, nextNumber: PAD_DEFAULT_FIRST, startSetAt: null, startSetBy: null, recent: [], people };
  }
  if (counter.error || ranges.error) throw new Error("Could not load the printed ticket numbers.");
  const c = counter.data as { next_number: number | string; start_set_at: string | null; start_set_by: string | null } | null;
  return {
    installed: true,
    nextNumber: c ? Number(c.next_number) : PAD_DEFAULT_FIRST,
    startSetAt: c?.start_set_at ?? null,
    startSetBy: c?.start_set_by ?? null,
    recent: ((ranges.data ?? []) as PadRange[]).map((r) => ({ ...r, first_number: Number(r.first_number), last_number: Number(r.last_number) })),
    people,
  };
}

/** One printed range (the printable page). null when it is not this company's or does not exist. */
export async function getPadRange(id: string): Promise<PadRange | null> {
  if (!uuid.safeParse(id).success) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.from("ticket_pad_ranges").select("id, first_number, last_number, ticket_count, is_sample, printed_by, printed_at").eq("id", id).maybeSingle();
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error("Could not load the printed tickets.");
  }
  if (!data) return null;
  const r = data as PadRange;
  return { ...r, first_number: Number(r.first_number), last_number: Number(r.last_number) };
}

/**
 * The company as printed on a ticket: the name the app shows for the company (companyName, companies.name: the same
 * source as the app header and invoices, src/server/data/company-name.ts), phone and logo from Settings.
 */
export async function printedCompany(companyId: string | null, fallbackName: string | null): Promise<PrintedCompany> {
  const s = await getSettings().catch(() => null);
  return {
    name: fallbackName?.trim() || s?.company_name || "",
    phone: s?.phone ?? "",
    logoUrl: s?.has_logo && companyId ? `/brand/logo?c=${companyId}&v=${encodeURIComponent(s.updated_at)}` : "",
  };
}

export interface TicketPrintDetails {
  sample: boolean;
  /** The person reads pit tickets (tickets.review); otherwise the pit line is left out. */
  pitShown: boolean;
  pitTicketNumber: string | null;
}

/** Sample label and matched pit ticket for a printed copy (public.ticket_print_details; before the migration: none). */
export async function ticketPrintDetails(ticketId: string): Promise<TicketPrintDetails | null> {
  const { data, error } = await (await createClient()).rpc("ticket_print_details", { p_ticket: ticketId });
  if (error) return null;
  const d = data as { sample: boolean; pit_shown: boolean; pit_ticket_number: string | null };
  return { sample: Boolean(d.sample), pitShown: Boolean(d.pit_shown), pitTicketNumber: d.pit_ticket_number ?? null };
}

/** Arrived and left at the job site (load_stop_times 'site'), for people who may read stop times; null otherwise. */
export async function siteTimes(loadId: string): Promise<{ arrived_at: string | null; departed_at: string | null } | null> {
  const { data, error } = await (await createClient()).from("load_stop_times").select("arrived_at, departed_at").eq("load_id", loadId).eq("stop", "site").maybeSingle();
  if (error) return null;
  return (data as { arrived_at: string | null; departed_at: string | null } | null) ?? { arrived_at: null, departed_at: null };
}

/** The order's job site as printed (no money). null when the order cannot be read. */
export async function orderSite(orderId: string): Promise<string | null> {
  const { data, error } = await (await createClient()).from("orders").select("site_label, site_line1, site_city").eq("id", orderId).maybeSingle();
  if (error || !data) return null;
  const o = data as { site_label: string | null; site_line1: string | null; site_city: string | null };
  return [o.site_label, o.site_line1, o.site_city].map((x) => (x ?? "").trim()).filter(Boolean).filter((x, i, all) => all.indexOf(x) === i).join(", ");
}
