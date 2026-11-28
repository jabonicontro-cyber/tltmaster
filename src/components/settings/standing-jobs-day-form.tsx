"use client";

import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, FormError, Select } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { WEEKDAYS } from "@/lib/orders/standing-jobs";
import { saveStandingJobsWeekday } from "@/app/(app)/settings/actions";

/** Standing jobs (RO1, owner decision 2026-11-28): the day next week's drafts are prepared (Thursday unless changed). */
export function StandingJobsDayForm({ weekday, canEdit }: { weekday: number; canEdit: boolean }) {
  const router = useRouter();
  const { pending, onSubmit, formError } = useFormAction(saveStandingJobsWeekday, {
    onSuccess: (r) => {
      toast.success(r.message ?? "Saved.");
      router.refresh();
    },
  });
  return (
    <form onSubmit={onSubmit} className="space-y-3 px-5 py-5 sm:px-6" noValidate data-guard-unsaved aria-label="Standing jobs">
      <div>
        <h2 className="text-base font-semibold text-ink">Standing jobs</h2>
        <p className="mt-0.5 text-sm text-muted">The day next week&apos;s orders from standing jobs are prepared as drafts, company time. A person confirms each one before dispatch sees it.</p>
      </div>
      <FormError message={formError} />
      <div className="flex flex-wrap items-end gap-4">
        <Field label="Prepare next week's drafts on" htmlFor="sj-weekday">
          <Select id="sj-weekday" name="weekday" defaultValue={String(weekday)} disabled={!canEdit}>
            {WEEKDAYS.map((d) => <option key={d.value} value={d.value}>{d.long}</option>)}
          </Select>
        </Field>
        {canEdit ? <Button type="submit" loading={pending}>Save</Button> : null}
      </div>
    </form>
  );
}
