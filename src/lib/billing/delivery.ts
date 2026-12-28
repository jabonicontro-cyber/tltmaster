// Delivery charge per mile from the dispatch base (DLV1, owner decisions 2026-12-28). The database decides
// (private.delivery_facts, migration 20261120027700); this mirrors the same rule for the pages and the unit tests, and
// turns the facts into plain words. Charge per load = rate per mile x miles per load (one-way miles, doubled for a round
// trip). Miles: typed for the order, else the job site's town, else stored road miles; none = "Miles missing".

import { formatCents } from "@/lib/money";

export type MilesSource = "typed" | "town" | "road";
export type Trip = "one_way" | "round_trip";
export type DeliveryStatus = "not_set_up" | "not_applicable" | "miles_missing" | "rate_missing" | "ready";

export interface DeliveryFacts {
  order_id: string;
  order_status: string;
  job_type: string;
  handed_off: boolean;
  status: DeliveryStatus;
  next_step: string;
  charge_item_id: string | null;
  charge_name: string | null;
  base: { id: string; name: string; latitude: number | string | null; longitude: number | string | null } | null;
  site: { id: string; label: string; latitude: number | string | null; longitude: number | string | null } | null;
  town: { id: string; name: string; state: string; active: boolean } | null;
  typed: { miles: number | string; note: string; updated_by: string | null; updated_at: string } | null;
  road: { miles: number | string; source: "road" | "sample"; computed_at: string } | null;
  road_wanted: boolean;
  miles_one_way: number | string | null;
  miles_source: MilesSource | null;
  trip: Trip;
  miles_per_load: number | string | null;
  loads_delivered: number;
  loads_charged: number;
  loads_to_charge: number;
  charge_miles: number | string | null;
  money_visible: boolean;
  /** Present only with sales money access. */
  rate_cents?: number | null;
  rate_source?: "customer" | "standard" | null;
  per_load_cents?: number | null;
  charge_cents?: number | null;
}

/** Most specific source first: typed for the order, the job site's town, then stored road miles. */
export function pickMiles(sources: { typed?: number | null; town?: number | null; road?: number | null }): { miles: number; source: MilesSource } | null {
  if (sources.typed != null && sources.typed > 0) return { miles: sources.typed, source: "typed" };
  if (sources.town != null && sources.town > 0) return { miles: sources.town, source: "town" };
  if (sources.road != null && sources.road > 0) return { miles: sources.road, source: "road" };
  return null;
}

/** Miles one load is charged for: one-way miles, doubled for a round trip. */
export function milesPerLoad(oneWay: number, trip: Trip): number {
  return Math.round((trip === "round_trip" ? oneWay * 2 : oneWay) * 10) / 10;
}

/** Cents, rounded half away from zero as the database rounds (numeric round). */
export function roundCents(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value) + 1e-9);
}

/** The charge for one load and for `loads` loads (one order line: miles x loads at the rate). */
export function deliveryCharge(oneWay: number, trip: Trip, rateCents: number, loads: number): { milesPerLoad: number; perLoadCents: number; miles: number; cents: number } {
  const per = milesPerLoad(oneWay, trip);
  const miles = Math.round(per * loads * 10) / 10;
  return { milesPerLoad: per, perLoadCents: roundCents(per * rateCents), miles, cents: roundCents(miles * rateCents) };
}

export function formatMiles(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "–";
  const n = Number(value);
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export const TRIP_LABEL: Record<Trip, string> = { one_way: "one way", round_trip: "round trip" };

/** Where the miles came from, in plain words. */
export function milesSourceText(f: Pick<DeliveryFacts, "miles_source" | "town" | "road" | "base">): string {
  switch (f.miles_source) {
    case "typed": return "typed for this order";
    case "town": return `from the town list (${f.town?.name ?? "town"}${f.base ? `, from ${f.base.name}` : ""})`;
    case "road": return f.road?.source === "sample" ? "sample road miles (demo)" : "truck road miles from the base";
    default: return "";
  }
}

/**
 * The delivery in one line, e.g. "Delivery: 18 mi one way × $4.00 = $72.00 per load". Without money access the amounts
 * are left out ("Delivery: 18 mi one way per load"); without miles it says "Miles missing".
 */
export function deliveryLine(f: Pick<DeliveryFacts, "status" | "miles_one_way" | "miles_per_load" | "trip" | "rate_cents" | "per_load_cents" | "money_visible">): string {
  if (f.status === "miles_missing" || f.miles_one_way === null) return "Delivery: Miles missing";
  const miles = f.trip === "round_trip"
    ? `${formatMiles(f.miles_per_load)} mi round trip (${formatMiles(f.miles_one_way)} each way)`
    : `${formatMiles(f.miles_one_way)} mi one way`;
  if (!f.money_visible) return `Delivery: ${miles} per load`;
  if (f.rate_cents == null || f.per_load_cents == null) return `Delivery: ${miles} per load, rate per mile missing`;
  return `Delivery: ${miles} × ${formatCents(f.rate_cents)} = ${formatCents(f.per_load_cents)} per load`;
}

/**
 * The facts without money for someone who may not see sales money (`canSeeSalesTotals`). The database already removes
 * them for the signed-in person, but a demo role preview narrows permissions only in the app (the database sees the
 * demo owner), so the server removes them again before anything reaches the browser (security review DLV1, 2026-12-28).
 */
export function hideDeliveryMoney(f: DeliveryFacts): DeliveryFacts {
  const { rate_cents: _r, rate_source: _s, per_load_cents: _p, charge_cents: _c, ...rest } = f;
  void _r; void _s; void _p; void _c;
  return { ...rest, money_visible: false };
}
