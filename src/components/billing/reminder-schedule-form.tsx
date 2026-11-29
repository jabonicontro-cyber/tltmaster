import Link from "next/link";
import { saveReminderSchedule } from "@/app/(app)/billing/cash/actions";
import { Field, Input } from "@/components/ui/form";
import { SubmitButton } from "@/components/ui/submit-button";
import { stageLabel } from "@/lib/billing/reminders";
import { reminderSettings } from "@/server/data/cash";

/**
 * Settings → Invoicing: when payment reminders are prepared (CASH1). Reminders are drafts only: the office reviews and
 * sends them on Billing → Cash coming in; nothing is sent by itself. Hidden before the update is installed.
 */
export async function ReminderScheduleForm({ edit }: { edit: boolean }) {
  const settings = await reminderSettings().catch(() => null);
  if (!settings) return null;
  const before = settings.schedule.filter((d) => d < 0).map((d) => -d).sort((a, b) => b - a);
  const after = settings.schedule.filter((d) => d >= 0);
  return (
    <form action={saveReminderSchedule} className="mt-8 max-w-xl space-y-3 border-t border-line pt-6" aria-label="Payment reminders">
      <h3 className="text-base font-semibold text-ink">Payment reminders</h3>
      <p className="text-sm text-muted">
        Taviron prepares a polite reminder email for each unpaid invoice on these days. Nothing is sent by itself: the office reviews the reminders and sends them on{" "}
        <Link href="/billing/cash#reminders" className="font-semibold text-brand-fg underline-offset-2 hover:underline">Cash coming in</Link>.
      </p>
      <p className="text-sm text-ink" data-testid="reminder-schedule">
        {settings.schedule.length ? `Now: ${settings.schedule.map(stageLabel).join(", ")}.` : "Now: off (no reminders are prepared)."}
      </p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Days before the due date" htmlFor="reminder_before" hint="For example 3. Empty: none before.">
          <Input id="reminder_before" name="before" defaultValue={before.join(", ")} disabled={!edit} />
        </Field>
        <Field label="Days late" htmlFor="reminder_after" hint="For example 7, 15, 30. Empty: none after.">
          <Input id="reminder_after" name="after" defaultValue={after.join(", ")} disabled={!edit} />
        </Field>
      </div>
      {edit && <SubmitButton>Save</SubmitButton>}
    </form>
  );
}
