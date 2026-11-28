"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, FormError, Input } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { isApprovalSent } from "@/lib/support-requests";
import { resetEmployeeTwoStep } from "@/app/(app)/employees/two-step-actions";

export interface ResetTwoStepProps {
  userId: string;
  personName: string;
  /** From the database (mfa_reset_member_check); null before the update is installed. */
  check: { allowed: boolean; reason: string | null; set_up: boolean } | null;
  /** The owner has their own authenticator and verified it in this session. */
  ownerReady: boolean;
  supportVisit: boolean;
  demo: boolean;
}

/**
 * A person's page → Two-step verification (MFA2, owner 2026-11-28): an owner resets it for someone who lost their
 * phone and their recovery codes, after entering their own password and authenticator code. During a Taviron support
 * visit the button sends a request for an owner to approve instead.
 */
export function ResetTwoStep({ userId, personName, check, ownerReady, supportVisit, demo }: ResetTwoStepProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const reset = useFormAction(resetEmployeeTwoStep, {
    onSuccess: (r) => { setOpen(false); setDone(r.message ?? "Reset."); toast.success("Two-step verification reset."); router.refresh(); },
    onError: (error) => { if (isApprovalSent(error)) { setOpen(false); setDone(error); } },
  });
  if (!check) return <p className="text-muted" data-testid="reset-two-step">Resetting two-step verification is not available on this server yet.</p>;
  return (
    <div className="space-y-2" data-testid="reset-two-step">
      <p className="font-medium text-ink">Two-step verification</p>
      <p className="text-muted">{check.set_up ? `${personName} has it set up.` : `${personName} has not set it up.`}</p>
      {done ? <p role="status" className="rounded-xl bg-surface px-3 py-2 text-ink">{done}</p> : null}
      {!check.allowed ? (
        <p className="text-muted">{check.reason}</p>
      ) : !check.set_up ? null : !ownerReady && !supportVisit ? (
        <p className="text-muted">Lost phone? To reset theirs, first set up two-step verification for your own account (My profile, Security), so you can confirm with your own code.</p>
      ) : (
        <>
          <p className="text-muted">Lost their phone and their recovery codes? Reset it so they can set up a new phone at their next sign-in.</p>
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>{supportVisit ? "Ask an Owner to Reset Two-Step" : "Reset Two-Step Verification"}</Button>
        </>
      )}
      {open && (
        <Dialog open onOpenChange={(o) => !o && !reset.pending && setOpen(false)} title={`Reset ${personName}'s two-step verification?`}>
          <form onSubmit={reset.onSubmit} className="space-y-4" aria-label="Reset two-step verification">
            <input type="hidden" name="user" value={userId} />
            <FormError message={reset.formError && !isApprovalSent(reset.formError) ? reset.formError : null} />
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
              <li>Their authenticator app and their recovery codes stop working.</li>
              <li>They are signed out everywhere.</li>
              <li>When they sign in again with their password, Taviron asks them to set up their new phone.</li>
              <li>They are told in Taviron{demo ? ". Demo companies never send email." : " and by email, where email is set up."}</li>
            </ul>
            <p className="text-sm text-muted">Only do this when you are sure it is really them asking, for example in person or on a call you made.</p>
            {supportVisit ? (
              <p className="text-sm text-muted">You are visiting as Taviron support: this sends a request. An owner approves it in Settings with their own password and code.</p>
            ) : (
              <>
                <Field label="Your password" htmlFor="reset-password" error={reset.fieldError("password")}>
                  <Input id="reset-password" name="password" type="password" autoComplete="current-password" required />
                </Field>
                <Field label="6-digit code from your own authenticator app" htmlFor="reset-code" error={reset.fieldError("code")}>
                  <Input id="reset-code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required className="tabular tracking-[0.3em]" />
                </Field>
              </>
            )}
            <div className="flex justify-end gap-2 border-t border-line pt-3">
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={reset.pending}>Cancel</Button>
              <Button type="submit" loading={reset.pending}>{supportVisit ? "Send for Approval" : "Reset Two-Step Verification"}</Button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
