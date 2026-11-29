import Link from "next/link";
import { notFound } from "next/navigation";
import { PrintButton } from "@/components/portal/print-button";
import { PrintedTicket, type PrintedField } from "@/components/tickets/printed-ticket";
import { buttonClasses } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { formatDate, todayIn } from "@/lib/dates";
import { trimNumber } from "@/lib/fleet/labels";
import { vocabulary } from "@/lib/industry";
import { can } from "@/lib/permissions";
import { copyFooterRight, timeOfDay } from "@/lib/tickets/pads";
import { requirePagePermission } from "@/server/auth";
import { businessToday, getSettings } from "@/server/data/settings";
import { orderSite, printedCompany, siteTimes, ticketPrintDetails } from "@/server/data/ticket-pads";
import { getTicket } from "@/server/data/tickets";

export const metadata = { title: "Printed ticket" };

/**
 * A printed copy of a delivery ticket (TKP1), for customers who want paper: the load details, a "checked by office"
 * line once accepted, and a signature line. Always light (force-light). It shows what the person may already read on
 * the ticket page (tickets.view, row-level security): no prices or amounts, the pit ticket only for people who read
 * pit tickets (tickets.review), arrival and departure only for people who see stop times (dispatch or billing).
 */
export default async function PrintedTicketPage({ params }: { params: Promise<{ id: string }> }) {
  const access = await requirePagePermission("tickets.view");
  const { id } = await params;
  const detail = await getTicket(id);
  if (!detail) notFound();
  const { ticket: t, revisions, units, names } = detail;
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  const s = t.snapshot;
  const current = revisions.find((r) => r.status !== "superseded");
  const seesStops = can(access, "dispatch.view") || can(access, "billing.view");
  const [company, { timezone }, extras, site, stops] = await Promise.all([
    printedCompany(access.companyId, access.companyName),
    businessToday(),
    ticketPrintDetails(t.id),
    orderSite(t.order_id),
    seesStops && !s.without_dispatch ? siteTimes(t.load_id) : Promise.resolve(null),
  ]);
  const unitLabel = (code: string | null) => units.find((u) => u.code === code)?.label.toLowerCase() ?? code ?? "";
  const back = `/tickets/${t.id}`;
  const header = (
    <PageHeader
      title={`Print ${words.document.toLowerCase()} ${t.ticket_number}`}
      crumbs={[{ label: words.documents, href: "/tickets" }, { label: t.ticket_number, href: back }, { label: "Print" }]}
      actions={
        <>
          {t.status !== "superseded" ? <PrintButton /> : null}
          <Link href={back} className={buttonClasses("ghost")}>Back to the {words.document.toLowerCase()}</Link>
        </>
      }
    />
  );

  if (t.status === "superseded") {
    return (
      <>
        {header}
        <Notice tone="warning" title="This revision was replaced by a correction">
          Print the current one instead: {current ? <Link href={`/tickets/${current.id}/print`} className="font-semibold underline">revision {current.revision}</Link> : "open the ticket again"}.
        </Notice>
      </>
    );
  }

  const day = s.time_entered === false ? s.load_date : todayIn(timezone, new Date(t.delivered_at));
  const truck = s.truck_unit ? `${s.truck_unit}${s.trailer_unit ? ` + ${s.trailer_unit}` : ""}` : "";
  const driver = (t.driver_id ? names.drivers.get(t.driver_id) : null) ?? s.driver_name ?? "";
  const missing = "Not recorded";
  const fields: PrintedField[] = [
    { label: "Date", value: formatDate(day) },
    { label: "Truck", value: truck || missing },
    { label: "Driver", value: driver || missing },
    { label: "Customer", value: s.customer_name },
    { label: words.Site, value: site === null ? "Not shown" : site || missing, wide: true },
    { label: words.Material, value: s.line_description },
    { label: "Quantity", value: `${trimNumber(t.quantity)} ${unitLabel(t.unit_code)}` },
    { label: "Order", value: s.without_dispatch ? s.order_number : `${s.order_number}, load ${s.load_number}` },
    ...(t.external_reference ? [{ label: "Paper / scale ticket", value: t.external_reference }] : []),
    ...(t.pad_number ? [{ label: "Pad ticket", value: String(t.pad_number) }] : []),
    ...(extras?.pitShown ? [{ label: "Pit ticket", value: extras.pitTicketNumber ?? "Not matched" }] : []),
    ...(stops ? [
      { label: "Arrived", value: timeOfDay(stops.arrived_at, timezone) || missing },
      { label: "Left", value: timeOfDay(stops.departed_at, timezone) || missing },
    ] : []),
  ];
  const checked = t.status === "accepted" && t.reviewed_at;
  const footer = checked ? (
    <span className="font-bold text-ink">✓ Checked by office · {formatDate(todayIn(timezone, new Date(t.reviewed_at!)))}</span>
  ) : t.status === "voided" ? "Voided: this ticket does not count" : "Not checked by the office yet";

  return (
    <>
      <div className="no-print">
        {header}
        {t.status === "voided" ? <div className="mb-4"><Notice tone="warning" title="Voided">The copy is marked VOIDED.</Notice></div> : null}
      </div>
      <div className="force-light print-area mx-auto max-w-[8.5in]" data-testid="ticket-copy">
        <div className="bg-card p-[0.5in] shadow-card ring-1 ring-line print:p-0 print:shadow-none print:ring-0">
          <PrintedTicket
            className="min-h-[4.7in]"
            company={company}
            title={words.single}
            number={t.ticket_number}
            fields={fields}
            footer={footer}
            footerRight={copyFooterRight(extras?.sample ?? false, formatDate(todayIn(timezone)))}
            stamp={t.status === "voided" ? "VOIDED" : undefined}
          />
        </div>
      </div>
    </>
  );
}
