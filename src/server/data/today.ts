import "server-only";
import type { CommandSummary, ExceptionItem } from "@/lib/command-center/rules";
import type { LoadCoverage, OutlookDay } from "@/lib/live/outlook";
import { permissionModuleOn } from "@/lib/modules";
import { can, canSeeCosts, type Access, type Permission } from "@/lib/permissions";
import { profitTotals, weekStart } from "@/lib/costs/calc";
import { profitLoads } from "@/server/data/costs";
import { loadQueue, loadSummary, type Loaded } from "@/server/data/command-center";
import { getDispatchDay } from "@/server/data/dispatch";
import { listFieldReports, type FieldReportRow } from "@/server/data/field-reports";
import { fleetOverview } from "@/server/data/fleet";
import { loadMoneyOwed } from "@/server/data/invoices";
import { loadOutlook } from "@/server/data/live";
import { businessToday } from "@/server/data/settings";
import { timeOffWaitingForMe } from "@/server/data/time-off-waiting";
import { getModulesOff } from "@/server/modules";
import { itemsForModules } from "@/lib/command-center/modules";

/**
 * The app's Today screen (APP1, owner 2026-11-27, decisions 6–8): the Command Center's own figures on a phone, read with
 * the same loaders and rules (never a second calculation), each one only for people whose permissions show it on the
 * website. A figure the person may not see is left out (`null`), never shown as zero; one that cannot be read says so
 * (`{ ok: false }`).
 */

/** Permissions that give a person the Command Center's operational figures (the same list as the Command Center). */
export const OPERATIONS: Permission[] = ["dispatch.view", "tickets.view", "billing.view", "fleet.view", "field_reports.view", "orders.view"];

type Shown<T> = Loaded<T> | null;
const settle = <T,>(p: Promise<T>): Promise<Loaded<T>> => p.then((data) => ({ ok: true as const, data }), () => ({ ok: false as const, error: "Could not be loaded." }));

export type FleetToday = Awaited<ReturnType<typeof fleetOverview>>;
export type MoneyToday = NonNullable<Awaited<ReturnType<typeof loadMoneyOwed>>>;

export interface TodayFigures {
  today: string;
  timezone: string;
  /** When the figures were read (ms), for the freshness line. */
  readAt: number;
  /** The person has the Command Center's operational figures at all. */
  ops: boolean;
  /** Command Center counts: urgent items, driver reports not resolved, tickets to review. */
  summary: Shown<CommandSummary>;
  /** Today's loads and their coverage (dispatch.view), from Taviron Live's rule. */
  loads: Shown<OutlookDay | null>;
  /** Trucks and drivers ready today (fleet.view), from the Fleet page's rule. */
  fleet: Shown<FleetToday>;
  /** Money owed (billing.view only). */
  money: Shown<MoneyToday>;
  /**
   * Profit this week (FIN1, owner 2026-11-28): Monday to today, complete loads only, for people with Costs and profit;
   * the Profit page's own rule and figures (src/lib/costs/calc.ts profitTotals).
   */
  profit: Shown<{ from: string; profitCents: number; marginBp: number | null; complete: number; loads: number }>;
  /** Time off waiting for this person's decision (time_off.approve). */
  timeOff: Array<{ id: string; name: string; when: string; what: string }> | null;
  /** What this person may do from Today (the server actions and the database check again). */
  can: { acknowledgeUrgent: boolean; markReportSeen: boolean };
}

/** What a person may see and do, from their permissions and the company's workflow modules. */
async function scope(access: Access) {
  const off = await getModulesOff();
  const has = (p: Permission) => can(access, p);
  const uses = (p: Permission) => has(p) && permissionModuleOn(p, off);
  return { off, has, uses, ops: OPERATIONS.some(has) };
}

export async function loadToday(access: Access): Promise<TodayFigures> {
  const { off, has, uses, ops } = await scope(access);
  const { today, timezone } = await businessToday();
  const week = weekStart(today);
  const [summary, loads, fleet, money, timeOff, profit] = await Promise.all([
    ops ? loadSummary() : Promise.resolve(null),
    // The same day as the Command Center's "Loads today" tile and the briefing (owner 2026-11-09, WK1).
    uses("dispatch.view") ? settle(loadOutlook(today, false, 1).then((o) => o.days[0] ?? null)) : Promise.resolve(null),
    // The Fleet page's reading of today's shop work (maintenance or dispatch), so trucks in the shop count as not ready.
    has("fleet.view") ? settle(fleetOverview({ shop: has("maintenance.view") ? "maintenance" : has("dispatch.view") ? "dispatch" : null })) : Promise.resolve(null),
    // Money owed only with billing access (owner 2026-11-27, SEC7): the Command Center's own figure.
    uses("billing.view") ? loadMoneyOwed(today).then((m): Loaded<MoneyToday> => (m ? { ok: true, data: m } : { ok: false, error: "Could not be loaded." })) : Promise.resolve(null),
    ops && !off.includes("time_off") ? timeOffWaitingForMe(access).catch(() => null) : Promise.resolve(null),
    // Profit this week only with Costs and profit (FIN1): the Profit page's loads and totals.
    canSeeCosts(access) && !off.includes("reports")
      ? profitLoads(access, week, today).then((r): Loaded<{ from: string; profitCents: number; marginBp: number | null; complete: number; loads: number }> => {
          if (r.state !== "ok") return { ok: false, error: "Could not be loaded." };
          const t = profitTotals(r.data);
          return { ok: true, data: { from: week, profitCents: t.profitCents, marginBp: t.marginBp, complete: t.complete, loads: t.loads } };
        }, () => ({ ok: false as const, error: "Could not be loaded." }))
      : Promise.resolve(null),
  ]);
  return {
    today, timezone, readAt: Date.now(), ops, summary, loads, fleet, money, timeOff, profit,
    can: { acknowledgeUrgent: uses("dispatch.edit"), markReportSeen: has("field_reports.manage") },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The lists behind the figures (read-only, opened by tapping a figure)
// ---------------------------------------------------------------------------------------------------------------------

export const TODAY_LISTS = ["loads", "urgent", "reports", "tickets", "trucks", "drivers"] as const;
export type TodayList = (typeof TODAY_LISTS)[number];

export interface TodayLoadRow {
  id: string;
  orderNumber: string;
  loadNumber: number;
  customer: string;
  start: string;
  end: string;
  truck: string | null;
  trailer: string | null;
  driver: string | null;
  coverage: LoadCoverage;
  ticketIn: boolean;
}

/** Today's loads as the Command Center counts them, with truck, driver and where each stands (dispatch.view). */
export async function loadTodayLoads(access: Access): Promise<Shown<TodayLoadRow[]>> {
  const { uses } = await scope(access);
  if (!uses("dispatch.view")) return null;
  const { today } = await businessToday();
  return settle((async () => {
    const [outlook, day] = await Promise.all([loadOutlook(today, false, 1), getDispatchDay(today)]);
    const coverage = outlook.days[0]?.coverage ?? {};
    const orders = new Map(day.orders.map((o) => [o.id, o]));
    const trucks = new Map(day.trucks.map((t) => [t.id, t.unit_number]));
    const trailers = new Map(day.trailers.map((t) => [t.id, t.unit_number]));
    const drivers = new Map(day.drivers.map((d) => [d.id, d.display_name]));
    const ticketLoads = new Set((day.tickets as Array<{ load_id: string | null }>).map((t) => t.load_id));
    // Exactly the loads the figure counts (planned loads of dispatchable orders), in time order.
    return day.loads
      .filter((l) => l.id in coverage)
      .map((l): TodayLoadRow => {
        const a = day.assignments.find((x) => x.load_id === l.id && x.status === "active");
        const o = orders.get(l.order_id);
        return {
          id: l.id,
          orderNumber: o?.order_number ?? "Order",
          loadNumber: l.load_number,
          customer: o?.customer_name ?? "",
          start: l.start_time,
          end: l.end_time,
          truck: a ? trucks.get(a.truck_id) ?? "Truck" : null,
          trailer: a?.trailer_id ? trailers.get(a.trailer_id) ?? null : null,
          driver: a ? drivers.get(a.driver_id) ?? "Driver" : null,
          coverage: coverage[l.id],
          ticketIn: ticketLoads.has(l.id),
        };
      });
  })());
}

/** Urgent items (priority 1) of the Command Center queue, most urgent and oldest first. */
export const TODAY_LIST_LIMIT = 50;
export async function loadTodayQueue(access: Access, which: "urgent" | "tickets"): Promise<Shown<{ total: number; items: ExceptionItem[] }>> {
  const { ops } = await scope(access);
  if (!ops) return null;
  const [loaded, off] = await Promise.all([
    loadQueue(which === "urgent" ? { page: 1, limit: TODAY_LIST_LIMIT } : { kind: "ticket_review", page: 1, limit: TODAY_LIST_LIMIT }),
    getModulesOff(),
  ]);
  if (!loaded.ok) return loaded;
  // Items of switched-off workflow modules are left out, as on the Command Center (MOD1).
  const q = off.length ? { ok: true as const, data: itemsForModules(loaded.data, off) } : loaded;
  if (which === "tickets") return { ok: true, data: { total: q.data.total, items: q.data.items } };
  const urgent = q.data.items.filter((i) => i.priority === 1);
  return { ok: true, data: { total: urgent.length, items: urgent } };
}

/** Driver reports not resolved (open or acknowledged), the same reports as the Command Center's figure. */
export async function loadTodayReports(access: Access): Promise<Shown<FieldReportRow[]>> {
  // Reports are readable with field_reports.view (row-level security); without it the list would look falsely empty.
  if (!can(access, "field_reports.view")) return null;
  return settle(listFieldReports("unresolved").then((r) => r.rows));
}

export async function loadTodayFleet(access: Access): Promise<Shown<FleetToday>> {
  if (!can(access, "fleet.view")) return null;
  return settle(fleetOverview({ shop: can(access, "maintenance.view") ? "maintenance" : can(access, "dispatch.view") ? "dispatch" : null }));
}
