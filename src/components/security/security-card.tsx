"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClasses } from "@/components/ui/button";
import { CardHeader } from "@/components/ui/card";
import { Field, FormError, Input } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { confirmRecoveryCodes, generateRecoveryCodes, removeAuthenticator } from "@/app/mfa/actions";
import { SECURITY_EVENT_LABELS as EVENT_LABELS } from "@/lib/mfa-reset";
import { MovePhone } from "@/components/security/move-phone";

/** My profile → Security: two-step verification status, recovery codes, removal (when no policy requires it). */
export function SecurityCard({ enrolled, aal2, required, reason, recoveryLeft, installed, events, codesRequired = false }: {
  enrolled: boolean; aal2: boolean; required: boolean; reason: string | null; recoveryLeft: number; installed: boolean;
  events: Array<{ event: string; at: string }>;
  /** Money access: a new set must be confirmed as saved before anything else opens (owner 2026-11-10). */
  codesRequired?: boolean;
}) {
  const router = useRouter();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [moved, setMoved] = useState<string | null>(null);
  const makeCodes = async () => {
    setBusy(true);
    setError(null);
    const r = await generateRecoveryCodes();
    setBusy(false);
    if (r.ok) { setCodes(r.data.codes); setConfirmed(false); setMoved(null); }
    else setError(r.error);
  };
  const remove = useFormAction(removeAuthenticator, { onSuccess: (r) => { toast.success(r.message ?? "Removed."); router.refresh(); } });
  return (
    <section aria-label="Security">
      <CardHeader
        title="Security"
        description="Two-step verification asks for a code from your phone after your password."
        actions={<Badge tone={enrolled ? "green" : required ? "amber" : "gray"}>{enrolled ? "Two-step on" : required ? "Required: not set up" : "Two-step off"}</Badge>}
      />
      <div className="space-y-4 px-5 pb-5 text-sm sm:px-6">
        {reason ? <p className="text-muted">{reason}</p> : null}
        {!enrolled ? (
          <>
            <Link href="/mfa?next=/profile" className={buttonClasses("primary")}>Set Up Two-Step Verification</Link>
            {/* Owner walkthrough 2026-11-29: say where "Move to a new phone" is before it exists. */}
            <p className="text-muted">Once it is set up, this is also where you make new recovery codes and move to a new phone.</p>
          </>
        ) : (
          <>
            {installed ? (
              <div className="space-y-2">
                <p className="text-muted">{recoveryLeft} unused recovery {recoveryLeft === 1 ? "code" : "codes"}. Creating new ones cancels the old ones.</p>
                <FormError message={error} />
                {aal2 ? (
                  <Button
                    variant="secondary"
                    loading={busy}
                    onClick={makeCodes}
                  >
                    Create New Recovery Codes
                  </Button>
                ) : (
                  <Link href="/mfa?next=/profile" className={buttonClasses("secondary")}>Verify to Manage</Link>
                )}
                {codes ? (
                  <>
                    <ol className="grid grid-cols-2 gap-2 rounded-xl border border-line bg-surface p-3 font-mono" aria-label="New recovery codes">
                      {codes.map((c) => <li key={c}>{c}</li>)}
                    </ol>
                    {confirmed ? (
                      <p className="text-muted">Saved. Keep them somewhere safe away from your phone.</p>
                    ) : (
                      <div className="space-y-2">
                        <p className="text-muted">
                          Save them now (print them or keep them in a password manager), then confirm.
                          {codesRequired ? " Your account can see or change money, so Taviron waits for this confirmation." : ""}
                        </p>
                        <Button
                          variant="secondary"
                          loading={busy}
                          onClick={async () => {
                            setBusy(true);
                            const r = await confirmRecoveryCodes();
                            setBusy(false);
                            if (r.ok) { setConfirmed(true); router.refresh(); }
                            else setError(r.error);
                          }}
                        >
                          I Saved Them
                        </Button>
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            ) : null}
            {moved ? (
              <div role="status" className="space-y-2 rounded-xl border border-line bg-surface p-3" data-testid="move-phone-done">
                <p className="font-medium text-ink">{moved}</p>
                <p className="text-muted">Your recovery codes still work. If someone else may have seen them, make new ones now.</p>
                <Button variant="secondary" loading={busy} onClick={makeCodes}>Make New Recovery Codes</Button>
              </div>
            ) : null}
            {installed && aal2 && !codes ? <MovePhone onMoved={setMoved} /> : null}
            {!required && aal2 ? (
              <form onSubmit={remove.onSubmit} className="flex flex-wrap items-end gap-2 border-t border-line pt-4">
                <FormError message={remove.formError} />
                <Field label="Password, to turn two-step verification off" htmlFor="mfa-off-password" error={remove.fieldError("password")}>
                  <Input id="mfa-off-password" name="password" type="password" autoComplete="current-password" required />
                </Field>
                <Button type="submit" variant="secondary" loading={remove.pending}>Turn Off</Button>
              </form>
            ) : null}
          </>
        )}
        {events.length ? (
          <details>
            <summary className="cursor-pointer text-muted">Recent security events</summary>
            <ul className="mt-2 space-y-1 text-muted">
              {events.slice(0, 10).map((e, i) => (
                <li key={i}>{EVENT_LABELS[e.event] ?? e.event} · {new Date(e.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </section>
  );
}
