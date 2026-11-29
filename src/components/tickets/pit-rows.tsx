import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { formatDate, formatDateTime } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { differenceText, pitFiguresDiffer, pitQuantity, pitReasonText, shortUnit } from "@/lib/tickets/pit";
import type { PitRow, PitTicketBrief } from "@/server/data/pit-tickets";
import { ConfirmMatch, KeepFigure, NotOurs, NotThisTicket, UndoNotOurs } from "./pit-actions";

/** The pit's side of a row: its number, day, truck, quantity (and price for someone who may see costs). */
function PitSide({ row, showPrice }: { row: PitRow; showPrice: boolean }) {
  return (
    <div className="min-w-0">
      <p className="font-semibold tabular">Pit ticket {row.ticket_number}</p>
      <p className="text-sm text-muted">
        {row.location_name} · {formatDate(row.ticket_date)}{row.ticket_time ? ` ${row.ticket_time}` : ""} · {row.truck ? `truck ${row.truck}` : "no truck in the file"}
        {row.our_truck === false && <> <Badge tone="amber">Not one of our trucks</Badge></>}
      </p>
      <p className="text-sm">
        <span className="font-semibold tabular">{pitQuantity(row.quantity, row.unit_code, row.unit_text)}</span>
        {row.material && <span className="text-muted"> · {row.material}</span>}
        {!row.unit_code && <span className="text-muted"> · unit &ldquo;{row.unit_text}&rdquo; is not one of your units</span>}
        {showPrice && row.price_per_unit_cents !== null && <span className="text-muted"> · pit price {formatCents(row.price_per_unit_cents)} per {shortUnit(row.unit_code, row.unit_text)}</span>}
      </p>
    </div>
  );
}

function TicketLine({ t, timeZone }: { t: PitTicketBrief; timeZone: string }) {
  if (t.other_base) return <p className="text-sm text-muted">A ticket of another dispatch base.</p>;
  return (
    <p className="text-sm">
      <Link href={`/tickets/${t.id}`} className="font-semibold tabular text-brand-fg hover:underline">Ticket {t.ticket_number}</Link>
      {" · "}<span className="tabular">{pitQuantity(t.quantity, t.unit_code)}</span>
      {" · "}{formatDateTime(t.delivered_at, timeZone)}
      {t.truck_unit ? ` · truck ${t.truck_unit}` : ""}
      {t.external_reference ? ` · paper # ${t.external_reference}` : " · no paper number"}
      {t.customer_name ? <span className="text-muted"> · {t.order_number} {t.customer_name}</span> : null}
    </p>
  );
}

/**
 * One pit ticket with what Taviron found and what the office can do (PT1). Differences go to the existing correction;
 * "Create ticket" opens the normal ticket entry pre-filled; suggestions wait for a person. Nothing here changes a ticket.
 */
export function PitRowItem({ row, timeZone, canEdit, showPrice }: { row: PitRow; timeZone: string; canEdit: boolean; showPrice: boolean }) {
  const t = row.ticket && !row.ticket.other_base ? row.ticket : null;
  return (
    <li className="px-5 py-4 sm:px-6" data-testid="pit-row" data-state={row.state}>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <PitSide row={row} showPrice={showPrice} />
        <div className="min-w-0 space-y-1.5">
          {row.state === "difference" && t && (
            <>
              <p className="flex gap-1.5 font-semibold"><AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />{differenceText(row, t)}</p>
              <TicketLine t={t} timeZone={timeZone} />
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {canEdit && <ButtonLink size="sm" href={`/tickets/${t.id}/correct`}>Correct the ticket</ButtonLink>}
                <KeepFigure pitId={row.id} />
                <NotThisTicket pitId={row.id} ticketId={t.id} ticketNumber={t.ticket_number} label="Not the same load" />
              </div>
            </>
          )}
          {row.state === "matched" && row.ticket && (
            <>
              <TicketLine t={row.ticket} timeZone={timeZone} />
              <p className="text-sm text-muted">
                {row.matched_by === "confirmed" ? `Matched by ${row.confirmed_by_name ?? "someone"}${row.confirmed_at ? `, ${formatDateTime(row.confirmed_at, timeZone)}` : ""}.` : "Same ticket number."}
                {row.kept_at && ` Quantity checked: ${row.kept_note} (${row.kept_by_name ?? "someone"}, ${formatDateTime(row.kept_at, timeZone)}).`}
              </p>
              {t && <div className="flex flex-wrap gap-2"><NotThisTicket pitId={row.id} ticketId={t.id} ticketNumber={t.ticket_number} label="Not the same load" /></div>}
            </>
          )}
          {row.state === "suggested" && (
            <ul className="space-y-2" aria-label={`Suggested tickets for pit ticket ${row.ticket_number}`}>
              {row.candidates.map((c) => (
                <li key={c.id ?? "other"} className="rounded-control border border-line px-3 py-2">
                  <p className="text-xs font-semibold text-muted">{pitReasonText(c.reason, c.pickup_name)}</p>
                  <TicketLine t={c} timeZone={timeZone} />
                  {!c.other_base && (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <ConfirmMatch pitId={row.id} ticketId={c.id} ticketNumber={c.ticket_number}
                        differs={pitFiguresDiffer(row, c) ? `${differenceText(row, c)}. After you confirm, the pair is listed under Differences to correct the ticket or keep its figure.` : undefined} />
                      <NotThisTicket pitId={row.id} ticketId={c.id} ticketNumber={c.ticket_number} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {row.state === "not_ticketed" && (
            <>
              <p className="text-sm">No ticket of yours that is still unmatched has this number, and none looks like the same load.</p>
              {row.our_truck === false && <p className="text-sm text-muted">Truck {row.truck} is not one of your trucks: if another hauler took this load, mark it Not ours.</p>}
              <div className="flex flex-wrap items-center gap-2">
                {canEdit && <ButtonLink size="sm" href={`/tickets/pit/${row.id}`}>Create ticket</ButtonLink>}
                <NotOurs pitId={row.id} />
              </div>
            </>
          )}
          {row.state === "not_ours" && (
            <>
              <p className="text-sm"><Badge tone="gray">Not ours</Badge> {row.not_ours_reason}</p>
              <p className="text-sm text-muted">{row.not_ours_by_name ?? "Someone"}{row.not_ours_at ? `, ${formatDateTime(row.not_ours_at, timeZone)}` : ""}</p>
              <div className="flex flex-wrap gap-2"><UndoNotOurs pitId={row.id} /></div>
            </>
          )}
        </div>
      </div>
    </li>
  );
}
