import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CheckCircle2 } from "lucide-react";
import type { ReactNode } from "react";
import { Freshness } from "@/components/companion/freshness";
import { AcknowledgeUrgentOrder, MarkReportSeen } from "@/components/app-mode/today-actions";
import { WebsiteLink } from "@/components/app-mode/website-link";
import { Badge, UrgentPill } from "@/components/ui/badge";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { KIND_LABELS, ageLabel, exceptionAction, exceptionTitle, reasonText, type ExceptionItem } from "@/lib/command-center/rules";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/dates";
import { REPORT_KIND_LABELS } from "@/lib/driver/rules";
import { formatTime } from "@/lib/orders/schedule";
import { can } from "@/lib/permissions";
import { requireAccess } from "@/server/auth";
import { loadSummary } from "@/server/data/command-center";
import { businessToday } from "@/server/data/settings";
import { TODAY_LISTS, TODAY_LIST_LIMIT, loadTodayFleet, loadTodayLoads, loadTodayQueue, loadTodayReports, type TodayList, type TodayLoadRow } from "@/server/data/today";
import { getSay } from "@/server/industry";
import { permissionModuleOn } from "@/lib/modules";
import { getModulesOff } from "@/server/modules";

/** The moment this list was read (server time), for the freshness line. */
const readTime = () => Date.now();

const TITLES: Record<TodayList, string> = {
  loads: "Loads today",
  urgent: "Urgent",
  reports: "Driver reports not resolved",
  tickets: "Tickets to review",
  trucks: "Trucks that cannot run today",
  drivers: "Drivers not ready today",
};

export async function generateMetadata({ params }: { params: Promise<{ list: string }> }) {
  const { list } = await params;
  return { title: (TODAY_LISTS as readonly string[]).includes(list) ? TITLES[list as TodayList] : "Today" };
}

/**
 * The list behind one of Today's figures (APP1 decision 7): read-only, for a quick look on the phone. The only actions
 * are the quick ones the website also offers in one step (acknowledge an urgent order, mark a driver report seen); for
 * anything bigger the list links to the full website. Each list needs the same permission as its figure.
 */
export default async function TodayListPage({ params }: { params: Promise<{ list: string }> }) {
  const { list: raw } = await params;
  if (!(TODAY_LISTS as readonly string[]).includes(raw)) notFound();
  const list = raw as TodayList;
  const access = await requireAccess();
  const [{ today, timezone }, say] = await Promise.all([businessToday(), getSay()]);
  const readAt = readTime();
  const title = say(TITLES[list]);
  const header = (count: number | null) => (
    <div className="mb-4">
      <Link href="/today" className="-ml-1 inline-flex min-h-11 items-center gap-1 px-1 text-sm font-semibold text-brand-fg"><ArrowLeft className="size-4" aria-hidden />Today</Link>
      <h1 className="text-[24px] leading-tight font-semibold tracking-[-0.02em] text-ink">{title}{count !== null && <span className="ml-2 text-muted tabular">{count}</span>}</h1>
      <div className="mt-1"><Freshness renderedAt={readAt} timeZone={timezone} advice="refresh before relying on it" /></div>
    </div>
  );
  const notForYou = (
    <div className="rounded-panel border border-line/70 bg-card shadow-card">
      <EmptyState as="h2" title="Not available for your role" description="This list follows the same permissions as the website. Go back to Today for what your role covers." action={<Link href="/today" className="font-semibold text-brand-fg underline">Back to Today</Link>} />
    </div>
  );
  const failed = <ErrorState title="This list could not be loaded" description="This does not mean there is nothing in it. Try again in a moment." />;
  const page = (count: number | null, body: ReactNode, website?: { path: string; label: string }) => (
    <div className="mx-auto max-w-xl">
      {header(count)}
      {body}
      {website && <div className="mt-5"><WebsiteLink path={website.path}>{website.label}</WebsiteLink></div>}
    </div>
  );
  const none = (text: string) => (
    <div className="rounded-panel border border-line/70 bg-card shadow-card"><EmptyState icon={<CheckCircle2 className="size-6" />} title={text} /></div>
  );

  if (list === "loads") {
    const r = await loadTodayLoads(access);
    if (!r) return page(null, notForYou);
    if (!r.ok) return page(null, failed);
    return page(
      r.data.length,
      r.data.length === 0 ? none("Nothing planned today") : (
        <ul className="space-y-2.5" aria-label="Loads today">
          {r.data.map((l) => <LoadRow key={l.id} l={l} say={say} />)}
        </ul>
      ),
      { path: `/dispatch?date=${today}`, label: "Open the dispatch board on the full website" },
    );
  }

  if (list === "urgent" || list === "tickets") {
    const [r, summary, off] = await Promise.all([loadTodayQueue(access, list), list === "urgent" ? loadSummary() : Promise.resolve(null), getModulesOff()]);
    if (!r) return page(null, notForYou);
    if (!r.ok) return page(null, failed);
    // Urgent: the figure counts every urgent item; the list shows the most urgent first, up to its limit.
    const total = list === "urgent" && summary?.ok ? summary.data.exceptions.urgent : r.data.total;
    const cardCan = { ticketsEdit: can(access, "tickets.edit") && permissionModuleOn("tickets.edit", off), dispatch: can(access, "dispatch.view") && permissionModuleOn("dispatch.view", off) };
    const quick = { acknowledgeUrgent: can(access, "dispatch.edit") && permissionModuleOn("dispatch.edit", off), markReportSeen: can(access, "field_reports.manage") };
    return page(
      total,
      r.data.items.length === 0 ? none(list === "urgent" ? "Nothing urgent" : say("No tickets waiting for review")) : (
        <>
          <ul className="space-y-2.5" aria-label={list === "urgent" ? "Urgent items" : say("Tickets to review")}>
            {r.data.items.map((item) => <QueueRow key={item.exception_key} item={item} say={say} timezone={timezone} quick={quick} website={exceptionAction(item, cardCan)} />)}
          </ul>
          {total > r.data.items.length && <p className="mt-3 text-sm text-muted">The {Math.min(r.data.items.length, TODAY_LIST_LIMIT)} most urgent and oldest are shown. The rest are on the full website.</p>}
        </>
      ),
      list === "urgent" ? { path: "/command-center?all=1#attention", label: "Open the attention queue on the full website" } : { path: "/tickets?queue=review", label: say("Open ticket review on the full website") },
    );
  }

  if (list === "reports") {
    const r = await loadTodayReports(access);
    if (!r) return page(null, notForYou);
    if (!r.ok) return page(null, failed);
    const markSeen = can(access, "field_reports.manage");
    return page(
      r.data.length,
      r.data.length === 0 ? none("No driver reports to resolve") : (
        <ul className="space-y-2.5" aria-label="Driver reports">
          {r.data.map((x) => {
            const urgent = x.status === "open" && (x.kind === "breakdown" || x.kind === "cannot_complete");
            return (
              <li key={x.id} className={cn("rounded-panel border bg-card p-4 shadow-card", urgent ? "urgent-edge" : "border-line/70")} aria-label={`${REPORT_KIND_LABELS[x.kind]}, ${x.snapshot.driver_name}`}>
                <div className="flex flex-wrap items-center gap-2">
                  {urgent && <UrgentPill />}
                  <p className="font-semibold text-ink">{REPORT_KIND_LABELS[x.kind]}</p>
                  <Badge tone={x.status === "open" ? "amber" : "gray"}>{x.status === "open" ? "Not seen yet" : "Seen"}</Badge>
                </div>
                <p className="mt-1 text-sm text-ink">{x.snapshot.driver_name}{x.snapshot.truck_unit ? ` · Truck ${x.snapshot.truck_unit}` : ""}{x.snapshot.trailer_unit ? ` + ${x.snapshot.trailer_unit}` : ""}</p>
                <p className="text-sm text-muted">{say(`${x.snapshot.order_number} load ${x.snapshot.load_number}`)}{x.snapshot.customer_name ? ` · ${x.snapshot.customer_name}` : ""} · <span className="whitespace-nowrap tabular">{formatDateTime(x.created_at, timezone)}</span></p>
                {x.description && <p className="mt-2 text-sm break-words text-ink">{x.description}</p>}
                {x.status === "open" && markSeen && <div className="mt-3"><MarkReportSeen reportId={x.id} /></div>}
              </li>
            );
          })}
        </ul>
      ),
      { path: "/field-reports?view=unresolved", label: "Resolve reports on the full website" },
    );
  }

  // Trucks and drivers not ready today (fleet.view), by the shared readiness rule.
  const r = await loadTodayFleet(access);
  if (!r) return page(null, notForYou);
  if (!r.ok) return page(null, failed);
  if (list === "trucks") {
    const trucks = r.data.trucks.notReadyToday;
    const trailers = r.data.trailers.notReadyToday;
    const unknown = r.data.trucks.readyToday === null;
    return page(
      trucks.length,
      <>
        {unknown && <p className="mb-3 rounded-panel border border-line/70 bg-surface px-4 py-3 text-sm text-ink">Shop work could not be checked with your role, so only trucks marked out of service are listed.</p>}
        {trucks.length === 0 ? none("Every truck can run today") : <Reasons label="Trucks that cannot run today" rows={trucks.map((t) => ({ id: t.id, name: `Truck ${t.unit_number}`, reason: t.reason }))} />}
        {trailers.length > 0 && (
          <>
            <h2 className="mt-6 mb-2 text-base font-semibold text-ink">Trailers that cannot run today <span className="text-muted tabular">{trailers.length}</span></h2>
            <Reasons label="Trailers that cannot run today" rows={trailers.map((t) => ({ id: t.id, name: `Trailer ${t.unit_number}`, reason: t.reason }))} />
          </>
        )}
      </>,
      { path: "/fleet", label: "Open Fleet on the full website" },
    );
  }
  const drivers = r.data.drivers.notReadyToday;
  return page(
    drivers.length,
    <>
      {!r.data.drivers.timeOffChecked && <p className="mb-3 rounded-panel border border-line/70 bg-surface px-4 py-3 text-sm text-ink">Time off could not be checked with your role, so drivers on time off are not listed.</p>}
      {drivers.length === 0 ? none("Every driver is ready today") : <Reasons label="Drivers not ready today" rows={drivers} />}
    </>,
    { path: "/fleet/drivers?status=not_ready", label: "Open drivers on the full website" },
  );
}

const COVERAGE: Record<TodayLoadRow["coverage"], { text: string; tone: "amber" | "critical" | "green" | "gray" }> = {
  needs_truck: { text: "Needs a truck", tone: "amber" },
  cannot_run: { text: "On a truck that cannot run", tone: "critical" },
  covered: { text: "Covered", tone: "green" },
  ended: { text: "Ended", tone: "gray" },
};

function LoadRow({ l, say }: { l: TodayLoadRow; say: (t: string) => string }) {
  const c = l.coverage === "ended" && !l.truck ? { text: "Ended without a truck", tone: "gray" as const } : l.ticketIn && l.coverage !== "cannot_run" ? { text: say("Ticket in"), tone: "green" as const } : COVERAGE[l.coverage];
  return (
    <li className={cn("rounded-panel border bg-card p-4 shadow-card", l.coverage === "cannot_run" ? "urgent-edge" : "border-line/70")} aria-label={say(`${l.orderNumber} load ${l.loadNumber}`)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium whitespace-nowrap text-muted tabular">{formatTime(l.start)}–{formatTime(l.end)}</p>
          <p className="font-semibold text-ink">{say(`${l.orderNumber} load ${l.loadNumber}`)}</p>
          {l.customer && <p className="truncate text-sm text-muted">{l.customer}</p>}
        </div>
        <Badge tone={c.tone}>{c.text}</Badge>
      </div>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
        <dt className="text-muted">Truck</dt><dd className="min-w-0 truncate text-ink">{l.truck ? `${l.truck}${l.trailer ? ` + ${l.trailer}` : ""}` : <span className="text-muted">None yet</span>}</dd>
        <dt className="text-muted">Driver</dt><dd className="min-w-0 truncate text-ink">{l.driver ?? <span className="text-muted">None yet</span>}</dd>
      </dl>
    </li>
  );
}

function QueueRow({ item, say, timezone, quick, website }: { item: ExceptionItem; say: (t: string) => string; timezone: string; quick: { acknowledgeUrgent: boolean; markReportSeen: boolean }; website: { label: string; href: string } }) {
  const urgent = item.priority === 1;
  const age = ageLabel(item.since);
  const awaitingAck = item.kind === "urgent_order" && item.details.state === "awaiting_acknowledgement" && typeof item.details.urgency_id === "string" && item.order_id;
  const reportOpen = (item.kind === "delay_report" || item.kind === "equipment_report") && item.details.status === "open" && typeof item.details.report_id === "string";
  return (
    <li className={cn("rounded-panel border bg-card p-4 shadow-card", urgent ? "urgent-edge" : "border-line/70")} aria-label={say(exceptionTitle(item))}>
      <div className="flex flex-wrap items-center gap-2">
        {urgent && <UrgentPill />}
        <span className="text-xs font-semibold text-muted">{say(KIND_LABELS[item.kind])}</span>
        {age && <span className="text-xs text-muted tabular">· {age}</span>}
      </div>
      <p className="mt-1 font-semibold break-words text-ink">{say(exceptionTitle(item))}</p>
      {item.customer_name && <p className="text-sm text-muted">{item.customer_name}</p>}
      {item.reasons.length > 0 && <ul className="mt-1.5 space-y-0.5 text-sm text-ink">{item.reasons.slice(0, 3).map((code) => <li key={code}>{say(reasonText(code))}</li>)}</ul>}
      {item.assignee_name && <p className="mt-1 text-xs text-muted">Assigned to {item.assignee_name}{item.assigned_at ? ` · ${formatDateTime(item.assigned_at, timezone)}` : ""}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {awaitingAck && quick.acknowledgeUrgent && <AcknowledgeUrgentOrder urgencyId={item.details.urgency_id as string} orderId={item.order_id!} />}
        {reportOpen && quick.markReportSeen && <MarkReportSeen reportId={item.details.report_id as string} />}
        {/* With Acknowledge right here, the website link only opens the order. */}
        <WebsiteLink path={website.href} variant="text">{awaitingAck && quick.acknowledgeUrgent ? "Open the order" : say(website.label)} on the website</WebsiteLink>
      </div>
    </li>
  );
}

function Reasons({ label, rows }: { label: string; rows: Array<{ id: string; name: string; reason: string }> }) {
  return (
    <ul className="divide-y divide-line/70 rounded-panel border border-line/70 bg-card shadow-card" aria-label={label}>
      {rows.map((r) => (
        <li key={r.id} className="px-4 py-3">
          <p className="font-semibold text-ink">{r.name}</p>
          <p className="text-sm text-muted">{r.reason}</p>
        </li>
      ))}
    </ul>
  );
}
