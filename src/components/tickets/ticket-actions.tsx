"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { CheckCircle2, Flag, Pencil, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button, ButtonLink } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/form";
import type { TicketStatus } from "@/lib/tickets/rules";
import { reviewTicket } from "@/app/(app)/tickets/actions";
import { acceptedHref } from "@/lib/tickets/after-accept";

interface Props {
  ticketId: string;
  ticketNumber: string;
  /** The correction page, keeping the review queue when opened from it. */
  correctHref?: string;
  orderId: string;
  status: TicketStatus;
  permissions: { edit: boolean; review: boolean };
  /** Opened from the review queue: after a decision, go to the next ticket (or back to the queue when it is empty). */
  queue?: { nextHref: string | null; doneHref: string } | null;
  /** The ticket has review reasons (T4): Correct leads and Accept is not the first choice. */
  caution?: boolean;
}

export function TicketActions({ ticketId, ticketNumber, correctHref, orderId, status, permissions, queue, caution = false }: Props) {
  const router = useRouter();
  const [action, setAction] = useState<"accept" | "flag" | "void" | null>(null);
  const [note, setNote] = useState("");
  const live = status !== "voided" && status !== "superseded";
  if (!live) return null;
  const canCorrect = status === "accepted" ? permissions.review : permissions.edit;

  return (
    <div className="flex flex-wrap gap-2">
      {permissions.review && status !== "accepted" && (
        <Button data-accept-ticket variant={caution && canCorrect ? "secondary" : "primary"} icon={<CheckCircle2 className="size-4" />} onClick={() => { setNote(""); setAction("accept"); }}>
          {queue?.nextHref ? "Accept and next" : "Accept"}
        </Button>
      )}
      {canCorrect && (
        <ButtonLink href={correctHref ?? `/tickets/${ticketId}/correct`} variant={caution && canCorrect ? "primary" : "secondary"} icon={<Pencil className="size-4" />}>
          Correct
        </ButtonLink>
      )}
      {permissions.review && status !== "needs_review" && (
        <Button variant="secondary" icon={<Flag className="size-4" />} onClick={() => { setNote(""); setAction("flag"); }}>
          Flag for review
        </Button>
      )}
      {permissions.review && (
        <Button variant="danger" icon={<XCircle className="size-4" />} onClick={() => { setNote(""); setAction("void"); }}>
          Void
        </Button>
      )}

      <ConfirmDialog
        open={Boolean(action)}
        onOpenChange={(o) => !o && setAction(null)}
        title={action === "accept" ? `Accept ticket ${ticketNumber}` : action === "flag" ? `Flag ticket ${ticketNumber} for review` : `Void ticket ${ticketNumber}`}
        description={
          action === "accept"
            ? "Confirms the ticket matches the paper record. It does not bill the customer or change the order."
            : action === "void"
              ? "The ticket stays on record as voided and no longer counts for the load. This cannot be undone. Enter a new ticket if needed."
              : "Marks it Needs review with your reason. It stays in the office's To check list until someone allowed to review tickets corrects, accepts or voids it. The driver's app shows it as being checked by the office."
        }
        confirmLabel={action === "accept" ? "Accept" : action === "flag" ? "Flag" : "Void ticket"}
        tone={action === "void" ? "danger" : "primary"}
        onConfirm={async () => {
          if (!action) return;
          const r = await reviewTicket({ ticketId, orderId, action, note });
          if (!r.ok) return r.error;
          if (queue?.nextHref) {
            // The next ticket says what was done here, in its queue bar, with a link back (a toast would cover its buttons).
            const done = action === "accept" ? "accepted" : action === "flag" ? "flagged" : "voided";
            router.push(`${queue.nextHref}&${new URLSearchParams({ done, doneId: ticketId, doneNo: ticketNumber })}`);
          } else if (action === "accept") {
            // Nothing follows in the queue, or opened from elsewhere: this ticket shows the next step (the next ticket to
            // check, its order, billing when the order is now ready to bill) instead of a dead end (walkthrough 2026-11-30).
            if (!queue) toast.success(r.message ?? "Saved");
            router.replace(acceptedHref(window.location.pathname, window.location.search, ticketId, ticketNumber), { scroll: true });
          } else if (queue) {
            toast.success(`${r.message ?? "Saved"} Nothing else is waiting in this list.`);
            router.push(queue.doneHref);
          } else {
            toast.success(r.message ?? "Saved");
            router.refresh();
          }
        }}
      >
        <Field label={action === "accept" ? "Note (optional)" : "Reason"} htmlFor="review-note" required={action !== "accept"} hint="Kept in the ticket history.">
          <Input id="review-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </ConfirmDialog>
    </div>
  );
}
