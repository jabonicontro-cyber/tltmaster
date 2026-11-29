"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { confirmPitMatch, keepTicketFigure, markPitNotOurs, rejectPitMatch, undoPitNotOurs } from "@/app/(app)/tickets/pit/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import type { ActionResult } from "@/lib/action-result";

// The decisions on a pit ticket (PT1). Each is one click (or a short reason), confirmed where the person is looking,
// and audited by the database. None changes a delivery ticket.

function useRun() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(p: Promise<ActionResult>, after?: () => void) {
    setBusy(true);
    setError(null);
    const r = await p;
    setBusy(false);
    if (!r.ok) return setError(r.error);
    toast.success(r.message ?? "Saved.");
    after?.();
    router.refresh();
  }
  return { busy, error, run };
}

const Err = ({ error }: { error: string | null }) => (error ? <p role="alert" className="w-full text-sm text-critical">{error}</p> : null);

/**
 * Confirm a pair. When the figures differ, the first press shows the difference where the person is looking and asks
 * again (walkthrough 2026-11-29: a pair with other quantities was confirmed without a word).
 */
export function ConfirmMatch({ pitId, ticketId, ticketNumber, differs, label = "Confirm match" }: { pitId: string; ticketId: string; ticketNumber: string; differs?: string; label?: string }) {
  const { busy, error, run } = useRun();
  const [asking, setAsking] = useState(false);
  if (asking && differs) {
    return (
      <div className="w-full space-y-2 rounded-control border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950" role="alert">
        <p><span className="font-semibold">The quantities differ.</span> {differs}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => run(confirmPitMatch(pitId, ticketId), () => setAsking(false))} loading={busy} disabled={busy} aria-label={`Confirm anyway: this is ticket ${ticketNumber}`}>Confirm anyway</Button>
          <Button size="sm" variant="ghost" onClick={() => setAsking(false)} disabled={busy}>Cancel</Button>
        </div>
        <Err error={error} />
      </div>
    );
  }
  return (
    <>
      <Button size="sm" onClick={() => (differs ? setAsking(true) : run(confirmPitMatch(pitId, ticketId)))} loading={busy} disabled={busy} aria-label={`${label === "Confirm match" ? "Confirm" : label}: this is ticket ${ticketNumber}`}>{label}</Button>
      <Err error={error} />
    </>
  );
}

export function NotThisTicket({ pitId, ticketId, ticketNumber, label = "Not this ticket" }: { pitId: string; ticketId: string; ticketNumber: string; label?: string }) {
  const { busy, error, run } = useRun();
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => run(rejectPitMatch(pitId, ticketId))} loading={busy} disabled={busy} aria-label={`${label}: ${ticketNumber}`}>{label}</Button>
      <Err error={error} />
    </>
  );
}

/** A small form opened from a button: one field, Save and Cancel, the error under it. */
function ReasonForm({ id, opener, label, placeholder, maxLength, submit, variant = "ghost" }: { id: string; opener: ReactNode; label: string; placeholder: string; maxLength: number; submit: (text: string) => Promise<ActionResult>; variant?: "ghost" | "secondary" }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const { busy, error, run } = useRun();
  if (!open) return <Button size="sm" variant={variant} onClick={() => setOpen(true)}>{opener}</Button>;
  return (
    <form className="flex w-full flex-wrap items-start gap-2" onSubmit={(e) => { e.preventDefault(); run(submit(text), () => setOpen(false)); }}>
      <label htmlFor={id} className="sr-only">{label}</label>
      <Input id={id} value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} maxLength={maxLength} className="min-w-0 flex-1" autoFocus />
      <Button type="submit" size="sm" loading={busy} disabled={busy}>Save</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      <Err error={error} />
    </form>
  );
}

export function NotOurs({ pitId }: { pitId: string }) {
  return <ReasonForm id={`not-ours-${pitId}`} opener="Not ours" label="Why is it not yours?" placeholder="e.g. Another hauler's truck" maxLength={300} submit={(t) => markPitNotOurs(pitId, t)} />;
}

export function UndoNotOurs({ pitId }: { pitId: string }) {
  const { busy, error, run } = useRun();
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => run(undoPitNotOurs(pitId))} loading={busy} disabled={busy}>Undo</Button>
      <Err error={error} />
    </>
  );
}

export function KeepFigure({ pitId }: { pitId: string }) {
  return <ReasonForm id={`keep-${pitId}`} opener="Keep the ticket's figure" variant="secondary" label="Why is the ticket's figure right?" placeholder="e.g. Checked the scale ticket" maxLength={500} submit={(t) => keepTicketFigure(pitId, t)} />;
}
