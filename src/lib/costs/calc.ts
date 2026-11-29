// Costs, markup and profit (FIN1, owner decisions 2026-11-28). Pure calculators shared by the editor, the settings
// pages and the Profit page. The database is authoritative (private.calc_price_cents, private.cost_line_check,
// private.fuel_cost_cents, private.profit_load_rows, migrations 20261120025300 .. 20261120025410); these mirror it so a
// screen can show a figure while the person types. tests/unit/costs-calc.test.ts and tests/db/costs.test.ts check both.

import { divRoundHalfAway, formatCents } from "@/lib/money";

/**
 * Cost + markup, to the cent: cost in cents × (10000 + markup in basis points) / 10000, halves rounded up (costs and
 * markups are never negative, so "half up" and "half away from zero" agree). Null without a cost or a markup: nothing
 * is assumed.
 */
export function calcPriceCents(costCents: number | null | undefined, markupBp: number | null | undefined): number | null {
  if (costCents === null || costCents === undefined || markupBp === null || markupBp === undefined) return null;
  if (costCents < 0 || markupBp < 0 || !Number.isInteger(costCents) || !Number.isInteger(markupBp)) return null;
  return Number(divRoundHalfAway(BigInt(costCents) * BigInt(10000 + markupBp), BigInt(10000)));
}

/** Margin on the price in basis points: (rate − cost) / rate, half away from zero. Null without a rate above $0. */
export function marginBp(rateCents: number | null | undefined, costCents: number | null | undefined): number | null {
  if (rateCents === null || rateCents === undefined || costCents === null || costCents === undefined || rateCents <= 0) return null;
  return Number(divRoundHalfAway(BigInt(rateCents - costCents) * BigInt(10000), BigInt(rateCents)));
}

/** A percentage in basis points for people: "25%", "7.7%", "-4.4%" (one decimal at most). */
export function percentLabel(bp: number | null | undefined): string {
  if (bp === null || bp === undefined) return "–";
  const tenths = Number(divRoundHalfAway(BigInt(bp), BigInt(10)));
  const whole = Math.trunc(Math.abs(tenths) / 10);
  const frac = Math.abs(tenths) % 10;
  return `${tenths < 0 ? "-" : ""}${whole}${frac ? `.${frac}` : ""}%`;
}

/** Fuel for a trip, to the cent: miles × price per gallon (mills, a tenth of a cent) / miles per gallon. */
export function fuelCostCents(miles: number | null | undefined, priceMills: number | null | undefined, mpg: number | null | undefined): number | null {
  if (miles === null || miles === undefined || priceMills === null || priceMills === undefined || mpg === null || mpg === undefined) return null;
  if (mpg <= 0 || miles < 0) return null;
  return Math.round((miles * priceMills) / 10 / mpg);
}

/** "$3.459" from mills. */
export function fuelPriceLabel(mills: number | null | undefined): string {
  if (mills === null || mills === undefined) return "–";
  return `$${(mills / 1000).toFixed(3)}`;
}

/** Mills from what a person typed ("3.459", "$3.46"); null when it is not a price with up to 3 decimals. */
export function parseFuelPriceToMills(input: string): number | null {
  const v = input.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d{1,3}(\.\d{1,3})?$/.test(v)) return null;
  const [whole, frac = ""] = v.split(".");
  const mills = Number(whole) * 1000 + Number(frac.padEnd(3, "0"));
  return mills >= 1 && mills <= 100000 ? mills : null;
}

/** Miles per gallon from what a person typed; null unless above 0 and up to 100 with at most two decimals. */
export function parseMpg(input: string): number | null {
  const v = input.trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(v)) return null;
  const n = Number(v);
  return n > 0 && n <= 100 ? n : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Warnings in the editor (decisions 3 and 4)
// ---------------------------------------------------------------------------------------------------------------------

/** What a person with Costs and profit gets for a material line (public.cost_warnings, full detail). */
export interface CostDetail {
  costCents: number | null;
  /** 'pit' | 'all_pits' | 'only_pit' | 'choose_pit' | 'missing' */
  costBasis: string;
  markupBp: number | null;
  markupScope: string | null;
  /** The cost in effect when the line's rate was set, when that was before today's cost. */
  costThenCents: number | null;
  /** The pickup location whose cost was used (its name), when the cost is one location's. */
  costPlace?: string | null;
}

/**
 * Which cost a calculated price used, in plain words (owner walkthrough 2026-11-29): "at North Pit", "at North Pit, the
 * only pit with a cost", or "for every pickup location". Empty when there is no cost.
 */
export function costPlaceLabel(detail: Pick<CostDetail, "costBasis" | "costPlace">): string {
  switch (detail.costBasis) {
    case "pit": return detail.costPlace ? `at ${detail.costPlace}` : "at the order's pickup location";
    case "only_pit": return detail.costPlace ? `at ${detail.costPlace}, the only pit with a cost` : "at the only pit with a cost";
    case "all_pits": return "for every pickup location";
    default: return "";
  }
}

/** A material line's calculated price, and with Costs and profit what is behind it (src/server/data/costs.ts priceLines). */
export interface LinePricing {
  key: string;
  /** Cost + markup for the line's material and unit, or null when it cannot be calculated. */
  priceCents: number | null;
  /** Only for people with Costs and profit (never sent to anyone else). */
  detail: CostDetail | null;
}

export type LineWarning =
  | { kind: "none" }
  /** People without Costs and profit: the existing "price to be checked" wording, never a figure. */
  | { kind: "check" }
  | { kind: "below_cost"; text: string }
  | { kind: "below_markup"; text: string }
  | { kind: "cost_increase"; text: string };

const per = (unit: string) => (unit ? `/${unit}` : "");

/**
 * The warning for a material line at `rateCents`. With `detail` (Costs and profit): below cost, below the markup, or
 * "cost went up $X/ton since this rate was set; margin now Y% (markup Z%)" when the rate was set before a cost increase
 * and is now below cost + markup. Without it (`priceCents` only, the calculated price): "check" when the rate is below
 * the calculated price. Nothing when a figure is missing: no warning is guessed.
 */
export function lineWarning(o: { rateCents: number | null; unit: string; detail?: CostDetail | null; priceCents?: number | null }): LineWarning {
  const { rateCents, detail } = o;
  if (rateCents === null) return { kind: "none" };
  if (!detail) {
    const p = o.priceCents ?? null;
    return p !== null && rateCents < p ? { kind: "check" } : { kind: "none" };
  }
  const cost = detail.costCents;
  if (cost === null) return { kind: "none" };
  const price = calcPriceCents(cost, detail.markupBp);
  const margin = marginBp(rateCents, cost);
  const markup = detail.markupBp === null ? "" : ` (markup ${percentLabel(detail.markupBp)})`;
  const increase = detail.costThenCents !== null && cost > detail.costThenCents ? cost - detail.costThenCents : null;
  if (increase !== null && price !== null && rateCents < price) {
    return { kind: "cost_increase", text: `Cost went up ${formatCents(increase)}${per(o.unit)} since this rate was set; margin now ${percentLabel(margin)}${markup}.` };
  }
  if (rateCents < cost) return { kind: "below_cost", text: `Below cost: the material costs ${formatCents(cost)}${per(o.unit)}; margin ${percentLabel(margin)}.` };
  if (price !== null && rateCents < price) return { kind: "below_markup", text: `Below your markup: cost + markup is ${formatCents(price)}${per(o.unit)}; margin ${percentLabel(margin)}${markup}.` };
  return { kind: "none" };
}

/** Why no price could be calculated, in plain words (Costs and profit only; others just see no calculated price). */
export function noPriceReason(detail: Pick<CostDetail, "costBasis" | "costCents" | "markupBp">): string | null {
  if (detail.costBasis === "choose_pit") return "Costs differ by pickup location: choose where it is picked up to calculate the price.";
  if (detail.costCents === null) return "No cost entered for this material and unit (Settings → Material costs).";
  if (detail.markupBp === null) return "No markup set (Settings → Markups).";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Profit per load (decision 7)
// ---------------------------------------------------------------------------------------------------------------------

/** One load from public.profit_loads (numbers already converted). */
export interface ProfitLoad {
  key: string;
  deliveredOn: string;
  orderId: string | null;
  orderNumber: string | null;
  customerName: string | null;
  truckId: string | null;
  truckUnit: string | null;
  hired: boolean;
  driverName: string | null;
  materials: string | null;
  /**
   * How many loads this row is: a ticket written in loads counts as that many (a 12-load ticket is 12 loads); otherwise
   * 1 (20261120027200). Time, fixed cost per load and fuel already cover all of them.
   */
  loadCount: number;
  /** How many times `hours` counts in the time cost: loadCount for a loads job, 1 for a truck-day slot. */
  timeLoads: number;
  /** How many times `miles` counts in the fuel: loadCount for a loads job's straight-line miles, else 1 (GPS, truck day). */
  milesLoads: number;
  /** Accepted tickets on this load. */
  tickets: number;
  revenueCents: number | null;
  materialCostCents: number | null;
  hours: number | null;
  timeCostCents: number | null;
  fixedCents: number | null;
  miles: number | null;
  /** 'gps' | 'straight' | null */
  milesSource: string | null;
  milesNote: string | null;
  fuelPriceMills: number | null;
  fuelPriceSource: string | null;
  mpg: number | null;
  mpgSource: string | null;
  fuelCents: number | null;
  profitCents: number | null;
  marginBp: number | null;
  complete: boolean;
  missing: string[];
}

/** What is missing, in plain words (the Profit page lists them; never a code). */
export const MISSING_LABELS: Record<string, string> = {
  revenue: "no priced ticket",
  unpriced_ticket: "a ticket without a price",
  material_cost: "material cost not entered",
  hired_truck: "hired truck: hauler pay not included",
  cost_rates: "cost rates not set",
  hours: "no planned hours",
  miles: "miles not known",
  fuel_price: "fuel price not known",
  mpg: "miles per gallon not known",
};

export function missingLabel(code: string): string {
  return MISSING_LABELS[code] ?? "a figure is missing";
}

/** Where the miles came from, labelled (decision 6). */
export function milesLabel(load: Pick<ProfitLoad, "milesSource" | "milesNote">): string {
  if (load.milesSource === "gps") return "GPS miles";
  if (load.milesSource === "straight") {
    return load.milesNote === "to_next_pickup" ? "estimated, straight-line (pickup, site, next pickup)" : "estimated, straight-line (pickup, site, back to the yard)";
  }
  switch (load.milesNote) {
    case "no_truck": return "no truck on the load";
    case "no_pickup_location": return "pickup location not set on the order";
    case "pickup_not_located": return "pickup location has no map position";
    case "site_not_located": return "job site has no map position";
    case "next_pickup_not_located": return "next pickup has no map position";
    case "yard_not_located": return "yard has no map position";
    default: return "miles not known";
  }
}

/** Each figure of a load is actual or estimated (decision 7). */
export const FIGURE_BASIS = {
  revenue: "actual",
  material: "actual",
  time: "estimated",
  fixed: "estimated",
  fuel: "estimated",
} as const;

export type ProfitGroupBy = "load" | "customer" | "material" | "truck" | "driver" | "week";
export const PROFIT_GROUPS: ProfitGroupBy[] = ["load", "customer", "material", "truck", "driver", "week"];
export const PROFIT_GROUP_LABELS: Record<ProfitGroupBy, string> = {
  load: "Loads", customer: "Customer", material: "Material", truck: "Truck", driver: "Driver", week: "Week",
};

/** Monday of the ISO week of a yyyy-mm-dd day. */
export function weekStart(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday 0
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

export interface ProfitGroup {
  key: string;
  label: string;
  /** Complete loads only: totals never mix in a guessed figure. */
  loads: number;
  incomplete: number;
  revenueCents: number;
  materialCostCents: number;
  timeCostCents: number;
  fixedCents: number;
  fuelCents: number;
  profitCents: number;
  marginBp: number | null;
}

function groupKey(l: ProfitLoad, by: ProfitGroupBy): [string, string] {
  switch (by) {
    case "customer": return [l.customerName ?? "", l.customerName ?? "Unknown customer"];
    case "material": return [l.materials ?? "", l.materials ?? "No material (hauling only)"];
    case "truck": return [l.truckUnit ?? "", l.truckUnit ? `Truck ${l.truckUnit}` : "No truck"];
    case "driver": return [l.driverName ?? "", l.driverName ?? "No driver"];
    case "week": { const w = weekStart(l.deliveredOn); return [w, `Week of ${w}`]; }
    default: return [l.key, l.orderNumber ?? l.key];
  }
}

/**
 * Loads grouped (customer, material, truck, driver or week), lowest margin first; groups without a complete load go
 * last. Totals add complete loads only, and each group says how many loads were left out as incomplete.
 */
export function groupProfit(loads: ProfitLoad[], by: Exclude<ProfitGroupBy, "load">): ProfitGroup[] {
  const map = new Map<string, ProfitGroup>();
  for (const l of loads) {
    const [key, label] = groupKey(l, by);
    const g = map.get(key) ?? { key, label, loads: 0, incomplete: 0, revenueCents: 0, materialCostCents: 0, timeCostCents: 0, fixedCents: 0, fuelCents: 0, profitCents: 0, marginBp: null };
    if (l.complete) {
      g.loads += l.loadCount;
      g.revenueCents += l.revenueCents ?? 0;
      g.materialCostCents += l.materialCostCents ?? 0;
      g.timeCostCents += l.timeCostCents ?? 0;
      g.fixedCents += l.fixedCents ?? 0;
      g.fuelCents += l.fuelCents ?? 0;
      g.profitCents += l.profitCents ?? 0;
    } else {
      g.incomplete += l.loadCount;
    }
    map.set(key, g);
  }
  const out = [...map.values()].map((g) => ({ ...g, marginBp: g.loads ? marginBp(g.revenueCents, g.revenueCents - g.profitCents) : null }));
  return out.sort((a, b) => {
    if (a.marginBp === null && b.marginBp === null) return a.label.localeCompare(b.label);
    if (a.marginBp === null) return 1;
    if (b.marginBp === null) return -1;
    return a.marginBp - b.marginBp || a.label.localeCompare(b.label);
  });
}

/** Loads lowest margin first; incomplete loads after them, newest first. */
export function sortLoadsByMargin(loads: ProfitLoad[]): ProfitLoad[] {
  return [...loads].sort((a, b) => {
    if (a.complete !== b.complete) return a.complete ? -1 : 1;
    if (a.complete && b.complete) return (a.marginBp ?? 0) - (b.marginBp ?? 0) || a.deliveredOn.localeCompare(b.deliveredOn);
    return b.deliveredOn.localeCompare(a.deliveredOn);
  });
}

/** The period's totals: complete loads only, with the count left out. Loads are counted by loadCount. */
export function profitTotals(loads: ProfitLoad[]): { loads: number; complete: number; revenueCents: number; costCents: number; profitCents: number; marginBp: number | null } {
  const done = loads.filter((l) => l.complete);
  const revenue = done.reduce((s, l) => s + (l.revenueCents ?? 0), 0);
  const profit = done.reduce((s, l) => s + (l.profitCents ?? 0), 0);
  const count = (ls: ProfitLoad[]) => Math.round(ls.reduce((s, l) => s + l.loadCount, 0) * 1000) / 1000;
  return { loads: count(loads), complete: count(done), revenueCents: revenue, costCents: revenue - profit, profitCents: profit, marginBp: done.length ? marginBp(revenue, revenue - profit) : null };
}

/** A row of public.profit_loads (bigint and numeric columns arrive as strings) as a ProfitLoad. */
export function toProfitLoad(r: Record<string, unknown>): ProfitLoad {
  const n = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
  const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    key: String(r.key),
    deliveredOn: String(r.delivered_on),
    orderId: s(r.order_id),
    orderNumber: s(r.order_number),
    customerName: s(r.customer_name),
    truckId: s(r.truck_id),
    truckUnit: s(r.truck_unit),
    hired: Boolean(r.hired),
    driverName: s(r.driver_name),
    materials: s(r.materials),
    loadCount: n(r.load_count) ?? 1,
    timeLoads: n(r.time_loads) ?? 1,
    milesLoads: n(r.miles_loads) ?? 1,
    tickets: n(r.tickets) ?? 1,
    revenueCents: n(r.revenue_cents),
    materialCostCents: n(r.material_cost_cents),
    hours: n(r.hours),
    timeCostCents: n(r.time_cost_cents),
    fixedCents: n(r.fixed_cents),
    miles: n(r.miles),
    milesSource: s(r.miles_source),
    milesNote: s(r.miles_note),
    fuelPriceMills: n(r.fuel_price_mills),
    fuelPriceSource: s(r.fuel_price_source),
    mpg: n(r.mpg),
    mpgSource: s(r.mpg_source),
    fuelCents: n(r.fuel_cents),
    profitCents: n(r.profit_cents),
    marginBp: n(r.margin_bp),
    complete: Boolean(r.complete),
    missing: Array.isArray(r.missing) ? (r.missing as string[]) : [],
  };
}
