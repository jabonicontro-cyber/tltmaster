"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CalendarPlus, Copy, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { Button, buttonClasses } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { DateInput } from "@/components/ui/date-input";
import { Field, Input } from "@/components/ui/form";
import { addDays, formatDate } from "@/lib/dates";
import { MAX_REPEAT_DATES, repeatDatesProblem } from "@/lib/orders/standing-jobs";
import { repeatOrder } from "@/app/(app)/orders/standing-actions";
import { ClosedDayPrompt, useClosedDay } from "@/components/ui/closed-day-prompt";

/**
 * "Repeat this order" (RO1, owner decisions 2026-11-28): choose the day(s); each becomes a new draft with this order's
 * customer, site, contacts, instructions, terms, lines and rates. The PO is left empty. The person lands on the new draft
 * to check it and confirm it. "Make this a standing job" sits next to it for orders that come back every week.
 */
export function RepeatOrder({ orderId, orderNumber, today, poRequired, standingHref, closedDays }: { orderId: string; orderNumber: string; today: string; poRequired: boolean; standingHref?: string; /** Closed days at this order's base (CD1), date → name. */ closedDays?: Readonly<Record<string, string>> }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [dates, setDates] = useState<string[]>([addDays(today, 1)]);
  const [reasonAsked, setReasonAsked] = useState(false);
  const [reason, setReason] = useState("");
  // Closed days (CD1): refused; someone allowed gives a reason, recorded on each new order.
  const closed = useClosedDay();

  const reset = () => { setDates([addDays(today, 1)]); setReasonAsked(false); setReason(""); closed.reset(); };

  return (
    <>
      <Button variant="secondary" icon={<Copy className="size-4" />} onClick={() => { reset(); setOpen(true); }}>Repeat this order</Button>
      {standingHref && (
        <Link href={standingHref} className={buttonClasses("ghost")}>
          <CalendarPlus className="size-4" aria-hidden /> Make this a standing job
        </Link>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Repeat ${orderNumber}`}
        description="Makes a new draft order for each day you choose, with the same customer, job site, pickup, time window, contact, instructions, materials, quantities and rates."
        confirmLabel={dates.filter(Boolean).length > 1 ? `Make ${dates.filter(Boolean).length} drafts` : "Make the draft"}
        onConfirm={async () => {
          const problem = repeatDatesProblem(dates, today);
          if (problem) return problem;
          if (closed.blocked) return "Give a reason for working on the closed day, or choose an open day.";
          const r = await repeatOrder({ orderId, dates: dates.filter(Boolean), creditReason: reasonAsked ? reason : undefined, closedDayReason: closed.sendReason });
          if (!r.ok) {
            if (closed.fromResult(r)) return r.fieldErrors?.closedDayKeep ? "Closed day: give a reason above to go ahead, or choose an open day." : "Closed day: choose an open day.";
            if (r.fieldErrors?.creditReason) setReasonAsked(true);
            return r.error;
          }
          toast.success(r.message ?? "Draft made.");
          setOpen(false);
          router.push(`/orders/${r.data.orders[0].id}`);
        }}
      >
        {closed.state && <ClosedDayPrompt id="repeat-closed-reason" message={closed.state.message} canKeep={closed.state.canKeep} reason={closed.reason} onReason={closed.setReason} />}
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-semibold text-ink">Delivery {dates.length > 1 ? "days" : "day"}</legend>
          {/* What the day does (dispatcher walkthrough 2026-11-29). */}
          <p className="text-sm text-muted">One new draft for each day, with that day as the customer&apos;s requested delivery date. After you confirm a draft, schedule it for that day (Mark scheduled) so dispatch can plan its loads.</p>
          {dates.map((d, i) => (
            <div key={i} className="flex items-center gap-2">
              <label className="sr-only" htmlFor={`repeat-date-${i}`}>Delivery day {i + 1}</label>
              <DateInput id={`repeat-date-${i}`} min={today} value={d} closedDays={closedDays} onChange={(e) => { closed.reset(); setDates((ds) => ds.map((x, j) => (j === i ? e.target.value : x))); }} />
              {dates.length > 1 && (
                <button type="button" className="rounded-full p-2 text-muted hover:bg-surface hover:text-ink" aria-label={`Remove ${d ? formatDate(d) : `day ${i + 1}`}`} onClick={() => setDates((ds) => ds.filter((_, j) => j !== i))}>
                  <X className="size-4" />
                </button>
              )}
            </div>
          ))}
          {dates.length < MAX_REPEAT_DATES && (
            <Button size="sm" variant="ghost" icon={<Plus className="size-4" />} onClick={() => setDates((ds) => [...ds, ds.length && ds[ds.length - 1] ? addDays(ds[ds.length - 1], 1) : addDays(today, 1)])}>
              Add another day
            </Button>
          )}
        </fieldset>
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
          <li>The customer&apos;s PO is left empty{poRequired ? ": this customer needs one, so add it on the new order" : ""}.</li>
          <li>Rates are copied from this order. If today&apos;s price list is different, the new order is marked &ldquo;Price to be checked&rdquo; until the office confirms it.</li>
          <li>Nothing goes to dispatch or a driver until you confirm the new order.</li>
        </ul>
        {reasonAsked && (
          <Field label="Reason to go ahead" htmlFor="repeat-credit-reason" required hint="This customer is on credit hold. Your reason is recorded.">
            <Input id="repeat-credit-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
        )}
      </ConfirmDialog>
    </>
  );
}
