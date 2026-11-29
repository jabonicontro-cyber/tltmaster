"use client";

import { useState, type ComponentProps, type FocusEvent } from "react";
import { CalendarX2 } from "lucide-react";
import { Input } from "./form";
import { normalizeTypedDate } from "@/lib/dates";

/**
 * The one date field used across the app (N15). A native date input, so
 * calendar selection and typing behave the same, with two fixes for what
 * people actually type:
 *  - max limits the year to four digits (otherwise "10/15/26" typed into the
 *    year segment becomes year 101526);
 *  - a two-digit year ("26") becomes 2026 when the field loses focus,
 *    instead of being saved as the year 0026.
 * The value is always "YYYY-MM-DD" (a calendar date, no time zone), so what
 * is shown is what is saved. The server validates the range again.
 *
 * `closedDays` (CD1): the company's closed days (date → name). When the chosen date is one, the field says so right
 * under it ("Closed: Thanksgiving"), in amber, before anything is saved; the database still decides.
 */
export function DateInput({ min = "2000-01-01", max = "2099-12-31", onBlur, closedDays, ...props }: Omit<ComponentProps<"input">, "type"> & { closedDays?: Readonly<Record<string, string>> }) {
  const [typed, setTyped] = useState(String(props.defaultValue ?? ""));
  const shown = props.value !== undefined ? String(props.value ?? "") : typed;
  const closed = closedDays && shown ? closedDays[shown] : undefined;
  const noteId = props.id ? `${props.id}-closed` : undefined;
  const input = (
    <Input
      type="date"
      min={min}
      max={max}
      {...props}
      aria-describedby={closed && noteId ? [props["aria-describedby"], noteId].filter(Boolean).join(" ") : props["aria-describedby"]}
      onChange={(e) => {
        setTyped(e.target.value);
        props.onChange?.(e);
      }}
      onBlur={(e: FocusEvent<HTMLInputElement>) => {
        const el = e.currentTarget;
        // The browser commits a half-typed year after the blur event, so fix it on the next tick.
        setTimeout(() => {
          const fixed = normalizeTypedDate(el.value);
          if (fixed === el.value) return;
          // Set it the way a user would, so controlled and uncontrolled forms both see the change.
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          setter?.call(el, fixed);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, 0);
        onBlur?.(e);
      }}
    />
  );
  if (!closedDays) return input;
  return (
    <>
      {input}
      {closed && (
        <p id={noteId} role="status" data-closed-day className="mt-1 flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-950">
          <CalendarX2 className="size-3.5 shrink-0 text-amber-700" aria-hidden /> Closed: {closed}
        </p>
      )}
    </>
  );
}
