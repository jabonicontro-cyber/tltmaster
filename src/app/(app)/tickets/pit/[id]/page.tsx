import Link from "next/link";
import { notFound } from "next/navigation";
import { FilePlus2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { DescriptionList } from "@/components/ui/description-list";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { formatDate } from "@/lib/dates";
import { trimNumber } from "@/lib/fleet/labels";
import { uuid } from "@/lib/schemas/common";
import { shortUnit } from "@/lib/tickets/pit";
import { requirePagePermission } from "@/server/auth";
import { pitForEntry } from "@/server/data/pit-tickets";
import { moduleIsOn } from "@/server/modules";
import { can } from "@/lib/permissions";

export const metadata = { title: "Create a ticket from a pit ticket" };

/**
 * Create ticket from a pit ticket "hauled but not ticketed" (PT1): pick the load it belongs to; the normal ticket entry
 * opens filled in from the pit's figures (ticket number as the paper / scale number), and the office checks and submits
 * it. Nothing is created here. With Dispatch switched off, the entry starts from the customer's job instead.
 */
export default async function PitCreateTicketPage({ params }: { params: Promise<{ id: string }> }) {
  const access = await requirePagePermission("tickets.review");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const entry = await pitForEntry(id);
  if (!entry) notFound();
  const { pit, state, loads } = entry;
  const dispatchOn = await moduleIsOn("dispatch");
  const back = `/tickets/pit?state=not_ticketed`;
  const qty = `${trimNumber(Number(pit.quantity))} ${shortUnit(pit.unit_code, pit.unit_text)}`;

  return (
    <>
      <PageHeader
        title={`Create a ticket for pit ticket ${pit.ticket_number}`}
        crumbs={[{ label: "Pit tickets", href: "/tickets/pit" }, { label: pit.ticket_number }]}
        description="Choose the load this was. The ticket entry opens with the pit's figures filled in; check them against the paper ticket and submit."
      />
      <Card className="mb-5">
        <CardBody>
          <DescriptionList
            items={[
              { label: "Pit", value: pit.location_name },
              { label: "Date", value: `${formatDate(pit.ticket_date)}${pit.ticket_time ? ` ${pit.ticket_time}` : ""}` },
              { label: "Truck (from the pit's file)", value: pit.truck || "not in the file" },
              { label: "Quantity", value: qty },
              { label: "Material", value: pit.material || "not in the file" },
            ]}
          />
        </CardBody>
      </Card>

      {!can(access, "tickets.edit") ? (
        <Notice tone="warning" title="You cannot enter tickets">Entering tickets needs the permission to enter and correct tickets. Ask your company&apos;s owner, or ask someone in the office to create it.</Notice>
      ) : state !== "not_ticketed" ? (
        <Notice title="This pit ticket already has a match or a decision">
          It is no longer in Hauled but not ticketed. <Link href="/tickets/pit" className="font-semibold underline">Back to Pit tickets</Link>
        </Notice>
      ) : !dispatchOn ? (
        <Card>
          <CardHeader title="Enter it against the customer's job" description="Dispatch is switched off, so tickets are entered against the customer's job. The entry opens with the pit's figures filled in." />
          <CardBody>
            <ButtonLink href={`/tickets/new?pit=${pit.id}&back=${encodeURIComponent(back)}`} icon={<FilePlus2 className="size-4" aria-hidden />}>Open the ticket entry</ButtonLink>
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardHeader
            title="Which load was it?"
            description={loads.length ? "Loads on that day with a truck assigned. Same truck and this pit first; loads that already have a ticket are marked." : undefined}
          />
          {loads.length === 0 ? (
            <EmptyState
              title="No assigned load that day"
              description={<>No load on {formatDate(pit.ticket_date)} has {pit.truck ? `truck ${pit.truck} or ` : ""}this pit with a truck assigned. Plan and assign the load in <Link href={`/dispatch?date=${pit.ticket_date}`} className="font-semibold underline">Dispatch</Link> first, then come back; or mark the pit ticket Not ours.</>}
            />
          ) : (
            <ul className="divide-y divide-line" aria-label="Loads on that day">
              {loads.map((l) => (
                <li key={l.load_id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 sm:px-6">
                  <div className="min-w-0">
                    <p className="font-semibold"><span className="tabular">{l.order_number}</span> · load {l.load_number} · {l.customer_name ?? "customer"}</p>
                    <p className="text-sm text-muted">
                      {l.start_time ? `${l.start_time}–${l.end_time ?? ""}` : "time not set"} · truck {l.truck_unit ?? "none"} · {l.driver_name ?? "no driver"}
                    </p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {l.truck_matches && <Badge tone="green">Same truck</Badge>}
                      {l.pickup_matches && <Badge tone="blue">Loads at this pit</Badge>}
                      {l.has_ticket && <Badge tone="amber">Already has a ticket</Badge>}
                    </div>
                  </div>
                  <ButtonLink size="sm" variant={l.truck_matches && !l.has_ticket ? "primary" : "secondary"} href={`/tickets/new?load=${l.load_id}&pit=${pit.id}&back=${encodeURIComponent(back)}`} icon={<FilePlus2 className="size-4" aria-hidden />}>
                    Enter the ticket
                  </ButtonLink>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </>
  );
}
