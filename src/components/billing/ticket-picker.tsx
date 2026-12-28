"use client";

import { useMemo, useState } from "react";
import { FilePlus2, Info, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { SubmitButton } from "@/components/ui/submit-button";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { blockedReason, byCustomer, selectAllOf, selectionSummary, type TicketCandidate } from "@/lib/billing/ticket-invoice";
import { cn } from "@/lib/cn";
import { formatDate } from "@/lib/dates";
import { trimNumber } from "@/lib/fleet/labels";
import { formatCents } from "@/lib/money";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Tickets ready to invoice (TKINV1): tick tickets of one customer (from any of its orders), see the running total, press
 * Make invoice. Other customers' boxes wait while one customer is ticked; tickets that cannot be invoiced say why. The
 * form posts the ticked ids; the database checks everything again and makes a draft (nothing is sent or issued).
 */
export function TicketPicker({ tickets, canManage, action, back }: {
  tickets: TicketCandidate[];
  canManage: boolean;
  action: (formData: FormData) => void | Promise<void>;
  back: string;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const groups = useMemo(() => byCustomer(tickets), [tickets]);
  const sum = selectionSummary(tickets, selected);
  const toggle = (id: string, on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  return (
    <form action={action} aria-label="Tickets ready to invoice" className="space-y-5">
      <input type="hidden" name="back" value={back} />
      {groups.map((g) => {
        const pickable = g.tickets.filter((t) => t.pickable);
        const other = Boolean(sum.customerId && sum.customerId !== g.customerId);
        const allOn = pickable.length > 0 && pickable.every((t) => selected.has(t.ticket_id));
        return (
          <Card key={g.customerId}>
            <section aria-label={g.customerName}>
              <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 pb-3 sm:px-6">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-ink">{g.customerName}</h2>
                  <p className="text-sm text-muted">
                    {plural(pickable.length, "ticket")} ready to invoice
                    {g.tickets.length > pickable.length ? ` · ${plural(g.tickets.length - pickable.length, "ticket")} not ready yet` : ""}
                  </p>
                </div>
                {canManage && pickable.length > 0 && (
                  <label className={cn("flex items-center gap-2 text-sm font-medium", other ? "cursor-not-allowed text-muted" : "cursor-pointer text-ink")}>
                    <input
                      type="checkbox"
                      className="size-4 rounded border-line accent-brand"
                      checked={allOn}
                      disabled={other}
                      onChange={(e) => setSelected(e.target.checked ? selectAllOf(tickets, g.customerId) : new Set())}
                      aria-label={`Select all tickets of ${g.customerName}`}
                    />
                    Select all {pickable.length}
                  </label>
                )}
              </div>
              {other && (
                <p className="mx-5 mb-3 flex items-start gap-2 rounded-xl bg-surface px-3 py-2 text-sm text-ink sm:mx-6" role="note" data-testid="other-customer-note">
                  <Info className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
                  One invoice bills one customer. Make the invoice for the tickets you ticked first, or clear them to invoice {g.customerName}.
                </p>
              )}
              <TableWrap>
                <Table stack aria-label={`Tickets of ${g.customerName}`}>
                  <thead>
                    <tr>
                      <Th className="w-10"><span className="sr-only">Pick</span></Th>
                      <Th>Date</Th><Th>Ticket</Th><Th>Order</Th><Th>Job site</Th><Th>Material</Th>
                      <Th align="right">Quantity</Th><Th align="right">Unit price</Th><Th align="right">Amount</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.tickets.map((t) => {
                      const why = blockedReason(t, sum.customerId);
                      const on = selected.has(t.ticket_id);
                      return (
                        <Tr key={t.ticket_id} className={cn(on && "bg-surface", !t.pickable && "text-muted")} data-testid="ticket-row">
                          <Td label="Pick" className="w-10">
                            {canManage ? (
                              <input
                                type="checkbox"
                                name="ticket"
                                value={t.ticket_id}
                                checked={on}
                                disabled={Boolean(why) && !on}
                                title={why ?? undefined}
                                onChange={(e) => toggle(t.ticket_id, e.target.checked)}
                                className="mt-0.5 size-4 rounded border-line accent-brand disabled:cursor-not-allowed"
                                aria-label={`Ticket ${t.ticket_number}`}
                              />
                            ) : null}
                          </Td>
                          <Td label="Date" className="whitespace-nowrap tabular">{formatDate(t.delivered_on)}</Td>
                          <Td primary className="whitespace-nowrap font-semibold tabular">
                            {t.ticket_number}
                            {!t.pickable && <span className="mt-1 block max-w-md text-sm font-normal whitespace-normal text-ink" data-testid="not-pickable-reason">{t.reason}</span>}
                            {t.pickable && t.note && <span className="mt-1 block max-w-md text-sm font-normal whitespace-normal text-muted">{t.note}</span>}
                          </Td>
                          <Td label="Order" className="whitespace-nowrap tabular">{t.order_number}</Td>
                          <Td label="Job site" className="max-w-[16rem]">{t.job_site || <span className="text-muted">Not given</span>}</Td>
                          <Td label="Material">{t.material}</Td>
                          <Td label="Quantity" align="right" className="whitespace-nowrap">{trimNumber(t.quantity)} {t.unit_code}</Td>
                          <Td label="Unit price" align="right" className="whitespace-nowrap">{t.unit_rate_cents ? formatCents(t.unit_rate_cents) : <span className="text-muted">Missing</span>}</Td>
                          <Td label="Amount" align="right" className="whitespace-nowrap">
                            {t.ticket_cents === null ? <span className="text-muted">–</span> : formatCents(t.ticket_cents)}
                            {t.delivery_cents ? <span className="block text-xs text-muted">+ {formatCents(t.delivery_cents)} delivery</span> : null}
                          </Td>
                        </Tr>
                      );
                    })}
                  </tbody>
                </Table>
              </TableWrap>
            </section>
          </Card>
        );
      })}

      {canManage && (
        <div className="sticky bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-20 rounded-panel border border-line/70 bg-card px-5 py-3.5 shadow-float sm:px-6" data-testid="make-invoice-bar">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 text-sm" aria-live="polite" data-testid="selection-summary">
              {sum.count === 0 ? (
                <span className="text-muted">Tick the tickets to put on one invoice. Tickets of one customer only; they may come from several orders.</span>
              ) : (
                <>
                  <span className="font-semibold text-ink">{plural(sum.count, "ticket")} from {plural(sum.orders, "order")}</span>
                  <span className="text-muted"> · </span>
                  <span className="text-lg font-semibold tabular text-ink">{formatCents(sum.totalCents)}</span>
                  <span className="text-muted"> before tax{sum.deliveryCents ? `, ${formatCents(sum.deliveryCents)} of it delivery` : ""}</span>
                  {sum.twoBusinesses && (
                    <span className="mt-1 block font-medium text-ink" role="alert">These tickets bill from two businesses; make one invoice per business.</span>
                  )}
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              {sum.count > 0 && (
                <Button variant="ghost" icon={<X className="size-4" />} onClick={() => setSelected(new Set())}>Clear</Button>
              )}
              <SubmitButton disabled={sum.count === 0 || sum.twoBusinesses} pendingLabel="Making the draft…" icon={<FilePlus2 className="size-4" />}>
                Make invoice
              </SubmitButton>
            </div>
          </div>
        </div>
      )}
    </form>
  );
}
