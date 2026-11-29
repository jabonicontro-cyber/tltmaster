import "server-only";
import { can, canSeeCosts, type Access } from "@/lib/permissions";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";

// Yard fuel tanks (FUEL3, migration 20261120026500). Read with the person's own session: gallons with fleet.view, a
// driver the active tanks and their own fills; the dollars (delivery prices, each fill's charge, the tank's average
// cost) and Fuel to check only with Costs and profit (costs.view). These loaders also ask for dollars only when the
// person, as the app shows them (a demo role preview included), holds costs.view, so a preview without it never
// receives a dollar. Before the database update a loader says "not installed".

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202", "42703", "PGRST204"]);
const notInstalled = (e: { code?: string } | null | undefined) => Boolean(e?.code && MISSING.has(e.code));
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

export type FuelType = "diesel" | "gasoline";

export interface YardTank {
  id: string;
  name: string;
  fuelType: FuelType;
  capacity: number;
  active: boolean;
  locationId: string | null;
  locationName: string | null;
  lastReading: { id: string; gallons: number; readAt: string } | null;
  deliveredSince: number;
  pumpedSince: number;
  /** Last reading + delivered - pumped since; null without a reading (never guessed). */
  estimate: number | null;
  pumpedPeriod: number;
  fillsPeriod: number;
  /** Average cost per gallon now, in mills; only with Costs and profit, null when not known (or hidden). */
  avgMills: number | null;
}

export interface YardCheck {
  readingId: string;
  tankId: string;
  readAt: string;
  gallons: number;
  percent: number | null;
  note: string;
  prevAt: string | null;
  prevGallons: number | null;
  delivered: number;
  pumped: number;
  expected: number | null;
  gap: number | null;
  over: boolean;
}

export interface YardTruck { truckId: string; unit: string; fills: number; gallons: number; costCents: number | null; unknownCostFills: number | null }

export interface YardDelivery {
  id: string;
  tankId: string;
  deliveredOn: string;
  deliveredAt: string;
  gallons: number;
  supplier: string;
  invoiceRef: string;
  voided: boolean;
  voidReason: string;
  /** Only with Costs and profit. */
  totalCents: number | null;
  priceMills: number | null;
  hasPhoto: boolean;
}

export interface YardFill {
  id: string;
  tankId: string;
  truckId: string;
  driverId: string | null;
  filledAt: string;
  filledOn: string;
  gallons: number;
  odometer: number | null;
  source: "my_day" | "office";
  voided: boolean;
  voidReason: string;
  correctionNote: string;
  hasPhoto: boolean;
  /** Only with Costs and profit; null before the tank's first delivery. */
  costCents: number | null;
  avgMills: number | null;
}

export interface ToCheckItem {
  readingId: string;
  tankId: string;
  tankName: string;
  readAt: string;
  gallons: number;
  prevAt: string | null;
  prevGallons: number | null;
  delivered: number;
  pumped: number;
  expected: number | null;
  gap: number;
  status: "open" | "follow_up" | "ok";
  note: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export interface YardFuel {
  today: string;
  days: number;
  costs: boolean;
  gapGallons: number | null;
  tanks: YardTank[];
  trucks: YardTruck[];
  checks: YardCheck[];
  deliveries: YardDelivery[];
  fills: YardFill[];
  toCheck: { open: number; items: ToCheckItem[] } | null;
}

export type YardLoad = { state: "ok"; data: YardFuel } | { state: "not_installed" } | { state: "error"; message: string };

type Raw = Record<string, unknown>;

/** Everything the Yard fuel page shows for the last `days` days. */
export async function loadYardFuel(access: Access, days = 30): Promise<YardLoad> {
  const supabase = await createClient();
  const money = canSeeCosts(access);
  const status = await supabase.rpc("yard_fuel_status", { p_days: days });
  if (status.error) return notInstalled(status.error) ? { state: "not_installed" } : { state: "error", message: status.error.message };
  const s = status.data as Raw;
  const since = String(s.today ?? "");
  const from = since ? new Date(Date.parse(`${since}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10) : since;
  const [deliveries, fills, prices, costs, toCheck] = await Promise.all([
    allRows<Raw>(() => supabase.from("yard_fuel_deliveries").select("id, tank_id, delivered_on, delivered_at, gallons, supplier, invoice_ref, voided, void_reason").gte("delivered_on", addDaysIso(from, -335)).order("delivered_at", { ascending: false }).order("id"), 5),
    allRows<Raw>(() => supabase.from("yard_fuel_fills").select("id, tank_id, truck_id, driver_id, filled_at, filled_on, gallons, odometer, source, voided, void_reason, correction_note, meter_photo_path").gte("filled_on", from).order("filled_at", { ascending: false }).order("id"), 20),
    money ? allRows<Raw>(() => supabase.from("yard_fuel_delivery_prices").select("id, total_cents, price_mills, invoice_photo_path").order("id"), 5) : Promise.resolve({ data: [] as Raw[], error: null }),
    money ? allRows<Raw>(() => supabase.from("yard_fuel_fill_costs").select("id, avg_mills, cost_cents").order("id"), 50) : Promise.resolve({ data: [] as Raw[], error: null }),
    money ? supabase.rpc("yard_fuel_to_check") : Promise.resolve({ data: null, error: null }),
  ]);
  const error = deliveries.error ?? fills.error ?? prices.error ?? costs.error;
  if (error) return notInstalled(error) ? { state: "not_installed" } : { state: "error", message: error.message };
  const priceById = new Map((prices.data ?? []).map((p) => [String(p.id), p]));
  const costById = new Map((costs.data ?? []).map((c) => [String(c.id), c]));
  const tc = toCheck.data as Raw | null;
  return {
    state: "ok",
    data: {
      today: since,
      days: Number(s.days ?? days),
      costs: money && Boolean(s.costs),
      gapGallons: num(s.gap_gallons),
      tanks: ((s.tanks as Raw[] | null) ?? []).map((t) => {
        const lr = t.last_reading as Raw | null;
        return {
          id: String(t.id), name: String(t.name), fuelType: t.fuel_type as FuelType, capacity: Number(t.capacity_gallons), active: Boolean(t.active),
          locationId: (t.location_id as string | null) ?? null, locationName: (t.location_name as string | null) ?? null,
          lastReading: lr ? { id: String(lr.id), gallons: Number(lr.gallons), readAt: String(lr.read_at) } : null,
          deliveredSince: Number(t.delivered_since ?? 0), pumpedSince: Number(t.pumped_since ?? 0), estimate: num(t.estimate_gallons),
          pumpedPeriod: Number(t.pumped_period ?? 0), fillsPeriod: Number(t.fills_period ?? 0), avgMills: money ? num(t.avg_mills) : null,
        };
      }),
      trucks: ((s.trucks as Raw[] | null) ?? []).map((t) => ({
        truckId: String(t.truck_id), unit: String(t.unit_number), fills: Number(t.fills), gallons: Number(t.gallons),
        costCents: money ? num(t.cost_cents) : null, unknownCostFills: money ? num(t.unknown_cost_fills) : null,
      })),
      checks: ((s.checks as Raw[] | null) ?? []).map((c) => ({
        readingId: String(c.reading_id), tankId: String(c.tank_id), readAt: String(c.read_at), gallons: Number(c.gallons), percent: num(c.percent),
        note: String(c.note ?? ""), prevAt: (c.prev_at as string | null) ?? null, prevGallons: num(c.prev_gallons), delivered: Number(c.delivered ?? 0),
        pumped: Number(c.pumped ?? 0), expected: num(c.expected), gap: num(c.gap), over: Boolean(c.over),
      })),
      deliveries: (deliveries.data ?? []).map((d) => {
        const p = priceById.get(String(d.id));
        return {
          id: String(d.id), tankId: String(d.tank_id), deliveredOn: String(d.delivered_on), deliveredAt: String(d.delivered_at), gallons: Number(d.gallons),
          supplier: String(d.supplier ?? ""), invoiceRef: String(d.invoice_ref ?? ""), voided: Boolean(d.voided), voidReason: String(d.void_reason ?? ""),
          totalCents: p ? num(p.total_cents) : null, priceMills: p ? num(p.price_mills) : null, hasPhoto: Boolean(p?.invoice_photo_path),
        };
      }),
      fills: (fills.data ?? []).map((f) => {
        const c = costById.get(String(f.id));
        return {
          id: String(f.id), tankId: String(f.tank_id), truckId: String(f.truck_id), driverId: (f.driver_id as string | null) ?? null,
          filledAt: String(f.filled_at), filledOn: String(f.filled_on), gallons: Number(f.gallons), odometer: num(f.odometer),
          source: f.source as "my_day" | "office", voided: Boolean(f.voided), voidReason: String(f.void_reason ?? ""), correctionNote: String(f.correction_note ?? ""),
          hasPhoto: Boolean(f.meter_photo_path), costCents: c ? num(c.cost_cents) : null, avgMills: c ? num(c.avg_mills) : null,
        };
      }),
      toCheck: tc ? {
        open: Number(tc.open ?? 0),
        items: ((tc.items as Raw[] | null) ?? []).map((i) => ({
          readingId: String(i.reading_id), tankId: String(i.tank_id), tankName: String(i.tank_name), readAt: String(i.read_at), gallons: Number(i.gallons),
          prevAt: (i.prev_at as string | null) ?? null, prevGallons: num(i.prev_gallons), delivered: Number(i.delivered ?? 0), pumped: Number(i.pumped ?? 0),
          expected: num(i.expected), gap: Number(i.gap), status: i.status as ToCheckItem["status"], note: (i.note as string | null) ?? null,
          reviewedAt: (i.reviewed_at as string | null) ?? null, reviewedBy: (i.reviewed_by as string | null) ?? null,
        })),
      } : null,
    },
  };
}

function addDaysIso(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The Command Center's "Fuel to check" count (Costs and profit only); null when hidden, not installed or unreadable. */
export async function yardFuelOpenChecks(access: Access): Promise<number | null> {
  if (!canSeeCosts(access)) return null;
  const { data, error } = await (await createClient()).rpc("yard_fuel_to_check");
  if (error || !data) return null;
  return Number((data as Raw).open ?? 0);
}

/** Yard tanks in use without a reading for 7 days (fleet.edit or Costs and profit); null when hidden or unreadable. */
export async function yardTanksDue(access: Access): Promise<number | null> {
  if (!canSeeCosts(access) && !can(access, "fleet.edit")) return null;
  const { data, error } = await (await createClient()).rpc("yard_fuel_checks_due");
  if (error) return null;
  return Number(data ?? 0);
}

/** Each active truck's fuel type (FUEL3 Q1); null before 20261120026500 (the column does not exist yet). */
export async function truckFuelTypes(): Promise<Map<string, FuelType> | null> {
  const { data, error } = await (await createClient()).from("trucks").select("id, fuel_type");
  if (error) return null;
  return new Map((data ?? []).map((t) => [String(t.id), (t as { fuel_type: FuelType }).fuel_type]));
}

/** The active tanks a driver can fill from on My Day; empty before the update or without any. */
export async function myDayTanks(): Promise<Array<{ id: string; name: string; fuelType: FuelType }>> {
  const { data, error } = await (await createClient()).from("yard_fuel_tanks").select("id, name, fuel_type").eq("active", true).order("name");
  if (error) return [];
  return (data ?? []).map((t) => ({ id: String(t.id), name: String(t.name), fuelType: t.fuel_type as FuelType }));
}

/** The driver's own yard fills of a day (gallons only), for "Filled today" on My Day. */
export async function myFillsOn(day: string): Promise<Array<{ id: string; tankId: string; truckId: string; gallons: number; filledAt: string }>> {
  const { data, error } = await (await createClient()).from("yard_fuel_fills").select("id, tank_id, truck_id, gallons, filled_at, driver_id").eq("filled_on", day).eq("voided", false).order("filled_at");
  if (error) return [];
  return (data ?? []).map((f) => ({ id: String(f.id), tankId: String(f.tank_id), truckId: String(f.truck_id), gallons: Number(f.gallons), filledAt: String(f.filled_at) }));
}
