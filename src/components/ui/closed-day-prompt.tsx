"use client";

import { useState } from "react";
import { CalendarX2 } from "lucide-react";
import { Field, Input } from "./form";

/**
 * A refusal for a closed day (CD1), where the person is looking: the plain message ("Closed: Thanksgiving (Thu Nov 26).")
 * and, for someone allowed to schedule on closed days, a reason field; the reason is recorded in the order's history.
 * Amber, not red: a closed day is a planning matter, not a safety alert.
 */
export function ClosedDayPrompt({ id, message, canKeep, reason, onReason }: { id: string; message: string; canKeep: boolean; reason: string; onReason: (v: string) => void }) {
  return (
    <div role="alert" data-closed-day-prompt className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-amber-950">
      <p className="flex items-center gap-1.5 text-sm font-semibold"><CalendarX2 className="size-4 shrink-0 text-amber-700" aria-hidden /> {message}</p>
      {canKeep ? (
        <>
          <p className="text-sm">The company is closed that day. To schedule it anyway, say why; the reason is recorded in the order&apos;s history. Or choose an open day.</p>
          <Field label="Reason for working on the closed day" htmlFor={id} required>
            <Input id={id} value={reason} maxLength={500} onChange={(e) => onReason(e.target.value)} placeholder="e.g. The plant runs that day for this pour" />
          </Field>
        </>
      ) : (
        <p className="text-sm">Choose an open day.</p>
      )}
    </div>
  );
}

/** State for the prompt: set from an action's result, cleared when the date changes. */
export function useClosedDay() {
  const [state, setState] = useState<{ message: string; canKeep: boolean } | null>(null);
  const [reason, setReason] = useState("");
  return {
    state,
    reason,
    setReason,
    /** The reason to send, once the prompt is showing and the person may keep the day. */
    sendReason: state?.canKeep && reason.trim().length >= 3 ? reason.trim() : undefined,
    /** True while a reason is needed before trying again. */
    blocked: Boolean(state?.canKeep) && reason.trim().length < 3,
    /** Reads fieldErrors.closedDay / closedDayKeep; true when the result was a closed-day refusal. */
    fromResult(r: { ok: boolean; fieldErrors?: Record<string, string> }): boolean {
      const message = !r.ok ? r.fieldErrors?.closedDay : undefined;
      if (!message) return false;
      setState({ message, canKeep: r.fieldErrors?.closedDayKeep === "yes" });
      return true;
    },
    reset() {
      setState(null);
      setReason("");
    },
  };
}
