import Link from "next/link";
import { getSettings } from "@/server/data/settings";
import { vocabulary } from "@/lib/industry";
import { ReturnLink } from "@/components/ui/return-link";
import { notFound } from "next/navigation";
import { TicketForm } from "@/components/tickets/ticket-form";
import { DescriptionList } from "@/components/ui/description-list";
import { Card, CardBody } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { formatDate } from "@/lib/dates";
import { trimNumber } from "@/lib/fleet/labels";
import { formatUnitQuantity } from "@/lib/units";
import { formatTime } from "@/lib/orders/schedule";
import { uuid } from "@/lib/schemas/common";
import { requirePagePermission } from "@/server/auth";
import { getLoadForTicket } from "@/server/data/tickets";
import { getSay } from "@/server/industry";
import { TicketJobForm } from "@/components/tickets/ticket-job-form";
import { can } from "@/lib/permissions";
import { getTicketEntryWithoutDispatch } from "@/server/data/ticket-jobs";
import { moduleIsOn } from "@/server/modules";
import { pitForEntry, type PitRow } from "@/server/data/pit-tickets";
import { materialDiffers, pitQuantity, pitTruckKey } from "@/lib/tickets/pit";

/** A pit ticket "hauled but not ticketed" this entry starts from (PT1): its figures fill the form; the office checks them. */
async function pitPrefill(pitId: string | undefined, canReview: boolean): Promise<PitRow | null> {
  if (!pitId || !canReview || !uuid.safeParse(pitId).success) return null;
  const entry = await pitForEntry(pitId);
  return entry && entry.state === "not_ticketed" ? entry.pit : null;
}

function PitNotice({ pit, orderMaterials = [] }: { pit: PitRow; orderMaterials?: string[] }) {
  // Walkthrough 2026-11-29: a pit row of #57 Stone was entered against a linehaul load without a word.
  const otherMaterial = materialDiffers(pit.material, orderMaterials);
  return (
    <div className="mb-5 space-y-3">
      <Notice title={`Filled in from pit ticket ${pit.ticket_number} (${pit.location_name})`}>
        Date, quantity ({pitQuantity(pit.quantity, pit.unit_code, pit.unit_text)}) and the paper / scale number come from the pit&apos;s file. Check them against the paper ticket before you submit; the ticket is then linked to the pit ticket.
      </Notice>
      {otherMaterial && (
        <Notice tone="warning" title="The material is different">
          The pit&apos;s file says {pit.material}; this order carries {orderMaterials.join(", ")}. Check that this is the right load before you submit.
        </Notice>
      )}
    </div>
  );
}

export async function generateMetadata() {
  return { title: (await getSay())("Enter delivery ticket") };
}

export default async function NewTicketPage({ searchParams }: { searchParams: Promise<{ load?: string; back?: string; customer?: string; pit?: string }> }) {
  const say = await getSay();
  const access = await requirePagePermission("tickets.edit");
  const { load: loadId, back, customer, pit: pitId } = await searchParams;
  const pit = await pitPrefill(pitId, can(access, "tickets.review"));
  // Dispatch switched off (MOD1): the ticket is entered against the customer's job instead of a dispatched load.
  if (!loadId && !(await moduleIsOn("dispatch"))) {
    const industry = (await getSettings().catch(() => null))?.industry;
    const words = vocabulary(industry);
    const data = await getTicketEntryWithoutDispatch();
    return (
      <>
        <ReturnLink back={back} />
        <PageHeader
          title={say("Enter delivery ticket")}
          crumbs={[{ label: words.documents, href: "/tickets" }, { label: words.enter }]}
          description={say("Pick the customer and their job, copy what the paper ticket says and add its photo. Truck and driver are optional.")}
        />
        {pit && <PitNotice pit={pit} />}
        <TicketJobForm data={data} industry={industry ?? undefined}
          prefill={pit ? { deliveredDate: pit.ticket_date, deliveredTime: pit.ticket_time ?? "", quantity: String(trimNumber(Number(pit.quantity))), externalReference: pit.ticket_number, notes: `From pit ticket ${pit.ticket_number} (${pit.location_name}).` } : undefined} canCreateJob={can(access, "orders.edit") || can(access, "orders.create")} canGoAheadForJob={can(access, "orders.edit")} initialCustomerId={customer && uuid.safeParse(customer).success ? customer : ""} />
      </>
    );
  }
  if (!loadId || !uuid.safeParse(loadId).success) notFound();
  const ctx = await getLoadForTicket(loadId);
  if (!ctx) notFound();
  const { load, order, assignment, lines, existing } = ctx;
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  const crumbs = [{ label: words.documents, href: "/tickets" }, { label: words.enter }];

  return (
    <>
      <ReturnLink back={back} />
      <PageHeader title={say(`Ticket for ${order.order_number} load ${load.load_number}`)} crumbs={crumbs} description={`${order.customer_name}${order.project_name ? ` · ${order.project_name}` : ""}`} />
      <Card className="mb-5">
        <CardBody>
          <DescriptionList
            items={[
              { label: "Planned", value: `${formatDate(load.load_date)}, ${formatTime(load.start_time)} – ${formatTime(load.end_time)}` },
              { label: "Planned quantity", value: load.planned_quantity !== null ? `${formatUnitQuantity(load.planned_quantity, load.unit_code)} (plan only)` : "Not planned" },
              { label: say("Job site"), value: [order.site_label || order.site_line1, order.site_city].filter(Boolean).join(", ") },
              { label: "Order", value: <Link href={`/orders/${order.id}`} className="underline">{order.order_number}</Link> },
            ]}
          />
        </CardBody>
      </Card>
      {!assignment ? (
        <Notice tone="warning" title="No truck and driver assigned">
          Assign this load on the <Link href={`/dispatch?date=${load.load_date}`} className="underline">dispatch board</Link> before entering its ticket.
        </Notice>
      ) : load.status === "canceled" ? (
        <Notice tone="warning" title="Load canceled">{say("Tickets can only be entered for planned loads.")}</Notice>
      ) : (
        <>
          {existing.length > 0 && (
            <div className="mb-5">
              <Notice tone="warning" title={say("This load already has a ticket")}>
                {existing.map((t) => (
                  <Link key={t.id} href={`/tickets/${t.id}`} className="mr-2 font-semibold underline">{t.ticket_number}</Link>
                ))}
               . Enter another only for a separate delivery (for example a split load). You will be asked to confirm.
              </Notice>
            </div>
          )}
          {pit && <PitNotice pit={pit} orderMaterials={lines.map((l) => l.description)} />}
          <TicketForm
            pitTicketId={pit?.id}
            mode="new"
            loadId={load.id}
            orderId={order.id}
            initial={{
              orderLineId: lines.length === 1 ? lines[0].id : "",
              deliveredDate: pit?.ticket_date ?? load.load_date,
              deliveredTime: pit?.ticket_time ?? "",
              quantity: pit ? String(trimNumber(Number(pit.quantity))) : "",
              unitCode: pit?.unit_code && ctx.units.some((u) => u.code === pit.unit_code) ? pit.unit_code : "",
              externalReference: pit?.ticket_number ?? "",
              notes: pit ? `From pit ticket ${pit.ticket_number} (${pit.location_name}).` : "",
              // The pit's truck when it is one of yours (the "differs from the assignment" hint then shows if it is not the assigned one).
              truckId: (pit?.truck && ctx.trucks.find((t) => t.active && pitTruckKey(t.unit_number) === pitTruckKey(pit.truck))?.id) || assignment.truck_id,
              trailerId: assignment.trailer_id ?? "",
              driverId: assignment.driver_id,
            }}
            lines={lines}
            units={ctx.units}
            trucks={ctx.trucks}
            trailers={ctx.trailers}
            drivers={ctx.drivers}
            assignment={{ truckId: assignment.truck_id, trailerId: assignment.trailer_id ?? "", driverId: assignment.driver_id }}
            cancelHref="/tickets"
            industry={(await getSettings().catch(() => null))?.industry}
          />
        </>
      )}
    </>
  );
}
