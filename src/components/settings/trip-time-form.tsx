"use client";

import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { saveTripTimeSettings } from "@/app/(app)/reports/trip-times/actions";
import { Button } from "@/components/ui/button";
import { Field, FormError, Input } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { LATE_MINUTES } from "@/lib/dispatch/trip-times";

/** Settings → Dispatch rules: minutes past the usual time before dispatch gets a running-late note (CYC1). */
export function TripTimeForm({ lateMinutes, canEdit }: { lateMinutes: number; canEdit: boolean }) {
  const router = useRouter();
  const { pending, onSubmit, formError } = useFormAction(saveTripTimeSettings, { onSuccess: (r) => { toast.success(r.message ?? "Saved."); router.refresh(); } });
  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3" aria-label="Running-late notes">
      <FormError message={formError} />
      <Field label="Minutes past the usual time" htmlFor="tt-late" hint={`${LATE_MINUTES.min} to ${LATE_MINUTES.max} minutes. Usually ${LATE_MINUTES.default}.`}>
        <Input id="tt-late" name="late_minutes" type="number" inputMode="numeric" min={LATE_MINUTES.min} max={LATE_MINUTES.max} step={1} defaultValue={lateMinutes} disabled={!canEdit} className="max-w-32" />
      </Field>
      {canEdit && <Button type="submit" loading={pending}>Save</Button>}
    </form>
  );
}
