import "server-only";
import { canSeeCosts, type Access } from "@/lib/permissions";
import { calcPriceCents, lineWarning, toProfitLoad, type LinePricing, type LineWarning, type ProfitLoad } from "@/lib/costs/calc";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";

// Costs, markup and profit (FIN1, owner decisions 2026-11-28; migrations 20261120025200 .. 20261120025420). Every read
// goes through the person's own session: the tables and functions answer only with Costs and profit (costs.view), and
// these loaders also ask only when the person, as the app shows them (a demo role preview included), holds it, so a
// preview without the permission never receives a cost. Before the database update a loader says "not installed".

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202", "42703", "PGRST204"]);
export const notInstalled = (e: { code?: string } | null | undefined) => Boolean(e?.code && MISSING.has(e.code));

export type CostsLoad<T> = { state: "ok"; data: T } | { state: "not_installed" } | { state: "error"; message: string } | { state: "hidden" };

export interface MaterialCostRow {
  id: string;
  material_id: string;
  location_id: string | null;
  unit_code: string;
  cost_cents: number;
  effective_from: string;
  note: string;
  entered_by: string | null;
  entered_at: string;
  removed_at: string | null;
  removed_by: string | null;
  removed_reason: string;
}

export interface MarkupRow {
  id: string;
  material_id: string | null;
  customer_id: string | null;
  markup_bp: number | null;
  entered_by: string | null;
  entered_at: string;
}

export interface FuelPriceRow { id: string; price_mills: number | null; effective_from: string; note: string; entered_by: string | null; entered_at: string; fuel_type?: "diesel" | "gasoline" }
export interface MpgRow { id: string; truck_id: string; mpg: number | null; entered_by: string | null; entered_at: string }

export interface FuelStatus {
  on: string;
  /** receipts / yard / receipts_yard: the 14-day average of receipts and yard-tank fills (FUEL3, 20261120026500). */
  price: { price_mills: number | null; source: "entered" | "receipts" | "yard" | "receipts_yard" | "unknown"; receipts: number; gallons: number | null; entered_from: string | null };
  /** Yard-tank fills with a known cost in the same 14 days; absent before 20261120026500. */
  yard?: { fills: number; gallons: number };
  /** The price per fuel type (FUEL3 Q1); absent before 20261120026500 (then `price` is the company's one price). */
  prices?: Record<"diesel" | "gasoline", FuelStatus["price"] & { trucks: number; yard: { fills: number; gallons: number } }>;
  trucks: Array<{ truck_id: string; unit_number: string; fuel_type?: "diesel" | "gasoline"; mpg: number | null; source: "typed" | "receipts" | "yard" | "receipts_yard" | "unknown"; miles: number | null; gallons: number | null; receipts: number; reason: string | null }>;
}

async function guarded<T>(access: Access, run: () => Promise<{ data: T | null; error: { code?: string; message: string } | null }>): Promise<CostsLoad<T>> {
  if (!canSeeCosts(access)) return { state: "hidden" };
  const { data, error } = await run();
  if (error) return notInstalled(error) ? { state: "not_installed" } : { state: "error", message: error.message };
  return { state: "ok", data: data as T };
}

/** Every material cost entry, removed ones included (the history), newest from-date first. */
export async function listMaterialCosts(access: Access): Promise<CostsLoad<MaterialCostRow[]>> {
  const supabase = await createClient();
  return guarded(access, () => allRows<MaterialCostRow>(() => supabase.from("material_costs")
    .select("id, material_id, location_id, unit_code, cost_cents, effective_from, note, entered_by, entered_at, removed_at, removed_by, removed_reason")
    .order("effective_from", { ascending: false }).order("entered_at", { ascending: false }).order("id"), 20));
}

/** Every markup entry (the history); the latest per scope is in force. */
export async function listMarkups(access: Access): Promise<CostsLoad<MarkupRow[]>> {
  const supabase = await createClient();
  return guarded(access, () => allRows<MarkupRow>(() => supabase.from("markup_entries")
    .select("id, material_id, customer_id, markup_bp, entered_by, entered_at").order("entered_at", { ascending: false }).order("id"), 20));
}

/** The markup in force per scope ("material|customer" keys, empty for none), from the history. */
export function currentMarkups(rows: MarkupRow[]): Map<string, MarkupRow> {
  const out = new Map<string, MarkupRow>();
  const sorted = [...rows].sort((a, b) => (a.entered_at < b.entered_at ? 1 : a.entered_at > b.entered_at ? -1 : b.id.localeCompare(a.id)));
  for (const r of sorted) {
    const k = `${r.material_id ?? ""}|${r.customer_id ?? ""}`;
    if (!out.has(k)) out.set(k, r);
  }
  for (const [k, r] of out) if (r.markup_bp === null) out.delete(k);
  return out;
}

export async function fuelStatus(access: Access): Promise<CostsLoad<FuelStatus>> {
  const supabase = await createClient();
  return guarded(access, async () => {
    const r = await supabase.rpc("fuel_cost_status", {});
    return { data: r.data as FuelStatus | null, error: r.error };
  });
}

export async function fuelHistory(access: Access): Promise<CostsLoad<{ prices: FuelPriceRow[]; mpg: MpgRow[] }>> {
  const supabase = await createClient();
  return guarded(access, async () => {
    const [p, m] = await Promise.all([
      // fuel_type exists from 20261120026500 (FUEL3); before it, every entry is the company's one price.
      supabase.from("fuel_price_entries").select("id, price_mills, effective_from, note, entered_by, entered_at, fuel_type").order("effective_from", { ascending: false }).order("entered_at", { ascending: false }).limit(50)
        .then((r) => (r.error && notInstalled(r.error) ? supabase.from("fuel_price_entries").select("id, price_mills, effective_from, note, entered_by, entered_at").order("effective_from", { ascending: false }).order("entered_at", { ascending: false }).limit(50) : r)),
      supabase.from("truck_mpg_entries").select("id, truck_id, mpg, entered_by, entered_at").order("entered_at", { ascending: false }).limit(200),
    ]);
    const error = p.error ?? m.error;
    return { data: error ? null : { prices: (p.data ?? []) as FuelPriceRow[], mpg: ((m.data ?? []) as Array<MpgRow & { mpg: number | string | null }>).map((x) => ({ ...x, mpg: x.mpg === null ? null : Number(x.mpg) })) }, error };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The editor: calculated prices for everyone who makes quotes and orders; cost detail only with Costs and profit
// ---------------------------------------------------------------------------------------------------------------------

export interface PricingLineInput {
  key: string;
  materialId: string;
  unitCode: string;
  /** When the line's rate was set (yyyy-mm-dd); null for a rate set now. */
  rateDate: string | null;
}

export type { LinePricing };

type CheckRow = { key: string; cost_cents: number | null; cost_basis: string; cost_location_id?: string | null; markup_bp: number | null; markup_scope: string | null; price_cents: number | null; cost_then_cents: number | null };

/**
 * Calculated prices (and, with Costs and profit, what is behind them) for material lines. The database decides again:
 * material_prices returns the price only; cost_warnings returns detail only with costs.view. A person without
 * costs.view in the app (a demo role preview included) is never sent the detail.
 */
export async function priceLines(access: Access, ctx: { customerId: string | null; pickupLocationId: string | null; on: string }, lines: PricingLineInput[]): Promise<LinePricing[] | null> {
  if (!lines.length) return [];
  const supabase = await createClient();
  const payload = lines.slice(0, 200).map((l) => ({
    key: l.key, material_id: l.materialId, unit_code: l.unitCode, customer_id: ctx.customerId, pickup_location_id: ctx.pickupLocationId, on: ctx.on,
    rate_date: l.rateDate,
  }));
  if (canSeeCosts(access)) {
    const { data, error } = await supabase.rpc("cost_warnings", { p_lines: payload });
    if (error) return null;
    const rows = (data ?? []) as CheckRow[];
    // The name of the pit whose cost was used, so the editor can say which (the caller's own locations, under RLS).
    const ids = [...new Set(rows.map((r) => r.cost_location_id).filter((x): x is string => Boolean(x)))];
    const names = new Map<string, string>();
    if (ids.length) {
      const { data: places } = await supabase.from("company_locations").select("id, name").in("id", ids);
      for (const p of (places ?? []) as Array<{ id: string; name: string }>) names.set(p.id, p.name);
    }
    return rows.map((r) => ({
      key: r.key,
      priceCents: r.price_cents,
      detail: {
        costCents: r.cost_cents, costBasis: r.cost_basis, markupBp: r.markup_bp, markupScope: r.markup_scope, costThenCents: r.cost_then_cents,
        costPlace: r.cost_location_id ? names.get(r.cost_location_id) ?? null : null,
      },
    }));
  }
  // The price only: the rate date is not needed (and nothing about the cost comes back).
  const { data, error } = await supabase.rpc("material_prices", { p_lines: payload.map((x) => ({ key: x.key, material_id: x.material_id, unit_code: x.unit_code, customer_id: x.customer_id, pickup_location_id: x.pickup_location_id, on: x.on })) });
  if (error) return null;
  return ((data ?? []) as Array<{ key: string; price_cents: number | null }>).map((r) => ({ key: r.key, priceCents: r.price_cents, detail: null }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Open orders below the markup after a cost increase (the Command Center item, decision 4)
// ---------------------------------------------------------------------------------------------------------------------

export interface BelowMarkupLine {
  key: string;
  order_id: string;
  order_number: string;
  customer_name: string | null;
  status: string;
  line_no: number;
  description: string;
  unit_code: string;
  rate_cents: number;
  cost_cents: number;
  cost_then_cents: number;
  increase_cents: number;
  price_cents: number;
  margin_bp: number | null;
  markup_bp: number | null;
  rate_date: string;
}

export interface BelowMarkup { orders: number; lines: number; items: BelowMarkupLine[]; as_of: string }

export async function ordersBelowMarkup(access: Access, limit = 50): Promise<CostsLoad<BelowMarkup>> {
  const supabase = await createClient();
  return guarded(access, async () => {
    const r = await supabase.rpc("orders_below_markup", { p_limit: limit });
    return { data: r.data as BelowMarkup | null, error: r.error };
  });
}

/**
 * One order's material lines with their cost detail (the order page's warning, Costs and profit only): the rate was set
 * on the quote's date for an order from a quote, else on the order's date (private.order_rate_date); today's cost at
 * the order's pickup location.
 */
export async function orderLinePricing(
  access: Access,
  order: { customerId: string; pickupLocationId: string | null; rateDate: string; today: string },
  lines: Array<{ id: string; material_id: string | null; unit_code: string | null; kind: string; calc_method: string }>,
): Promise<Map<string, LinePricing> | null> {
  if (!canSeeCosts(access)) return null;
  const material = lines.filter((l) => l.kind === "material" && l.calc_method === "per_unit" && l.material_id && l.unit_code);
  if (!material.length) return new Map();
  const r = await priceLines(access, { customerId: order.customerId, pickupLocationId: order.pickupLocationId, on: order.today },
    material.map((l) => ({ key: l.id, materialId: l.material_id!, unitCode: l.unit_code!, rateDate: order.rateDate })));
  return r ? new Map(r.map((x) => [x.key, x])) : null;
}

/**
 * The order page's cost-increase warning (Costs and profit only): each material line whose rate was set before a cost
 * increase and is now below cost + markup, in plain words. Null when the person may not see costs or it cannot be read.
 */
export async function orderCostIncreases(
  access: Access,
  order: { id: string; customer_id: string; order_date: string; source_quote_version_id: string | null; status: string },
  lines: Array<{ id: string; line_no: number; description: string; material_id: string | null; unit_code: string | null; unit_rate_cents: number | null; kind: string; calc_method: string }>,
  today: string,
): Promise<Array<{ lineNo: number; description: string; text: string }> | null> {
  if (!canSeeCosts(access) || order.status === "completed" || order.status === "canceled") return null;
  const supabase = await createClient();
  const [pickup, version] = await Promise.all([
    supabase.from("orders").select("pickup_location_id").eq("id", order.id).maybeSingle(),
    order.source_quote_version_id ? supabase.from("quote_versions").select("quote_date").eq("id", order.source_quote_version_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
  ]);
  const rateDate = (version.data as { quote_date: string } | null)?.quote_date ?? order.order_date;
  const priced = await orderLinePricing(access, {
    customerId: order.customer_id, pickupLocationId: (pickup.data as { pickup_location_id: string | null } | null)?.pickup_location_id ?? null, rateDate, today,
  }, lines);
  if (!priced) return null;
  const out: Array<{ lineNo: number; description: string; text: string }> = [];
  for (const l of lines) {
    const p = priced.get(l.id);
    if (!p?.detail) continue;
    const w = lineWarning({ rateCents: l.unit_rate_cents, unit: l.unit_code ?? "", detail: p.detail });
    if (w.kind === "cost_increase") out.push({ lineNo: l.line_no, description: l.description, text: w.text });
  }
  return out;
}

/**
 * Cost-increase warnings for a set of order lines (decision 4, second place: Repeat order and standing jobs, RO1).
 * RO1 calls this before confirming a repeated order or a standing job's next order, with each copied line's rate and the
 * date that rate was set (the source order's quote date, or its order date: the same rule as private.order_rate_date),
 * and shows the result next to the line. Nothing is repriced.
 *
 * Returns per line key: with Costs and profit the editor's wording ("Cost went up $X/ton since this rate was set; margin
 * now Y% (markup Z%)", below cost, below markup); without it only { kind: "check" } ("Price to be checked") or none.
 * Null when it cannot be read (say so; never "no warnings").
 */
export async function costWarningsForLines(
  access: Access,
  ctx: { customerId: string; pickupLocationId: string | null; on: string },
  lines: Array<{ key: string; materialId: string; unitCode: string; unitRateCents: number; rateDate: string | null }>,
): Promise<Map<string, LineWarning> | null> {
  if (!lines.length) return new Map();
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("cost_warnings", {
    p_lines: lines.slice(0, 200).map((l) => ({
      key: l.key, material_id: l.materialId, unit_code: l.unitCode, unit_rate_cents: l.unitRateCents, rate_date: l.rateDate,
      customer_id: ctx.customerId, pickup_location_id: ctx.pickupLocationId, on: ctx.on,
    })),
  });
  if (error) return null;
  const out = new Map<string, LineWarning>();
  const rate = new Map(lines.map((l) => [l.key, l]));
  for (const r of (data ?? []) as Array<CheckRow & { price_to_check?: boolean }>) {
    const l = rate.get(r.key);
    if (!l) continue;
    if (canSeeCosts(access) && r.cost_basis !== undefined) {
      out.set(r.key, lineWarning({ rateCents: l.unitRateCents, unit: l.unitCode, detail: { costCents: r.cost_cents, costBasis: r.cost_basis, markupBp: r.markup_bp, markupScope: r.markup_scope, costThenCents: r.cost_then_cents } }));
    } else {
      // Without Costs and profit in the app (a demo role preview included): never more than "price to be checked".
      // Below cost + markup only, never "below cost" on its own (that would reveal the cost; security review H1).
      const price = calcPriceCents(r.cost_cents ?? null, r.markup_bp ?? null);
      const check = r.price_to_check ?? (price !== null && l.unitRateCents < price);
      out.set(r.key, check ? { kind: "check" } : { kind: "none" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Profit per load (decision 7): every load of the period, read in pages (the totals add them all)
// ---------------------------------------------------------------------------------------------------------------------

export async function profitLoads(access: Access, from: string, to: string): Promise<CostsLoad<ProfitLoad[]>> {
  const supabase = await createClient();
  const r = await guarded(access, () => allRows<Record<string, unknown>>(() => supabase.rpc("profit_loads", { p_from: from, p_to: to }).order("delivered_on").order("key"), 50));
  return r.state === "ok" ? { state: "ok", data: r.data.map(toProfitLoad) } : r;
}
