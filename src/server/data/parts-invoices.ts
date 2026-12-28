import "server-only";
import { uuid } from "@/lib/schemas/common";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";

// Parts invoices (PINV1, migration 20261120027640), read with the person's session: invoices and lines with
// maintenance.view (only those at the person's bases, RLS); prices only with maintenance.costs (RLS on
// parts_invoice_prices: anyone else reads none, so `withPrices` must match the person's permission). Before the
// migration is installed the loaders say so.

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202", "42703", "PGRST200"]);

export type InvoiceStatus = "needs_price_check" | "complete";

export interface InvoiceRow {
  id: string;
  supplier: string;
  invoice_number: string;
  invoice_date: string | null;
  status: InvoiceStatus;
  source: "typed" | "ai_reading" | "sample_reading";
  has_photo: boolean;
  note: string;
  created_by: string | null;
  created_at: string;
  priced_by: string | null;
  priced_at: string | null;
  base_id: string | null;
  lines: number;
}

export interface InvoiceLine {
  id: string;
  position: number;
  part_id: string;
  part_name: string;
  part_number: string;
  unit: string;
  description: string;
  quantity: number;
  disposition: "stock" | "truck" | "work_order";
  truck_id: string | null;
  truck_unit: string | null;
  work_order_id: string | null;
  work_order_number: string | null;
  work_order_title: string | null;
}

export interface InvoicePrice {
  line_id: string | null;
  unit_cost_cents: number | null;
  line_total_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  source: "entered" | "ai_reading" | "sample_reading";
  confirmed: boolean;
}

const INVOICE_COLS = "id, supplier, invoice_number, invoice_date, status, source, has_photo, note, created_by, created_at, priced_by, priced_at, base_id, parts_invoice_lines(count)";

type RawInvoice = Omit<InvoiceRow, "lines"> & { parts_invoice_lines: Array<{ count: number }> | null };
const toRow = (r: RawInvoice): InvoiceRow => {
  const { parts_invoice_lines: count, ...rest } = r;
  return { ...rest, lines: Number(count?.[0]?.count ?? 0) };
};

/** Invoices, newest first: waiting for prices, or the latest ones. */
export async function listInvoices(opts: { status?: InvoiceStatus; limit?: number } = {}): Promise<{ installed: boolean; invoices: InvoiceRow[] }> {
  const supabase = await createClient();
  let q = supabase.from("parts_invoices").select(INVOICE_COLS).order("created_at", { ascending: opts.status === "needs_price_check" }).order("id").limit(opts.limit ?? 50);
  if (opts.status) q = q.eq("status", opts.status);
  const { data, error } = await q;
  if (error) {
    if (MISSING.has(error.code ?? "")) return { installed: false, invoices: [] };
    throw new Error(`Could not load parts invoices: ${error.message}`);
  }
  return { installed: true, invoices: ((data ?? []) as unknown as RawInvoice[]).map(toRow) };
}

/** How many invoices wait for a cost holder's price check (0 before the migration). */
export async function invoicesToPriceCheck(): Promise<number> {
  const supabase = await createClient();
  const { count, error } = await supabase.from("parts_invoices").select("id", { count: "exact", head: true }).eq("status", "needs_price_check");
  return error ? 0 : count ?? 0;
}

export async function getInvoice(id: string, withPrices: boolean): Promise<{ invoice: InvoiceRow; lines: InvoiceLine[]; prices: InvoicePrice[] } | null> {
  if (!uuid.safeParse(id).success) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.from("parts_invoices").select(INVOICE_COLS).eq("id", id).maybeSingle();
  if (error && !MISSING.has(error.code ?? "")) throw new Error(`Could not load the invoice: ${error.message}`);
  if (!data) return null;
  const [lines, prices] = await Promise.all([
    allRows(() => supabase.from("parts_invoice_lines")
      .select("id, position, part_id, description, quantity, disposition, truck_id, work_order_id, parts(name, part_number, unit), trucks(unit_number), work_orders(number, title)")
      .eq("invoice_id", id).order("position").order("id")),
    withPrices ? supabase.from("parts_invoice_prices").select("line_id, unit_cost_cents, line_total_cents, tax_cents, total_cents, source, confirmed").eq("invoice_id", id) : Promise.resolve({ data: [], error: null }),
  ]);
  if (lines.error) throw new Error(`Could not load the invoice lines: ${lines.error.message}`);
  type RawLine = Omit<InvoiceLine, "part_name" | "part_number" | "unit" | "truck_unit" | "work_order_number" | "work_order_title"> & {
    parts: { name: string; part_number: string; unit: string } | null; trucks: { unit_number: string } | null; work_orders: { number: string; title: string } | null;
  };
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    invoice: toRow(data as unknown as RawInvoice),
    lines: ((lines.data ?? []) as unknown as RawLine[]).map((l) => ({
      id: l.id, position: l.position, part_id: l.part_id, description: l.description, quantity: Number(l.quantity), disposition: l.disposition,
      truck_id: l.truck_id, work_order_id: l.work_order_id,
      part_name: l.parts?.name ?? "Part", part_number: l.parts?.part_number ?? "", unit: l.parts?.unit ?? "each",
      truck_unit: l.trucks?.unit_number ?? null, work_order_number: l.work_orders?.number ?? null, work_order_title: l.work_orders?.title ?? null,
    })),
    prices: (prices.error ? [] : (prices.data ?? []) as Array<Record<string, unknown>>).map((p) => ({
      line_id: (p.line_id as string | null) ?? null, unit_cost_cents: num(p.unit_cost_cents), line_total_cents: num(p.line_total_cents),
      tax_cents: num(p.tax_cents), total_cents: num(p.total_cents), source: p.source as InvoicePrice["source"], confirmed: Boolean(p.confirmed),
    })),
  };
}

export interface ScanOptions {
  parts: Array<{ id: string; part_number: string; name: string; unit: string }>;
  trucks: Array<{ id: string; unit_number: string }>;
  workOrders: Array<{ id: string; number: string; title: string; truck_unit: string | null }>;
  bases: Array<{ id: string; code: string; name: string }>;
}

/** What the Scan invoice form chooses from: the company's parts, own active trucks and open work orders, active bases
 * (each read as the person, so a person limited to some bases sees only theirs). */
export async function scanOptions(): Promise<ScanOptions> {
  const supabase = await createClient();
  const [parts, trucks, wos, bases] = await Promise.all([
    allRows(() => supabase.from("parts").select("id, part_number, name, unit").eq("active", true).order("name").order("id")),
    allRows(() => supabase.from("trucks").select("id, unit_number").eq("active", true).is("hauler_id", null).order("unit_number").order("id")),
    allRows(() => supabase.from("work_orders").select("id, number, title, trucks(unit_number)").not("status", "in", "(completed,closed,canceled)").order("created_at", { ascending: false }).order("id")),
    supabase.from("dispatch_bases").select("id, code, name").eq("active", true).order("is_default", { ascending: false }).order("code"),
  ]);
  return {
    parts: (parts.data ?? []) as ScanOptions["parts"],
    trucks: (trucks.data ?? []) as ScanOptions["trucks"],
    workOrders: ((wos.data ?? []) as Array<{ id: string; number: string; title: string; trucks: { unit_number: string } | null }>).map((w) => ({ id: w.id, number: w.number, title: w.title, truck_unit: w.trucks?.unit_number ?? null })),
    bases: bases.error ? [] : (bases.data ?? []) as ScanOptions["bases"],
  };
}
