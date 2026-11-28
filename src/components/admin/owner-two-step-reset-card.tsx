"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, FormError, Input, Textarea } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { PanelHeader } from "@/components/admin/ui";
import { platformResetOwnerTwoStep } from "@/app/admin/companies/two-step-actions";

export interface OwnerTwoStepTarget { user_id: string; name: string; email: string | null; active: boolean; set_up: boolean; refusal: string | null }

/**
 * Console → company → Owners' two-step verification (MFA2): a Taviron Admin resets an owner who lost their phone and
 * their recovery codes, after checking who they are. The database refuses Support level, the Admin's own account and
 * Taviron team members.
 */
export function OwnerTwoStepResetCard({ companyId, owners }: { companyId: string; owners: OwnerTwoStepTarget[] }) {
  const router = useRouter();
  const [target, setTarget] = useState<OwnerTwoStepTarget | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const reset = useFormAction(platformResetOwnerTwoStep, {
    onSuccess: (r) => { setTarget(null); setDone(r.message ?? "Reset."); toast.success("Two-step verification reset."); router.refresh(); },
  });
  return (
    <section aria-label="Owners' two-step verification" data-testid="owner-two-step-reset">
      <PanelHeader title="Owners' two-step verification" description="An owner who lost their phone and their recovery codes cannot get back in alone. Check who they are first (for example, call them back on the number on file), then reset it. They set it up again at their next sign-in." />
      {done ? <p role="status" className="mx-5 mb-3 rounded-xl bg-surface px-3 py-2 text-sm text-ink sm:mx-6">{done}</p> : null}
      {owners.length === 0 ? (
        <p className="px-5 py-4 text-sm text-muted sm:px-6">This company has no owner yet.</p>
      ) : (
        <ul className="divide-y divide-line">
          {owners.map((o) => (
            <li key={o.user_id} className="flex flex-wrap items-center gap-2 px-5 py-2.5 text-sm sm:px-6">
              <span className="font-medium text-ink">{o.name}</span>
              {o.email ? <span className="text-xs text-muted">{o.email}</span> : null}
              <span className="ml-auto flex flex-wrap items-center gap-2">
                <Badge tone={o.set_up ? "green" : "gray"}>{o.set_up ? "Two-step on" : "Not set up"}</Badge>
                {o.refusal ? <span className="text-xs text-muted">{o.refusal}</span> : o.set_up ? (
                  <Button size="sm" variant="secondary" onClick={() => setTarget(o)}>Reset Two-Step Verification</Button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
      {target && (
        <Dialog open onOpenChange={(v) => !v && !reset.pending && setTarget(null)} title={`Reset ${target.name}'s two-step verification?`}>
          <form onSubmit={reset.onSubmit} className="space-y-4" aria-label="Reset an owner's two-step verification">
            <input type="hidden" name="company" value={companyId} />
            <input type="hidden" name="user" value={target.user_id} />
            <FormError message={reset.formError} />
            <p className="text-sm text-muted">Their authenticator and recovery codes stop working and they are signed out everywhere. They are told in Taviron and by email, where email is set up (never from a demo).</p>
            <Field label="How you checked who they are" htmlFor="reset-note" required hint="Required. Kept in the platform log." error={reset.fieldError("note")}>
              <Textarea id="reset-note" name="note" rows={2} maxLength={300} required placeholder="Called back on the phone number on file and confirmed the company address." />
            </Field>
            <Field label="Your password" htmlFor="console-reset-password" error={reset.fieldError("password")}>
              <Input id="console-reset-password" name="password" type="password" autoComplete="current-password" required />
            </Field>
            <Field label="6-digit code from your authenticator app" htmlFor="console-reset-code" error={reset.fieldError("code")}>
              <Input id="console-reset-code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required className="tabular tracking-[0.3em]" />
            </Field>
            <div className="flex justify-end gap-2 border-t border-line pt-3">
              <Button variant="secondary" onClick={() => setTarget(null)} disabled={reset.pending}>Cancel</Button>
              <Button type="submit" loading={reset.pending}>Reset Two-Step Verification</Button>
            </div>
          </form>
        </Dialog>
      )}
    </section>
  );
}
