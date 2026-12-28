import { CopyReference } from "@/components/ui/copy-reference";
import Link from "next/link";
import { notFound } from "next/navigation";
import { OrderActions } from "@/components/orders/order-actions";
import { QuoteLinesTable } from "@/components/quotes/quote-lines-table";
import { Badge, OrderStatusBadge, SampleBadge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { DescriptionList } from "@/components/ui/description-list";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { addDays, formatDate, formatDateTime } from "@/lib/dates";
import { formatBp, formatCents } from "@/lib/money";
import { buildOrderTimeline } from "@/lib/orders/history";
import { formatScheduleDates, formatTime, formatWindow, isPastRequested } from "@/lib/orders/schedule";
import { canEditOrderLines, ORDER_STATUS_LABELS } from "@/lib/orders/status";
import { can, canChangeOrderUrgencyAndStops, canConfirmPrices, canCreateOrders, isOwnDirectOrder } from "@/lib/permissions";
import { correctableLines, lastPriceCorrection, priceCheckPending, typedPriceLines } from "@/lib/orders/price-check";
import { PriceCheckNotice } from "@/components/orders/price-check";
import { orderCostIncreases } from "@/server/data/costs";
import { repeatCostChecks } from "@/server/data/repeat-costs";
import { RepeatCostCheckList } from "@/components/orders/repeat-cost-check";
import { requirePagePermission } from "@/server/auth";
import { DeliveryCard } from "@/components/delivery/delivery-card";
import { getOrderDelivery } from "@/server/data/delivery";
import { getOrderDispatch } from "@/server/data/dispatch";
import { liveTicketsForLoads, orderLineTickets } from "@/server/data/tickets";
import { lineProgress } from "@/lib/tickets/context";
import { TicketStatusBadge } from "@/components/tickets/ticket-badge";
import { getOrderDetail, getOrderDocuments, getOrderJobType, getOrderPickup, getOrderStops } from "@/server/data/orders";
import { OrderDocuments } from "@/components/orders/order-documents";
import { getUserNames } from "@/server/data/quotes";
import { OrderJobType } from "@/components/orders/order-job-type";
import { OrderStopsPanel } from "@/components/orders/order-stops-panel";
import { haulsAggregate, industryOf } from "@/lib/industry";
import { stopsSummary } from "@/lib/orders/stops";
import { OrderPickup } from "@/components/orders/order-pickup";
import { partsLine, tripSentence } from "@/lib/dispatch/trip-times";
import { tripEstimates } from "@/server/data/trip-times";
import { getOrderReadiness } from "@/server/data/billing";
import { getOrderUrgency } from "@/server/data/urgency";
import { OrderProgress } from "@/components/orders/order-progress";
import { UrgencyPanel } from "@/components/orders/urgency-panel";
import { ReturnLink } from "@/components/ui/return-link";
import { orderProgress } from "@/lib/orders/progress";
import { planLine } from "@/lib/dispatch/load-build";
import { businessToday, getSettings } from "@/server/data/settings";
import { DirectionsRiskBadge, DirectionsStatusBadge } from "@/components/sites/directions-status";
import { directionsStatus } from "@/lib/sites";
import { OrderBase } from "@/components/bases/order-base-form";
import { baseOptions, recordBase } from "@/server/data/bases";
import { OrderTrackingCard } from "@/components/portal/order-tracking-card";
import { getSay } from "@/server/industry";
import { getModulesOff } from "@/server/modules";
import { RepeatOrder } from "@/components/orders/repeat-order";
import { closedDaysOrEmpty } from "@/server/data/closed-days";
import { closedDayLabels } from "@/lib/closed-days";
import { getOrderOrigin } from "@/server/data/standing-jobs";
import { weekdayName, isoWeekday } from "@/lib/orders/standing-jobs";
import { formatUnitQuantity } from "@/lib/units";

export const metadata = { title: "Order" };

export default async function OrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ back?: string; base_saved?: string; base_error?: string; pickup_saved?: string; pickup_error?: string; move?: string }> }) {
  const [say, access] = await Promise.all([getSay(), requirePagePermission("orders.view")]);
  const { id } = await params;
  const { back, base_saved: baseSaved, base_error: baseError, pickup_saved: pickupSaved, pickup_error: pickupError, move: moveParam } = await searchParams;
  // Everything that needs only the order's id is read together (each reader still applies row-level security and the
  // permission checks below); what depends on the order or its loads follows in one more step.
  const [bases, orderBase, pickup, stops, companySettings, jobType, docs, detail, { timezone, today }, dispatch, readiness, urgency, origin, trips] = await Promise.all([
    baseOptions(), recordBase("orders", id), getOrderPickup(id), getOrderStops(id), getSettings().catch(() => null), getOrderJobType(id), getOrderDocuments(id),
    getOrderDetail(id),
    businessToday(),
    getOrderDispatch(id),
    can(access, "billing.view") ? getOrderReadiness(id) : Promise.resolve(null),
    getOrderUrgency(id),
    getOrderOrigin(id),
    // Learned trip times (CYC1): the typical round trip from the order's pit, an estimate; dispatch.view only.
    can(access, "dispatch.view") ? tripEstimates([id]).catch(() => ({} as Awaited<ReturnType<typeof tripEstimates>>)) : Promise.resolve({} as Awaited<ReturnType<typeof tripEstimates>>),
  ]);
  const trip = trips[id] ?? null;
  // Stops (MK2): shown for companies that haul freight, and on any order that already lists stops.
  const showStops = stops.installed && (industryOf(companySettings?.industry) !== "aggregate" || stops.stops.length > 0);
  if (!detail) notFound();
  const { order, customer, lines, events, audit, sourceQuote, sourceVersion, names, site: savedSite } = detail;
  const [docNames, loadTickets, lineTickets, closedDays] = await Promise.all([
    // Documents (MK2): shown where stops are (freight), or whenever an order already has some.
    docs.documents.length ? getUserNames() : Promise.resolve({} as Record<string, string>),
    liveTicketsForLoads(dispatch.loads.map((l) => l.id)),
    can(access, "tickets.view") && order.status !== "draft" ? orderLineTickets(id) : Promise.resolve(null),
    // Closed days at this order's base (CD1): the schedule and repeat date fields say so (the database refuses them).
    closedDaysOrEmpty(today, addDays(today, 400)).then((d) => closedDayLabels(d, orderBase)),
  ]);
  // Repeat this order / Make this a standing job (RO1): for people who can start orders, once the update is installed.
  // Only a settled order is repeated (security review RO1): never a draft, a canceled order or one with a price to be checked.
  const canRepeat = origin.installed && canCreateOrders(access) && lines.length > 0 && order.status !== "draft" && order.status !== "canceled" && !priceCheckPending(order);
  // FIN1: lines priced before a material cost went up and now below cost + markup (Costs and profit only; nothing repriced).
  // RO1 with FIN1: a repeated order or a standing job's draft is checked against today's costs before it is confirmed,
  // each copied line with the rate date of the order it came from (the source's quote date, else its order date).
  const checkRepeat = order.status === "draft" && Boolean(origin.repeatedFrom) && canCreateOrders(access);
  const [repeatChecks, costIncreases] = await Promise.all([
    checkRepeat ? repeatCostChecks(access, [order.id], today) : Promise.resolve(null),
    checkRepeat ? Promise.resolve(null) : orderCostIncreases(access, order, lines, today).catch(() => null),
  ]);
  const repeatCheck = repeatChecks?.get(order.id);
  const now = new Date();
  const plannedLoads = dispatch.loads.filter((l) => l.status === "planned");
  const completionCheck = {
    loadsStillToRun: plannedLoads.filter((l) => new Date(l.ends_at) > now).length,
    loadsWithoutTicket: plannedLoads.filter((l) => new Date(l.ends_at) <= now && !loadTickets.some((t) => t.load_id === l.id)).length,
    ticketsAwaitingReview: loadTickets.filter((t) => t.status === "submitted" || t.status === "needs_review").length,
  };
  // Dispatch links only while the company uses Dispatch (MOD1).
  const canDispatch = can(access, "dispatch.view") && !(await getModulesOff()).includes("dispatch");
  const who = (uid: string | null) => (uid ? names[uid] ?? "Former user" : "System");
  // A typed price corrected while it was confirmed (20261120016400): said on the notice and next to the locked prices.
  const priceCorrection = lastPriceCorrection(audit);
  const billTo = order.bill_to_snapshot;
  const billing = billTo
    ? [billTo.name, billTo.line1, billTo.line2, [billTo.city, billTo.state, billTo.postal_code].filter(Boolean).join(" ")].filter(Boolean).join("\n")
    : customer.name;
  // A state or ZIP alone is not a place (walkthrough D9: "Delivery location: IN"). With stops, the last delivery stop is
  // where the load goes, as scheduling counts it (20261120024110).
  const sitePlace = [order.site_label, order.site_line1, order.site_city].some((x) => (x ?? "").trim());
  const lastDrop = [...stops.stops].reverse().find((s) => s.kind === "delivery");
  const site = sitePlace
    ? [order.site_label, order.site_line1, order.site_line2, [order.site_city, order.site_state, order.site_postal_code].filter(Boolean).join(" ")].filter(Boolean).join("\n")
    : lastDrop
      ? [`Last delivery stop: ${lastDrop.name}`, [lastDrop.address_line1, [lastDrop.city, lastDrop.state, lastDrop.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).join("\n")
      : "";
  // Directions verification of the saved site (B51; absent before 20261115000200 is installed).
  const settings = savedSite?.directions_risk ? await getSettings() : null;
  const siteRisk = savedSite?.directions_risk ?? "standard";
  const siteDirections = savedSite?.directions_risk && settings
    ? directionsStatus(
        { directions: savedSite.directions, directions_risk: siteRisk, directions_verified_at: savedSite.directions_verified_at ?? null },
        { site_review_days_standard: settings.site_review_days_standard ?? null, site_review_days_safety: settings.site_review_days_safety ?? null },
      )
    : null;
  const timeline = buildOrderTimeline(events, audit);
  const linesEditable = canEditOrderLines(order.status, order.source_quote_id);
  // orders.create alone (owner 2026-11-09, MD1): the person's own direct order, which they finish, confirm or cancel
  // while it is a draft, and flag urgent or give stops at any time. Anyone else's order needs orders.edit.
  const ownOrder = isOwnDirectOrder(access, order);
  const urgencyAndStops = canChangeOrderUrgencyAndStops(access, order);
  const orderOpen = order.status !== "completed" && order.status !== "canceled";
  const late = isPastRequested(order, today);
  const scheduled = formatScheduleDates(order.scheduled_start, order.scheduled_end);
  // Workflow modules (MOD1): steps and links of switched-off areas are left out.
  const modulesOffList = await getModulesOff();
  // The line the loads follow (the material when a hauling line goes with it), as Build loads reads it.
  const loadLine = planLine(lines);
  const loadUnit = loadLine.line?.unit_code ?? null;
  const progress = orderProgress({
    modulesOff: modulesOffList,
    schedule: { start: order.scheduled_start, end: order.scheduled_end, today },
    // Planned against ordered; trucks for the day plan slots without a quantity, so they are counted as loads only.
    quantity: loadLine.line && loadUnit && jobType.jobType !== "truck_day"
      ? {
          ordered: Number(loadLine.line.quantity),
          unit: loadUnit,
          planned: plannedLoads.filter((l) => l.unit_code === loadUnit && l.planned_quantity !== null).reduce((a, l) => a + Number(l.planned_quantity), 0),
          loadsWithoutQuantity: plannedLoads.filter((l) => l.planned_quantity === null).length,
        }
      : null,
    orderId: order.id,
    orderStatus: order.status,
    loads: dispatch.loads.map((l) => ({
      id: l.id,
      status: l.status,
      load_date: l.load_date,
      ends_at: l.ends_at,
      assigned: dispatch.assignments.some((a) => a.load_id === l.id && a.status === "active"),
      tickets: loadTickets.filter((t) => t.load_id === l.id).map((t) => ({ id: t.id, status: t.status })),
    })),
    billing: readiness,
    billingAccess: can(access, "billing.view"),
    now: new Date(),
  });

  const delivery = await getOrderDelivery(order.id, access);
  return (
    <>
      <ReturnLink back={back} />
      <PageHeader
        title={order.order_number}
        crumbs={[{ label: "Orders", href: "/orders" }, { label: order.order_number }]}
        badges={
          <>
            <OrderStatusBadge status={order.status} />
            <CopyReference value={order.order_number} label="order number" />
            {order.source_quote_id ? <Badge tone="gray">From quote</Badge> : <Badge tone="blue">Direct order</Badge>}
            <SampleBadge show={order.is_sample} />
          </>
        }
        description={
          <>
            <Link href={`/customers/${customer.id}`} className="font-semibold text-ink hover:underline">{customer.name}</Link>
            {order.project_name ? ` · ${order.project_name}` : ""}
            {/* Totals only for billing or pricing access (SEC7); the rates are on the lines for everyone. */}
            {order.total_cents !== null && <> · Total <strong className="text-ink">{formatCents(order.total_cents)}</strong></>}
          </>
        }
        actions={
          <OrderActions
            orderId={order.id}
            orderNumber={order.order_number}
            status={order.status}
            sourceQuoteId={order.source_quote_id}
            editSeq={order.edit_seq}
            lineCount={lines.length}
            orderDate={order.order_date}
            requestedDate={order.requested_date}
            schedule={{ start: order.scheduled_start, end: order.scheduled_end, windowStart: order.window_start, windowEnd: order.window_end, notes: order.scheduling_notes }}
            permissions={{
              edit: can(access, "orders.edit"),
              schedule: can(access, "orders.schedule"),
              ownNewOrder: ownOrder,
              // Move to another day: the dates and the loads together (orders.schedule and dispatch.edit).
              move: can(access, "orders.schedule") && can(access, "dispatch.edit"),
            }}
            openMove={moveParam === "1"}
            // Delivery tickets are already in: the work has started, whatever the status says (owner walkthrough,
            // ORD-1036). The actions stop offering "Mark dispatched" and lead with the next real step.
            workStarted={loadTickets.some((t) => t.status !== "voided" && t.status !== "superseded")}
            today={today}
            completionCheck={completionCheck}
            closedDays={closedDays}
            poMissing={Boolean(customer.po_required) && !(order.customer_po ?? "").trim()}
            extra={canRepeat ? (
              <RepeatOrder orderId={order.id} orderNumber={order.order_number} today={today} poRequired={Boolean(customer.po_required)} closedDays={closedDays}
                standingHref={origin.standingJob ? undefined : `/orders/standing/new?from=${order.id}`} />
            ) : undefined}
          />
        }
      />

      <div className="mb-5 space-y-3">
        {(order.status === "on_hold" || order.status === "canceled") && order.status_note && (
          <Notice tone="warning" title={order.status === "canceled" ? "Canceled" : "On hold"}>
            {order.status_note}
          </Notice>
        )}
        {costIncreases && costIncreases.length > 0 && (
          <div data-testid="order-cost-increase">
            <Notice tone="warning" title="Below your markup after a cost increase">
              <ul className="list-disc pl-5" aria-label="Lines below your markup">
                {costIncreases.map((c) => <li key={c.lineNo}>Line {c.lineNo}, {c.description}: {c.text}</li>)}
              </ul>
              <p className="mt-1">Nothing is repriced automatically. Change the rate on the order if you decide to; the customer&apos;s agreed rate stays until then.</p>
            </Notice>
          </div>
        )}
        {priceCheckPending(order) && order.status !== "canceled" && (() => {
          const copiedFrom = origin.repeatedFrom ? origin.repeatedFrom.order_number : origin.standingJob ? `standing job ${origin.standingJob.name}` : lines.some((l) => l.price_entered_by && l.price_source === "override") ? "an earlier order" : null;
          return (
          <PriceCheckNotice
            check={{
              orderId: order.id,
              orderNumber: order.order_number,
              typedBy: who(order.price_check_requested_by ?? null),
              typedAt: formatDateTime(order.price_check_requested_at!, timezone),
              lines: typedPriceLines(lines, Boolean(copiedFrom)),
              correctable: correctableLines(lines),
              copiedFrom,
            }}
            canConfirm={canConfirmPrices(access)}
            canCorrect={can(access, "billing.manage")}
          />
          );
        })()}
        {order.price_checked_at && (
          <Notice title="Price checked">
            {who(order.price_checked_by ?? null)} {priceCorrection ? "corrected and confirmed" : "confirmed"} the typed price on {formatDateTime(order.price_checked_at, timezone)}{order.price_check_note ? `: ${order.price_check_note}` : "."}
          </Notice>
        )}
        {(origin.repeatedFrom || origin.standingJob) && (
          <Notice title={origin.standingJob ? `From standing job ${origin.standingJob.name}` : `Repeated from ${origin.repeatedFrom!.order_number}`}>
            {origin.standingJob && origin.standingDate ? `Prepared for ${weekdayName(isoWeekday(origin.standingDate))}, ${formatDate(origin.standingDate)}. ` : ""}
            {origin.repeatedFrom ? <>Customer, job site, contact, instructions, materials and rates were copied from <Link href={`/orders/${origin.repeatedFrom.id}`} className="font-semibold underline">{origin.repeatedFrom.order_number}</Link>; the PO was left empty. </> : null}
            {order.status === "draft" ? (origin.standingJob ? <>Check it, then confirm it here or on <Link href="/orders/standing/confirm" className="font-semibold underline">Standing jobs to confirm</Link>.</> : "Check it, then confirm it.") : null}
          </Notice>
        )}
        {checkRepeat && <RepeatCostCheckList check={repeatCheck} />}
        {order.status === "draft" && (
          <Notice title="Draft: not confirmed yet">
            Lines, prices and terms can be changed until the order is confirmed. After that they are locked; details and the schedule can still be updated.
          </Notice>
        )}
        {order.source_quote_id && (
          <Notice title="Created from an accepted quote">
            {sourceQuote ? (
              <>
                Source: <Link href={`/quotes/${sourceQuote.id}`} className="font-semibold underline">{sourceQuote.quote_number}</Link>
                {sourceVersion && (
                  <>
                    {" · "}revision{" "}
                    <Link href={`/quotes/${sourceQuote.id}/versions/${sourceVersion.id}`} className="underline">{sourceVersion.version_no}</Link>
                  </>
                )}
                . Lines, prices, discounts and totals are exactly as accepted and cannot be changed here; the quote itself is unchanged.
              </>
            ) : (
              "This order was created from a quote you do not have permission to view. Its prices are as accepted and cannot be changed."
            )}
          </Notice>
        )}
      </div>

      <div className="mb-5 space-y-5">
        {urgency && (
          <UrgencyPanel
            orderId={order.id}
            orderClosed={!orderOpen}
            canFlag={urgencyAndStops}
            open={urgency.open}
            events={urgency.events}
            permissions={access.permissions}
            names={names}
            timezone={timezone}
            today={today}
            now={new Date().toISOString()}
            viewerId={access.userId}
          />
        )}
        {order.status !== "draft" && <OrderProgress steps={progress} />}
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <div className="space-y-5 xl:col-span-2">
          <Card>
            <CardHeader title="Delivery and schedule" description="Truck and driver assignments arrive with dispatch." />
            <CardBody>
              <DescriptionList
                items={[
                  { label: "Order date", value: formatDate(order.order_date) },
                  {
                    label: "Requested delivery",
                    value: order.requested_date ? (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        {formatDate(order.requested_date)}
                        {late && <Badge tone="amber">{order.scheduled_start ? "Scheduled later than requested" : "Requested date passed"}</Badge>}
                      </span>
                    ) : (
                      ""
                    ),
                  },
                  { label: "Scheduled", value: scheduled || <span className="text-muted">Not scheduled yet</span> },
                  { label: "Time window", value: formatWindow(order.window_start, order.window_end) },
                  { label: "Scheduling notes", value: order.scheduling_notes, wide: true },
                  ...(jobType.installed && (haulsAggregate(companySettings?.industry) || jobType.jobType === "truck_day")
                    ? [{ label: "How it runs", value: <OrderJobType orderId={id} jobType={jobType.jobType} billing={jobType.billing} canEdit={can(access, "orders.edit") && !["completed", "canceled"].includes(order.status)} />, wide: true }]
                    : []),
                  ...(bases.length > 1 ? [{ label: "Dispatch base", value: <OrderBase orderId={id} baseId={orderBase} bases={bases} canEdit={can(access, "orders.edit")} />, wide: true }] : []),
                ]}
              />
              {baseSaved ? <p className="mt-3 text-sm text-muted" role="status">Dispatch base changed.</p> : null}
              {baseError ? <div className="mt-3"><Notice tone="warning" title="Base not changed">{baseError}</Notice></div> : null}
            </CardBody>
          </Card>

          {showStops && (
            <Card>
              <CardHeader title="Stops" description={stops.stops.length ? `${stopsSummary(stops.stops)}, in the order the truck makes them.` : "Pickups and deliveries, with appointment times and reference numbers."} />
              <OrderStopsPanel orderId={id} stops={stops.stops} canEdit={urgencyAndStops && orderOpen} order={order} industry={companySettings?.industry} access={access} />
            </Card>
          )}

          {docs.installed && (showStops || docs.documents.length > 0) && (
            <Card>
              <CardHeader title="Documents" description="Rate confirmation, bills of lading and proof of delivery, for the order or one of its stops." />
              <OrderDocuments
                orderId={id}
                documents={docs.documents}
                stops={stops.stops.map((st) => ({ id: st.id, label: `${st.kind === "pickup" ? "Pickup" : "Delivery"} ${st.seq}: ${st.name}` }))}
                names={docNames}
                canEdit={can(access, "orders.edit") && order.status !== "canceled"}
              />
            </Card>
          )}

          <Card>
            <CardHeader
              title="Loads and assignments"
              description="Planned trips and the truck, trailer and driver assigned to each."
              actions={
                canDispatch && order.scheduled_start ? (
                  <span className="flex flex-wrap items-center gap-3">
                    {/* Offered only where it can run: one line for the loads to follow (several materials are planned on the board). */}
                    {can(access, "dispatch.edit") && ["scheduled", "dispatched", "in_progress", "partially_completed"].includes(order.status) && (
                      loadLine.line ? (
                        <Link href={`/orders/${order.id}/load-build`} className="text-sm font-semibold text-brand-fg underline">
                          Build loads
                        </Link>
                      ) : loadLine.problem === "several" ? (
                        <span className="text-sm text-muted" data-testid="build-loads-unavailable">Several materials: add their loads on the board</span>
                      ) : null
                    )}
                    <Link href={`/dispatch?date=${dispatch.loads.find((l) => l.status === "planned" && l.load_date >= today)?.load_date ?? order.scheduled_start}`} className="text-sm font-semibold underline">
                      Open dispatch board
                    </Link>
                  </span>
                ) : undefined
              }
            />
            {dispatch.loads.length === 0 ? (
              <CardBody>
                <p className="text-sm text-muted">No loads planned yet{canDispatch ? ". Plan them on the dispatch board once the order is scheduled." : "."}</p>
              </CardBody>
            ) : (
              <ul className="divide-y divide-line" aria-label="Loads">
                {dispatch.loads.map((l) => {
                  const a = dispatch.assignments.find((x) => x.load_id === l.id);
                  return (
                    <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 sm:px-6">
                      <span>
                        <strong>Load {l.load_number}</strong>{" "}
                        <span className="text-sm text-muted tabular">
                          {formatDate(l.load_date)}, {formatTime(l.start_time)} – {formatTime(l.end_time)}
                        </span>
                      </span>
                      {l.status === "canceled" ? (
                        <Badge tone="gray">Canceled</Badge>
                      ) : a ? (
                        <span className="text-sm">
                          Truck {dispatch.truckNames.get(a.truck_id) ?? "–"}
                          {a.trailer_id ? ` + ${dispatch.trailerNames.get(a.trailer_id) ?? "trailer"}` : ""} · {dispatch.driverNames.get(a.driver_id) ?? "driver"}
                        </span>
                      ) : (
                        <Badge tone="amber">Needs a truck</Badge>
                      )}
                      {loadTickets
                        .filter((t) => t.load_id === l.id)
                        .map((t) => (
                          <Link key={t.id} href={`/tickets/${t.id}`} className="flex w-full items-center justify-end gap-2 text-sm hover:underline">
                            <span className="font-semibold tabular">{t.ticket_number}</span>
                            <span className="tabular">{formatUnitQuantity(t.quantity, t.unit_code)}</span>
                            <TicketStatusBadge status={t.status} />
                          </Link>
                        ))}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card>
            <CardHeader title="Customer and job" />
            <CardBody>
              <DescriptionList
                items={[
                  { label: "Customer", value: <Link href={`/customers/${customer.id}`} className="hover:underline">{customer.name} ({customer.customer_number})</Link> },
                  { label: order.source_quote_id ? "Bill to (as accepted)" : "Bill to", value: billing },
                  { label: "Contact", value: [order.contact_name, order.contact_email, order.contact_phone].filter(Boolean).join("\n") },
                  {
                    label: say("Job site"),
                    value: siteDirections && siteDirections !== "none" ? (
                      <>
                        {site}
                        <span className="mt-1 flex flex-wrap gap-1.5">
                          <DirectionsRiskBadge risk={siteRisk} />
                          <DirectionsStatusBadge status={siteDirections} risk={siteRisk} />
                        </span>
                      </>
                    ) : (
                      site
                    ),
                  },
                  // A freight order names its pickups as stops (MK2): the quarry/yard pickup picker is for aggregate hauls.
                  ...(pickup.installed && (haulsAggregate(companySettings?.industry) || pickup.pickupId) ? [{ label: "Pickup", value: <OrderPickup orderId={id} pickupId={pickup.pickupId} locations={pickup.locations} canEdit={can(access, "orders.edit")} />, wide: true }] : []),
                  ...(tripSentence(trip, { start: order.window_start, end: order.window_end }) ? [{
                    label: "Trip time",
                    value: (
                      <span data-testid="order-trip-estimate">
                        {tripSentence(trip, { start: order.window_start, end: order.window_end })}
                        {trip?.roundTripMinutes ? <span className="mt-0.5 block text-xs text-muted">{partsLine(trip)}</span> : null}
                      </span>
                    ),
                    wide: true,
                  }] : []),
                  { label: "Project", value: order.project_name },
                  { label: customer.is_broker ? "Broker load #" : "Customer PO", value: order.customer_po || (customer.po_required ? <Badge tone="amber">Required: not entered</Badge> : "") },
                  { label: "Payment terms", value: billTo?.payment_terms ?? customer.payment_terms },
                  { label: "Created", value: `${formatDateTime(order.created_at, timezone)} by ${who(order.created_by)}` },
                  ...(order.confirmed_at ? [{ label: "Confirmed", value: formatDateTime(order.confirmed_at, timezone) }] : []),
                  ...(order.completed_at ? [{ label: "Completed", value: formatDateTime(order.completed_at, timezone) }] : []),
                  ...(order.canceled_at ? [{ label: "Canceled", value: formatDateTime(order.canceled_at, timezone) }] : []),
                  { label: "Job instructions", value: order.job_instructions, wide: true },
                  { label: "Terms", value: order.terms, wide: true },
                  { label: "Internal notes", value: order.internal_notes, wide: true },
                ]}
              />
              {pickupSaved ? <p className="mt-3 text-sm text-muted" role="status">Pickup saved. Drivers see it on their load card.</p> : null}
              {pickupError ? <div className="mt-3"><Notice tone="warning" title="Pickup not saved">{pickupError}</Notice></div> : null}
            </CardBody>
          </Card>

          <Card>
            <CardHeader
              title="Materials and charges"
              description={
                order.source_quote_id
                  ? "Prices are as accepted on the quote, including any owner-approved overrides and discounts."
                  : linesEditable
                    ? "Draft prices: can be changed until the order is confirmed."
                    : priceCorrection
                      ? `Prices locked when the order was confirmed (corrected on ${formatDateTime(priceCorrection.at, timezone)} by ${who(priceCorrection.actorId)}).`
                      : "Prices locked when the order was confirmed."
              }
            />
            {lines.length === 0 ? (
              <CardBody>
                <p className="text-muted">No lines yet.</p>
              </CardBody>
            ) : (
              <QuoteLinesTable lines={lines} />
            )}
            {lineTickets && lines.length > 0 && (
              <div className="border-t border-line px-5 py-3 sm:px-6">
                <h3 className="mb-2 text-sm font-bold text-ink">Delivered so far</h3>
                <table className="w-full text-sm" aria-label="Delivered so far">
                  <thead>
                    <tr className="text-left text-xs text-muted uppercase">
                      <th className="py-1 font-semibold">Line</th>
                      <th className="py-1 text-right font-semibold">Ordered</th>
                      <th className="py-1 text-right font-semibold">Verified</th>
                      <th className="hidden py-1 text-right font-semibold sm:table-cell">Awaiting review</th>
                      <th className="py-1 text-right font-semibold">Remaining</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.filter((ln) => ln.unit_code && ln.quantity !== null).map((ln) => {
                      const p = lineProgress({ unit_code: ln.unit_code!, quantity: ln.quantity! }, lineTickets.filter((t) => t.order_line_id === ln.id), "");
                      return (
                        <tr key={ln.id} className="border-t border-line">
                          <td className="py-1.5">{ln.description}</td>
                          <td className="py-1.5 text-right tabular">{p.ordered} {ln.unit_code}</td>
                          <td className="py-1.5 text-right tabular">{p.verifiedOthers}</td>
                          <td className="hidden py-1.5 text-right tabular sm:table-cell">{p.pendingOthers}</td>
                          <td className={p.over ? "py-1.5 text-right font-semibold text-brand-fg tabular" : "py-1.5 text-right tabular"}>{p.over ? `${p.remainingAfterThis.replace("-", "")} over` : p.remainingAfterThis}{p.otherUnitTickets ? ` (+${p.otherUnitTickets} in another unit)` : ""}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="mt-1 text-xs text-muted">{say("From delivery tickets in each line's unit. Only verified (accepted) tickets count as delivered; prices are not changed by deliveries.")}</p>
              </div>
            )}
            {order.total_cents !== null ? (
              <div className="flex justify-end border-t border-line px-5 py-3 sm:px-6">
                <dl className="w-full max-w-xs space-y-1 text-[15px]">
                  <div className="flex justify-between"><dt className="text-muted">Subtotal</dt><dd className="tabular">{formatCents(order.subtotal_cents ?? 0)}</dd></div>
                  {(order.discount_cents ?? 0) > 0 && (
                    <div className="flex justify-between"><dt className="text-muted">Discounts</dt><dd className="text-green-800 tabular">-{formatCents(order.discount_cents ?? 0)}</dd></div>
                  )}
                  <div className="flex justify-between"><dt className="text-muted">Tax ({formatBp(order.tax_rate_bp)})</dt><dd className="tabular">{formatCents(order.tax_cents ?? 0)}</dd></div>
                  <div className="flex justify-between border-t-2 border-strong pt-1 text-lg font-black"><dt>Total</dt><dd className="tabular">{formatCents(order.total_cents)}</dd></div>
                </dl>
              </div>
            ) : (
              <p className="border-t border-line px-5 py-3 text-sm text-muted sm:px-6" data-testid="totals-hidden">
                Order totals are shown to the office. You see the price per unit on each line.
              </p>
            )}
          </Card>
          {/* Delivery per mile from the base (DLV1): shown once the company set it up; money only with sales access. */}
          {delivery.state === "ok" && !["not_set_up", "not_applicable"].includes(delivery.facts.status) && (
            <DeliveryCard facts={delivery.facts} canManage={can(access, "billing.manage")} canEditTowns={can(access, "pricing.edit")} where="order" />
          )}
          <OrderTrackingCard orderId={order.id} canEdit={can(access, "orders.edit")} />
        </div>

        <Card className="self-start">
          <CardHeader title="History" description="Status changes and edits, newest first." />
          <ol className="px-5 py-3 sm:px-6" aria-label="Order history">
            {timeline.map((e) => (
              <li key={`${e.kind}-${e.id}`} className="relative border-l-2 border-line pb-4 pl-4 last:pb-0">
                <span className={`absolute top-1 -left-[5px] size-2 rounded-full ${e.kind === "status" ? "bg-strong" : "bg-line"}`} aria-hidden />
                {e.kind === "status" ? (
                  <>
                    <p className="text-sm font-semibold">
                      {e.from ? `${ORDER_STATUS_LABELS[e.from]} → ` : ""}
                      {ORDER_STATUS_LABELS[e.to]}
                    </p>
                    {e.note && <p className="text-sm">{e.note}</p>}
                  </>
                ) : (
                  <>
                    <p className="text-sm font-semibold">{e.summary}</p>
                    {e.changes.length > 0 && (
                      <ul className="mt-0.5 space-y-0.5 text-sm">
                        {e.changes.map((c) => (
                          <li key={c.field}>
                            <span className="text-muted">{c.label}:</span>{" "}
                            {c.from !== null ? (
                              <>
                                <span className="line-through decoration-muted">{c.from}</span> → {c.to}
                              </>
                            ) : (
                              "changed"
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
                <p className="text-xs text-muted">{formatDateTime(e.at, timezone)} · {who(e.actorId)}</p>
              </li>
            ))}
          </ol>
        </Card>
      </div>
    </>
  );
}
