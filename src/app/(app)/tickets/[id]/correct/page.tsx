import { notFound, redirect } from "next/navigation";
import { getSettings } from "@/server/data/settings";
import { vocabulary } from "@/lib/industry";
import { TicketForm } from "@/components/tickets/ticket-form";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { can } from "@/lib/permissions";
import { trimNumber } from "@/lib/fleet/labels";
import { requirePagePermission } from "@/server/auth";
import { businessToday } from "@/server/data/settings";
import { getLoadForTicket, getTicket, queueFilter } from "@/server/data/tickets";
import { returnTarget, withReturn } from "@/lib/safe-redirect";
import { pitDifferences } from "@/server/data/pit-tickets";
import { differenceText } from "@/lib/tickets/pit";
import { formatUnitQuantity } from "@/lib/units";

export const metadata = { title: "Correct delivery ticket" };

export default async function CorrectTicketPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ pad?: string; scale?: string; queue?: string; back?: string }> }) {
  const access = await requirePagePermission("tickets.edit");
  const { id } = await params;
  // Filled from the AI ticket reading (B84, TKP1): a suggestion in the form, saved only when a person corrects.
  const sp = await searchParams;
  const readPad = sp.pad && /^\d{1,9}$/.test(sp.pad) ? sp.pad : null;
  const readScale = sp.scale && /^[A-Za-z0-9 ./#-]{1,60}$/.test(sp.scale) ? sp.scale : null;
  // Opened from the review queue: the ticket opens in the same queue afterwards (walkthrough 2026-11-30).
  const filter = queueFilter(sp.queue);
  const back = returnTarget(sp.back)?.href;
  const queueKey = filter === "all" ? "review" : filter;
  const ticketQuery = filter ? (back ? withReturn(`?queue=${queueKey}`, back) : `?queue=${queueKey}`) : "";
  const detail = await getTicket(id);
  if (!detail) notFound();
  const t = detail.ticket;
  if (t.status === "voided" || t.status === "superseded") redirect(`/tickets/${id}`);
  if (t.status === "accepted" && !can(access, "tickets.review")) redirect(`/tickets/${id}`);
  const [ctx, { timezone }, pitDiffs] = await Promise.all([
    getLoadForTicket(t.load_id),
    businessToday(),
    // "Correct the ticket" from a pit difference (PT1): the pit's figure where the person corrects (walkthrough 2026-11-29).
    can(access, "tickets.review") ? pitDifferences(t.ticket_number) : Promise.resolve([]),
  ]);
  if (!ctx) notFound();
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  // Delivery time as entered: local business time.
  const local = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t.delivered_at));
  const part = (type: string) => local.find((p) => p.type === type)?.value ?? "";

  return (
    <>
      <PageHeader
        title={`Correct ticket ${t.ticket_number}`}
        crumbs={[{ label: words.documents, href: "/tickets" }, { label: t.ticket_number, href: `/tickets/${id}` }, { label: "Correct" }]}
        description={`${t.snapshot.order_number}${t.snapshot.without_dispatch ? "" : ` load ${t.snapshot.load_number}`} · ${t.snapshot.customer_name}`}
      />
      <div className="mb-5">
        <Notice title={`Revision ${t.revision} stays on record`}>
          Saving creates revision {t.revision + 1} of {t.ticket_number}. The current figures ({formatUnitQuantity(t.quantity, t.unit_code)}) remain visible in the history, and the
          corrected ticket is reviewed again.
        </Notice>
        {pitDiffs.map((d) => (
          <div key={d.id} className="mt-3">
            <Notice tone="warning" title={`${differenceText(d, d.ticket ?? { quantity: t.quantity, unit_code: t.unit_code })}`}>
              From pit ticket {d.ticket_number} ({d.location_name}){d.material ? `, ${d.material}` : ""}. Check the scale ticket: if the pit is right, change the quantity below; if this ticket is right, keep its figure on the Pit tickets page instead.
            </Notice>
          </div>
        ))}
        {readPad || readScale ? (
          <div className="mt-3">
            <Notice title="Filled from the AI reading">
              {readPad ? `Pad ticket # ${readPad}` : `Paper / scale ticket # ${readScale}`} was read from the photo (AI reading). Compare it with the paper before saving.
            </Notice>
          </div>
        ) : null}
      </div>
      <TicketForm
        mode="correct"
        ticketId={t.id}
        loadId={t.load_id}
        orderId={t.order_id}
        initial={{
          orderLineId: t.order_line_id,
          deliveredDate: `${part("year")}-${part("month")}-${part("day")}`,
          deliveredTime: t.snapshot.time_entered === false ? "" : `${part("hour")}:${part("minute")}`,
          quantity: trimNumber(t.quantity),
          unitCode: t.unit_code,
          externalReference: readScale ?? t.external_reference,
          padNumber: readPad ?? (t.pad_number ? String(t.pad_number) : ""),
          notes: t.notes,
          truckId: t.truck_id ?? "",
          trailerId: t.trailer_id ?? "",
          driverId: t.driver_id ?? "",
        }}
        lines={ctx.lines}
        units={ctx.units}
        trucks={ctx.trucks}
        trailers={ctx.trailers}
        drivers={ctx.drivers}
        assignment={ctx.assignment ? { truckId: ctx.assignment.truck_id, trailerId: ctx.assignment.trailer_id ?? "", driverId: ctx.assignment.driver_id } : null}
        cancelHref={`/tickets/${id}${ticketQuery}`}
        ticketNumber={t.ticket_number}
        ticketQuery={ticketQuery}
        canAccept={can(access, "tickets.review")}
        industry={(await getSettings().catch(() => null))?.industry}
        withoutDispatch={t.snapshot.without_dispatch === true}
      />
    </>
  );
}
