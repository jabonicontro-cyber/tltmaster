"use client";

import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, FormError, Select } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { formatTime } from "@/lib/orders/schedule";
import { saveCloseOutTimes } from "@/app/(app)/settings/close-out-actions";

/** Every half hour from noon to 11:30 PM, plus a saved time that is not on the half hour. */
function times(saved: string[]): string[] {
  const all = new Set<string>();
  for (let m = 12 * 60; m < 24 * 60; m += 30) all.add(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  for (const s of saved) all.add(s);
  return [...all].sort();
}

/**
 * Settings → Company → End of day (EOD1, owner decision 2026-11-28): the time the day should be closed by (default
 * 7:00 PM, company time; owners get one reminder after it) and when the Command Center starts showing "Close today".
 */
export function CloseOutSettings({ remindAt, showFrom, canEdit }: { remindAt: string; showFrom: string; canEdit: boolean }) {
  const router = useRouter();
  const { pending, onSubmit, formError } = useFormAction(saveCloseOutTimes, {
    onSuccess: (r) => {
      toast.success(r.message ?? "Saved.");
      router.refresh();
    },
  });
  const options = times([remindAt, showFrom]);
  return (
    <section className="space-y-4 px-5 py-5 sm:px-6" aria-labelledby="close-out-title" id="close-out">
      <div>
        <h2 id="close-out-title" className="text-base font-semibold text-ink">End of day</h2>
        <p className="mt-0.5 text-sm text-muted">
          Dispatch or the office closes each day on the Close the day page: what is still open is fixed or carried over with a note. If a base with work is not closed by the time below, the owners get one reminder, and the end-of-day summary says so.
        </p>
      </div>
      <form onSubmit={onSubmit} className="space-y-4" noValidate data-guard-unsaved aria-label="End of day">
        <FormError message={formError} />
        <div className="flex flex-wrap items-end gap-4">
          <Field label="Close the day by" htmlFor="co-remind" hint="Company time.">
            <Select id="co-remind" name="remind_at" defaultValue={remindAt} disabled={!canEdit}>
              {options.map((t) => <option key={t} value={t}>{formatTime(t)}</option>)}
            </Select>
          </Field>
          <Field label="Show “Close today” on the Command Center from" htmlFor="co-show">
            <Select id="co-show" name="show_from" defaultValue={showFrom} disabled={!canEdit}>
              {options.map((t) => <option key={t} value={t}>{formatTime(t)}</option>)}
            </Select>
          </Field>
          {canEdit ? <Button type="submit" loading={pending}>Save</Button> : null}
        </div>
      </form>
    </section>
  );
}
