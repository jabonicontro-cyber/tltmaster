import Link from "next/link";
import { CalendarClock, FileText, Gauge, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { DescriptionList } from "@/components/ui/description-list";
import { formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { DOCUMENT_KINDS, documentAttention, documentState, type Availability, type DocumentKind } from "@/lib/fleet/availability";
import type { TruckFuelSummary } from "@/lib/fuel/truck-fuel";
import type { VehicleDocumentRow, VehicleRecords } from "@/server/data/fleet";
import { AvailabilityBadge, DocumentStateBadge } from "./fleet-status";
import { AssignDriverForm, DocumentForm, DocumentRowActions, OwnershipForm } from "./vehicle-panels";
import { currentReading, ignoredReadingText, readingsToList } from "@/lib/fleet/readings";
import { MarkReadingWrong } from "./shop-decisions";

const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const num = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });

function Unavailable({ what }: { what: string }) {
  return <p className="text-sm text-muted">{what} is not available yet: the database update that adds it has not been installed, or your role cannot see it.</p>;
}

export function AvailabilityCard({ a }: { a: Availability; /** Kept for callers; nothing here depends on it. */ timezone?: string }) {
  return (
    <Card>
      <CardHeader title="Availability" description="Mechanical availability only. Driver availability and hours of service are separate." />
      <CardBody className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <AvailabilityBadge a={a} />
          <span className="text-sm">{a.ready ? "Can be dispatched now." : "Not dispatch-ready."}</span>
        </div>
        <p className={a.state === "reported_unsafe" ? "text-sm font-semibold text-critical" : "text-sm text-muted"}>
          {a.detail}
          {a.reportId && <> <Link href={`/field-reports/${a.reportId}`} className="underline">Open the report</Link></>}
        </p>
        {a.upcoming.length > 0 && (
          <div>
            <p className="text-sm font-semibold">Upcoming shop visits</p>
            <ul className="mt-1 space-y-1 text-sm">
              {a.upcoming.map((u) => (
                <li key={u.number} className="flex items-center gap-2"><CalendarClock className="size-4 text-muted" aria-hidden />{formatDate(u.date)} · {u.number} · {u.title}</li>
              ))}
            </ul>
            <p className="mt-1 text-xs text-muted">Smart Dispatch does not yet check future shop dates. Plan loads around them.</p>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

export function AssignmentCard({ truckId, current, drivers, history, names, canAssign, restricted, timezone, who }: {
  truckId: string;
  current: { id: string; name: string } | null;
  drivers: Array<{ id: string; name: string; truck: string | null }>;
  history: VehicleRecords["assignments"];
  names: Map<string, string>;
  canAssign: boolean;
  restricted: boolean;
  timezone: string;
  who: (id: string | null) => string;
}) {
  return (
    <Card>
      <CardHeader title="Driver" description="The driver who normally uses this truck (their primary truck). It does not mean the truck is in service." />
      <CardBody className="space-y-4">
        <p>{current ? <><span className="text-muted">Current: </span><Link href={`/fleet/drivers/${current.id}`} className="font-semibold hover:underline">{current.name}</Link></> : <span className="text-muted">No driver assigned.</span>}</p>
        {canAssign && <AssignDriverForm truckId={truckId} current={current} drivers={drivers} restricted={restricted} />}
        <div>
          <p className="text-sm font-semibold">Assignment history</p>
          {!history.available ? <Unavailable what="Assignment history" /> : history.rows.length === 0 ? (
            <p className="text-sm text-muted">No driver changes recorded yet.</p>
          ) : (
            <ul className="mt-1 space-y-1 text-sm">
              {history.rows.map((h) => (
                <li key={h.id}>
                  <span className="font-medium">{names.get(h.driver_id) ?? "Driver"}</span> {h.action === "assigned" ? "assigned" : "removed"}
                  <span className="text-muted"> · {formatDateTime(h.created_at, timezone)} · {who(h.actor_id)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

export function DocumentsCard({ vehicle, docs, today, canEdit, timezone, rules = null }: {
  vehicle: { kind: "truck" | "trailer"; id: string };
  docs: { available: boolean; rows: VehicleDocumentRow[] };
  /** The company's dispatch rule per checked kind (20261112000200); null when not installed. */
  rules?: Record<string, "block" | "warn"> | null;
  today: string;
  canEdit: boolean;
  timezone: string;
}) {
  const current = docs.rows.filter((d) => !d.archived_at);
  const archived = docs.rows.filter((d) => d.archived_at);
  const att = documentAttention(current, today);
  return (
    <Card>
      <CardHeader
        title="Documents"
        description="Registration, insurance, inspection certificates, permits and ownership papers. The details and dates. File upload is not available yet."
      />
      <CardBody className="space-y-4">
        {!docs.available ? <Unavailable what="Document tracking" /> : (
          <>
            {(att.expired.length > 0 || att.notRecorded.length > 0) && (
              <ul className="space-y-1 text-sm">
                {att.expired.map((d) => {
                  const rule = rules?.[d.kind];
                  const verified = Boolean(current.find((c) => c.id === d.id)?.verified_at);
                  return (
                    <li key={d.id} className="font-medium text-critical">
                      {DOCUMENT_KINDS[d.kind as DocumentKind]} expired {formatDate(d.expires_on)}.
                      {rule && <span className="font-normal text-ink"> {rule === "block" && verified ? "Blocks dispatch until the renewed document is recorded." : rule === "block" ? "Blocks dispatch once verified. Confirm whether it was renewed." : "Dispatch is warned (company rule)."}</span>}
                    </li>
                  );
                })}
                {att.notRecorded.map((k) => <li key={k} className="text-muted">{DOCUMENT_KINDS[k]} not recorded.</li>)}
              </ul>
            )}
            {current.length === 0 ? <p className="text-sm text-muted">No documents recorded.</p> : (
              <ul className="divide-y divide-line">
                {current.map((d) => (
                  <li key={d.id} className="py-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-center gap-2 font-semibold">
                          <FileText className="size-4 text-muted" aria-hidden />
                          {d.kind === "other" ? d.title : DOCUMENT_KINDS[d.kind]}{d.kind !== "other" && d.title ? ` · ${d.title}` : ""}
                          <DocumentStateBadge state={documentState(d.expires_on, today)} expiresOn={d.expires_on} />
                          {d.work_order_id && !d.verified_at ? (
                            <Badge tone="amber">Not checked yet</Badge>
                          ) : rules && d.kind in rules ? <Badge tone={d.verified_at ? "green" : "gray"}>{d.verified_at ? "Verified" : "Not verified"}</Badge> : null}
                        </p>
                        {d.work_order_id && !d.verified_at && (
                          <p className="text-sm text-muted">Recorded by the shop from its inspection work order. It counts already; the office checks it against the paper certificate.</p>
                        )}
                        <p className="text-sm text-muted">
                          {[d.reference_number && `No. ${d.reference_number}`, d.issuing_authority, d.issued_on && `issued ${formatDate(d.issued_on)}`].filter(Boolean).join(" · ") || "No number or issuer recorded"}
                        </p>
                        {d.notes && <p className="text-sm whitespace-pre-line">{d.notes}</p>}
                      </div>
                      {canEdit && <DocumentRowActions vehicle={vehicle} doc={d} canVerify={Boolean(((rules && d.kind in rules) || d.work_order_id) && !d.verified_at)} certificate={Boolean(d.work_order_id)} />}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {canEdit && (
              <details className="rounded-xl border border-line px-3 py-2">
                <summary className="cursor-pointer text-sm font-semibold">Add a document</summary>
                <div className="mt-3"><DocumentForm vehicle={vehicle} /></div>
              </details>
            )}
            {archived.length > 0 && (
              <details>
                <summary className="cursor-pointer text-sm text-muted">Archived ({archived.length})</summary>
                <ul className="mt-2 space-y-1 text-sm text-muted">
                  {archived.map((d) => (
                    <li key={d.id}>{d.kind === "other" ? d.title : DOCUMENT_KINDS[d.kind]}{d.reference_number ? ` · ${d.reference_number}` : ""}{d.expires_on ? ` · expired/expires ${formatDate(d.expires_on)}` : ""} · archived {formatDateTime(d.archived_at, timezone)}</li>
                  ))}
                </ul>
              </details>
            )}
            <p className="text-xs text-muted">No reminders are sent: expiry warnings appear here, in the fleet list and on the Fleet overview ({30} days ahead).</p>
          </>
        )}
      </CardBody>
    </Card>
  );
}

export function OwnershipCard({ vehicle, value, canEdit }: { vehicle: { kind: "truck" | "trailer"; id: string }; value: string | null | undefined; canEdit: boolean }) {
  if (!canEdit || value === undefined) return null;
  return (
    <Card>
      <CardHeader title="Ownership" description="How the company holds this vehicle. Lease and title papers go under Documents." />
      <CardBody><OwnershipForm vehicle={vehicle} value={value} /></CardBody>
    </Card>
  );
}

/** Where a reading came from (20261120012200), in plain words. */
const READING_SOURCES: Record<string, string> = {
  manual: "entered in Maintenance", inspection: "from an inspection", trip_sheet: "from a trip sheet", fuel: "from a fuel entry", work_order: "from a work order",
};

const WO_STATUS: Record<string, string> = {
  reported: "Reported", triaged: "Reviewed", scheduled: "Scheduled", in_progress: "In progress", awaiting_parts: "Awaiting parts",
  awaiting_inspection: "Awaiting inspection", completed: "Completed", closed: "Closed", canceled: "Canceled",
};

export function MaintenanceCard({ kind = "truck", vehicleId, records, canSee, canCreate, canMarkWrong = false, timezone }: {
  kind?: "truck" | "trailer";
  vehicleId: string;
  records: VehicleRecords;
  canSee: boolean;
  canCreate: boolean;
  /** maintenance.manage or fleet.edit: may mark a reading as wrong (20261120015100). */
  canMarkWrong?: boolean;
  timezone: string;
}) {
  // Preventive schedules and readings are truck records; a trailer shows its work orders.
  const isTruck = kind === "truck";
  return (
    <Card>
      <CardHeader
        title="Maintenance"
        description={isTruck ? "Work orders, preventive schedules and readings from Maintenance." : "Work orders from Maintenance."}
        actions={canCreate && records.workOrders.available ? <ButtonLink href={`/maintenance/work-orders/new?${kind}=${vehicleId}`} size="sm" variant="secondary" icon={<Wrench className="size-4" />}>New work order</ButtonLink> : undefined}
      />
      <CardBody className="space-y-5">
        {!canSee ? <p className="text-sm text-muted">Your role cannot see maintenance records.</p> : !records.workOrders.available ? <Unavailable what="Maintenance history" /> : (
          <>
            <div>
              <p className="text-sm font-semibold">Work orders</p>
              {records.workOrders.rows.length === 0 ? <p className="text-sm text-muted">None recorded.</p> : (
                <ul className="mt-1 divide-y divide-line text-sm">
                  {records.workOrders.rows.slice(0, 15).map((w) => (
                    <li key={w.id} className="flex flex-wrap items-center gap-2 py-1.5">
                      <Link href={`/maintenance/work-orders/${w.id}`} className="font-medium hover:underline">{w.number}</Link>
                      <span>{w.title}</span>
                      <Badge tone={["completed", "closed"].includes(w.status) ? "green" : w.status === "canceled" ? "gray" : "amber"}>{WO_STATUS[w.status] ?? w.status}</Badge>
                      {w.safety_critical && <Badge tone="critical-soft">Safety-critical</Badge>}
                      <span className="text-muted">{w.scheduled_for ? `scheduled ${formatDate(w.scheduled_for)} · ` : ""}opened {formatDateTime(w.created_at, timezone)}</span>
                    </li>
                  ))}
                </ul>
              )}
              {records.workOrders.rows.length > 15 && <Link href={`/maintenance/work-orders?${kind}=${vehicleId}&view=all`} className="text-sm underline">All {records.workOrders.rows.length} work orders</Link>}
            </div>
            {isTruck && <div>
              <p className="text-sm font-semibold">Preventive schedules</p>
              {records.schedules.rows.length === 0 ? <p className="text-sm text-muted">None. <Link href={`/maintenance/preventive?truck=${vehicleId}`} className="underline">Add one in Maintenance</Link>.</p> : (
                <ul className="mt-1 space-y-1 text-sm">
                  {records.schedules.rows.map((p) => (
                    <li key={p.schedule_id} className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{p.name}</span>
                      <Badge tone={p.state === "overdue" ? "critical" : p.state === "due_soon" ? "amber" : p.state === "ok" ? "green" : "gray"}>{p.state === "unknown" ? "Not enough data" : p.state.replace("_", " ")}</Badge>
                      <span className="text-muted">{[p.next_due_on && `next ${formatDate(p.next_due_on)}`, p.next_due_miles !== null && `at ${num(Number(p.next_due_miles))} mi`, p.next_due_hours !== null && `at ${num(Number(p.next_due_hours))} h`].filter(Boolean).join(" · ")}</span>
                      {p.readings_stale && <span className="text-xs text-amber-800">reading older than 30 days</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>}
            {isTruck && <ReadingsSection truckId={vehicleId} records={records} canMarkWrong={canMarkWrong} timezone={timezone} />}
          </>
        )}
      </CardBody>
    </Card>
  );
}

const readingText = (r: { odometer_miles: number | null; engine_hours: number | null }) =>
  [r.odometer_miles !== null && `${num(r.odometer_miles)} mi`, r.engine_hours !== null && `${num(r.engine_hours)} h`].filter(Boolean).join(" · ");

/**
 * The truck's readings (owner 2026-11-09, MD1): the current reading (the highest one not marked wrong), the latest
 * readings with "Mark as wrong" for maintenance.manage or fleet.edit, readings marked wrong (kept, with the reason), and
 * readings the feed did not use (lower than the current one, or an impossible jump), so a wrong reading is visible.
 */
function ReadingsSection({ truckId, records, canMarkWrong, timezone }: { truckId: string; records: VehicleRecords; canMarkWrong: boolean; timezone: string }) {
  const rows = records.readings.rows;
  // The database's rule over every reading, not only the newest 20 loaded here (src/lib/fleet/readings.ts).
  const current = currentReading(rows, records.highestReading);
  const listed = readingsToList(rows, current);
  const ignored = records.ignoredReadings.rows;
  return (
    <div data-testid="truck-readings">
      <p className="flex items-center gap-1.5 text-sm font-semibold"><Gauge className="size-4 text-muted" aria-hidden />Readings</p>
      {listed.length === 0 ? <p className="text-sm text-muted">No odometer or engine-hour readings recorded. <Link href="/maintenance/preventive" className="underline">Record one</Link>.</p> : (
        <>
          <p className="mt-1 text-sm" data-testid="current-reading">
            <span className="text-muted">Current: </span>
            <span className="font-semibold tabular">{current.odometer_miles === null && current.engine_hours === null ? "no good reading" : readingText(current)}</span>
            <span className="text-muted"> (the highest reading still counted)</span>
          </p>
          <ul className="mt-1 divide-y divide-line/70 text-sm">
            {listed.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1" data-current={r.isCurrent || undefined}>
                <span className={r.set_aside_at ? "tabular text-muted line-through" : "tabular"}>{readingText(r)}</span>
                {r.isCurrent && <Badge tone="blue">Sets the current reading</Badge>}
                <span className="text-muted">· {formatDateTime(r.read_at, timezone)}{r.source && READING_SOURCES[r.source] ? ` · ${READING_SOURCES[r.source]}` : ""}</span>
                {r.set_aside_at ? (
                  <span className="flex flex-wrap items-center gap-1.5"><Badge tone="gray">Marked wrong</Badge><span className="text-xs text-muted">{r.set_aside_reason} ({formatDateTime(r.set_aside_at, timezone)})</span></span>
                ) : canMarkWrong && r.set_aside_at !== undefined ? (
                  <MarkReadingWrong truckId={truckId} readingId={r.id} label={readingText(r)} />
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
      {ignored.length > 0 && (
        <div className="mt-3" data-testid="readings-not-used">
          <p className="text-sm font-semibold">Readings not used</p>
          <p className="text-xs text-muted">A reading lower than the current one, or too far above it to be possible, is not used. If the current reading is wrong, mark it as wrong above: the next correct reading then counts.</p>
          <ul className="mt-1 space-y-0.5 text-sm">
            {ignored.map((e) => (
              <li key={e.id}>{ignoredReadingText(e)} <span className="text-muted">· {formatDateTime(e.occurred_at, timezone)}</span></li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Fuel bought for the truck over the last 12 months, from the receipts in Fuel and IFTA; null = not readable. */
export interface CostsCardFuel { installed: boolean; summary: TruckFuelSummary; since: string }

/**
 * The fuel line: gallons for everyone who sees the truck; what it cost only when the amounts were read, which the page
 * does for billing.view only (owner 2026-11-12, SEC5; the database refuses them to everyone else).
 */
function fuelValue(fuel: CostsCardFuel | null | undefined): string {
  if (!fuel || !fuel.installed) return "Not available yet";
  const s = fuel.summary;
  if (!s.receipts) return `No fuel receipts recorded since ${formatDate(fuel.since)}`;
  const amount = `${num(s.gallons)} gal on ${s.receipts} receipt${s.receipts === 1 ? "" : "s"}`;
  return s.cents !== null ? `${money(s.cents)} for ${amount}` : amount;
}

/** Recorded costs, recorded mileage and recorded downtime — no estimates. */
export function CostsCard({ records, downtime90, canSeeCosts, fuel, timezone }: { records: VehicleRecords; downtime90: number; canSeeCosts: boolean; fuel?: CostsCardFuel | null; /** The company's time zone: readings are dated by its business day, not UTC. */ timezone?: string }) {
  // Readings marked wrong (20261120015100) are left out of the recorded miles.
  const odo = records.readings.rows.filter((r) => r.odometer_miles !== null && !r.set_aside_at);
  const latest = odo[0];
  const earliest = odo[odo.length - 1];
  const miles = latest && earliest && latest !== earliest ? latest.odometer_miles! - earliest.odometer_miles! : null;
  // The business day each reading was taken (walkthrough 2026-11-29: a UTC date ran a day ahead in the evening).
  const day = (iso: string) => todayIn(timezone, new Date(iso));
  const span = latest && earliest ? (day(earliest.read_at) === day(latest.read_at) ? `on ${formatDate(day(latest.read_at))}` : `between ${formatDate(day(earliest.read_at))} and ${formatDate(day(latest.read_at))}`) : "";
  const total = records.costs.rows.reduce((s, c) => s + Math.round(c.quantity * c.unit_cost_cents), 0);
  // Cost per mile only from costs on work orders opened within the recorded odometer span.
  const inSpan = new Set(records.workOrders.rows.filter((w) => earliest && latest && w.created_at >= earliest.read_at && w.created_at <= latest.read_at).map((w) => w.id));
  const spanCost = records.costs.rows.filter((c) => inSpan.has(c.work_order_id)).reduce((s, c) => s + Math.round(c.quantity * c.unit_cost_cents), 0);
  return (
    <Card>
      {/* Without cost access the card says nothing about costs (walkthrough 2026-11-29): it is about use and downtime. */}
      <CardHeader title={canSeeCosts ? "Costs and utilization" : "Utilization"} description={!canSeeCosts
        ? (fuel === undefined ? "Only recorded values." : "Only recorded values. Fuel comes from the receipts in Fuel and IFTA.")
        : fuel === undefined
        ? "Only recorded values. Fuel, insurance premiums and lease payments are not tracked in Taviron yet."
        : "Only recorded values. Fuel comes from the receipts in Fuel and IFTA. Insurance premiums and lease payments are not tracked in Taviron yet."} />
      <CardBody>
        <DescriptionList items={[
          { label: "Downtime, last 90 days", value: `${num(downtime90)} days out of service` },
          { label: "Recorded miles", value: miles !== null ? `${num(miles)} mi ${span}` : "Needs two odometer readings" },
          // Trucks only (fuel receipts belong to a truck); trailers pass no fuel and keep the line out.
          ...(fuel !== undefined ? [{ label: "Fuel bought, last 12 months", value: <span data-testid="truck-fuel">{fuelValue(fuel)}{fuel?.installed && <> · <Link href="/fleet/fuel" className="underline">Fuel and IFTA</Link></>}</span> }] : []),
          ...(canSeeCosts ? [
            { label: "Maintenance costs recorded", value: records.costs.available ? money(total) : "Not available" },
            { label: "Maintenance cost per mile", value: miles && miles > 0 && records.costs.available ? `${money(Math.round((spanCost / miles) * 100) / 100)} / mi (actual: costs on work orders opened in that span ÷ recorded miles)` : "Not enough recorded data" },
          ] : []),
        ]} />
      </CardBody>
    </Card>
  );
}
