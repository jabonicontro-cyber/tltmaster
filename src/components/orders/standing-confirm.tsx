"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, FormError, Input } from "@/components/ui/form";
import { formatDate } from "@/lib/dates";
import { isoWeekday, weekdayName } from "@/lib/orders/standing-jobs";
import { confirmStandingDrafts, skipStandingDraft } from "@/app/(app)/orders/standing-actions";
import { scheduleStandingAfterConfirm } from "@/app/(app)/orders/actions";
import type { StandingScheduleResult } from "@/server/orders/standing-schedule";
import { RepeatCostCheckList } from "@/components/orders/repeat-cost-check";
import type { RepeatCostCheck } from "@/lib/orders/repeat-costs";

export interface ConfirmRow {
  id: string;
  orderNumber: string;
  editSeq: number;
  date: string;
  customer: string;
  jobName: string;
  plan: string;
  site: string;
  priceCheck: boolean;
  poMissing: boolean;
  /** Whether this person may confirm it (orders.edit, or their own draft with orders.create); otherwise who decides. */
  canConfirm: boolean;
  /** FIN1 cost check of the copied lines before confirming (src/server/data/repeat-costs.ts). */
  costCheck: RepeatCostCheck;
}

/**
 * "Standing jobs to confirm" (RO1): next week's drafts, by day. Each is confirmed (the normal confirm, with its checks)
 * or skipped (canceled with a reason; never prepared again); "Confirm all" confirms every one this person may confirm.
 */
export function StandingConfirm({ rows, decider }: { rows: ConfirmRow[]; decider: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [allOpen, setAllOpen] = useState(false);
  const [skipping, setSkipping] = useState<ConfirmRow | null>(null);
  // Confirmed orders not yet scheduled with their loads: they leave the list (no longer drafts), so what is left to do
  // stays here, with the closed-day prompt when that is the reason.
  const [left, setLeft] = useState<Array<StandingScheduleResult & { orderNumber: string }>>([]);
  const mine = rows.filter((r) => r.canConfirm);
  const days = [...new Set(rows.map((r) => r.date))].sort();

  async function confirm(list: ConfirmRow[]) {
    setErrors({});
    const r = await confirmStandingDrafts(list.map((x) => ({ orderId: x.id, editSeq: x.editSeq })));
    if (!r.ok) {
      if (list.length === 1) setErrors({ [list[0].id]: r.error });
      return r.error;
    }
    if (r.data.failed.length) setErrors(Object.fromEntries(r.data.failed.map((f) => [f.orderId, f.error])));
    const numbers = new Map(rows.map((x) => [x.id, x.orderNumber]));
    setLeft((prev) => [...prev.filter((p) => !r.data.left.some((l) => l.orderId === p.orderId)), ...r.data.left.map((l) => ({ ...l, orderNumber: numbers.get(l.orderId) ?? "Order" }))]);
    if (r.data.left.length) toast.warning(r.message ?? "Confirmed. Some orders still need scheduling.");
    else toast.success(r.message ?? "Confirmed.");
    router.refresh();
    return null;
  }

  return (
    <div className="space-y-5">
      {left.length > 0 && (
        <section aria-label="Confirmed, still to schedule" className="space-y-3 rounded-panel border border-amber-300 bg-card px-5 py-4 shadow-card sm:px-6">
          <h2 className="text-sm font-semibold text-ink">Confirmed, still to schedule</h2>
          <ul className="space-y-3">
            {left.map((l) => <LeftItem key={l.orderId} item={l} onDone={() => { setLeft((prev) => prev.filter((p) => p.orderId !== l.orderId)); router.refresh(); }} />)}
          </ul>
        </section>
      )}
      {mine.length > 1 && (
        <div className="flex flex-wrap items-center gap-3">
          <Button icon={<CheckCircle2 className="size-4" />} onClick={() => setAllOpen(true)}>Confirm all {mine.length}</Button>
          <p className="text-sm text-muted">Or confirm or skip each day below.</p>
        </div>
      )}
      {days.map((day) => (
        <section key={day} aria-label={`${weekdayName(isoWeekday(day))}, ${formatDate(day)}`} className="overflow-hidden rounded-panel border border-line/70 bg-card shadow-card">
          <h2 className="border-b border-line/70 bg-surface px-5 py-2.5 text-sm font-semibold text-ink sm:px-6">{weekdayName(isoWeekday(day))}, {formatDate(day)}</h2>
          <ul className="divide-y divide-line/70">
            {rows.filter((r) => r.date === day).map((r) => (
              <li key={r.id} aria-label={r.orderNumber} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 sm:px-6">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2">
                    <Link href={`/orders/${r.id}?back=/orders/standing/confirm`} className="font-semibold text-ink hover:underline">{r.orderNumber}</Link>
                    <span className="text-ink">{r.customer}</span>
                    {r.priceCheck && <Badge tone="amber">Price to be checked</Badge>}
                    {r.poMissing && <Badge tone="amber">PO needed</Badge>}
                  </p>
                  <p className="text-sm text-muted">{[r.jobName, r.plan, r.site].filter(Boolean).join(" · ")}</p>
                  <RepeatCostCheckList check={r.costCheck} compact />
                  <FormError message={errors[r.id]} />
                </div>
                {r.canConfirm ? (
                  <div className="flex shrink-0 items-center gap-2">
                    <Button size="sm" loading={busy === r.id} onClick={async () => { setBusy(r.id); await confirm([r]); setBusy(null); }}>Confirm</Button>
                    <Button size="sm" variant="ghost" onClick={() => setSkipping(r)}>Skip this day</Button>
                  </div>
                ) : (
                  <p className="max-w-xs text-sm text-muted">{decider}</p>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}

      <ConfirmDialog
        open={allOpen}
        onOpenChange={setAllOpen}
        title={`Confirm ${mine.length} orders?`}
        description="Each order is confirmed with the customer and goes to dispatch to plan. Lines, prices and terms are locked after confirmation; details and the schedule can still change."
        confirmLabel={`Confirm all ${mine.length}`}
        onConfirm={async () => { const e = await confirm(mine); if (e) return e; }}
      />
      <ConfirmDialog
        open={Boolean(skipping)}
        onOpenChange={(o) => !o && setSkipping(null)}
        title={skipping ? `Skip ${weekdayName(isoWeekday(skipping.date))}, ${formatDate(skipping.date)}?` : ""}
        description="The draft is canceled and is not prepared again for that day. The standing job keeps running on its other days."
        confirmLabel="Skip this day"
        cancelLabel="Keep it"
        onConfirm={async () => {
          if (!skipping) return;
          const r = await skipStandingDraft(skipping.id, skipping.editSeq);
          if (!r.ok) return r.error;
          toast.success(r.message ?? "Day skipped.");
          setSkipping(null);
          router.refresh();
        }}
      />
    </div>
  );
}


/** One confirmed order still to schedule: what is left, a link to it, and on a closed day the reason to go ahead. */
function LeftItem({ item, onDone }: { item: StandingScheduleResult & { orderNumber: string }; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <li className="space-y-2 text-sm">
      <p className="text-ink">{item.message}</p>
      {item.left && <p className="text-muted">Still to do: {item.left}</p>}
      <p><Link href={`/orders/${item.orderId}?back=/orders/standing/confirm`} className="font-semibold underline">Open {item.orderNumber}</Link></p>
      {item.closedDay?.canKeep && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Reason to work on the closed day" htmlFor={`keep-${item.orderId}`} required className="min-w-64 flex-1">
            <Input id={`keep-${item.orderId}`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="For example: customer pour, crew agreed" />
          </Field>
          <Button size="sm" loading={busy} onClick={async () => {
            if (reason.trim().length < 3) return setError("Give a reason (at least 3 characters).");
            setBusy(true);
            const r = await scheduleStandingAfterConfirm({ orderId: item.orderId, closedDayReason: reason });
            setBusy(false);
            if (!r.ok) return setError(r.error);
            toast.success(r.message ?? "Scheduled.");
            onDone();
          }}>Schedule on the closed day</Button>
        </div>
      )}
      <FormError message={error} />
    </li>
  );
}
