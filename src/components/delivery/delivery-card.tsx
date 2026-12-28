"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { addDeliveryCharge, setOrderDeliveryMiles } from "@/app/(app)/billing/delivery-actions";
import { Badge } from "@/components/ui/badge";
import { Button, ButtonLink } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, FormError, Input } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { deliveryLine, formatMiles, milesSourceText, type DeliveryFacts } from "@/lib/billing/delivery";
import { formatCents } from "@/lib/money";

export const TOWNS_HREF = "/settings?tab=towns";

/**
 * The delivery charge per mile for one order (DLV1): the line in plain words, where the miles come from, and the one
 * next step. On the billing page billing adds it for the delivered loads (nothing is added by itself); on the order page
 * it is shown, with the miles typed for the order.
 */
export function DeliveryCard({ facts: f, canManage, canEditTowns, where }: {
  facts: DeliveryFacts;
  /** billing.manage: type miles for the order, add the charge. */
  canManage: boolean;
  /** pricing.edit: the town list. */
  canEditTowns: boolean;
  where: "billing" | "order";
}) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [editing, setEditing] = useState(false);
  const miles = useFormAction(setOrderDeliveryMiles, { onSuccess: (r) => { toast.success(r.message ?? "Saved."); setEditing(false); router.refresh(); } });
  const missing = f.status === "miles_missing";
  const locked = f.handed_off;
  const showTypeForm = canManage && !locked && (editing || (missing && !f.typed));

  const add = () => start(async () => {
    const r = await addDeliveryCharge({ orderId: f.order_id, expectedCents: Number(f.charge_cents ?? 0) });
    if (!r.ok) return void toast.error(r.error);
    toast.success(r.message ?? "Added.");
    router.refresh();
  });

  const badge = missing ? <Badge tone="amber">Miles missing</Badge>
    : f.status === "rate_missing" ? <Badge tone="amber">Rate missing</Badge>
    : f.loads_to_charge > 0 ? <Badge tone="amber">{f.loads_to_charge === 1 ? "1 load to charge" : `${f.loads_to_charge} loads to charge`}</Badge>
    : f.loads_charged > 0 ? <Badge tone="green">Added to the order</Badge>
    : null;

  return (
    <Card>
      <CardHeader
        title={<span className="inline-flex items-center gap-2">Delivery per mile{badge}</span>}
        description={`Charged per load: the miles from the dispatch base to the job site times the rate per mile (${f.trip === "round_trip" ? "round trip, miles there and back" : "one way"}). Nothing is billed until someone adds it.`}
      />
      <CardBody className="space-y-3">
        <p className="text-[17px] font-semibold text-ink tabular" data-testid="delivery-line">{deliveryLine(f)}</p>
        {f.miles_source && (
          <p className="text-sm text-muted">
            Miles {milesSourceText(f)}
            {f.miles_source === "typed" && f.typed?.note ? `: ${f.typed.note}` : ""}
            {f.miles_source === "typed" && f.town ? ". The town list is not used while miles are typed." : "."}
            {f.money_visible && f.rate_source ? ` Rate from the ${f.rate_source === "customer" ? "customer's own" : "standard"} price list.` : ""}
          </p>
        )}

        {missing && (
          <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm">
            <p className="font-semibold text-ink">No delivery charge yet: the miles are missing.</p>
            <p className="text-muted">{f.next_step}</p>
            {canEditTowns && f.site && (
              <Link href={TOWNS_HREF} className="mt-1 inline-block font-semibold text-brand-fg underline">Open Delivery towns and miles</Link>
            )}
          </div>
        )}
        {f.status === "rate_missing" && (
          <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm">
            <p className="font-semibold text-ink">No delivery charge yet: no rate per mile.</p>
            <p className="text-muted">{f.next_step}</p>
            <Link href={TOWNS_HREF} className="mt-1 inline-block font-semibold text-brand-fg underline">Open Delivery towns and miles</Link>
          </div>
        )}

        {f.status === "ready" && (
          <div className="text-sm">
            {f.loads_delivered === 0 ? (
              <p className="text-muted">No delivered loads yet. Each load is charged once it is delivered and its ticket is accepted.</p>
            ) : f.loads_to_charge > 0 ? (
              <p className="text-ink">
                {f.loads_to_charge === 1 ? "1 delivered load" : `${f.loads_to_charge} delivered loads`} not charged yet:{" "}
                <span className="tabular">{formatMiles(f.charge_miles)} mi</span>
                {f.money_visible && f.rate_cents != null && f.charge_cents != null && (
                  <> × {formatCents(f.rate_cents)} = <span className="font-semibold tabular">{formatCents(f.charge_cents)}</span></>
                )}
                .
              </p>
            ) : (
              <p className="text-muted">Delivery is on the order for all {f.loads_charged === 1 ? "1 delivered load" : `${f.loads_charged} delivered loads`}.</p>
            )}
          </div>
        )}

        {f.typed && !editing && (
          <p className="text-sm text-muted">
            Typed for this order: <span className="font-semibold text-ink tabular">{formatMiles(f.typed.miles)} mi one way</span>.
            {canManage && !locked && <Button variant="ghost" size="sm" className="ml-1" onClick={() => setEditing(true)}>Change</Button>}
          </p>
        )}

        {showTypeForm && (
          <form onSubmit={miles.onSubmit} className="flex flex-wrap items-end gap-3" aria-label="Miles for this order">
            <FormError message={miles.formError} />
            <input type="hidden" name="order_id" value={f.order_id} />
            <Field label="One-way miles from the base" htmlFor={`dl-miles-${where}`} error={miles.fieldError("miles")} hint={f.typed ? "Leave empty to use the town list or road miles again." : undefined}>
              <Input id={`dl-miles-${where}`} name="miles" inputMode="decimal" defaultValue={f.typed ? formatMiles(f.typed.miles) : ""} className="max-w-32" />
            </Field>
            <Field label="Note (optional)" htmlFor={`dl-note-${where}`} error={miles.fieldError("note")}>
              <Input id={`dl-note-${where}`} name="note" maxLength={200} defaultValue={f.typed?.note ?? ""} placeholder="For example: back gate only" className="w-64" />
            </Field>
            <Button type="submit" variant={missing ? "primary" : "secondary"} loading={miles.pending}>Save miles</Button>
            {editing && <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>}
          </form>
        )}

        {f.status === "ready" && f.loads_to_charge > 0 && (
          where === "billing" ? (
            canManage && !locked && f.money_visible ? (
              <Button onClick={add} loading={busy}>Add delivery to the order</Button>
            ) : locked ? (
              <p className="text-sm text-muted">This order was handed off for billing. Undo the handoff to add the delivery.</p>
            ) : null
          ) : canManage ? (
            <ButtonLink href={`/billing/orders/${f.order_id}`} variant="secondary" size="sm">Add it on the billing page</ButtonLink>
          ) : null
        )}
      </CardBody>
    </Card>
  );
}
