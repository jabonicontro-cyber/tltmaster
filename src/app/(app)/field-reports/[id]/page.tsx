import { notFound } from "next/navigation";
import { ReturnLink } from "@/components/ui/return-link";
import { CalendarRange, ClipboardList, Truck, Wrench } from "lucide-react";
import { ReportActions } from "@/components/field-reports/report-actions";
import { NotifyFleetPeople } from "@/components/field-reports/notify-fleet";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { DescriptionList } from "@/components/ui/description-list";
import { PageHeader } from "@/components/ui/page-header";
import { formatDate, formatDateTime } from "@/lib/dates";
import { REPORT_KIND_LABELS } from "@/lib/driver/rules";
import { can, ROLE_LABELS, type AppRole } from "@/lib/permissions";
import { isSafetyReport } from "@/lib/fleet/readiness";
import { loadDirectory } from "@/server/data/communications";
import { rolesWith } from "@/server/permission-holders";
import { requirePagePermission } from "@/server/auth";
import { fieldReportPhotos, getFieldReport } from "@/server/data/field-reports";
import { trailerWorkOrdersAvailable, workOrdersForReport } from "@/server/data/maintenance";
import { WO_STATUSES } from "@/lib/maintenance";
import { getUserNames } from "@/server/data/quotes";
import { businessToday } from "@/server/data/settings";

export const metadata = { title: "Driver report" };

const tone = { open: "amber", acknowledged: "blue", resolved: "green" } as const;

export default async function FieldReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ back?: string }> }) {
  const { back } = await searchParams;
  const access = await requirePagePermission("field_reports.view");
  const { id } = await params;
  const r = await getFieldReport(id);
  // A trailer report becomes a trailer work order once trailer work orders are installed (20261115000100).
  const trailerWorkOrders = Boolean(r?.trailer_id && r.equipment !== "truck" && can(access, "maintenance.manage") && (await trailerWorkOrdersAvailable()));
  if (!r) notFound();
  const [people, { timezone }, photos, linked] = await Promise.all([getUserNames(), businessToday(), fieldReportPhotos(r.id),
    // The work order made from this report (work_orders.field_report_id), for people who see maintenance.
    can(access, "maintenance.view") ? workOrdersForReport(r.id) : Promise.resolve([])]);
  // Once a work order exists for the report, the report links to it instead of offering a second one.
  const offerWorkOrder = linked.length === 0;
  const who = (u: string | null) => people[u ?? ""] ?? "Someone";
  const unit = r.equipment === "truck" ? r.snapshot.truck_unit : r.equipment === "trailer" ? r.snapshot.trailer_unit : null;
  // A breakdown or inspection report keeps the unit from being assigned until it is resolved, but it does not take the
  // unit out of service. Someone who may not change service status (fleet.service) is told who can, with a way to
  // message them (owner 2026-11-09: the next step where it is needed).
  const unsafeUnit = r.status !== "resolved" && isSafetyReport(r) && (r.equipment === "truck" || r.equipment === "trailer") ? `${r.equipment} ${unit ?? ""}`.trim() : null;
  const askOthers = Boolean(unsafeUnit) && !can(access, "fleet.service");
  const [serviceRoles, directory] = askOthers ? await Promise.all([rolesWith("fleet.service"), loadDirectory().catch(() => null)]) : [null, null];
  const servicePeople = (directory ?? [])
    .filter((p) => p.user_id !== access.userId && (serviceRoles ?? []).includes(p.role as AppRole))
    .map((p) => ({ id: p.user_id, name: p.name, role: ROLE_LABELS[p.role as AppRole] ?? p.role }));
  return (
    <>
      <ReturnLink back={back} />
      <PageHeader
        crumbs={[{ label: "Driver Reports", href: "/field-reports" }, { label: REPORT_KIND_LABELS[r.kind] }]}
        title={`${REPORT_KIND_LABELS[r.kind]} · ${r.snapshot.driver_name}`}
        description={`${r.snapshot.order_number} load ${r.snapshot.load_number} · ${formatDate(r.snapshot.load_date)}${r.snapshot.customer_name ? ` · ${r.snapshot.customer_name}` : ""}`}
        badges={<Badge tone={tone[r.status]}>{r.status}</Badge>}
        actions={can(access, "field_reports.manage") ? <ReportActions reportId={r.id} status={r.status} /> : undefined}
      />
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card>
          <CardHeader title="What the driver reported" description={`Sent ${formatDateTime(r.created_at, timezone)}`} />
          <CardBody>
            <p className="text-lg whitespace-pre-line">{r.description}</p>
            {/* Photos the driver added (20261120011100); none shown before that update is installed. */}
            {photos && photos.length > 0 && (
              <ul className="mt-4 flex flex-wrap gap-2" aria-label="Photos from the driver">
                {photos.map((p, i) => (
                  <li key={p.id}>
                    <a href={`/field-reports/photos/${p.id}`} target="_blank" rel="noopener noreferrer" className="block size-28 overflow-hidden rounded-lg ring-1 ring-line">
                      {/* eslint-disable-next-line @next/next/no-img-element -- short-lived signed link */}
                      <img src={`/field-reports/photos/${p.id}`} alt={`Photo ${i + 1} from the driver`} loading="lazy" className="size-full object-cover" />
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
          <CardBody className="border-t border-line">
            <DescriptionList items={[
              { label: "Equipment", value: unit ? `${r.equipment} ${unit}` : `Truck ${r.snapshot.truck_unit ?? "–"}${r.snapshot.trailer_unit ? ` · trailer ${r.snapshot.trailer_unit}` : ""}` },
              { label: "Acknowledged", value: r.acknowledged_at ? `${who(r.acknowledged_by)}, ${formatDateTime(r.acknowledged_at, timezone)}${r.acknowledge_note ? `: ${r.acknowledge_note}` : ""}` : "Not yet" },
              { label: "Resolved", value: r.resolved_at ? `${who(r.resolved_by)}, ${formatDateTime(r.resolved_at, timezone)} · ${r.resolution_note}` : "Not yet" },
            ]} />
          </CardBody>
        </Card>
        <div className="space-y-5">
        {unsafeUnit && (
          <Card>
            <CardHeader title="Not safe to drive" description={`It cannot be assigned until this report is resolved. Taking ${unsafeUnit} out of service is a separate step.`} />
            <CardBody className="space-y-3">
              {can(access, "fleet.service") ? (
                <p className="text-sm">You can take it out of service on the {r.equipment} record (Out of service).</p>
              ) : (
                <>
                  <p className="text-sm">Your role cannot take it out of service. These people can (fleet service status):</p>
                  {directory === null || serviceRoles === null ? (
                    <p className="text-sm text-muted">The list of people could not be read. Ask the owner or the shop to take it out of service.</p>
                  ) : (
                    <NotifyFleetPeople people={servicePeople} unit={unsafeUnit!} reportId={r.id} canMessage={can(access, "comms.message")} />
                  )}
                </>
              )}
            </CardBody>
          </Card>
        )}
        <Card>
          <CardHeader title="Act on it" description="The report does not change anything by itself." />
          <CardBody className="flex flex-col gap-2">
            {linked.map((w) => (
              <ButtonLink key={w.id} href={`/maintenance/work-orders/${w.id}`} variant="secondary" icon={<Wrench className="size-4" />}>
                Work order {w.number} · {WO_STATUSES[w.status] ?? w.status}
              </ButtonLink>
            ))}
            {can(access, "dispatch.view") && <ButtonLink href={`/dispatch?date=${r.snapshot.load_date}&load=${r.load_id}`} variant="secondary" icon={<CalendarRange className="size-4" />}>Open the load on dispatch</ButtonLink>}
            {can(access, "orders.view") && <ButtonLink href={`/orders/${r.order_id}`} variant="secondary" icon={<ClipboardList className="size-4" />}>Open the order</ButtonLink>}
            {can(access, "fleet.view") && r.truck_id && r.equipment !== "trailer" && <ButtonLink href={`/fleet/trucks/${r.truck_id}`} variant="secondary" icon={<Truck className="size-4" />}>Truck record and service status</ButtonLink>}
            {offerWorkOrder && can(access, "maintenance.manage") && r.truck_id && r.equipment !== "trailer" && <ButtonLink href={`/maintenance/work-orders/new?truck=${r.truck_id}&report=${r.id}&driver=${r.driver_id}`} variant="secondary" icon={<Wrench className="size-4" />}>Create a work order</ButtonLink>}
            {offerWorkOrder && trailerWorkOrders && <ButtonLink href={`/maintenance/work-orders/new?trailer=${r.trailer_id}&report=${r.id}&driver=${r.driver_id}`} variant="secondary" icon={<Wrench className="size-4" />}>Create a work order</ButtonLink>}
            {can(access, "fleet.view") && r.trailer_id && r.equipment !== "truck" && <ButtonLink href={`/fleet/trailers/${r.trailer_id}`} variant="secondary" icon={<Truck className="size-4" />}>Trailer record and service status</ButtonLink>}
          </CardBody>
        </Card>
        </div>
      </div>
    </>
  );
}
