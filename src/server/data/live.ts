import "server-only";
import { addDays } from "@/lib/dates";
import { buildOutlook, type OutlookDay, type OutlookLoad, type OutlookShopVisit, type OutlookTimeOff, type OutlookTruck } from "@/lib/live/outlook";
import type { EligibilityQualification } from "@/lib/fleet/eligibility";
import type { ReadinessReport } from "@/lib/fleet/readiness";
import { estimateLoadRevenueCents, type RateLine } from "@/lib/orders/load-revenue";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";
import { hiredIds } from "./hired-trucks";
import { DISPATCHABLE } from "./smart-dispatch";

export const OUTLOOK_DAYS = 7;

export interface Outlook {
  days: OutlookDay[];
  /** Whether shop dates and time off were read (false = that database update is not installed yet). */
  shopChecked: boolean;
  timeOffChecked: boolean;
  /** Whether revenue estimates were read (only for people who may see figures). */
  valueShown: boolean;
}

/**
 * Taviron Live: the next `OUTLOOK_DAYS` days for the caller's company (RLS), from the same records dispatch uses.
 * Bounded reads: planned loads in the window with their active assignment, active trucks and trailers, active drivers with
 * their qualifications (the shared driver rule, src/lib/fleet/readiness.ts; hired-truck drivers counted apart), the
 * shop schedule and time off for the window, and — with `withValue` — the rates of orders whose loads have no truck.
 */
export async function loadOutlook(today: string, withValue: boolean, dayCount: number = OUTLOOK_DAYS): Promise<Outlook> {
  const supabase = await createClient();
  const to = addDays(today, dayCount - 1);
  const [loads, trucks, trailers, drivers, quals, hired, shop, leave, reports] = await Promise.all([
    allRows(() => supabase
      .from("order_loads")
      .select("id, order_id, load_date, ends_at, planned_quantity, unit_code, orders!inner(status), dispatch_assignments(truck_id, trailer_id, status)")
      .eq("status", "planned")
      .gte("load_date", today)
      .lte("load_date", to)
      .in("orders.status", DISPATCHABLE)
      .order("id")),
    supabase.from("trucks").select("id, service_status, expected_return_date").eq("active", true),
    supabase.from("trailers").select("id, service_status, expected_return_date").eq("active", true),
    supabase.from("driver_list").select("id, active").eq("active", true),
    supabase.from("driver_qualifications").select("driver_id, kind, cdl_class, expires_on, verified_at"),
    hiredIds(),
    supabase.rpc("dispatch_shop_schedule", { p_from: today, p_to: to }),
    supabase.rpc("dispatch_time_off", { p_from: today, p_to: to }),
    // Unresolved breakdown and inspection reports (not safe to drive): the unit cannot run until resolved. Readable with
    // field_reports.view; empty without it (assign_load still refuses the unit).
    supabase.from("field_reports").select("equipment, truck_id, trailer_id, kind").in("status", ["open", "acknowledged"]).in("kind", ["breakdown", "inspection_issue"]),
  ]);
  if (loads.error || trucks.error || trailers.error || drivers.error || quals.error) throw new Error("The outlook could not be read.");
  const missing = (e: { code?: string } | null) => Boolean(e && (e.code === "PGRST202" || e.code === "42883"));
  if (shop.error && !missing(shop.error)) throw new Error("The shop schedule could not be read.");
  if (leave.error && !missing(leave.error)) throw new Error("Time off could not be read.");

  type Row = { id: string; order_id: string; load_date: string; ends_at: string | null; planned_quantity: number | string | null; unit_code: string | null; dispatch_assignments: Array<{ truck_id: string | null; trailer_id: string | null; status: string }> };
  const rows = (loads.data ?? []) as unknown as Row[];
  const activeOf = (r: Row) => r.dispatch_assignments.find((a) => a.status === "active");
  const truckOf = (r: Row) => activeOf(r)?.truck_id ?? null;

  let lines: RateLine[] = [];
  const open = rows.filter((r) => !truckOf(r));
  if (withValue && open.length) {
    const ids = [...new Set(open.map((r) => r.order_id))];
    const res = await supabase.from("order_lines").select("order_id, kind, calc_method, unit_code, unit_rate_cents").in("order_id", ids);
    if (res.error) throw new Error("Order rates could not be read.");
    lines = (res.data ?? []) as RateLine[];
  }
  const outlookLoads: OutlookLoad[] = rows.map((r) => {
    const truck = truckOf(r);
    const qty = r.planned_quantity === null ? null : Number(r.planned_quantity);
    return { id: r.id, load_date: r.load_date, ends_at: r.ends_at, truck_id: truck, trailer_id: activeOf(r)?.trailer_id ?? null, revenue_cents: !truck && withValue ? estimateLoadRevenueCents(lines, { order_id: r.order_id, unit_code: r.unit_code, planned_quantity: qty }) : null };
  });
  const timeOff: OutlookTimeOff[] = missing(leave.error)
    ? []
    : ((leave.data ?? []) as Array<{ driver_id: string; status: "approved" | "pending"; start_date: string; end_date: string; full_day: boolean }>).map((t) => ({
        driver_id: t.driver_id, status: t.status, first_day: t.start_date, last_day: t.end_date, full_day: t.full_day,
      }));
  const qualsBy = new Map<string, EligibilityQualification[]>();
  for (const q of (quals.data ?? []) as Array<EligibilityQualification & { driver_id: string }>) qualsBy.set(q.driver_id, [...(qualsBy.get(q.driver_id) ?? []), q]);
  const driverRows = ((drivers.data ?? []) as Array<{ id: string; active: boolean }>).map((d) => ({ id: d.id, active: d.active, qualifications: qualsBy.get(d.id) ?? [], hired: hired.drivers.has(d.id) }));
  const days = Array.from({ length: dayCount }, (_, i) => addDays(today, i));
  return {
    days: buildOutlook({
      days,
      loads: outlookLoads,
      trucks: (trucks.data ?? []) as OutlookTruck[],
      trailers: (trailers.data ?? []) as OutlookTruck[],
      shop: missing(shop.error) ? [] : ((shop.data ?? []) as OutlookShopVisit[]),
      drivers: driverRows,
      timeOff,
      reports: reports.error ? [] : ((reports.data ?? []) as ReadinessReport[]),
      today,
    }),
    shopChecked: !missing(shop.error),
    timeOffChecked: !missing(leave.error),
    valueShown: withValue,
  };
}
