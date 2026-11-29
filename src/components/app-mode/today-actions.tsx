"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Check, Eye } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/form";
import { reviewFieldReport } from "@/app/(app)/field-reports/actions";
import { updateOrderUrgency } from "@/app/(app)/orders/actions";
import { decideTimeOff } from "@/app/(app)/time-off/actions";
import type { ActionResult } from "@/lib/action-result";

/**
 * Quick actions on the app's Today screen (APP1 decision 7). Each one calls the website's own server action, with its
 * permission checks, database rules and audit; nothing here decides who may act. The result is said right under the
 * button the person tapped, in plain words.
 */

function OneTap({ label, icon, run, done, testId }: { label: string; icon: React.ReactNode; run: () => Promise<ActionResult>; done: string; testId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<{ ok: boolean; text: string } | null>(null);
  if (state?.ok) return <p role="status" className="text-sm font-medium text-ink" data-testid={`${testId}-done`}><Check className="mr-1 inline size-4 text-green-700" aria-hidden />{state.text}</p>;
  return (
    <div className="flex flex-col items-start gap-1.5">
      <Button
        variant="secondary"
        size="lg"
        className="min-h-11"
        icon={icon}
        loading={busy}
        data-testid={testId}
        onClick={async () => {
          setBusy(true);
          setState(null);
          const r = await run().catch((): ActionResult => ({ ok: false, error: "Something went wrong. Check your connection and try again." }));
          setBusy(false);
          if (!r.ok) { setState({ ok: false, text: r.error }); return; }
          setState({ ok: true, text: done });
          // Said under the button and at the top: the item may leave the list once the screen is read again.
          toast.success(done);
          router.refresh();
        }}
      >
        {label}
      </Button>
      {state && !state.ok && <p role="alert" className="text-sm font-medium text-critical">{state.text}</p>}
    </div>
  );
}

/** An urgent order nobody has acknowledged yet: Acknowledge, as on the dispatch board (dispatch.edit; the database checks). */
export function AcknowledgeUrgentOrder({ urgencyId, orderId }: { urgencyId: string; orderId: string }) {
  return (
    <OneTap
      label="Acknowledge"
      icon={<Check className="size-5" />}
      testId="acknowledge-urgent"
      run={() => updateOrderUrgency({ urgencyId, orderId, state: "acknowledged", note: "" })}
      done="Acknowledged. You are shown as handling it. It stays urgent until a truck is assigned and it is resolved."
    />
  );
}

/**
 * A driver report nobody has seen: Acknowledge (the word the website uses), which tells the driver the office has it
 * (field_reports.manage).
 */
export function MarkReportSeen({ reportId }: { reportId: string }) {
  return (
    <OneTap
      label="Acknowledge"
      icon={<Eye className="size-5" />}
      testId="mark-report-seen"
      run={() => reviewFieldReport({ reportId, action: "acknowledge", note: "" })}
      done="Acknowledged. The driver sees that the office has it. It stays open until it is resolved."
    />
  );
}

/**
 * Approve or deny a time-off request waiting for this person, as on the request's page: approving says what it blocks;
 * denying needs a reason, which the employee sees (owner walkthrough 2026-11-09).
 */
export function TimeOffDecision({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  const [action, setAction] = useState<"approved" | "denied" | null>(null);
  const [note, setNote] = useState("");
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button size="lg" className="min-h-11" onClick={() => { setNote(""); setAction("approved"); }}>Approve</Button>
      <Button size="lg" variant="secondary" className="min-h-11" onClick={() => { setNote(""); setAction("denied"); }}>Deny</Button>
      <ConfirmDialog
        open={Boolean(action)}
        onOpenChange={(o) => !o && setAction(null)}
        title={action === "approved" ? `Approve ${name}'s time off?` : `Deny ${name}'s time off?`}
        description={action === "approved"
          ? "Approved leave blocks the driver for overlapping loads. Loads already assigned to them are not canceled: after you approve, you are told how many overlap the leave."
          : "The employee sees the decision and your reason."}
        confirmLabel={action === "approved" ? "Approve" : "Deny"}
        tone={action === "approved" ? "primary" : "danger"}
        onConfirm={async () => {
          if (!action) return;
          if (action === "denied" && !note.trim()) return "Give the reason for denying it. The employee sees it.";
          const r = await decideTimeOff({ id, decision: action, note });
          if (!r.ok) return r.error;
          toast.success(`${name}: ${r.message ?? "Saved."}`);
          router.refresh();
        }}
      >
        <Field label={action === "denied" ? "Reason" : "Note (optional)"} htmlFor={`to-note-${id}`} required={action === "denied"}>
          <Textarea id={`to-note-${id}`} rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </ConfirmDialog>
    </div>
  );
}
