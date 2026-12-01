import { CopyReference } from "@/components/ui/copy-reference";
import { getSettings } from "@/server/data/settings";
import { vocabulary } from "@/lib/industry";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, Printer } from "lucide-react";
import { ButtonLink } from "@/components/ui/button";
import { TicketActions } from "@/components/tickets/ticket-actions";
import { TicketStatusBadge } from "@/components/tickets/ticket-badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { DescriptionList } from "@/components/ui/description-list";
import { PageHeader } from "@/components/ui/page-header";
import { MistakeReports } from "@/components/tickets/mistake-reports";
import { mistakesForTicket } from "@/server/data/ticket-mistakes";
import { PitRowItem } from "@/components/tickets/pit-rows";
import { pitDifferences } from "@/server/data/pit-tickets";
import { ticketPrintDetails } from "@/server/data/ticket-pads";
import { Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatDate, formatDateTime } from "@/lib/dates";
import { trimNumber } from "@/lib/fleet/labels";
import { unitWord } from "@/lib/units";
import { can } from "@/lib/permissions";
import { FAR_FROM_PLAN, OVER_ORDER, plannedQuantityGap, reviewReasonLabel, TICKET_STATUS_LABELS } from "@/lib/tickets/rules";
import { requirePagePermission } from "@/server/auth";
import { createClient } from "@/server/supabase/server";
import { businessToday } from "@/server/data/settings";
import { afterAcceptSteps, CHECK_FILTERS, getTicket, getTicketContext, queueFilter, reviewQueuePosition } from "@/server/data/tickets";
import { QueueKeys } from "@/components/tickets/queue-keys";
import { TicketScanUpload } from "@/components/tickets/ticket-scan-upload";
import { TicketReading } from "@/components/tickets/ticket-reading";
import { GATE_LABELS } from "@/lib/ai/capabilities";
import { capabilityGate } from "@/server/ai/gates";
import { lineProgress } from "@/lib/tickets/context";
import { REVIEW_REASON_HELP } from "@/lib/tickets/rules";
import { formatCents } from "@/lib/money";
import { cn } from "@/lib/cn";
import { ReturnLink } from "@/components/ui/return-link";
import { returnTarget, withReturn } from "@/lib/safe-redirect";
import { getSay } from "@/server/industry";
import { formatUnitQuantity } from "@/lib/units";

export async function generateMetadata() {
  return { title: (await getSay())("Delivery ticket") };
}

const ACTION_LABELS = { submitted: "Submitted", flagged: "Flagged for review", accepted: "Accepted", voided: "Voided", corrected: "Corrected", photo_added: "Scan or photo added" } as const;
const FIELD_LABELS: Record<string, string> = {
  quantity: "Quantity",
  unit_code: "Unit",
  delivered_at: "Delivered at",
  external_reference: "Paper ticket #",
  order_line_id: "Order line",
  truck_id: "Truck",
  trailer_id: "Trailer",
  driver_id: "Driver",
  notes: "Notes",
};

const DONE_LABELS = { accepted: "Accepted", flagged: "Flagged", voided: "Voided" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function TicketPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ queue?: string; back?: string; saved?: string; photo?: string; count?: string; failed?: string; done?: string; doneId?: string; doneNo?: string }> }) {
  const say = await getSay();
  const access = await requirePagePermission("tickets.view");
  const { id } = await params;
  const sp = await searchParams;
  const { queue: queueParam, back } = sp;
  const detail = await getTicket(id);
  if (!detail) notFound();
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  // Opened from the review queue: show its position and where to go next.
  // The queue is "To check" or one of its filters (flagged / not flagged), so the position matches the list it came from.
  const filter = queueFilter(queueParam);
  const queueKey = filter === "all" ? "review" : filter;
  const [queue, context] = await Promise.all([filter ? reviewQueuePosition(id, filter) : Promise.resolve(null), getTicketContext(detail.ticket)]);
  const returnTo = returnTarget(back)?.href ?? (filter ? `/tickets?view=check${filter === "all" ? "" : `&show=${filter}`}` : null);
  const queueHref = (ticketId: string) => (returnTo ? withReturn(`/tickets/${ticketId}?queue=${queueKey}`, returnTo) : `/tickets/${ticketId}?queue=${queueKey}`);
  // Correcting from the queue keeps the reviewer in it (walkthrough 2026-11-30).
  const queueQuery = filter ? (returnTo ? withReturn(`?queue=${queueKey}`, returnTo) : `?queue=${queueKey}`) : "";
  // The decision just taken on the previous ticket of the queue, shown in the queue bar (not a toast over the buttons).
  const done = sp.done && sp.done in DONE_LABELS && sp.doneId && UUID.test(sp.doneId) && sp.doneNo && /^[A-Za-z0-9-]{1,40}$/.test(sp.doneNo)
    ? { label: DONE_LABELS[sp.done as keyof typeof DONE_LABELS], id: sp.doneId, number: sp.doneNo, flagged: sp.done === "flagged" }
    : null;
  const { ticket: t, revisions, events, units, people, photos, names } = detail;
  // After an accept (walkthrough 2026-11-30: a dead end): the next ticket to check, the order, and billing when that
  // order is now ready to bill. Shown on the next ticket's queue bar, or on this ticket when nothing follows in the queue.
  const after = done && done.label === "Accepted" ? await afterAcceptSteps(done.id, can(access, "billing.view"), filter ?? "all") : null;
  const nextHref = (ticketId: string) => (filter ? queueHref(ticketId) : `/tickets/${ticketId}?queue=review`);
  const [{ timezone }, mistakes, printDetails, pitDiffs] = await Promise.all([
    businessToday(),
    mistakesForTicket(t.ticket_number),
    // The matched pit ticket, as the printed copy shows it (owner walkthrough 2026-11-29); only for pit readers.
    ticketPrintDetails(t.id).catch(() => null),
    // The pit's own ticket says another quantity (PT1): a review reason for reviewers, the pit's figure first.
    can(access, "tickets.review") && t.status !== "voided" && t.status !== "superseded" ? pitDifferences(t.ticket_number) : Promise.resolve([]),
  ]);
  // Where the driver's phone was when the ticket was sent (B98); missing update or none recorded: nothing shown.
  const located = (await (await createClient()).from("ticket_locations").select("latitude, longitude, accuracy_m, recorded_at").in("ticket_id", revisions.map((r) => r.id)).limit(1).maybeSingle()).data as { latitude: number; longitude: number; accuracy_m: number | null; recorded_at: string } | null;
  // B84: reading the photo with AI is offered to reviewers of live tickets that have a photo; the gate decides if it runs.
  const reviewer = can(access, "tickets.review") && t.status !== "voided" && t.status !== "superseded" && photos.length > 0;
  const readGate = reviewer ? await capabilityGate("ticket_reading", access).catch(() => null) : null;
  const who = (uid: string | null) => (uid ? people[uid] ?? "Former user" : "System");
  // The unit next to a quantity, matched to the number ("1 load", "11 loads"; walkthrough 2026-11-29: "1 loads").
  const unitLabel = (code: string | null, quantity: number | string | null = 2) => unitWord(units.find((u) => u.code === code)?.label ?? code, quantity);
  const current = revisions.find((r) => r.status !== "superseded");
  // A correction's pad number change (TKP1): the database records the other fields' changes; the pad number is compared
  // between the revision a correction made and the one before it (walkthrough 2026-11-29: it was missing from History).
  const padChange = (revision: unknown) => {
    const n = Number(revision);
    const now = revisions.find((r) => r.revision === n);
    const before = revisions.find((r) => r.revision === n - 1);
    if (!now || !before || (now.pad_number ?? null) === (before.pad_number ?? null)) return null;
    return { from: before.pad_number ? String(before.pad_number) : "–", to: now.pad_number ? String(now.pad_number) : "–" };
  };
  const s = t.snapshot;
  const live = t.status !== "voided" && t.status !== "superseded";
  const progress = context.line ? lineProgress(context.line, context.lineTickets, t.id) : null;
  const loadTickets = context.lineTickets.filter((x) => x.load_id === t.load_id && x.id !== t.id);
  const a = context.assignment;
  const differs = (field: "truck_id" | "trailer_id" | "driver_id") => Boolean(a && (a[field] ?? null) !== (t[field] ?? null));
  // T4: more than the order line asks for is a reason to look before accepting, like the database's own flags.
  // Far from the load's plan, same unit (walkthrough 2026-11-30: 2.24 t on a 22 t load said "Nothing was flagged").
  // "Less" only when this is the load's only ticket: with several (trips of a truck day) each is a part of the plan.
  const planGapRaw = live && t.status !== "accepted" && !s.without_dispatch ? plannedQuantityGap(t.quantity, t.unit_code, { quantity: s.planned_quantity, unit: s.planned_unit_code }) : null;
  const planGap = planGapRaw === "under" && loadTickets.length > 0 ? null : planGapRaw;
  const planGapText = planGap && s.planned_quantity !== null
    ? `This is much ${planGap === "under" ? "less" : "more"} than the ${trimNumber(s.planned_quantity)} ${unitLabel(s.planned_unit_code, s.planned_quantity)} planned for the load (${trimNumber(t.quantity)} ${unitLabel(t.unit_code, t.quantity)} on this ticket).`
    : null;
  const reasons = [
    ...t.review_reasons,
    ...(live && t.status !== "accepted" && progress?.over && !t.review_reasons.includes(OVER_ORDER) ? [OVER_ORDER] : []),
    ...(planGapText ? [FAR_FROM_PLAN] : []),
  ];
  // The other ticket(s) a duplicate warning is about, linked inside the warning (T4).
  const sameReference = t.review_reasons.includes("duplicate_external_reference") && t.external_reference
    ? (((await (await createClient()).from("delivery_tickets").select("id, ticket_number").eq("external_reference", t.external_reference).neq("ticket_number", t.ticket_number).not("status", "in", "(voided,superseded)").limit(5)).data ?? []) as Array<{ id: string; ticket_number: string }>)
    : [];
  const samePad = t.review_reasons.includes("duplicate_pad_number") && t.pad_number
    ? (((await (await createClient()).from("delivery_tickets").select("id, ticket_number").eq("pad_number", t.pad_number).neq("ticket_number", t.ticket_number).not("status", "in", "(voided,superseded)").limit(5)).data ?? []) as Array<{ id: string; ticket_number: string }>)
    : [];
  const others: Record<string, Array<{ id: string; ticket_number: string }>> = { additional_ticket_for_load: loadTickets, duplicate_external_reference: sameReference, duplicate_pad_number: samePad };

  return (
    <>
      <ReturnLink back={returnTo ?? undefined} />
      {queue && <QueueKeys nextHref={queue.nextId && queue.nextId !== t.id ? queueHref(queue.nextId) : null} prevHref={queue.prevId ? queueHref(queue.prevId) : null} />}
      {queue && (
        <nav aria-label="Review queue" className="mb-3 flex flex-wrap items-center gap-3 rounded-control border border-line bg-card px-3 py-2 text-sm">
          {done && done.id !== t.id && (
            <span role="status" className="w-full text-sm">
              <strong>{done.label} {done.number}.</strong> {done.flagged ? "It stays in To check, marked Needs review, until an office reviewer corrects, accepts or voids it. " : ""}This is the next ticket.{" "}
              <Link href={queueHref(done.id)} className="font-semibold underline">Back to {done.number}</Link>
              {after && <>{" · "}<Link href={`/orders/${after.orderId}`} className="font-semibold underline">Back to {after.orderNumber}</Link></>}
              {after?.readyToBill && <>{" · "}{after.orderNumber} is ready to bill: <Link href={`/billing/orders/${after.orderId}`} className="font-semibold underline">Go to billing</Link></>}
            </span>
          )}
          <span className="font-semibold">
            {queue.position
              ? `To check: ${queue.position} of ${queue.total}${filter === "all" ? "" : ` (${CHECK_FILTERS[filter!].label.toLowerCase()})`}`
              : queue.total ? `Not in this list any more · ${queue.total} still to check` : "Nothing left to check"}
          </span>
          {queue.prevId && <Link href={queueHref(queue.prevId)} className="underline">Previous</Link>}
          {queue.nextId && queue.nextId !== t.id && <Link href={queueHref(queue.nextId)} className="underline">Next</Link>}
          <span className="ml-auto hidden text-xs text-muted sm:inline">Keys: J next · K previous · A accept (asks to confirm)</span>
        </nav>
      )}
      {done && done.id === t.id && after && (
        <div role="status" className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line bg-card px-3 py-2 text-sm" data-testid="after-accept">
          <span className="mr-auto">
            <strong>Accepted {t.ticket_number}.</strong>{" "}
            {after.readyToBill ? `${after.orderNumber} is now ready to bill.` : after.nextId ? "Next step:" : "Nothing else is waiting to be checked."}
          </span>
          {after.nextId && <ButtonLink href={nextHref(after.nextId)} size="sm">Next ticket</ButtonLink>}
          <ButtonLink href={`/orders/${after.orderId}`} size="sm" variant={after.nextId || after.readyToBill ? "secondary" : "primary"}>Back to {after.orderNumber}</ButtonLink>
          {after.readyToBill && <ButtonLink href={`/billing/orders/${after.orderId}`} size="sm" variant={after.nextId ? "secondary" : "primary"}>Go to billing</ButtonLink>}
        </div>
      )}
      <PageHeader
        title={`${words.document} ${t.ticket_number}`}
        crumbs={[{ label: words.documents, href: "/tickets" }, { label: t.ticket_number }]}
        badges={
          <>
            <TicketStatusBadge status={t.status} />
            <CopyReference value={t.ticket_number} label="reference" />
            {t.revision > 1 && <span className="text-sm font-semibold text-muted">Revision {t.revision}</span>}
          </>
        }
        description={
          <>
            <Link href={`/orders/${t.order_id}`} className="font-semibold text-ink hover:underline">{s.order_number}</Link>{s.without_dispatch ? "" : ` load ${s.load_number}`} · {s.customer_name}
            {t.external_reference ? <> · {say("Paper / scale ticket #")} <span className="font-semibold text-ink">{t.external_reference}</span></> : null}
            {t.pad_number ? <> · Pad ticket # <span className="font-semibold text-ink tabular">{String(t.pad_number)}</span></> : null}
          </>
        }
        actions={
          t.status !== "superseded" ? (
            <>
            {/* A printed copy for customers who want paper (TKP1): what this page shows, without prices. */}
            <ButtonLink href={`/tickets/${t.id}/print`} variant="secondary" icon={<Printer className="size-4" aria-hidden />}>Print</ButtonLink>
            <TicketActions
              ticketId={t.id}
              ticketNumber={t.ticket_number}
              correctHref={`/tickets/${t.id}/correct${queueQuery}`}
              orderId={t.order_id}
              status={t.status}
              permissions={{ edit: can(access, "tickets.edit"), review: can(access, "tickets.review") }}
              caution={(reasons.length > 0 || pitDiffs.length > 0) && t.status !== "accepted"}
              queue={queue ? { nextHref: queue.nextId && queue.nextId !== t.id ? queueHref(queue.nextId) : null, doneHref: returnTo ?? "/tickets?view=check" } : null}
            />
            </>
          ) : undefined
        }
      />

      {/* The driver's "Mistake on my ticket" reports (TM1): the office corrects the ticket; the driver never does. */}
      <MistakeReports
        reports={mistakes}
        driverName={(id) => names.drivers.get(id) ?? "the driver"}
        timeZone={timezone}
        canReview={can(access, "tickets.review")}
        title={mistakes.some((m) => m.status === "open") ? "The driver says this ticket has a mistake" : "Driver reports on this ticket"}
        description="Check the paper ticket or the photo. Correct the ticket if it is wrong; the report is then marked handled."
        ticketLinks={false}
        correctHref={can(access, "tickets.edit") && live && current ? `/tickets/${current.id}/correct` : null}
      />
      {pitDiffs.length > 0 && (
        <Card className="mb-5">
          <CardHeader title="The pit's ticket says something different" description="From the pit's ticket report. Check the scale ticket: correct this ticket if it is wrong, or keep its figure with a note. Nothing changes by itself." />
          <ul className="divide-y divide-line" aria-label="Pit ticket differences" data-testid="pit-differences">
            {pitDiffs.map((r) => <PitRowItem key={r.id} row={r} timeZone={timezone} canEdit={can(access, "tickets.edit")} showPrice={false} />)}
          </ul>
        </Card>
      )}
      <div className="mb-5 space-y-3">
        {sp.saved === "submitted" && (
          <p role="status" className="rounded-xl border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900">
            {say(`Ticket ${t.ticket_number} submitted.`)}
            {sp.photo === "attached" && ` ${Number(sp.count) > 1 ? `${Number(sp.count)} photos` : "Photo"} attached.`}
          </p>
        )}
        {sp.saved === "submitted" && sp.photo === "failed" && (
          <Notice tone="warning" title="The photo was not attached">
            The ticket is saved, but {Number(sp.failed) > 1 ? `${Number(sp.failed)} photos` : "the photo"} could not be added. Add it under Paper ticket photos below.
          </Notice>
        )}
        {t.status === "superseded" && current && (
          <Notice tone="warning" title={`This is revision ${t.revision}, replaced by a correction`}>
            See the <Link href={`/tickets/${current.id}`} className="font-semibold underline">current revision {current.revision}</Link>.
          </Notice>
        )}
        {t.status === "voided" && (
          <Notice tone="warning" title="Voided">
            {t.void_reason} · {who(t.voided_by)}, {formatDateTime(t.voided_at, timezone)}. The ticket no longer counts for the load.
          </Notice>
        )}
        {reasons.length > 0 && t.status !== "voided" && (
          <Notice tone="warning" title={t.status === "accepted" ? "Flags raised when submitted (resolved: accepted by a reviewer)" : t.status === "superseded" ? "Flags on this revision" : "Needs office review before it counts as verified"}>
            <ul className="space-y-2" aria-label="Review reasons">
              {reasons.map((r) => {
                const help = REVIEW_REASON_HELP[r];
                const linked = t.status !== "accepted" ? others[r] ?? [] : [];
                return (
                  <li key={r}>
                    <p className="flex gap-1.5 font-semibold"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {r === FAR_FROM_PLAN && planGapText ? planGapText : say(reviewReasonLabel(r))}</p>
                    {linked.length > 0 && (
                      <p className="mt-0.5 ml-6 text-sm">
                        {say(linked.length === 1 ? "The other ticket: " : "The other tickets: ")}
                        {linked.map((x, i) => <span key={x.id}>{i > 0 ? ", " : ""}<Link href={`/tickets/${x.id}`} className="font-semibold underline">{x.ticket_number}</Link></span>)}
                      </p>
                    )}
                    {help && t.status !== "accepted" && (
                      <dl className="mt-0.5 ml-6 grid gap-0.5 text-sm">
                        <div><dt className="inline font-semibold">Why it matters: </dt><dd className="inline">{say(help.why)}</dd></div>
                        <div><dt className="inline font-semibold">Next: </dt><dd className="inline">{say(help.next)}</dd></div>
                        <div><dt className="inline font-semibold">Handled by: </dt><dd className="inline">{help.who}</dd></div>
                      </dl>
                    )}
                  </li>
                );
              })}
            </ul>
          </Notice>
        )}
        {t.status === "submitted" && reasons.length === 0 && (
          <Notice title="Received, not verified yet">
            {say("Nothing was flagged. Compare it with the paper ticket or photo, then accept it. Until then it does not count as verified for billing.")}
          </Notice>
        )}
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        {/* The paper ticket next to the figures (walkthrough 2026-11-30: the photo was far down the page): on wide screens
            it heads the right-hand column, on a phone it follows the delivery figures. */}
        <div className="xl:col-span-2 xl:row-start-1">
          <Card>
            <CardHeader title="Delivery" description={say("As entered from the paper or scale ticket.")} />
            <CardBody>
              <DescriptionList
                items={[
                  { label: "Delivered", value: <span className="text-lg font-black tabular">{trimNumber(t.quantity)} {unitLabel(t.unit_code, t.quantity)}</span> },
                  { label: s.time_entered === false ? "Delivered on" : "Delivered at", value: s.time_entered === false ? `${formatDate(s.load_date)} (time not entered)` : formatDateTime(t.delivered_at, timezone) },
                  { label: "Material / line", value: s.line_description + (s.line_unit_code && s.line_unit_code !== t.unit_code ? ` (order line in ${unitLabel(s.line_unit_code)})` : "") },
                  { label: say("Paper / scale ticket #"), value: t.external_reference },
                  // The company's own printed blank ticket (TKP1), kept apart from the pit's scale number.
                  { label: "Pad ticket #", value: t.pad_number ? String(t.pad_number) : "" },
                  ...(printDetails?.pitShown && printDetails.pitTicketNumber
                    ? [{ label: "Pit ticket", value: <Link href="/tickets/pit?state=matched" className="font-semibold text-brand-fg hover:underline">{printDetails.pitTicketNumber} (matched)</Link> }]
                    : []),
                  s.without_dispatch
                    ? { label: "Job", value: `${s.order_number} · entered without dispatch` }
                    : {
                        label: "Planned for this load",
                        value: `${formatDate(s.load_date)}${s.planned_quantity !== null ? ` · ${trimNumber(s.planned_quantity)} ${unitLabel(s.planned_unit_code, s.planned_quantity)} (plan only)` : ""}`,
                      },
                  {
                    label: "Truck · driver",
                    value: `${s.truck_unit ? `${s.truck_unit}${s.trailer_unit ? ` + ${s.trailer_unit}` : ""}` : "No truck recorded"} · ${(t.driver_id ? names.drivers.get(t.driver_id) : null) ?? s.driver_name ?? "no driver recorded (not counted for driver pay)"}`,
                  },
                  { label: "Entered", value: `${formatDateTime(t.created_at, timezone)} by ${who(t.created_by)}` },
                  ...(t.reviewed_at ? [{ label: t.status === "needs_review" ? "Flagged" : "Reviewed", value: `${formatDateTime(t.reviewed_at, timezone)} by ${who(t.reviewed_by)}${t.review_note ? `: ${t.review_note}` : ""}` }] : []),
                  ...(t.correction_reason ? [{ label: "Correction reason", value: t.correction_reason, wide: true }] : []),
                  { label: "Notes", value: t.notes, wide: true },
                ]}
              />
            </CardBody>
          </Card>
        </div>

        <div className="space-y-5 self-start xl:col-start-3 xl:row-span-2 xl:row-start-1">
          <Card>
            <CardHeader
              title={say(`Paper ticket photos (${photos.length})`)}
              description={photos.length ? say("From the driver or the office. Kept with the ticket number through corrections and voids. Each opens a link valid for one minute.") : "No photo or scan is attached yet."}
            />
            {live && can(access, "tickets.edit") && (
              <div className="border-b border-line px-5 py-3 sm:px-6"><TicketScanUpload ticketId={t.id} /></div>
            )}
            {photos.length > 0 && (
              <CardBody>
                <ul className={cn("grid gap-3", photos.length === 1 ? "grid-cols-1" : "grid-cols-2 sm:grid-cols-3 xl:grid-cols-2")} aria-label={say("Paper ticket photos")}>
                  {photos.map((p, i) => {
                    const rev = revisions.find((r) => r.id === p.ticket_id)?.revision;
                    return (
                      <li key={p.id}>
                        <a href={`/tickets/photos/${p.id}`} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-xl border border-line hover:border-strong">
                          {/* eslint-disable-next-line @next/next/no-img-element -- served through an authorized, short-lived link */}
                          <img src={`/tickets/photos/${p.id}`} alt={say(`Paper ticket photo ${i + 1}`)} loading="lazy" className="aspect-[3/4] max-h-[32rem] w-full bg-surface object-contain" />
                        </a>
                        <p className="mt-1 text-xs text-muted">
                          {formatDateTime(p.attached_at, timezone)} · {Math.ceil(p.size_bytes / 1024)} KB{rev && revisions.length > 1 ? ` · revision ${rev}` : ""}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </CardBody>
            )}
            {readGate && (
              <TicketReading
                ticketId={t.id}
                photos={photos.map((p, i) => ({ id: p.id, label: `Photo ${i + 1}` }))}
                ai={{ state: readGate.state, label: GATE_LABELS[readGate.state], canRun: readGate.canRun, reasons: can(access, "settings.manage") ? readGate.reasons : null }}
                correctHref={can(access, "tickets.edit") ? `/tickets/${t.id}/correct` : null}
              />
            )}
          </Card>

          <Card>
            <CardHeader title="History" description={say("All actions on this ticket number, newest first.")} />
            <ol className="px-5 py-3 sm:px-6" aria-label={say("Ticket history")}>
              {events.map((e) => (
                <li key={e.id} className="relative border-l-2 border-line pb-4 pl-4 last:pb-0">
                  <span className="absolute top-1 -left-[5px] size-2 rounded-full bg-strong" aria-hidden />
                  <p className="text-sm font-semibold">
                    {ACTION_LABELS[e.action]}
                    {e.action === "corrected" && e.details.revision ? ` → revision ${e.details.revision}` : ""}
                    <span className="font-normal text-muted"> · {TICKET_STATUS_LABELS[e.to_status]}</span>
                  </p>
                  {e.note && <p className="text-sm">{e.note}</p>}
                  {e.action === "corrected" && padChange(e.details.revision) && (
                    <p className="text-sm">
                      <span className="text-muted">Pad ticket #:</span>{" "}
                      <span className="line-through decoration-muted">{padChange(e.details.revision)!.from}</span> → {padChange(e.details.revision)!.to}
                    </p>
                  )}
                  {e.details.changes &&
                    Object.entries(e.details.changes).map(([k, c]) => (
                      <p key={k} className="text-sm">
                        <span className="text-muted">{say(FIELD_LABELS[k] ?? k)}:</span>{" "}
                        {k.endsWith("_id") ? "changed" : (
                          <>
                            <span className="line-through decoration-muted">{k === "delivered_at" ? formatDateTime(String(c.from), timezone) : String(c.from ?? "–")}</span> →{" "}
                            {k === "delivered_at" ? formatDateTime(String(c.to), timezone) : String(c.to ?? "–")}
                          </>
                        )}
                      </p>
                    ))}
                  <p className="text-xs text-muted">{formatDateTime(e.occurred_at, timezone)} · {who(e.actor_id)}</p>
                </li>
              ))}
            </ol>
          </Card>
        </div>

        <div className="space-y-5 xl:col-span-2 xl:row-start-2">
          <Card>
            <CardHeader title="Delivery context" description={say("From the order, the dispatch assignment and the other tickets on this order line. Same unit only. Nothing is converted.")} />
            <CardBody className="space-y-4">
              {progress ? (
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4" aria-label="Order line progress">
                  <div><dt className="text-muted">Ordered</dt><dd className="font-semibold tabular">{progress.ordered} {unitLabel(progress.unit, progress.ordered)}</dd></div>
                  <div><dt className="text-muted">{say("Verified on other tickets")}</dt><dd className="font-semibold tabular">{progress.verifiedOthers} {unitLabel(progress.unit, progress.verifiedOthers)}</dd></div>
                  <div><dt className="text-muted">{say("This ticket")}</dt><dd className="font-semibold tabular">{progress.thisTicket ?? `other unit (${unitLabel(t.unit_code)})`}</dd></div>
                  <div>
                    <dt className="text-muted">Remaining after this</dt>
                    <dd className={cn("font-semibold tabular", progress.over && "text-brand-fg")}>{progress.over ? `${progress.remainingAfterThis.replace("-", "")} over the order` : progress.remainingAfterThis}</dd>
                  </div>
                  {progress.pendingOthers !== "0" && <div className="col-span-2 sm:col-span-4 text-muted">Also waiting for review on this line: {progress.pendingOthers} {unitLabel(progress.unit, progress.pendingOthers)}.</div>}
                  {progress.otherUnitTickets > 0 && <div className="col-span-2 sm:col-span-4 text-muted">{progress.otherUnitTickets} ticket(s) on this line are in another unit and are not added.</div>}
                </dl>
              ) : (
                <p className="text-sm text-muted">The order line could not be loaded.</p>
              )}
              <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
                {context.line && <div><dt className="inline text-muted">Order price (as accepted): </dt><dd className="inline tabular">{formatCents(context.line.unit_rate_cents)} per {unitLabel(context.line.unit_code, 1)}: not changed by tickets</dd></div>}
                {context.order && <div><dt className="inline text-muted">Customer PO: </dt><dd className="inline">{context.order.customer_po || "none on the order"}</dd></div>}
                {context.order && <div><dt className="inline text-muted">Site: </dt><dd className="inline">{[context.order.site_label, context.order.site_city].filter(Boolean).join(", ") || "–"}</dd></div>}
                {!s.without_dispatch && <div>
                  <dt className="inline text-muted">Dispatch assignment: </dt>
                  <dd className="inline">
                    {!a ? "not found" : differs("truck_id") || differs("trailer_id") || differs("driver_id") ? <strong className="text-brand-fg">differs from this ticket ({[differs("truck_id") && "truck", differs("trailer_id") && "trailer", differs("driver_id") && "driver"].filter(Boolean).join(", ")})</strong> : say("matches this ticket")}
                    {a?.status === "canceled" ? " (assignment since removed)" : ""}
                  </dd>
                </div>}
                <div className="sm:col-span-2">
                  <dt className="inline text-muted">{say("Other tickets on this load:")}</dt>
                  <dd className="inline">
                    {loadTickets.length === 0 ? "none" : loadTickets.map((x, i) => (
                      <span key={x.id}>{i > 0 ? ", " : ""}<Link href={`/tickets/${x.id}`} className="font-semibold underline">{x.ticket_number}</Link> ({TICKET_STATUS_LABELS[x.status].toLowerCase()}, {trimNumber(x.quantity)} {unitLabel(x.unit_code, x.quantity)})</span>
                    ))}
                  </dd>
                </div>
              </dl>
            </CardBody>
          </Card>

          {located ? (
            <Card>
              <CardHeader title="Where it was sent" description={say(`Recorded by the driver's phone when the ticket was sent, ${formatDateTime(located.recorded_at, timezone)}. Shown to the customer with the confirmed ticket.`)} />
              <CardBody>
                <p className="text-sm">
                  <span className="font-semibold tabular">{Number(located.latitude).toFixed(5)}, {Number(located.longitude).toFixed(5)}</span>
                  {located.accuracy_m ? <span className="text-muted"> (within about {Math.round(Number(located.accuracy_m))} m)</span> : null}
                  {" · "}
                  <a className="underline" href={`https://www.openstreetmap.org/?mlat=${located.latitude}&mlon=${located.longitude}#map=17/${located.latitude}/${located.longitude}`} target="_blank" rel="noopener noreferrer">Show on a map</a>
                </p>
              </CardBody>
            </Card>
          ) : null}

          {revisions.length > 1 && (
            <Card>
              <CardHeader title="Revisions" description="Every revision is kept. Only the newest is current." />
              <TableWrap>
                <Table>
                  <thead>
                    <tr>
                      <Th>Rev</Th>
                      <Th>Quantity</Th>
                      <Th className="hidden sm:table-cell">Delivered at</Th>
                      <Th className="hidden md:table-cell">Paper #</Th>
                      <Th>Status</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {revisions.map((r) => (
                      <Tr key={r.id}>
                        <Td>
                          <Link href={`/tickets/${r.id}`} className="font-semibold hover:underline">{r.revision}</Link>
                          {r.id === t.id && <span className="ml-1 text-xs text-muted">(viewing)</span>}
                        </Td>
                        <Td className="tabular">{formatUnitQuantity(r.quantity, r.unit_code)}</Td>
                        <Td className="hidden sm:table-cell">{formatDateTime(r.delivered_at, timezone)}</Td>
                        <Td className="hidden md:table-cell">{r.external_reference || "–"}</Td>
                        <Td><TicketStatusBadge status={r.status} /></Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </TableWrap>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
