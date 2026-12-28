import { TickChecklistStep } from "@/components/getting-started/getting-started-card";
import { checklistStorageKey } from "@/lib/getting-started";
import { missingPreTrips } from "@/server/data/inspections";
import Link from "next/link";
import { DispatchBoard, type CrewSuggestion } from "@/components/dispatch/dispatch-board";
import { DispatchTimeline } from "@/components/dispatch/dispatch-timeline";
import { RouteViews, type RouteView } from "@/components/routing/route-views";
import { UrgentOrders } from "@/components/dispatch/urgent-orders";
import { NeedsScheduling } from "@/components/dispatch/needs-scheduling";
import { SmartDispatch } from "@/components/dispatch/smart-dispatch";
import { getSmartDispatchPlan } from "@/server/data/smart-dispatch";
import { ReturnLink } from "@/components/ui/return-link";
import { ButtonLink } from "@/components/ui/button";
import { CalendarClock, CalendarRange, GanttChart, MapPinned, Plus, Route, Sparkles, Truck, Users } from "lucide-react";
import { creditHolds, holdSummary } from "@/server/credit";
import { createClient } from "@/server/supabase/server";
import { cn } from "@/lib/cn";
import { listOpenUrgencies } from "@/server/data/urgency";
import { PageHeader } from "@/components/ui/page-header";
import { addDays, formatDate, formatDateLong, isIsoDate } from "@/lib/dates";
import { formatTime } from "@/lib/orders/schedule";
import { can, canCreateOrders } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { unitsBackFromShop } from "@/server/data/fleet";
import { BackFromShopPrompt } from "@/components/fleet/shop-decisions";
import { getDispatchDay, listUnscheduledOrders } from "@/server/data/dispatch";
import { facesForDrivers } from "@/server/data/faces";
import { baseOptions, parseBaseFilter } from "@/server/data/bases";
import { businessToday } from "@/server/data/settings";
import { loadTruckHealth } from "@/server/data/truck-health";
import { loadSiteWeather } from "@/server/weather";
import { getWords } from "@/server/industry";
import { loadDayRestrictions } from "./day-restrictions";
import { creditHoldSentence } from "@/lib/dispatch/board";
import { rolesPhrase } from "@/lib/permission-words";
import { rolesWith } from "@/server/permission-holders";
import { closedDaysOrEmpty } from "@/server/data/closed-days";
import { closedDayLabels, type ClosedDay } from "@/lib/closed-days";
import { ClosedDayBanner } from "@/components/dispatch/closed-day-banner";
import { openLateNotes, runLateCheck, tripEstimates } from "@/server/data/trip-times";

export const metadata = { title: "Dispatch" };

// Dispatch and the Route Planner are one page (owner 2026-10-26): the board, the day as a timeline, each truck's
// route, planning a route and the saved locations. /route-planner redirects here.
const VIEWS = [
  { key: "board", label: "Board", icon: CalendarRange },
  { key: "timeline", label: "Timeline", icon: GanttChart },
  { key: "routes", label: "Routes", icon: Route },
  { key: "plan", label: "Plan a route", icon: Sparkles },
  { key: "locations", label: "Locations", icon: MapPinned },
] as const;
type View = (typeof VIEWS)[number]["key"];

function ViewTabs({ view, date }: { view: View; date: string }) {
  return (
    <nav aria-label="Dispatch views" className="mb-5 flex gap-1 overflow-x-auto rounded-panel border border-line/70 bg-card p-1 shadow-card sm:inline-flex">
      {VIEWS.map((v) => {
        const href = v.key === "board" ? `/dispatch?date=${date}` : v.key === "plan" || v.key === "locations" ? `/dispatch?view=${v.key}` : `/dispatch?view=${v.key}&date=${date}`;
        const Icon = v.icon;
        return (
          <Link key={v.key} href={href} aria-current={view === v.key ? "page" : undefined}
            className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 pointer-coarse:min-h-11 text-sm font-semibold", view === v.key ? "bg-strong text-white" : "text-muted hover:bg-surface hover:text-ink")}>
            <Icon className="size-4" aria-hidden /> {v.label}
          </Link>
        );
      })}
    </nav>
  );
}

/**
 * Each urgent order's active assignments, as "Truck 101 · Daniel Ruiz (load 1, Nov 15, 8:00 AM)", and how many of its
 * planned loads still have no truck (so the card can say when every load is covered).
 */
async function loadUrgentCrews(orderIds: string[]): Promise<{ crews: Record<string, string[]>; open: Record<string, number> }> {
  const supabase = await createClient();
  const [{ data, error }, planned] = await Promise.all([
    supabase
      .from("dispatch_assignments")
      .select("order_id, load_id, truck_id, driver_id, order_loads(load_number, load_date, start_time)")
      .eq("status", "active")
      .in("order_id", orderIds),
    supabase.from("order_loads").select("id, order_id").eq("status", "planned").in("order_id", orderIds),
  ]);
  if (error || !data?.length) return { crews: {}, open: {} };
  const covered = new Set((data as Array<{ load_id: string }>).map((a) => a.load_id));
  const open: Record<string, number> = {};
  if (!planned.error) for (const l of (planned.data ?? []) as Array<{ id: string; order_id: string }>) open[l.order_id] = (open[l.order_id] ?? 0) + (covered.has(l.id) ? 0 : 1);
  type Row = { order_id: string; truck_id: string; driver_id: string; order_loads: { load_number: number; load_date: string; start_time: string } | null };
  const rows = data as unknown as Row[];
  const [trucks, drivers] = await Promise.all([
    supabase.from("trucks").select("id, unit_number").in("id", [...new Set(rows.map((r) => r.truck_id))]),
    supabase.from("driver_list").select("id, display_name").in("id", [...new Set(rows.map((r) => r.driver_id))]),
  ]);
  const truck = new Map(((trucks.data ?? []) as Array<{ id: string; unit_number: string }>).map((t) => [t.id, t.unit_number]));
  const driver = new Map(((drivers.data ?? []) as Array<{ id: string; display_name: string }>).map((d) => [d.id, d.display_name]));
  const out: Record<string, string[]> = {};
  for (const r of rows.sort((a, b) => `${a.order_loads?.load_date}${a.order_loads?.start_time}`.localeCompare(`${b.order_loads?.load_date}${b.order_loads?.start_time}`))) {
    const l = r.order_loads;
    const when = l ? ` (load ${l.load_number}, ${formatDate(l.load_date)}, ${formatTime(l.start_time)})` : "";
    (out[r.order_id] ??= []).push(`Truck ${truck.get(r.truck_id) ?? "?"} · ${driver.get(r.driver_id) ?? "driver"}${when}`);
  }
  return { crews: out, open };
}

export default async function DispatchPage({ searchParams }: { searchParams: Promise<{ date?: string; load?: string; back?: string; horizon?: string; base?: string; view?: string; truck?: string; route?: string }> }) {
  const access = await requirePagePermission("dispatch.view");
  const sp = await searchParams;
  const { date: param, load, back, horizon: h, base: baseParam } = sp;
  const view: View = VIEWS.some((v) => v.key === sp.view) ? (sp.view as View) : "board";
  const boardViews = !(view === "routes" || view === "plan" || view === "locations");
  const [{ today, timezone }, hired, bases] = await Promise.all([
    businessToday(),
    // Hired trucks (B83) is an add-on: its link shows only where the platform owner switched it on.
    (await createClient()).rpc("hired_trucks_enabled").then((r) => r.data === true, () => false),
    // The base filter applies only where the company has bases to choose from (and the bases update is installed).
    boardViews ? baseOptions() : Promise.resolve([] as Awaited<ReturnType<typeof baseOptions>>),
  ]);
  const date = param && isIsoDate(param) ? param : today;
  const header = (description: string) => (
    <>
      <ReturnLink back={back} />
      <PageHeader
        title="Dispatch"
        description={description}
        actions={
          <div className="flex flex-wrap gap-2">
            {/* A later day on the board is the day planned (up to 14 days ahead); from today, Plan the day opens tomorrow. */}
            <ButtonLink href={`/dispatch/plan?${date > today && date <= addDays(today, 14) ? `date=${date}&` : ""}back=${encodeURIComponent(`/dispatch?date=${date}`)}`} icon={<Sparkles className="size-4" />}>Plan the day</ButtonLink>
            {/* Dispatchers take phoned-in orders too (owner 2026-11-09): the new order asks for delivery on the shown day. */}
            {canCreateOrders(access) && <ButtonLink href={`/orders/new?date=${date}`} variant="secondary" icon={<Plus className="size-4" />}>New order</ButtonLink>}
            <ButtonLink href={`/dispatch/resources?date=${date}`} variant="secondary" icon={<Users className="size-4" />}>Driver &amp; truck availability</ButtonLink>
            {hired && <ButtonLink href="/hired-trucks" variant="secondary" icon={<Truck className="size-4" />}>Hired trucks</ButtonLink>}
          </div>
        }
      />
      <ViewTabs view={view} date={date} />
    </>
  );

  if (view === "routes" || view === "plan" || view === "locations") {
    return (
      <>
        {header(view === "routes" ? "Each truck's day as a route, read from the board." : view === "plan" ? `Plan truck routes between your ${(await getWords()).places}. Plans here never assign a load.` : `The places your trucks use: ${(await getWords()).places}.`)}
        <RouteViews access={access} view={view as RouteView} sp={{ truck: sp.truck, route: sp.route }} date={date} />
      </>
    );
  }
  // Today first (walkthrough D6): Smart Dispatch covers today and stays folded to one line unless a period was picked.
  const horizon = [1, 3, 7].includes(Number(h)) ? Number(h) : 1;
  const smartOpen = h !== undefined && [1, 3, 7].includes(Number(h));
  const base = bases.length > 1 ? parseBaseFilter(baseParam) : null;
  // Smart Dispatch follows the day the board shows (dispatcher walkthrough 2026-11-29); a past day shows from today.
  const smartFrom = date > today ? date : today;
  const [day, urgent, unscheduled, smart, health, weather, restrictions, noPreTrip, backFromShop, closedDays] = await Promise.all([
    getDispatchDay(date, base),
    listOpenUrgencies(),
    view === "board" ? listUnscheduledOrders() : Promise.resolve([]),
    // Three days at least, as before, so the board keeps its suggested crews on the next days; the panel shows `horizon`.
    view !== "board" ? Promise.resolve({ error: "" }) : getSmartDispatchPlan(smartFrom, Math.max(horizon, 3)).catch((e: unknown) => {
      // Details go to the server log; the board shows a plain message (no table or query names).
      console.error("Smart Dispatch failed", e);
      return { error: "Smart Dispatch suggestions are unavailable right now. The board below still works; try again in a moment." };
    }),
    // Truck health (B93) beside each truck; never blocks, and left out if it cannot be read.
    view === "board" ? loadTruckHealth().catch(() => null) : Promise.resolve(null),
    // Weather at this day's job sites (B92); a demo reads a sample forecast (DEMO_TENANTS §2).
    view === "board" ? loadSiteWeather(today, Boolean(access.isDemo)).catch(() => null) : Promise.resolve(null),
    // The shown date's shop visits, reports, documents, time off and shifts (B1): the assign window and the truck and
    // driver lists show them before the server refuses. Never blocks the board.
    view === "board" ? loadDayRestrictions(date).catch(() => null) : Promise.resolve(null),
    // Inspections (B132): today's working trucks without a pre-trip; flagged, never blocking. [] before the update.
    view === "board" && date === today ? missingPreTrips().catch(() => []) : Promise.resolve([]),
    // Trucks and trailers a person parked whose shop work is all done (MD1): "Put it back in service?". [] before the update.
    view === "board" && can(access, "fleet.view") ? unitsBackFromShop() : Promise.resolve([]),
    // Closed days (CD1): the shown day's closure above the board, and the date fields of the load and scheduling forms.
    closedDaysOrEmpty(date < today ? date : today, addDays(date > today ? date : today, 400)),
  ]);
  const closedHere: ClosedDay[] = closedDays.filter((c) => c.day === date);
  // Suggested crew on each unassigned load (B136, owner 2026-11-04): Smart Dispatch's first proposal for loads on this
  // day; the dispatcher's click (after the hours confirmation) assigns through the same checks as Approve.
  const suggestions: Record<string, CrewSuggestion> = {};
  if (!("error" in smart) && can(access, "dispatch.edit")) {
    for (const p of smart.plans) {
      if (p.proposal && p.load.load_date === date) {
        const c = p.proposal;
        suggestions[p.load.id] = { truckId: c.truckId, truckLabel: c.truckLabel, trailerId: c.trailerId ?? null, trailerLabel: c.trailerLabel ?? null, driverId: c.driverId, driverLabel: c.driverLabel };
      }
    }
  }
  const dayOrders = day.orders as Array<{ id: string; customer_id?: string | null }>;
  const [faces, holds, urgentCrews, tripTimes, lateNotes] = await Promise.all([
    // Faces for every driver on the board or in a proposal (larger fleets: put a face to a name).
    facesForDrivers(day.drivers.map((d) => d.id)),
    // Credit holds (B128) for this day's customers: a badge on their orders (assigning asks for a reason).
    creditHolds([...new Set(dayOrders.map((o) => o.customer_id).filter((c): c is string => Boolean(c)))]),
    // The urgent orders' trucks and drivers already on the board (walkthrough D7), so the card says it and offers
    // "Mark truck assigned" without leaving the board. Read with the person's session; empty when it cannot be read.
    urgent?.length ? loadUrgentCrews(urgent.map((u) => u.order_id)).catch(() => ({ crews: {}, open: {} })) : Promise.resolve({ crews: {}, open: {} }),
    // Learned trip times (CYC1): the typical round trip of each order's pit and job site, an estimate, labelled.
    view === "board" ? tripEstimates(dayOrders.map((o) => o.id)).catch(() => ({})) : Promise.resolve({}),
    // Running-late notes (CYC1): the check runs first (throttled in the database), then the open notes for the day's loads.
    view === "board" ? runLateCheck().then(() => openLateNotes(day.loads.map((l) => l.id))).catch(() => ({})) : Promise.resolve({}),
  ]);
  const creditHoldByOrder = Object.fromEntries(dayOrders.flatMap((o) => { const h = o.customer_id ? holds.get(o.customer_id) : undefined; return h ? [[o.id, creditHoldSentence(`${h.name} is ${holdSummary(h)}`)]] : []; }));
  // Smart Dispatch's panel covers today through the chosen period (the plans above may reach further for the board).
  const smartTo = addDays(smartFrom, horizon - 1);
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
  const description = `${weekday}, ${formatDateLong(date)}${date === today ? ", today" : ""}. Plan loads for scheduled orders and assign a truck, trailer and driver to each.`;

  if (view === "timeline") {
    const parts = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timezone }).formatToParts(new Date());
    const nowMinutes = date === today ? Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value) : null;
    return (
      <>
        {header(description)}
        {urgent !== null && <UrgentOrders items={urgent} canAcknowledge={can(access, "dispatch.edit")} timezone={timezone} back={`/dispatch?view=timeline&date=${date}`} now={new Date().toISOString()} assignments={urgentCrews.crews} openLoads={urgentCrews.open} />}
        <DispatchTimeline day={day} faces={faces} urgentOrderIds={urgent?.map((u) => u.order_id) ?? []} nowMinutes={nowMinutes} />
      </>
    );
  }

  return (
    <>
      {header(description)}
      {/* Getting started: "Open tomorrow's plan" also ticks when the board is opened on tomorrow. */}
      {date === addDays(today, 1) && access.companyId && <TickChecklistStep storageKey={checklistStorageKey(access.companyId, access.userId)} step="plan" />}
      {urgent === null ? (
        <p role="alert" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm">Urgent orders could not be loaded. Check the Command Center before planning.</p>
      ) : (
        <UrgentOrders items={urgent} canAcknowledge={can(access, "dispatch.edit")} timezone={timezone} back={`/dispatch?date=${date}`} now={new Date().toISOString()} assignments={urgentCrews.crews} openLoads={urgentCrews.open} />
      )}
      {/* The day's loads come right after urgent orders (walkthrough D6): Smart Dispatch is one line until opened, and the
          orders waiting for a date are listed under the board, with a one-line pointer here. */}
      {"error" in smart ? (
        <p role="alert" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm">{smart.error}</p>
      ) : (
        <SmartDispatch plans={smart.plans.filter((p) => p.load.load_date <= smartTo)} from={smart.from} to={smartTo} horizon={horizon} today={today} canEdit={can(access, "dispatch.edit")} timezone={timezone} back={`/dispatch?date=${date}`} faces={faces}
          hoursLink={can(access, "fleet.view")} approvers={can(access, "dispatch.edit") ? undefined : rolesPhrase(await rolesWith("dispatch.edit"))} defaultOpen={smartOpen} />
      )}
      {unscheduled !== null && unscheduled.length > 0 && (
        <p className="mb-4 flex flex-wrap items-center gap-x-2 rounded-panel border border-amber-300 bg-card px-4 py-2 text-sm">
          <CalendarClock className="size-4 text-amber-600" aria-hidden />
          <span className="font-semibold text-ink">{unscheduled.length} confirmed order{unscheduled.length === 1 ? "" : "s"} without a delivery date.</span>
          <a href="#needs-scheduling" className="font-semibold text-brand-fg underline">Schedule {unscheduled.length === 1 ? "it" : "them"} below the board</a>
        </p>
      )}
      <div data-guide="dispatch-board">
        {(() => {
          const onDay = weather?.alerts.filter((a) => a.day === date) ?? [];
          return onDay.length ? (
            <section aria-label="Weather at job sites" className="mb-4 rounded-panel border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
              <p className="font-semibold">Weather at job sites{weather?.sample ? " (sample forecast, demo)" : ""}</p>
              <ul className="mt-1 space-y-0.5">
                {onDay.map((a) => <li key={a.siteId}>{a.hazards.map((h) => h.label).join(" · ")} at {a.site} · {a.loads} load{a.loads === 1 ? "" : "s"} ({a.orders.join(", ")})</li>)}
              </ul>
            </section>
          ) : null;
        })()}
        {closedHere.length > 0 && (
          <ClosedDayBanner closures={closedHere} canKeep={can(access, "dispatch.closed_days")} keepers={can(access, "dispatch.closed_days") ? undefined : rolesPhrase(await rolesWith("dispatch.closed_days"))} />
        )}
        <BackFromShopPrompt units={backFromShop} canReturn={can(access, "fleet.service") || can(access, "fleet.edit") || can(access, "maintenance.manage")} />
        {noPreTrip.length > 0 && (
          <p role="status" className="mb-4 rounded-panel border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
            <span className="font-semibold">No pre-trip inspection yet:</span> {noPreTrip.map((t) => `Truck ${t.unit}`).join(", ")}. They can still run; remind the driver. <Link href="/fleet/inspections" className="font-semibold underline">Inspections</Link>
          </p>
        )}
        <DispatchBoard tripTimes={tripTimes} lateNotes={lateNotes} enterLabel={(await getWords()).enter} day={day} restrictions={restrictions} suggestions={suggestions} creditHolds={creditHoldByOrder} health={Object.fromEntries((health?.rows ?? []).filter((r) => r.level !== "good").map((r) => [r.truck_id, { level: r.level as "watch" | "at_risk", reasons: r.reasons }]))} bases={bases} faces={faces} urgentOrderIds={urgent?.map((u) => u.order_id) ?? []} canEdit={can(access, "dispatch.edit")} canEnterTickets={can(access, "tickets.edit")} hoursLink={can(access, "fleet.view")} focusLoadId={load && /^[0-9a-f-]{36}$/i.test(load) ? load : null} closedDays={closedDays} now={new Date().toISOString()} />
      </div>
      <div className="mt-5">
        {unscheduled === null ? (
          <p role="alert" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm">Orders waiting for a delivery date could not be loaded.</p>
        ) : (
          <NeedsScheduling items={unscheduled} closedDays={closedDayLabels(closedDays)} canSchedule={can(access, "orders.schedule")} today={today} back={`/dispatch?date=${date}`} schedulers={can(access, "orders.schedule") ? undefined : rolesPhrase(await rolesWith("orders.schedule"))} />
        )}
      </div>
    </>
  );
}
