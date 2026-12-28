"use client";

import Link from "next/link";
import type { BaseOption } from "@/components/bases/base-field";
import { DateInput } from "@/components/ui/date-input";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CalendarDays, ChevronLeft, ChevronRight, Clock, CopyCheck, GripVertical, Keyboard, Lock, MapPin, Navigation, Pencil, Plus, Truck, XCircle } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import type { Face } from "@/server/data/faces";
import { toast } from "sonner";
import { Badge, OrderStatusBadge, SampleBadge, UrgentPill } from "@/components/ui/badge";
import { Button, buttonClasses } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Field, FormError, Input, Select, Textarea } from "@/components/ui/form";
import { EmptyState } from "@/components/ui/states";
import { cn } from "@/lib/cn";
import { formatDate, formatDateTime } from "@/lib/dates";
import { assignmentProblem, bookingsFor, checkFirst, combinationCheck, DEFAULT_LOAD_GAP_MINUTES, defaultLoadTimes, driverDayChecks, MAX_LOADS_AT_ONCE, staggeredLoadTimes, driverState, partNotesOf, proposePreviousCrews, reportedUnsafe, shopWorkOn, shiftDate, trailerState, truckState, type ActiveAssignment, type DayContext, type DayRestrictions, type EquipmentProblem, type Interval, type ResourceState } from "@/lib/dispatch/board";
import { shiftProblem } from "@/lib/dispatch/smart";
import { BulkAssignDialog, CopyCrewsDialog, ShortcutsDialog } from "./fast-dispatch";
import { OrderRoutePanel } from "./order-route-panel";
import { ReleaseTruckButton, TruckDayDialog, releasedText } from "./truck-day";
import { driverChecks, eligibilityMessage } from "@/lib/fleet/eligibility";
import { TRAILER_TYPE_LABELS, TRUCK_TYPE_LABELS, trimNumber } from "@/lib/fleet/labels";
import { formatTime } from "@/lib/orders/schedule";
import type { AssignmentRow, DispatchDay, OrderLoadRow } from "@/server/data/dispatch";
import type { OrderListRow } from "@/server/data/types";
import { TicketStatusBadge } from "@/components/tickets/ticket-badge";
import { approveRecommendation, assignLoad, cancelAssignment, cancelLoad, saveLoad } from "@/app/(app)/dispatch/actions";
import { HOS_CONFIRMATION } from "@/lib/hos";
import { HoursLink } from "./hours-link";
import { ClosedDayPrompt, useClosedDay } from "@/components/ui/closed-day-prompt";
import { closedDayLabels, type ClosedDay } from "@/lib/closed-days";
import { formatUnitQuantity } from "@/lib/units";
import { durationLabel as durationText, estimateLabel, expectedBackTime, tripSentence, type LateNote, type TripTimes } from "@/lib/dispatch/trip-times";

const DISPATCHABLE = ["scheduled", "dispatched", "in_progress", "partially_completed"];
/** Drag payload type for drivers and trucks dragged onto a load (B85). */
const DRAG_TYPE = "application/x-taviron-resource";

interface Lookup {
  loads: Map<string, OrderLoadRow>;
  orders: Map<string, OrderListRow>;
  trucks: Map<string, DispatchDay["trucks"][number]>;
  trailers: Map<string, DispatchDay["trailers"][number]>;
  drivers: Map<string, DispatchDay["drivers"][number]>;
  /** Driver pictures by driver id (initials when missing). */
  faces: Record<string, Face>;
  /** The shown date's shop visits, reports, documents, time off and shifts (B1); null when they could not be read. */
  restrictions: DayRestrictions | null;
}

/** Smart Dispatch's first proposal for an unassigned load (B136): one click, then the hours confirmation, assigns it. */
export interface CrewSuggestion { truckId: string; truckLabel: string; trailerId: string | null; trailerLabel: string | null; driverId: string; driverLabel: string }

const timeRange = (l: Pick<OrderLoadRow, "start_time" | "end_time">) => `${formatTime(l.start_time)} – ${formatTime(l.end_time)}`;

function describeBooking(a: ActiveAssignment, lk: Lookup) {
  const load = lk.loads.get(a.load_id);
  const order = load ? lk.orders.get(load.order_id) : undefined;
  return load ? `${timeRange(load)} · ${order?.order_number ?? "order"} load ${load.load_number}` : "another load";
}

export function DispatchBoard({ tripTimes = {}, lateNotes = {}, day, restrictions = null, enterLabel = "Enter delivery ticket", suggestions = {}, canEdit, canEnterTickets = false, focusLoadId = null, bases = [], faces = {}, urgentOrderIds = [], health = {}, creditHolds = {}, hoursLink = false, closedDays = [], now = null }: { /** Learned trip times (CYC1) by order id: an estimate line on the order and each load. */ tripTimes?: Record<string, TripTimes>; /** Open running-late notes (CYC1) by load id: quiet, never blocking. */ lateNotes?: Record<string, LateNote[]>; /** When the page was read (ISO): loads that have ended are not counted as needing a truck, as on the Command Center. */ now?: string | null; /** The company's closed days (CD1): the date fields say so; the database refuses work on them. */ closedDays?: ClosedDay[]; /** The viewer may open Fleet → Locations and hours: the hours confirmation links to it. */ hoursLink?: boolean; day: DispatchDay; /** The shown date's restrictions (B1): shop, reports, documents, time off, shifts. */ restrictions?: DayRestrictions | null; /** "Enter delivery ticket" in the company's words ("Enter BOL" for freight). */ enterLabel?: string; /** Suggested crew per load id (B136). */ suggestions?: Record<string, CrewSuggestion>; /** Credit holds (B128) by order id: a badge on the order; assigning asks for a reason. */ creditHolds?: Record<string, string>; /** Truck health (B93) by truck id: shown beside the truck, never blocks. */ health?: Record<string, { level: "watch" | "at_risk"; reasons: string[] }>; canEdit: boolean; canEnterTickets?: boolean; focusLoadId?: string | null; /** Active bases; the base filter shows only with two or more. */ bases?: BaseOption[]; faces?: Record<string, Face>; /** Orders with an open urgent flag: their cards get the red edge. */ urgentOrderIds?: string[] }) {
  const router = useRouter();
  // Opened from the command center: bring the affected load into view.
  useEffect(() => {
    if (focusLoadId) document.getElementById(`load-${focusLoadId}`)?.scrollIntoView({ block: "center" });
  }, [focusLoadId]);
  const [loadDialog, setLoadDialog] = useState<{ order: OrderListRow; load: OrderLoadRow | null } | null>(null);
  // Truck-day orders (UX11): "Add trucks" plans N trucks for the day instead of one load.
  const [truckDialog, setTruckDialog] = useState<OrderListRow | null>(null);
  const truckDay = useMemo(() => new Set(day.truckDayOrderIds ?? []), [day.truckDayOrderIds]);
  const [suggest, setSuggest] = useState<{ load: OrderLoadRow; s: CrewSuggestion } | null>(null);
  const [assignDialog, setAssignDialog] = useState<{ load: OrderLoadRow; current: AssignmentRow | null; initial?: { truckId?: string; trailerId?: string; driverId?: string }; step?: string } | null>(null);
  // "Move this truck's loads": the loads of a truck that cannot run that day, reassigned one at a time in the assign
  // window (the dispatcher picks and confirms each; nothing moves on its own).
  const [moveQueue, setMoveQueue] = useState<{ truck: string; loadIds: string[]; total: number } | null>(null);
  // Faster dispatching (B85): selected open loads, the batch dialogs and the shortcuts list.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  // "Same crew for the other loads" (B136, owner 2026-11-04: occasionally the whole order goes to one crew).
  const [sameCrew, setSameCrew] = useState<{ loads: OrderLoadRow[]; crew: { truckId: string; trailerId: string | null; driverId: string } } | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // The order whose route shows beside the board (owner 2026-10-26: Dispatch and the Route Planner on one page).
  const [routeOrder, setRouteOrder] = useState<string | null>(null);
  const closeRoute = useCallback(() => setRouteOrder(null), []);
  const [cancelTarget, setCancelTarget] = useState<{ kind: "assignment" | "load"; id: string; orderId: string; title: string } | null>(null);
  const [reason, setReason] = useState("");

  const lk: Lookup = useMemo(
    () => ({
      loads: new Map(day.loads.map((l) => [l.id, l])),
      orders: new Map(day.orders.map((o) => [o.id, o])),
      trucks: new Map(day.trucks.map((t) => [t.id, t])),
      trailers: new Map(day.trailers.map((t) => [t.id, t])),
      drivers: new Map(day.drivers.map((d) => [d.id, d])),
      faces,
      restrictions,
    }),
    [day, faces, restrictions],
  );
  const active = day.assignments.filter((a) => a.status === "active");
  const activeByLoad = new Map(active.map((a) => [a.load_id, a]));
  const plannedLoads = day.loads.filter((l) => l.status === "planned");
  const assignedCount = plannedLoads.filter((l) => activeByLoad.has(l.id)).length;
  // Loads with a live delivery ticket keep their truck and driver (RL1, owner 2026-11-12): the database refuses to
  // change them, so the board offers no reassigning, drop or batch for them and says why on the load.
  const ticketed = new Set(day.tickets.map((t) => t.load_id));
  // Loads still to run whose truck or trailer cannot run that day (the shared readiness rule, as the Command Center's
  // Assignment problems): marked on the load in critical red instead of a green "Assigned".
  const problems = new Map<string, EquipmentProblem>();
  for (const l of plannedLoads) {
    const a = activeByLoad.get(l.id);
    if (!a || l.load_date < day.today) continue;
    // A delivered, ticketed load is not moved; a truck-for-the-day slot still runs, so its problem stays shown.
    if (ticketed.has(l.id) && !truckDay.has(l.order_id)) continue;
    const p = assignmentProblem(a, lk, l.load_date, day.today, lk.restrictions);
    if (p) problems.set(l.id, p);
  }
  /** Open the assign window for the next load of a "Move this truck's loads" queue (the driver and trailer stay). */
  const openMove = (queue: { truck: string; loadIds: string[]; total: number }) => {
    const id = queue.loadIds[0];
    const load = id ? lk.loads.get(id) : undefined;
    const cur = id ? activeByLoad.get(id) : undefined;
    if (!load || !cur) return void setMoveQueue(null);
    setMoveQueue(queue);
    setAssignDialog({
      load, current: cur, initial: { truckId: "", trailerId: cur.trailer_id ?? undefined, driverId: cur.driver_id },
      step: `Moving truck ${queue.truck}'s loads: ${queue.total - queue.loadIds.length + 1} of ${queue.total}. Choose a truck that can run; the driver stays unless you change it.`,
    });
  };
  const refresh = () => router.refresh();
  // Day links keep the chosen base.
  const dayHref = (date: string) => `/dispatch?date=${date}${day.base ? `&base=${day.base}` : ""}`;

  // Open loads (planned, no active assignment, on an order that can be dispatched): what batches work on.
  const openLoads = plannedLoads.filter((l) => !activeByLoad.has(l.id) && !ticketed.has(l.id) && DISPATCHABLE.includes(lk.orders.get(l.order_id)?.status ?? ""));
  /** After a load is assigned: offer the same crew for the order's other open loads that day (nothing is assigned until confirmed). */
  const assignedToast = (message: string, load: OrderLoadRow, crew: { truckId: string; trailerId: string | null; driverId: string }) => {
    const others = openLoads.filter((l) => l.order_id === load.order_id && l.id !== load.id);
    if (!others.length) return void toast.success(message);
    toast.success(message, {
      duration: 10_000,
      action: { label: `Same crew for the other ${others.length === 1 ? "load" : `${others.length} loads`}`, onClick: () => setSameCrew({ loads: others, crew }) },
    });
  };
  const proposals = useMemo(() => proposePreviousCrews(openLoads, day.pastCrews ?? []), [openLoads, day.pastCrews]);
  const selectedLoads = openLoads.filter((l) => selected.has(l.id));
  // "Need a truck" counts what the Command Center's "Loads today without a truck" counts (dispatcher walkthrough
  // 2026-11-29: the board said 1 while the Command Center said 0): open loads still to run. A load that has already
  // ended without a truck is said apart (the Command Center lists it in the queue).
  const nowMs = now ? Date.parse(now) : null;
  const endedWithoutTruck = nowMs === null ? 0 : openLoads.filter((l) => Date.parse(l.ends_at) <= nowMs).length;
  const unassigned = openLoads.length - endedWithoutTruck;
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  // Dropping a driver or truck on a load opens the assign dialog with that crew filled in (the driver's usual truck,
  // the truck's usual driver, and the trailer usually paired with the truck); the dispatcher confirms.
  const onDropResource = (load: OrderLoadRow, r: { kind: "driver" | "truck"; id: string }) => {
    const truckId = r.kind === "truck" ? r.id : day.drivers.find((d) => d.id === r.id)?.primary_truck_id ?? undefined;
    const driverId = r.kind === "driver" ? r.id : day.drivers.find((d) => d.primary_truck_id === r.id)?.id;
    const trailerId = truckId ? day.trailers.find((t) => t.default_truck_id === truckId)?.id : undefined;
    setAssignDialog({ load, current: activeByLoad.get(load.id) ?? null, initial: { truckId: truckId && lk.trucks.has(truckId) ? truckId : undefined, driverId, trailerId } });
  };

  // Keyboard shortcuts, only when no field or dialog has the keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input, textarea, select, [contenteditable=true]") || t.closest("[role=dialog]"))) return;
      if (document.querySelector("[role=dialog]")) return;
      if (e.key === "ArrowLeft") router.push(dayHref(shiftDate(day.date, -1)));
      else if (e.key === "ArrowRight") router.push(dayHref(shiftDate(day.date, 1)));
      else if (e.key === "t" || e.key === "T") router.push(dayHref(day.today));
      else if (e.key === "?") setShortcutsOpen(true);
      else if ((e.key === "c" || e.key === "C") && canEdit && proposals.length) setCopyOpen(true);
      else if ((e.key === "a" || e.key === "A") && canEdit && selectedLoads.length) setBulkOpen(true);
      else if (e.key === "Escape") setSelected(new Set());
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="space-y-5">
      {/* Date navigation and summary */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line/70 bg-card shadow-card px-4 py-3">
        <nav aria-label="Change day" className="flex flex-wrap items-center gap-2">
          <Link href={dayHref(shiftDate(day.date, -1))} className={buttonClasses("secondary", "sm")} aria-label="Previous day">
            <ChevronLeft className="size-4" aria-hidden /> Prev
          </Link>
          <Link href={dayHref(day.today)} className={buttonClasses(day.date === day.today ? "dark" : "secondary", "sm")}>
            Today
          </Link>
          <Link href={dayHref(shiftDate(day.date, 1))} className={buttonClasses("secondary", "sm")} aria-label="Next day">
            Next <ChevronRight className="size-4" aria-hidden />
          </Link>
          <form action="/dispatch" method="get" className="flex items-center gap-2">
            <label htmlFor="board-date" className="sr-only">Go to date</label>
            <DateInput id="board-date" name="date" defaultValue={day.date} className="h-9 w-40" />
            {bases.length > 1 && (
              <>
                <label htmlFor="board-base" className="sr-only">Dispatch base</label>
                <Select id="board-base" name="base" defaultValue={day.base ?? ""} className="h-9 w-auto">
                  <option value="">All bases</option>
                  {bases.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </Select>
              </>
            )}
            <button type="submit" className={buttonClasses("secondary", "sm", "h-9")}>Go</button>
          </form>
        </nav>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && proposals.length > 0 && (
            <Button size="sm" variant="secondary" icon={<CopyCheck className="size-4" />} onClick={() => setCopyOpen(true)}>
              Copy previous crew ({proposals.length})
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<Keyboard className="size-4" />} onClick={() => setShortcutsOpen(true)} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" />
        </div>
      </div>

      {/* The day at a glance (owner's references 2026-10-27): the figures first, coverage as a bar. */}
      <dl aria-label="Day summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { label: "Orders", value: day.orders.length },
          { label: "Loads", value: plannedLoads.length },
          { label: "Assigned", value: assignedCount },
          { label: "Need a truck", value: unassigned, warn: unassigned > 0 },
        ].map((f) => (
          <div key={f.label} className="rounded-panel bg-card px-4 py-3.5 shadow-card ring-1 ring-line/60">
            <dt className="text-sm font-medium text-muted">{f.label}</dt>
            <dd className={cn("mt-1 text-[1.75rem] leading-none font-semibold tracking-[-0.03em] tabular", f.warn ? "text-amber-700" : "text-ink")}>{f.value}</dd>
            {f.label === "Assigned" && plannedLoads.length > 0 && (
              <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-ink/[0.07]" aria-hidden>
                <div className="h-full rounded-full bg-brand" style={{ width: `${Math.round((assignedCount / plannedLoads.length) * 100)}%` }} />
              </div>
            )}
            {f.label === "Need a truck" && endedWithoutTruck > 0 && (
              <dd className="mt-1.5 text-xs font-semibold text-amber-800">{endedWithoutTruck} already ended without a truck: assign or cancel {endedWithoutTruck === 1 ? "it" : "them"}</dd>
            )}
            {f.label === "Assigned" && problems.size > 0 && (
              <dd className="mt-1.5 text-xs font-semibold text-critical">{problems.size} on a truck or trailer that cannot run</dd>
            )}
          </div>
        ))}
      </dl>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        {/* Orders and loads */}
        <div className="space-y-4 xl:col-span-2">
          {day.orders.length === 0 ? (
            <Card>
              <EmptyState
                icon={<CalendarDays className="size-6" />}
                title="No orders scheduled for this day"
                description={
                  <>
                    Orders appear here when their scheduled dates include {formatDate(day.date)}. Schedule an order from its page, or browse{" "}
                    <Link href="/orders?when=unscheduled" className="underline">orders not scheduled yet</Link>.
                  </>
                }
              />
            </Card>
          ) : (
            day.orders.map((o) => (
              <OrderCard
                key={o.id}
                enterLabel={enterLabel}
                order={o}
                urgent={urgentOrderIds.includes(o.id)}
                creditHold={creditHolds[o.id] ?? null}
                trip={tripTimes[o.id] ?? null}
                lateNotes={lateNotes}
                problems={problems}
                stopsRoute={day.routes?.[o.id] ?? null}
                routeOpen={routeOrder === o.id}
                onRoute={() => setRouteOrder((cur) => (cur === o.id ? null : o.id))}
                selected={selected}
                onToggle={toggle}
                onDropResource={onDropResource}
                date={day.date}
                loads={day.loads.filter((l) => l.order_id === o.id)}
                assignments={day.assignments}
                tickets={day.tickets}
                today={day.today}
                canEnterTickets={canEnterTickets}
                focusLoadId={focusLoadId}
                lk={lk}
                canEdit={canEdit}
                truckDay={truckDay.has(o.id)}
                timeZone={day.timezone}
                onAddLoad={() => (truckDay.has(o.id) ? setTruckDialog(o) : setLoadDialog({ order: o, load: null }))}
                onEditLoad={(load) => setLoadDialog({ order: o, load })}
                onAssign={(load) => setAssignDialog({ load, current: activeByLoad.get(load.id) ?? null })}
                suggestions={suggestions}
                onSuggest={(load, sug) => setSuggest({ load, s: sug })}
                onUnassign={(a, load) => {
                  setReason("");
                  setCancelTarget({ kind: "assignment", id: a.id, orderId: o.id, title: `Remove the assignment from ${o.order_number} load ${load.load_number}` });
                }}
                onCancelLoad={(load) => {
                  setReason("");
                  setCancelTarget({ kind: "load", id: load.id, orderId: o.id, title: `Cancel ${o.order_number} load ${load.load_number}` });
                }}
              />
            ))
          )}
        </div>

        {/* Resources for the day, or the selected order's route in their place */}
        {routeOrder ? (
          <div>
            <OrderRoutePanel orderId={routeOrder} date={day.date} onClose={closeRoute} inline />
          </div>
        ) : (
          <ResourcePanel day={day} active={active} lk={lk} canEdit={canEdit} health={health} problems={problems} ticketed={ticketed}
            onMove={(truck, loadIds) => openMove({ truck, loadIds, total: loadIds.length })} />
        )}
      </div>

      {truckDialog && (
        <TruckDayDialog
          order={truckDialog}
          date={day.date}
          closedDays={closedDayLabels(closedDays, truckDialog.base_id ?? null)}
          onClose={() => setTruckDialog(null)}
          onSaved={(m) => {
            setTruckDialog(null);
            toast.success(m);
            refresh();
          }}
        />
      )}
      {loadDialog && (
        <LoadDialog
          order={loadDialog.order}
          load={loadDialog.load}
          date={day.date}
          today={day.today}
          timeZone={day.timezone}
          units={day.units}
          closedDays={closedDays}
          start={day.loadDefaults?.[loadDialog.order.id] ?? null}
          onClose={() => setLoadDialog(null)}
          onSaved={(m) => {
            setLoadDialog(null);
            toast.success(m);
            refresh();
          }}
        />
      )}
      {assignDialog && (
        <AssignDialog
          key={assignDialog.load.id}
          load={assignDialog.load}
          current={assignDialog.current}
          initial={assignDialog.initial}
          step={assignDialog.step}
          creditHold={creditHolds[assignDialog.load.order_id] ?? null}
          day={day}
          active={active}
          lk={lk}
          onClose={() => { setAssignDialog(null); setMoveQueue(null); }}
          onSaved={(m, warnings, crew) => {
            const load = assignDialog.load;
            setAssignDialog(null);
            if (moveQueue) toast.success(m);
            else if (crew) assignedToast(m, load, crew);
            else toast.success(m);
            if (warnings.length) toast.warning(warnings.map(eligibilityMessage).join(" "));
            // Moving a truck's loads: the next one opens, until every load has a truck that can run.
            if (moveQueue) {
              const rest = moveQueue.loadIds.filter((id) => id !== load.id);
              if (rest.length) openMove({ ...moveQueue, loadIds: rest });
              else setMoveQueue(null);
            }
            refresh();
          }}
        />
      )}
      <ConfirmDialog
        open={Boolean(suggest)}
        onOpenChange={(o) => !o && setSuggest(null)}
        title="Confirm hours of service"
        description={suggest ? `Assign ${lk.orders.get(suggest.load.order_id)?.order_number ?? "this order"} load ${suggest.load.load_number} to ${suggest.s.driverLabel} with ${equipmentWords(suggest.s)}. ${HOS_CONFIRMATION}` : ""}
        confirmLabel="I checked, assign"
        onConfirm={async () => {
          if (!suggest) return;
          // On credit hold (known from the page): the assign window asks for the reason instead of a one-click assign.
          if (creditHolds[suggest.load.order_id]) {
            const { load, s: sug } = suggest;
            setSuggest(null);
            setAssignDialog({ load, current: activeByLoad.get(load.id) ?? null, initial: { truckId: sug.truckId, trailerId: sug.trailerId ?? undefined, driverId: sug.driverId } });
            return;
          }
          const { load, s: sug } = suggest;
          const r = await approveRecommendation({ loadId: load.id, truckId: sug.truckId, trailerId: sug.trailerId, driverId: sug.driverId, loadDate: load.load_date, hosConfirmed: true });
          if (!r.ok) {
            // A credit hold or a changed board needs the dispatcher: open the assign window with this crew filled in.
            setSuggest(null);
            toast.error(r.error);
            setAssignDialog({ load, current: activeByLoad.get(load.id) ?? null, initial: { truckId: sug.truckId, trailerId: sug.trailerId ?? undefined, driverId: sug.driverId } });
            return;
          }
          assignedToast(`Load ${load.load_number} assigned to ${equipmentWords(sug)} and ${sug.driverLabel}.${r.data.notice ? ` ${r.data.notice}` : ""}`, load, { truckId: sug.truckId, trailerId: sug.trailerId, driverId: sug.driverId });
          if (r.data.warnings.length) toast.warning(r.data.warnings.map(eligibilityMessage).join(" "));
          refresh();
        }}
      >
        <HoursLink show={hoursLink} />
      </ConfirmDialog>
      <ConfirmDialog
        open={Boolean(cancelTarget)}
        onOpenChange={(o) => !o && setCancelTarget(null)}
        title={cancelTarget?.title ?? ""}
        description={
          cancelTarget?.kind === "load"
            ? "The load and its assignment are canceled. History is kept on the order."
            : "The truck, trailer and driver become free for this time. History is kept on the order."
        }
        confirmLabel={cancelTarget?.kind === "load" ? "Cancel load" : "Remove assignment"}
        tone="danger"
        onConfirm={async () => {
          if (!cancelTarget) return;
          const input = { id: cancelTarget.id, orderId: cancelTarget.orderId, reason };
          const r = cancelTarget.kind === "load" ? await cancelLoad(input) : await cancelAssignment(input);
          if (!r.ok) return r.error;
          toast.success(r.message ?? "Saved");
          refresh();
        }}
      >
        <Field label="Reason" htmlFor="cancel-reason" required hint="Recorded in the order history.">
          <Input id="cancel-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Customer pushed to tomorrow" />
        </Field>
      </ConfirmDialog>

      {/* B85: the selection bar, the batch dialogs and the shortcuts list. */}
      {canEdit && selectedLoads.length > 0 && (
        <div role="region" aria-label="Selected loads" className="ui-pop fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+1rem)] z-30 mx-auto flex w-fit max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-line/70 bg-card/95 py-1.5 pr-1.5 pl-5 shadow-float backdrop-blur-md">
          <span className="text-sm font-semibold whitespace-nowrap">{selectedLoads.length} {selectedLoads.length === 1 ? "load" : "loads"} selected</span>
          <Button size="sm" icon={<Truck className="size-4" />} onClick={() => setBulkOpen(true)}>Assign selected</Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}
      {bulkOpen && (
        <BulkAssignDialog
          loads={selectedLoads}
          active={active}
          lk={lk}
          onClose={() => setBulkOpen(false)}
          onDone={() => { setBulkOpen(false); setSelected(new Set()); refresh(); }}
        />
      )}
      {sameCrew && (
        <BulkAssignDialog
          loads={sameCrew.loads}
          initial={sameCrew.crew}
          active={active}
          lk={lk}
          onClose={() => setSameCrew(null)}
          onDone={() => { setSameCrew(null); refresh(); }}
        />
      )}
      {copyOpen && (
        <CopyCrewsDialog
          proposals={proposals}
          loads={lk.loads}
          active={active}
          lk={lk}
          onClose={() => setCopyOpen(false)}
          onDone={() => { setCopyOpen(false); refresh(); }}
        />
      )}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
    </div>
  );
}

function OrderCard({
  order: o,
  urgent,
  creditHold,
  trip = null,
  lateNotes = {},
  problems,
  stopsRoute,
  routeOpen,
  onRoute,
  selected,
  onToggle,
  onDropResource,
  date,
  loads,
  assignments,
  tickets,
  today,
  canEnterTickets,
  enterLabel,
  focusLoadId,
  lk,
  canEdit,
  onAddLoad,
  onEditLoad,
  onAssign,
  suggestions,
  onSuggest,
  onUnassign,
  onCancelLoad,
  truckDay = false,
  timeZone,
}: {
  /** The order runs as trucks for the day (UX11): each load is one truck, released when its day ends. */
  truckDay?: boolean;
  timeZone?: string;
  enterLabel: string;
  order: OrderListRow;
  urgent: boolean;
  creditHold: string | null;
  /** Learned trip times for the order's pit and job site (CYC1): an estimate, labelled. */
  trip?: TripTimes | null;
  /** Open running-late notes by load id (CYC1). */
  lateNotes?: Record<string, LateNote[]>;
  /** Loads whose truck or trailer cannot run that day, by load id. */
  problems: ReadonlyMap<string, EquipmentProblem>;
  /** The order's stops as one line (MK2), shown instead of the job site. */
  stopsRoute: string | null;
  routeOpen: boolean;
  onRoute: () => void;
  selected: Set<string>;
  onToggle: (loadId: string) => void;
  onDropResource: (load: OrderLoadRow, r: { kind: "driver" | "truck"; id: string }) => void;
  date: string;
  loads: OrderLoadRow[];
  assignments: AssignmentRow[];
  tickets: DispatchDay["tickets"];
  today: string;
  canEnterTickets: boolean;
  focusLoadId: string | null;
  lk: Lookup;
  canEdit: boolean;
  onAddLoad: () => void;
  onEditLoad: (l: OrderLoadRow) => void;
  onAssign: (l: OrderLoadRow) => void;
  suggestions: Record<string, CrewSuggestion>;
  onSuggest: (l: OrderLoadRow, s: CrewSuggestion) => void;
  onUnassign: (a: AssignmentRow, l: OrderLoadRow) => void;
  onCancelLoad: (l: OrderLoadRow) => void;
}) {
  const dispatchable = DISPATCHABLE.includes(o.status);
  const outsideSchedule = !o.scheduled_start || o.scheduled_start > date || (o.scheduled_end ?? o.scheduled_start) < date;
  const site = [o.site_label || o.site_line1, o.site_city].filter(Boolean).join(", ");
  const window = o.window_start && o.window_end ? `${formatTime(o.window_start)} – ${formatTime(o.window_end)}` : null;
  const tripLine = tripSentence(trip, { start: o.window_start, end: o.window_end });
  // The load a driver or truck is being dragged over (B85 drag and drop).
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  return (
    <Card urgent={urgent} className={cn(routeOpen && !urgent && "ring-2 ring-strong")}>
      {/* Clicking the order (not its links or buttons) opens its route beside the board. */}
      <div
        className="flex cursor-pointer flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-3 sm:px-6"
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest("a, button, input, select, label")) onRoute();
        }}
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/orders/${o.id}`} className="text-lg font-black tabular hover:text-brand-fg hover:underline">{o.order_number}</Link>
            <OrderStatusBadge status={o.status} />
            {truckDay && <Badge tone="blue">Trucks for the day</Badge>}
            {urgent && <UrgentPill />}
            {creditHold && <span title={creditHold}><Badge tone="red">Credit hold</Badge></span>}
            <SampleBadge show={o.is_sample} />
            {outsideSchedule && <Badge tone="amber">Outside the order&apos;s scheduled dates</Badge>}
          </div>
          <p className="font-semibold">{o.customer_name}{o.project_name ? <span className="font-normal text-muted"> · {o.project_name}</span> : null}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
            {stopsRoute ? (
              <span className="inline-flex items-center gap-1"><MapPin className="size-3.5" aria-hidden /> <span className="sr-only">Stops: </span>{stopsRoute}</span>
            ) : site ? (
              <span className="inline-flex items-center gap-1"><MapPin className="size-3.5" aria-hidden /> {site}</span>
            ) : null}
            {window && (
              <span className="inline-flex items-center gap-1"><Clock className="size-3.5" aria-hidden /> Window {window}</span>
            )}
            {o.customer_po && <span>PO {o.customer_po}</span>}
            {o.contact_name && <span>{o.contact_name}</span>}
          </div>
          {o.material_summary && <p className="text-sm">{o.material_summary}</p>}
          {tripLine && <p className="text-sm text-muted" data-testid="trip-estimate">{tripLine}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={routeOpen ? "dark" : "secondary"} icon={<Navigation className="size-4" />} onClick={onRoute} aria-pressed={routeOpen} aria-label={`Route for ${o.order_number}`}>
            Route
          </Button>
          {canEdit && dispatchable && (
            <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={onAddLoad}>
              {truckDay ? "Add trucks" : "Add load"}
            </Button>
          )}
        </div>
      </div>

      {!dispatchable && (
        <p className="border-b border-line bg-amber-50 px-5 py-2 text-sm text-amber-950 sm:px-6">
          {o.status === "confirmed"
            ? "This order is confirmed but not marked scheduled. Mark it scheduled on the order page to plan loads."
            : o.status === "on_hold"
              ? "On hold: loads cannot be assigned until the hold is released."
              : "Completed: shown for reference."}
        </p>
      )}

      {loads.length === 0 ? (
        <p className="px-5 py-4 text-sm text-muted sm:px-6">{truckDay ? `No trucks planned for this day${canEdit && dispatchable ? ". Add trucks to assign them." : "."}` : `No loads planned for this day${canEdit && dispatchable ? ". Add one to assign a truck." : "."}`}</p>
      ) : (
        <ol className="divide-y divide-line">
          {loads.map((l) => {
            const current = assignments.find((a) => a.load_id === l.id && a.status === "active") ?? null;
            const previous = assignments.filter((a) => a.load_id === l.id && a.status === "canceled");
            const canceled = l.status === "canceled";
            const loadTickets = tickets.filter((t) => t.load_id === l.id);
            // A live delivery ticket keeps the load's truck and driver (RL1): no reassigning, dropping or selecting.
            const ticketed = loadTickets.length > 0;
            const droppable = canEdit && dispatchable && !canceled && !ticketed;
            const selectable = droppable && !current && l.status === "planned";
            return (
              <li
                key={l.id}
                id={`load-${l.id}`}
                aria-current={focusLoadId === l.id ? "true" : undefined}
                className={cn(
                  "grid grid-cols-1 gap-2 px-5 py-2.5 transition-colors sm:grid-cols-12 sm:gap-3 sm:px-6",
                  canceled && "bg-surface/60 text-muted",
                  focusLoadId === l.id && "bg-amber-50 ring-2 ring-amber-400 ring-inset",
                  selected.has(l.id) && "bg-strong/[0.04]",
                  dropTarget === l.id && "bg-strong/[0.06] ring-2 ring-strong/40 ring-inset",
                )}
                aria-label={`Load ${l.load_number}`}
                onDragOver={droppable ? (e) => {
                  if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "copy";
                  if (dropTarget !== l.id) setDropTarget(l.id);
                } : undefined}
                onDragLeave={droppable ? (e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
                } : undefined}
                onDrop={droppable ? (e) => {
                  setDropTarget(null);
                  const raw = e.dataTransfer.getData(DRAG_TYPE);
                  if (!raw) return;
                  e.preventDefault();
                  try {
                    const r = JSON.parse(raw) as { kind: "driver" | "truck"; id: string };
                    if ((r.kind === "driver" || r.kind === "truck") && typeof r.id === "string") onDropResource(l, r);
                  } catch {
                    // Not a Taviron drag: ignore.
                  }
                } : undefined}
              >
                <div className="flex gap-3 sm:col-span-3">
                  {selectable && (
                    <input
                      type="checkbox"
                      className="mt-1 size-4 shrink-0 accent-[var(--color-strong)]"
                      aria-label={`Select load ${l.load_number} of ${o.order_number}`}
                      checked={selected.has(l.id)}
                      onChange={() => onToggle(l.id)}
                    />
                  )}
                  <div>
                  {/* One line per load (UX8): number, time and planned quantity together keep long days scannable. */}
                  <p className="leading-snug"><span className="font-bold">{truckDay ? `Truck ${l.load_number}` : `Load ${l.load_number}`}</span>{" "}
                    <span className="text-sm tabular">{timeRange(l)}</span>
                    {l.planned_quantity !== null && <span className="text-sm text-muted"> · {formatUnitQuantity(l.planned_quantity, l.unit_code)}</span>}
                    {truckDay && <span className="text-sm text-muted"> · for the day</span>}
                  </p>
                  {canceled && <Badge tone="gray">Canceled: {l.cancel_reason}</Badge>}
                  {truckDay && l.released_at && <Badge tone="green">{releasedText(l.released_at, l.release_source, timeZone)}</Badge>}
                  </div>
                </div>
                <div className="sm:col-span-6">
                  {current ? (
                    <AssignmentSummary a={current} lk={lk} problem={problems.get(l.id) ?? null} />
                  ) : canceled ? null : (
                    <p className="flex items-center gap-1.5 font-semibold text-amber-800">
                      <AlertTriangle className="size-4" aria-hidden /> Needs a truck and driver
                    </p>
                  )}
                  {l.notes && <p className="mt-1 text-sm text-muted">{l.notes}</p>}
                  {!canceled && !truckDay && trip?.roundTripMinutes && trip.roundTripTrips && expectedBackTime(l.start_time, trip.roundTripMinutes) && (
                    <p className="mt-1 text-xs text-muted" data-testid="load-trip-estimate">
                      Back at the pit about {formatTime(expectedBackTime(l.start_time, trip.roundTripMinutes))} if it starts on time. {estimateLabel(trip.roundTripTrips)}.
                    </p>
                  )}
                  {(lateNotes[l.id] ?? []).map((n) => (
                    <p key={n.part} role="status" data-testid="running-late" className="mt-1 flex items-start gap-1.5 text-sm font-medium text-amber-800">
                      <Clock className="mt-0.5 size-4 shrink-0" aria-hidden />
                      <span>{n.title}. <span className="font-normal text-muted">Usually {durationText(n.usualMinutes)}, {estimateLabel(n.trips).toLowerCase()}. A note only.</span></span>
                    </p>
                  ))}
                  <LoadTickets
                    enterLabel={enterLabel}
                    tickets={loadTickets}
                    canEnter={canEnterTickets && Boolean(current) && !canceled && l.load_date <= today}
                    loadId={l.id}
                  />
                  {previous.length > 0 && (
                    <details className="mt-1 text-sm">
                      <summary className="cursor-pointer text-muted">History ({previous.length} earlier)</summary>
                      <ul className="mt-1 space-y-1">
                        {previous.map((a) => (
                          <li key={a.id}>
                            {assignmentText(a, lk)}: <span className="text-muted">{a.cancel_reason}{a.canceled_at ? `, ${formatDateTime(a.canceled_at)}` : ""}</span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                {canEdit && !canceled && (
                  <div className="flex flex-wrap items-start gap-1.5 sm:col-span-3 sm:justify-end">
                    {dispatchable && !current && !ticketed && suggestions[l.id] && (
                      <Button size="sm" icon={<Truck className="size-4" />} onClick={() => onSuggest(l, suggestions[l.id])}
                        aria-label={`Assign load ${l.load_number} to truck ${suggestions[l.id].truckLabel} and ${suggestions[l.id].driverLabel}`}
                        title="Suggested by Smart Dispatch; you confirm hours before it is assigned">
                        <span className="max-w-[16rem] truncate">{suggestions[l.id].truckLabel} · {suggestions[l.id].driverLabel}</span>
                      </Button>
                    )}
                    {dispatchable && ticketed && <TicketedLoadNote tickets={loadTickets} truckDay={truckDay} />}
                    {dispatchable && !ticketed && (
                      <Button size="sm" variant={(current && !problems.has(l.id)) || (!current && suggestions[l.id]) ? "secondary" : "primary"} icon={current || !suggestions[l.id] ? <Truck className="size-4" /> : undefined} onClick={() => onAssign(l)} title={!current && suggestions[l.id] ? "Pick a different truck, trailer or driver" : undefined}>
                        {current ? "Reassign" : "Assign"}
                      </Button>
                    )}
                    {truckDay && current && !l.released_at && l.load_date <= today && (
                      <ReleaseTruckButton loadId={l.id} orderId={o.id} label="Release" />
                    )}
                    {current && !ticketed && (
                      // D16: visible words, and a screen-reader name that says which order (not "Edit load 1" three times).
                      <Button size="sm" variant="ghost" icon={<XCircle className="size-4 text-red-700" />} aria-label={`Remove assignment from ${o.order_number} load ${l.load_number}`} onClick={() => onUnassign(current, l)}>
                        Unassign
                      </Button>
                    )}
                    {dispatchable && (
                      <Button size="sm" variant="ghost" icon={<Pencil className="size-4" />} aria-label={`Edit ${o.order_number} load ${l.load_number}`} onClick={() => onEditLoad(l)}>
                        Edit
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => onCancelLoad(l)}>
                      Cancel load
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}

/**
 * "truck 108 and trailer B-31" for a suggested crew. Smart Dispatch's truck label already names a paired trailer
 * ("108 + B-31"), so the trailer is said once (walkthrough D3b: "truck 108 + B-31 and trailer B-31").
 */
function equipmentWords(s: Pick<CrewSuggestion, "truckLabel" | "trailerLabel">): string {
  const paired = s.trailerLabel ? ` + ${s.trailerLabel}` : null;
  const truck = paired && s.truckLabel.endsWith(paired) ? s.truckLabel.slice(0, -paired.length) : s.truckLabel;
  return `truck ${truck}${s.trailerLabel ? ` and trailer ${s.trailerLabel}` : ""}`;
}

function assignmentText(a: Pick<AssignmentRow, "truck_id" | "trailer_id" | "driver_id">, lk: Lookup) {
  const truck = lk.trucks.get(a.truck_id)?.unit_number ?? "truck";
  const trailer = a.trailer_id ? lk.trailers.get(a.trailer_id)?.unit_number ?? "trailer" : null;
  const driver = lk.drivers.get(a.driver_id)?.display_name ?? "driver";
  return [`Truck ${truck}`, trailer && `trailer ${trailer}`, driver].filter(Boolean).join(" · ");
}

function AssignmentSummary({ a, lk, problem }: { a: AssignmentRow; lk: Lookup; /** The truck or trailer cannot run that day. */ problem: EquipmentProblem | null }) {
  const truck = lk.trucks.get(a.truck_id);
  const trailer = a.trailer_id ? lk.trailers.get(a.trailer_id) : null;
  const driver = lk.drivers.get(a.driver_id);
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1 font-semibold"><Truck className="size-4" aria-hidden /> {truck?.unit_number ?? "Inactive truck"}</span>
        {a.trailer_id && <span className="font-semibold">+ {trailer?.unit_number ?? "inactive trailer"}</span>}
        <span className="inline-flex items-center gap-1.5"><Avatar name={driver?.display_name ?? "Driver"} size={22} {...lk.faces[a.driver_id]} /> {driver?.display_name ?? "Inactive driver"}</span>
        {problem ? <Badge tone="critical">{problem.label}</Badge> : <Badge tone="green">Assigned</Badge>}
      </p>
      {problem && <p role="alert" className="text-sm font-semibold text-critical">{problem.detail}</p>}
      {a.warnings.length > 0 && <p className="text-xs text-amber-900">{a.warnings.map(eligibilityMessage).join(" ")}</p>}
      {a.note && <p className="text-xs text-muted">Note: {a.note}</p>}
    </div>
  );
}

function stateLabel(s: ResourceState, lk: Lookup) {
  if (s.state === "unavailable") return `Unavailable · ${eligibilityMessage(s.reasons[0])}`;
  if (s.state === "busy") return `Already assigned ${describeBooking(s.with[0], lk)}`;
  if (s.needsReason) return `${s.needsReason} (needs a reason)`;
  // An expired document on record, On leave, an open equipment report or pending time off is a check, never "Available".
  const check = checkFirst(s.warnings);
  if (check) return `Check first · ${eligibilityMessage(check)}`;
  return s.warnings.length ? `Available · ${eligibilityMessage(s.warnings[0])}` : "Available";
}

function ResourcePanel({ day, active, lk, canEdit, health, problems, ticketed, onMove }: { /** Loads with a live delivery ticket: never moved (RL1). */ ticketed: ReadonlySet<string>; day: DispatchDay; active: AssignmentRow[]; lk: Lookup; canEdit: boolean; health: Record<string, { level: "watch" | "at_risk"; reasons: string[] }>; /** Loads whose truck or trailer cannot run that day. */ problems: ReadonlyMap<string, EquipmentProblem>; /** Reassign these loads of the truck, one at a time. */ onMove: (truck: string, loadIds: string[]) => void }) {
  // Drivers and trucks can be dragged onto a load to assign them (B85); the Assign button stays the keyboard way.
  const drag = (kind: "driver" | "truck", id: string) =>
    canEdit
      ? {
          draggable: true,
          onDragStart: (e: React.DragEvent) => {
            e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind, id }));
            e.dataTransfer.effectAllowed = "copy";
          },
        }
      : {};
  // Titled for the date the board shows (B5): "Trucks today" only on today.
  const when = day.date === day.today ? "today" : `on ${new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${day.date}T12:00:00Z`))}`;
  return (
    <div className="space-y-4 self-start">
      <Card>
        <CardHeader title={`Trucks ${when}`} description="Bookings on this board, service status and shop visits." />
        {day.trucks.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted sm:px-6">No active trucks. <Link href="/fleet/trucks/new" className="underline">Add a truck</Link>.</p>
        ) : (
          <ul className="max-h-[32rem] divide-y divide-line overflow-y-auto" aria-label={`Trucks ${when}`}>
            {day.trucks.map((t) => {
              const bookings = bookingsFor(active, "truck", t.id);
              // In the shop on this date (a safety-critical work order, a visit that day, or work in progress or waiting for
              // parts: the shared readiness rule), from the same data as the assign window.
              const shop = shopWorkOn("truck", t.id, day.date, lk.restrictions);
              // A driver reported it not safe to drive (an unresolved breakdown or inspection report): it cannot run until
              // the report is resolved, the same rule as the assign window and assign_load.
              const unsafe = t.service_status === "out_of_service" ? null : reportedUnsafe("truck", t.id, lk.restrictions);
              const canRun = t.service_status !== "out_of_service" && !unsafe;
              // A part on order for a job that has not started: the truck can run; the note says what is coming (MD1).
              const partNotes = shop ? [] : partNotesOf("truck", t.id, lk.restrictions);
              // Its loads still to run while it cannot run that day: moved one at a time in the assign window.
              const stuck = bookings.filter((b) => problems.get(b.load_id)?.kind === "truck" && !ticketed.has(b.load_id)).map((b) => b.load_id);
              return (
                <li key={t.id} className={cn("group/drag relative px-5 py-2 sm:px-6", canEdit && canRun && "cursor-grab active:cursor-grabbing")} {...(canRun ? drag("truck", t.id) : {})}>
                  <div className="flex items-center justify-between gap-2">
                    {canEdit && canRun && <GripVertical className="absolute top-3 left-1.5 size-3.5 text-muted/60 opacity-0 transition-opacity group-hover/drag:opacity-100" aria-hidden />}
                    <Link href={`/fleet/trucks/${t.id}`} draggable={false} className="min-w-0 font-semibold break-words hover:underline">{t.unit_number}</Link>
                    {t.service_status === "out_of_service" ? (
                      <Badge tone="red">Out of service</Badge>
                    ) : unsafe ? (
                      <Badge tone="critical">Reported unsafe</Badge>
                    ) : shop ? (
                      <Badge tone="amber">In the shop</Badge>
                    ) : bookings.length ? (
                      <Badge tone="blue">{bookings.length} load{bookings.length === 1 ? "" : "s"}</Badge>
                    ) : (
                      <Badge tone="green">Free</Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted">{TRUCK_TYPE_LABELS[t.truck_type]}{t.service_status === "out_of_service" && t.out_of_service_reason ? ` · ${t.out_of_service_reason}` : ""}{t.service_status !== "out_of_service" && shop ? ` · Work order ${shop.number}${shop.safety_critical ? " (safety-critical)" : ""}` : ""}</p>
                  {unsafe && (
                    <p className="text-xs font-semibold text-critical" data-testid="truck-reported-unsafe">
                      A driver reported it not safe to drive. It cannot be assigned until the report is resolved.{" "}
                      {unsafe.id ? <Link href={`/field-reports/${unsafe.id}`} className="underline">Open the report</Link> : <Link href="/field-reports" className="underline">Driver reports</Link>}
                    </p>
                  )}
                  {partNotes.length > 0 && t.service_status !== "out_of_service" && (
                    <p className="text-xs text-amber-800" data-testid="part-on-order-note">{partNotes.join(" ")} It can run until the shop starts the job.</p>
                  )}
                  {health[t.id] && t.service_status !== "out_of_service" ? (
                    <p className={cn("text-xs", health[t.id].level === "at_risk" ? "text-critical" : "text-amber-800")}>
                      <span className="font-semibold">{health[t.id].level === "at_risk" ? "At risk" : "Watch"}</span>: {health[t.id].reasons.join(" · ")}
                    </p>
                  ) : null}
                  {bookings.map((b) => (
                    <p key={b.id} className="text-xs tabular">{describeBooking(b, lk)}</p>
                  ))}
                  {canEdit && stuck.length > 0 && (
                    <Button size="sm" variant="secondary" className="mt-1.5" icon={<Truck className="size-4" />} onClick={() => onMove(t.unit_number, stuck)}
                      aria-label={`Move truck ${t.unit_number}'s ${stuck.length === 1 ? "load" : `${stuck.length} loads`} to another truck`}>
                      Move this truck&apos;s {stuck.length === 1 ? "load" : `${stuck.length} loads`}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title={`Drivers ${when}`} description="Eligibility on this date (class B or higher), time off, shifts and bookings." />
        {day.drivers.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted sm:px-6">No active drivers. <Link href="/fleet/drivers/new" className="underline">Add a driver</Link>.</p>
        ) : (
          <ul className="max-h-[32rem] divide-y divide-line overflow-y-auto" aria-label={`Drivers ${when}`}>
            {day.drivers.map((d) => {
              const r = driverChecks(d, false, day.date);
              const bookings = bookingsFor(active, "driver", d.id);
              // Approved full-day time off, or no shift that day on the schedule (the words Plan the day uses).
              const off = driverDayChecks(d.id, day.date, lk.restrictions).blockers[0] ?? null;
              const dayOff = off ? null : shiftProblem(d.id, { load_date: day.date, starts_at: null, ends_at: null }, lk.restrictions?.shifts);
              return (
                <li key={d.id} className={cn("group/drag relative px-5 py-2 sm:px-6", canEdit && r.eligible && "cursor-grab active:cursor-grabbing")} {...(r.eligible ? drag("driver", d.id) : {})}>
                  <div className="flex items-center justify-between gap-2">
                    {canEdit && r.eligible && <GripVertical className="absolute top-3 left-1.5 size-3.5 text-muted/60 opacity-0 transition-opacity group-hover/drag:opacity-100" aria-hidden />}
                    <Link href={`/fleet/drivers/${d.id}`} draggable={false} className="flex min-w-0 items-center gap-2 font-semibold break-words hover:underline"><Avatar name={d.display_name} size={28} {...lk.faces[d.id]} /><span className="min-w-0 [overflow-wrap:anywhere]">{d.display_name}</span></Link>
                    {!r.eligible ? (
                      <Badge tone="red">Not eligible</Badge>
                    ) : off ? (
                      <Badge tone="amber">Time off</Badge>
                    ) : bookings.length ? (
                      <Badge tone="blue">{bookings.length} load{bookings.length === 1 ? "" : "s"}</Badge>
                    ) : dayOff ? (
                      <Badge tone="gray">Day off</Badge>
                    ) : (
                      <Badge tone="green">Free</Badge>
                    )}
                  </div>
                  {!r.eligible && <p className="text-xs text-red-800">{eligibilityMessage(r.blockers[0])}</p>}
                  {r.eligible && off && <p className="text-xs text-muted">{eligibilityMessage(off)}</p>}
                  {r.eligible && !off && dayOff && <p className="text-xs text-muted">Scheduled off on this date.</p>}
                  {bookings.map((b) => (
                    <p key={b.id} className="text-xs tabular">{describeBooking(b, lk)}</p>
                  ))}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}

function LoadDialog({ order, load, date, today, timeZone, units, closedDays, start, onClose, onSaved }: { order: OrderListRow; load: OrderLoadRow | null; date: string; today: string; timeZone: string; units: DispatchDay["units"]; closedDays: ClosedDay[]; /** What a new load carries, from the order line and the trucks (prefilled, editable). */ start?: { unit: string; quantity: number | null; material: string } | null; onClose: () => void; onSaved: (m: string) => void }) {
  const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : "");
  // A new load is one load's length (an hour) from the order's window start, not the whole window; on today's date it
  // starts at the next whole hour when the window (or 7:00 AM) has already passed.
  const [defaults] = useState(() => {
    if (load) return { start: hhmm(load.start_time), end: hhmm(load.end_time) };
    const parts = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).formatToParts(new Date());
    const now = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);
    return defaultLoadTimes({ date, today, nowMinutes: Number.isFinite(now) ? now : null, windowStart: order.window_start, windowEnd: order.window_end });
  });
  // The unit and load size of a new load start from the order line and the largest truck (only when the unit exists).
  // Both or neither: a unit without a quantity (no truck has a recorded capacity) is refused on save.
  const prefill = !load && start && start.quantity != null && units.some((u) => u.code === start.unit) ? start : null;
  const [values, setValues] = useState({
    loadDate: load?.load_date ?? date,
    startTime: defaults.start,
    endTime: defaults.end,
    plannedQuantity: load?.planned_quantity != null ? trimNumber(load.planned_quantity) : prefill?.quantity != null ? trimNumber(prefill.quantity) : "",
    unitCode: load?.unit_code ?? prefill?.unit ?? "",
    notes: load?.notes ?? "",
  });
  // "How many loads" (new loads only): each gets its own start time, `gap` minutes after the one before.
  const [count, setCount] = useState("1");
  const [gap, setGap] = useState(String(DEFAULT_LOAD_GAP_MINUTES));
  // Loads already added from this window when one was refused part-way: the next try adds only the rest.
  const [added, setAdded] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  // Closed days (CD1): the date field says so; a refusal asks for a reason when the person may keep the day.
  const closed = useClosedDay();
  const set = (k: keyof typeof values) => (e: { target: { value: string } }) => {
    if (k === "loadDate") closed.reset();
    setValues((v) => ({ ...v, [k]: e.target.value }));
  };
  const n = load ? 1 : Math.trunc(Number(count));
  const several = !load && n > 1;
  const times = staggeredLoadTimes(values.startTime, values.endTime, Number.isFinite(n) ? n : 0, Math.trunc(Number(gap)));
  const lastTimes = times && several ? times[times.length - 1] : null;
  const tooLate = "The last load would end after midnight. Use fewer loads, less time between them or an earlier start.";

  async function submit() {
    setError(null);
    setFieldErrors({});
    if (load) {
      setPending(true);
      const r = await saveLoad({ loadId: load.id, orderId: order.id, ...values, closedDayReason: closed.sendReason });
      setPending(false);
      if (!r.ok) {
        if (closed.fromResult(r)) return;
        setError(r.error);
        setFieldErrors(r.fieldErrors ?? {});
        return;
      }
      onSaved(r.message ?? "Saved");
      return;
    }
    if (!Number.isInteger(n) || n < 1 || n > MAX_LOADS_AT_ONCE) {
      setFieldErrors({ count: `Enter how many loads, 1 to ${MAX_LOADS_AT_ONCE}.` });
      return;
    }
    if (!times) {
      setError(n > 1 ? tooLate : "The load must end after it starts, on the same day.");
      return;
    }
    // Each load goes through the same save as a single load (save_order_load checks the order, date, times and quantity).
    setPending(true);
    let message: string | undefined;
    for (let i = added; i < times.length; i++) {
      const r = await saveLoad({ loadId: null, orderId: order.id, ...values, startTime: times[i].start, endTime: times[i].end, closedDayReason: closed.sendReason });
      if (!r.ok) {
        setPending(false);
        setAdded(i);
        if (closed.fromResult(r)) return;
        setError(i > 0 ? `${i} of ${times.length} loads added. Load ${i + 1} (${formatTime(times[i].start)}) was not added: ${r.error}` : r.error);
        setFieldErrors(r.fieldErrors ?? {});
        return;
      }
      message = r.message;
    }
    setPending(false);
    onSaved(times.length === 1 ? (message ?? "Load added.") : `${times.length} loads added, starting ${formatTime(times[0].start)} to ${formatTime(times[times.length - 1].start)}. Assign a truck to each.`);
  }

  const addLabel = added > 0 ? `Add the other ${(times?.length ?? n) - added}` : several ? `Add ${n} loads` : "Add load";
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={load ? `Edit ${order.order_number} load ${load.load_number}` : `Add loads to ${order.order_number}`}
      description="Start and end times are used to prevent double-booking trucks, trailers and drivers."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={pending}>{added > 0 ? "Close" : "Cancel"}</Button>
          <Button onClick={submit} loading={pending} disabled={closed.blocked || Boolean(closed.state && !closed.state.canKeep)}>{closed.state?.canKeep ? "Schedule anyway" : load ? "Save load" : addLabel}</Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormError message={error} />
        {closed.state && <ClosedDayPrompt id="load-closed-reason" message={closed.state.message} canKeep={closed.state.canKeep} reason={closed.reason} onReason={closed.setReason} />}
        {!load && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="How many loads" htmlFor="load-count" required error={fieldErrors.count} hint="Each load gets its own truck.">
              <Input id="load-count" type="number" min={1} max={MAX_LOADS_AT_ONCE} step={1} inputMode="numeric" value={count} disabled={added > 0} onChange={(e) => setCount(e.target.value)} className="text-right tabular" />
            </Field>
            {several && (
              <Field label="Minutes between loads" htmlFor="load-gap" required hint="Time between start times.">
                <Input id="load-gap" type="number" min={1} max={720} step={5} inputMode="numeric" value={gap} disabled={added > 0} onChange={(e) => setGap(e.target.value)} className="text-right tabular" />
              </Field>
            )}
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Date" htmlFor="load-date" required error={fieldErrors.loadDate}>
            <DateInput id="load-date" value={values.loadDate} min={order.scheduled_start ?? undefined} max={order.scheduled_end ?? order.scheduled_start ?? undefined} onChange={set("loadDate")} closedDays={closedDayLabels(closedDays, order.base_id ?? null)} />
          </Field>
          <Field label={several ? "First load starts" : "Start"} htmlFor="load-start" required error={fieldErrors.startTime}>
            <Input id="load-start" type="time" value={values.startTime} disabled={added > 0} onChange={set("startTime")} />
          </Field>
          <Field label={several ? "First load ends" : "End"} htmlFor="load-end" required error={fieldErrors.endTime} hint={load ? undefined : "About an hour; change it to your trip time."}>
            <Input id="load-end" type="time" value={values.endTime} disabled={added > 0} onChange={set("endTime")} />
          </Field>
          <Field label={several ? "Quantity per load" : "Planned quantity"} htmlFor="load-qty" error={fieldErrors.plannedQuantity} hint={prefill ? "From the order and your largest truck. Change it if needed." : "Optional"}>
            <Input id="load-qty" inputMode="decimal" value={values.plannedQuantity} disabled={added > 0} onChange={set("plannedQuantity")} className="text-right tabular" />
          </Field>
          <Field label="Unit" htmlFor="load-unit" error={fieldErrors.unitCode}>
            <Select id="load-unit" value={values.unitCode} disabled={added > 0} onChange={set("unitCode")}>
              <option value="">–</option>
              {units.map((u) => (
                <option key={u.code} value={u.code}>{u.label}</option>
              ))}
            </Select>
          </Field>
        </div>
        {several && (
          <p className="text-sm text-muted" data-testid="load-count-summary" role="status">
            {lastTimes && times
              ? `${times.length} loads, starting ${formatTime(times[0].start)} to ${formatTime(lastTimes.start)}; the last one ends at ${formatTime(lastTimes.end)}.`
              : tooLate}
          </p>
        )}
        <Field label="Notes for the driver" htmlFor="load-notes" error={fieldErrors.notes}>
          <Textarea id="load-notes" rows={2} maxLength={1000} value={values.notes} onChange={set("notes")} />
        </Field>
      </div>
    </Dialog>
  );
}

function AssignDialog({
  load,
  current,
  initial,
  step,
  creditHold: knownHold = null,
  day,
  active,
  lk,
  onClose,
  onSaved,
}: {
  load: OrderLoadRow;
  current: AssignmentRow | null;
  /** Prefill from a drag and drop (B85); the dispatcher still confirms. */
  initial?: { truckId?: string; trailerId?: string; driverId?: string };
  /** Shown above the fields while moving a truck's loads one by one. */
  step?: string;
  /** The customer's credit hold as the board knows it (B128): shown as soon as the window opens. */
  creditHold?: string | null;
  day: DispatchDay;
  active: AssignmentRow[];
  lk: Lookup;
  onClose: () => void;
  onSaved: (m: string, warnings: string[], crew?: { truckId: string; trailerId: string | null; driverId: string }) => void;
}) {
  const order = lk.orders.get(load.order_id);
  const [truckId, setTruckId] = useState(initial?.truckId ?? current?.truck_id ?? "");
  const [trailerId, setTrailerId] = useState(initial?.trailerId ?? current?.trailer_id ?? "");
  const [driverId, setDriverId] = useState(initial?.driverId ?? current?.driver_id ?? "");
  const [note, setNote] = useState("");
  // Set when the shift check refused the driver: the problem shown and the reason typed (20261120003300).
  const [offShift, setOffShift] = useState<string | null>(null);
  const [offShiftReason, setOffShiftReason] = useState("");
  // The customer's credit hold (B128): known from the board when the window opens, or from the server's answer; the
  // reason typed to go ahead is sent with the next Assign.
  const [creditHold, setCreditHold] = useState<string | null>(knownHold);
  const [creditReason, setCreditReason] = useState("");
  // Closed days (CD1): a refusal shows the closure; someone allowed gives a reason that keeps the day for this order.
  const closed = useClosedDay();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const interval: Interval = { starts_at: load.starts_at, ends_at: load.ends_at };
  const except = current?.id ?? null;
  const on = load.load_date;

  const truck = truckId ? lk.trucks.get(truckId) ?? null : null;
  const trailer = trailerId ? lk.trailers.get(trailerId) ?? null : null;
  const driver = driverId ? lk.drivers.get(driverId) ?? null : null;
  // B1: the load's quantity, the date's shop visits, reports, documents, time off and shifts, so the window says what
  // the server will say (the server still decides).
  const ctx: DayContext = { load, restrictions: lk.restrictions };
  const check = truck || trailer || driver ? combinationCheck({ truck, trailer, driver }, interval, active, on, except, ctx) : null;
  const unchanged = current && current.truck_id === truckId && (current.trailer_id ?? "") === trailerId && current.driver_id === driverId;
  const complete = Boolean(truck && driver);
  // The driver is off shift then (the board knows it, or the server said so): one required reason field, asked before
  // Assign instead of after a refusal, and it is also the assignment's note (dispatcher walkthrough 2026-11-29: Reassign
  // had two reason fields, and the off-shift one was not marked required).
  const shiftQuestion = offShift ?? (complete && check?.needsReason ? `${driver?.display_name ?? "The driver"}: ${check.needsReason}.` : null);
  const reasonNote = creditHold ? creditReason : shiftQuestion ? offShiftReason : null;

  // Group options: available, already assigned at this time, unavailable.
  function grouped<T extends { id: string }>(items: T[], state: (item: T) => ResourceState, label: (item: T) => string) {
    const groups: Record<ResourceState["state"] | "offShift" | "check", Array<{ item: T; s: ResourceState }>> = { available: [], check: [], offShift: [], busy: [], unavailable: [] };
    for (const item of items) {
      const s = state(item);
      groups[s.state === "available" && s.needsReason ? "offShift" : s.state === "available" && checkFirst(s.warnings) ? "check" : s.state].push({ item, s });
    }
    const titles = { available: "Available", check: "Check first: assignable after you confirm", offShift: "Off shift: assigning asks for a reason", busy: "Already assigned at this time", unavailable: "Unavailable" };
    return (
      <>
        {(["available", "check", "offShift", "busy", "unavailable"] as const).map((g) =>
          groups[g].length ? (
            <optgroup key={g} label={titles[g]}>
              {groups[g].map(({ item, s }) => (
                <option key={item.id} value={item.id}>
                  {label(item)} · {stateLabel(s, lk)}
                </option>
              ))}
            </optgroup>
          ) : null,
        )}
      </>
    );
  }

  async function submit() {
    setPending(true);
    setError(null);
    // One reason field (walkthrough 2026-11-11): with a credit hold, the reason for going ahead is also the assignment's note.
    const r = await assignLoad({ loadId: load.id, orderId: load.order_id, truckId, trailerId: trailerId || null, driverId, note: reasonNote !== null ? reasonNote : note, replaceAssignmentId: current?.id ?? null, offShiftReason: shiftQuestion ? offShiftReason : undefined, creditReason: creditHold ? creditReason : undefined, closedDayReason: closed.sendReason });
    setPending(false);
    if (!r.ok) {
      if (closed.fromResult(r)) return;
      // The customer is on credit hold: show it and ask for a reason; the next Assign sends it.
      if (r.fieldErrors?.creditHold) {
        setCreditHold(r.fieldErrors.creditHold.replace(/\.{2,}(?=\s|$)/g, "."));
        return;
      }
      // Outside the driver's shift: show why and ask for a reason; the next Assign sends it.
      if (r.fieldErrors?.offShift) {
        setOffShift(r.fieldErrors.offShift);
        return;
      }
      setError(r.error);
      return;
    }
    onSaved(r.message ?? "Saved", r.data.warnings, { truckId, trailerId: trailerId || null, driverId });
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      size="lg"
      title={`${current ? "Reassign" : "Assign"} ${order?.order_number ?? ""} load ${load.load_number}`}
      description={`${formatDate(load.load_date)}, ${timeRange(load)}${order ? ` · ${order.customer_name}` : ""}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={pending}>Cancel</Button>
          <Button onClick={submit} loading={pending} disabled={!truckId || !driverId || Boolean(unchanged) || (check ? !check.eligible : true) || (Boolean(shiftQuestion) && offShiftReason.trim().length < 3) || (Boolean(creditHold) && creditReason.trim().length < 3) || closed.blocked || Boolean(closed.state && !closed.state.canKeep)}>
            {shiftQuestion || creditHold || closed.state?.canKeep ? (current ? "Reassign anyway" : "Assign anyway") : current ? "Reassign" : "Assign"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {step && <p role="status" className="rounded-xl border border-line bg-surface px-3 py-2 text-sm font-semibold text-ink">{step}</p>}
        <FormError message={error} />
        {closed.state && <ClosedDayPrompt id="assign-closed-reason" message={closed.state.message} canKeep={closed.state.canKeep} reason={closed.reason} onReason={closed.setReason} />}
        {creditHold && (
          <div role="alert" className="space-y-2 rounded-xl border border-critical/40 bg-critical/5 p-3">
            <p className="text-sm font-semibold text-critical">{creditHold}</p>
            <p className="text-sm text-ink">Billing decides on credit holds and can release this one on the customer&apos;s page. To {current ? "reassign" : "assign"} now anyway, give a reason; it is recorded with the assignment.</p>
            <Field label="Reason for going ahead" htmlFor="assign-credit-reason" required>
              <Input id="assign-credit-reason" value={creditReason} maxLength={500} onChange={(e) => setCreditReason(e.target.value)} placeholder="e.g. Owner approved; payment promised Friday" />
            </Field>
          </div>
        )}
        {shiftQuestion && (
          <div role="alert" className="space-y-2 rounded-xl border border-line bg-surface p-3">
            <p className="text-sm font-semibold text-ink">{shiftQuestion}</p>
            <p className="text-sm text-muted">The driver is scheduled off then. To assign anyway, say why; the reason is recorded with the assignment.</p>
            <Field label="Reason for working outside the shift" htmlFor="assign-off-shift" required>
              <Input id="assign-off-shift" value={offShiftReason} maxLength={500} onChange={(e) => setOffShiftReason(e.target.value)} placeholder="e.g. Plant opens early for this pour" />
            </Field>
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <Field label="Truck" htmlFor="assign-truck" required>
            <Select id="assign-truck" value={truckId} onChange={(e) => { setTruckId(e.target.value); setError(null); }}>
              <option value="">Choose a truck…</option>
              {grouped(day.trucks, (t) => truckState(t, interval, active, on, except, ctx, trailer), (t) => `${t.unit_number} (${TRUCK_TYPE_LABELS[t.truck_type]})`)}
            </Select>
          </Field>
          <Field label="Trailer" htmlFor="assign-trailer" hint={truck?.truck_type === "tractor" ? "Required for a tractor" : "Optional"}>
            <Select id="assign-trailer" value={trailerId} onChange={(e) => { setTrailerId(e.target.value); setError(null); }}>
              <option value="">No trailer</option>
              {grouped(day.trailers, (t) => trailerState(t, interval, active, on, except, ctx, truck), (t) => `${t.unit_number} (${TRAILER_TYPE_LABELS[t.trailer_type]})`)}
            </Select>
          </Field>
          <Field label="Driver" htmlFor="assign-driver" required hint={trailerId ? "Class A CDL needed with a trailer" : undefined}>
            <Select id="assign-driver" value={driverId} onChange={(e) => { setDriverId(e.target.value); setOffShift(null); setError(null); }}>
              <option value="">Choose a driver…</option>
              {grouped(day.drivers, (d) => driverState(d, Boolean(trailerId), interval, active, on, except, ctx), (d) => d.display_name)}
            </Select>
          </Field>
        </div>
        {/* With a credit hold or an off-shift driver the reason above is the one note; no second reason box. */}
        {!creditHold && !shiftQuestion && (
          <Field label={current ? "Reason for the reassignment (optional)" : "Note (optional)"} htmlFor="assign-note" hint={current ? "Recorded in the order history." : undefined}>
            <Input id="assign-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        )}

        {/* The board's pre-check; hidden once the server answered with an error or a shift question: its answer counts. */}
        {check && !error && !offShift && (
          <div role="status" className={cn("rounded-xl border p-3 text-sm", !check.eligible ? "border-red-200 bg-red-50" : !complete ? "border-line bg-surface" : (check.needsReason || creditHold || checkFirst(check.warnings)) && !unchanged ? "border-amber-200 bg-amber-50" : "border-green-200 bg-green-50")}>
            {!check.eligible ? (
              <p className="font-semibold text-red-900">This combination cannot be assigned:</p>
            ) : !complete ? (
              // D3 (walkthrough 2026-11-14): no verdict, green or otherwise, until both a truck and a driver are chosen.
              <p className="font-semibold text-ink">Choose {truck ? "a driver" : driver ? "a truck" : "a truck and a driver"} to see whether this combination can be assigned.</p>
            ) : unchanged ? (
              <p className="font-semibold text-green-900">This is the current assignment.</p>
            ) : check.needsReason ? (
              <p className="font-semibold text-amber-950">{driver?.display_name ?? "The driver"}: {check.needsReason}. Assigning asks for a reason, which is recorded with the assignment.</p>
            ) : creditHold ? (
              // Never a green "can be assigned" next to a hold: the truck, trailer and driver pass, the hold still needs a reason.
              <p className="font-semibold text-amber-950">The truck, trailer and driver pass the checks. The credit hold above still needs a reason before assigning.</p>
            ) : checkFirst(check.warnings) ? (
              <p className="font-semibold text-amber-950">This combination can be assigned once you have confirmed the check below.</p>
            ) : (
              <p className="font-semibold text-green-900">This combination can be assigned.</p>
            )}
            <ul className="mt-1 space-y-0.5">
              {check.blockers.map((b) => (
                <li key={b} className="text-red-900">Unavailable: {eligibilityMessage(b)}</li>
              ))}
              {check.conflicts.map((c) => (
                <li key={`${c.kind}-${c.with.id}`} className="text-red-900">
                  Already assigned: the {c.kind} is booked {describeBooking(c.with, lk)}.
                </li>
              ))}
              {check.warnings.map((w) => (
                <li key={w} className="text-amber-900">Note: {eligibilityMessage(w)}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-xs text-muted">The server checks eligibility and conflicts again when you save; another dispatcher may have booked a resource since this page loaded.</p>
      </div>
    </Dialog>
  );
}

/**
 * Why a load with a live delivery ticket shows no Reassign (RL1, owner 2026-11-12): its truck and driver stay as the
 * ticket records them. The next step is the ticket: correct it, or void it and then reassign.
 */
function TicketedLoadNote({ tickets, truckDay }: { tickets: DispatchDay["tickets"]; truckDay: boolean }) {
  const one = tickets.length === 1;
  return (
    <div role="note" className="w-full text-sm sm:max-w-[17rem] sm:text-right">
      <p className="flex items-center gap-1.5 font-semibold text-ink sm:justify-end">
        <Lock className="size-3.5 shrink-0" aria-hidden /> Can&apos;t reassign
      </p>
      <p className="text-muted">
        {one ? "A delivery ticket is entered for this load. " : "Delivery tickets are entered for this load. "}
        {truckDay ? "To swap the truck, release it and add another truck for the day. " : null}
        Wrong truck or driver?{" "}
        <Link href={`/tickets/${tickets[0].id}`} className="font-semibold text-brand-fg underline">
          Correct the ticket in Tickets first
        </Link>
        , or void it there, then reassign.
      </p>
    </div>
  );
}

/** Delivery tickets of a load: their status, or a link to enter one once the load's day has come. */
function LoadTickets({ tickets, canEnter, loadId, enterLabel }: { tickets: DispatchDay["tickets"]; canEnter: boolean; loadId: string; enterLabel: string }) {
  if (!tickets.length && !canEnter) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm">
      {tickets.map((t) => (
        <Link key={t.id} href={`/tickets/${t.id}`} className="inline-flex items-center gap-1.5 pointer-coarse:min-h-11 hover:underline">
          <span className="font-semibold tabular">{t.ticket_number}</span>
          <span className="tabular">{formatUnitQuantity(t.quantity, t.unit_code)}</span>
          <TicketStatusBadge status={t.status} />
        </Link>
      ))}
      {!tickets.length && canEnter && (
        <Link href={`/tickets/new?load=${loadId}`} className="inline-flex items-center font-semibold text-brand-fg underline pointer-coarse:min-h-11">
          {enterLabel}
        </Link>
      )}
    </div>
  );
}
