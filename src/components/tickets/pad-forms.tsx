"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Printer } from "lucide-react";
import { reservePad, setPadStart } from "@/app/(app)/tickets/pads/actions";
import { Button } from "@/components/ui/button";
import { Field, FormError, Input, describedBy } from "@/components/ui/form";
import { useFormAction } from "@/components/ui/use-form-action";
import { cn } from "@/lib/cn";
import { PAD_MAX_COUNT, PAD_PRESETS, pageCount, parsePadCount, rangeLabel } from "@/lib/tickets/pads";

/** How many blank tickets to print. The numbers are reserved when the person presses Print, then the sheet opens. */
export function PadPrintForm({ nextNumber, single, many }: { nextNumber: number; single: string; many: string }) {
  const router = useRouter();
  const [count, setCount] = useState("20");
  // One key per form: pressing twice (or a slow network retry) prints one range, not two.
  const [requestKey] = useState(() => crypto.randomUUID());
  const { pending, onSubmit, fieldError, formError } = useFormAction(reservePad, {
    onSuccess: (r) => router.push(`/tickets/pads/${r.data.id}`),
  });
  const parsed = parsePadCount(count);
  const error = fieldError("count");

  return (
    <form onSubmit={onSubmit} className="space-y-4" aria-label={`Print blank ${many}`}>
      <input type="hidden" name="request_key" value={requestKey} />
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">How many?</legend>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Common amounts">
          {PAD_PRESETS.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setCount(String(n))}
              aria-pressed={count === String(n)}
              className={cn(
                "h-10 min-w-14 rounded-full border px-4 text-sm font-semibold tabular transition-colors",
                count === String(n) ? "border-strong bg-strong text-white" : "border-line bg-card text-ink hover:border-strong",
              )}
            >
              {n}
            </button>
          ))}
        </div>
      </fieldset>
      <Field label={`Or type a number (1 to ${PAD_MAX_COUNT})`} htmlFor="pad-count" error={error}>
        <Input id="pad-count" name="count" inputMode="numeric" pattern="[0-9]*" value={count} onChange={(e) => setCount(e.target.value)} className="max-w-32 tabular" {...describedBy("pad-count", error)} />
      </Field>
      <p className="text-sm text-muted" aria-live="polite">
        {parsed.ok
          ? `${parsed.count === 1 ? single : `${parsed.count} ${many}`}, numbered from ${rangeLabel(nextNumber, nextNumber + parsed.count - 1)}, on ${pageCount(parsed.count)} letter page${pageCount(parsed.count) === 1 ? "" : "s"} (2 per page).`
          : parsed.error}
      </p>
      <FormError message={formError} />
      <Button type="submit" loading={pending} disabled={!parsed.ok} icon={<Printer className="size-4" aria-hidden />}>
        Reserve numbers and open the sheet
      </Button>
      <p className="text-xs text-muted">Each number is used once. The next print continues after the last number, even if a sheet is never printed.</p>
    </form>
  );
}

/** The starting number, set once by the owner before the first print (moving from existing paper books). */
export function PadStartForm({ nextNumber }: { nextNumber: number }) {
  const router = useRouter();
  const [value, setValue] = useState(String(nextNumber));
  const [confirming, setConfirming] = useState(false);
  const { pending, onSubmit, fieldError, formError, result } = useFormAction(setPadStart, { onSuccess: () => router.refresh() });
  const error = fieldError("first");
  if (result?.ok) return <p role="status" className="text-sm font-semibold">{result.message}</p>;
  return (
    <form onSubmit={onSubmit} className="space-y-3" aria-label="Starting number">
      <Field label="Number of the first printed ticket" htmlFor="pad-first" error={error} hint="Use the number after the last ticket in your current paper books. It can be set only once.">
        <Input id="pad-first" name="first" inputMode="numeric" value={value} onChange={(e) => { setValue(e.target.value); setConfirming(false); }} className="max-w-40 tabular" {...describedBy("pad-first", error, true)} />
      </Field>
      <FormError message={formError} />
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" loading={pending}>Yes, start at {value.trim() || "this number"}</Button>
          <Button type="button" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
          <span className="text-sm text-muted">This cannot be changed later.</span>
        </div>
      ) : (
        <Button type="button" variant="secondary" onClick={() => setConfirming(true)}>Set starting number</Button>
      )}
    </form>
  );
}
