"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CalendarX2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { Checkbox, Field, FormError, Input, Select } from "@/components/ui/form";
import { affectedLine, closedDayDate, defaultTicked, holidayRows, type ClosedDay, type ClosedDaySuggestion } from "@/lib/closed-days";
import { addClosedDays, removeClosedDay, type AddedClosedDay } from "@/app/(app)/settings/closed-day-actions";

type Base = { id: string; name: string };

/**
 * Settings → Closed days and holidays (CD1, owner decisions 2026-11-28; its own entry since the owner walkthrough
 * 2026-11-29). Company-wide by default; a base can be chosen only
 * when the company has more than one. Each year the common US holidays are suggested as checkboxes: only the ticked ones
 * become closed days. Adding one over existing work lists that work; nothing is moved, canceled or sent.
 */
export function ClosedDaysSettings({ closed, suggestions, today, bases, canEdit }: {
  closed: ClosedDay[];
  /** Suggestions by year (this year and next). */
  suggestions: Array<{ year: number; items: ClosedDaySuggestion[] }>;
  today: string;
  /** Active bases; the base choice shows only with two or more. */
  bases: Base[];
  canEdit: boolean;
}) {
  const router = useRouter();
  const years = suggestions.filter((s) => s.items.some((i) => i.day >= today || (i.observed ?? "") >= today));
  const [year, setYear] = useState(years[0]?.year ?? null);
  // The six main holidays start ticked (owner 2026-11-28); nothing is added until Add is clicked.
  const [ticked, setTicked] = useState<Set<string>>(() => defaultTicked(years[0]?.items ?? [], today));
  const [day, setDay] = useState("");
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [pending, setPending] = useState<"one" | "ticked" | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<AddedClosedDay[] | null>(null);
  // Holidays still to come; past ones are folded away and a day listed twice appears once (owner walkthrough 2026-11-29).
  const { upcoming: shown, past } = holidayRows(years.find((y) => y.year === year)?.items ?? [], today);

  async function add(items: Array<{ day: string; name: string; holidayKey?: string }>, which: "one" | "ticked") {
    setPending(which);
    setError(null);
    const r = await addClosedDays({ items, baseId: base || null });
    setPending(null);
    if (!r.ok) {
      setError(r.fieldErrors ? Object.values(r.fieldErrors)[0] ?? r.error : r.error);
      return;
    }
    toast.success(r.message ?? "Saved.");
    setAdded(r.data.added);
    if (which === "one") { setDay(""); setName(""); } else setTicked(new Set());
    // The list of suggestions refreshes with the server's answer; already-closed days no longer show a box.
    router.refresh();
  }

  async function remove(c: ClosedDay) {
    setPending(c.id);
    setError(null);
    const r = await removeClosedDay(c.id);
    setPending(null);
    if (!r.ok) return setError(r.error);
    toast.success(r.message ?? "Removed.");
    router.refresh();
  }

  const tick = (key: string, on: boolean) => setTicked((t) => { const n = new Set(t); if (on) n.add(key); else n.delete(key); return n; });
  // Each ticked box is a day: "thanksgiving" is the holiday itself, "thanksgiving:observed" its observed weekday.
  const tickedItems = shown.flatMap((s) => [
    ...(ticked.has(s.key) && s.day >= today ? [{ day: s.day, name: s.name, holidayKey: s.key }] : []),
    ...(s.observed && ticked.has(`${s.key}:observed`) ? [{ day: s.observed, name: `${s.name} (observed)`, holidayKey: s.key }] : []),
  ]);

  return (
    <section className="space-y-4 px-5 py-5 sm:px-6" aria-labelledby="closed-days-title" id="closed-days">
      <div>
        <h2 id="closed-days-title" className="text-base font-semibold text-ink">Closed days and holidays</h2>
        <p className="mt-0.5 text-sm text-muted">
          Days the company does not haul, such as holidays. Loads and orders cannot be scheduled on them, standing jobs skip them, Smart Dispatch never proposes them, and customers cannot book them in the portal. An owner, or someone given &ldquo;Schedule on closed days&rdquo;, can still schedule work on one with a reason.
        </p>
      </div>
      <FormError message={error} />

      {added && added.some((a) => a.affected.length > 0) && (
        <div role="status" className="space-y-1 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          <p className="font-semibold">Work already scheduled on {added.filter((a) => a.affected.length).length === 1 ? "this closed day" : "these closed days"}. Nothing was moved or canceled, and no customer was told.</p>
          <ul className="list-disc space-y-0.5 pl-5">
            {added.flatMap((a) => a.affected.map((w) => (
              <li key={`${a.id}-${w.order_id}`}>
                {closedDayDate(a.day)}, {a.name}: <Link className="font-semibold underline" href={`/orders/${w.order_id}`}>{affectedLine(w)}</Link>
              </li>
            )))}
          </ul>
          <p>They are listed on the <Link className="font-semibold underline" href="/command-center">Command Center</Link> as &ldquo;Scheduled on a closed day&rdquo; until someone moves them or keeps them with a reason.</p>
        </div>
      )}

      <div>
        <h3 className="text-sm font-semibold text-ink">Coming up</h3>
        {closed.length === 0 ? (
          <p className="mt-1 text-sm text-muted">No closed days yet.{canEdit ? " Tick the holidays below, or add a day." : ""}</p>
        ) : (
          <ul className="mt-1 divide-y divide-line rounded-xl border border-line" aria-label="Closed days coming up">
            {closed.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="flex items-center gap-2 text-sm">
                  <CalendarX2 className="size-4 text-amber-700" aria-hidden />
                  <span className="font-semibold text-ink">{closedDayDate(c.day)}</span>
                  <span className="text-ink">{c.name}</span>
                  <span className="text-muted">{c.base_id ? `at ${c.base_name ?? "one base"}` : "company-wide"}{c.is_sample ? " · sample" : ""}</span>
                </span>
                {canEdit && (
                  <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} loading={pending === c.id} onClick={() => remove(c)} aria-label={`Remove ${c.name} on ${closedDayDate(c.day)}`}>
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {canEdit && (
        <>
          {bases.length > 1 && (
            <Field label="Applies to" htmlFor="cd-base" hint="Company-wide unless you choose one base.">
              <Select id="cd-base" value={base} onChange={(e) => setBase(e.target.value)} className="sm:max-w-xs">
                <option value="">Company-wide (every base)</option>
                {bases.map((b) => <option key={b.id} value={b.id}>Only {b.name}</option>)}
              </Select>
            </Field>
          )}

          {years.length > 0 && (
            <fieldset className="space-y-2 rounded-xl border border-line p-3">
              <legend className="px-1 text-sm font-semibold text-ink">Common holidays</legend>
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm text-muted">The main holidays are ticked for you; when one falls on a weekend, the weekday it is observed on is ticked instead. Change the ticks to the days you close; nothing is added until you click Add.</p>
                {years.length > 1 && (
                  <div className="ml-auto flex gap-1" role="group" aria-label="Year">
                    {years.map((y) => (
                      <Button key={y.year} size="sm" variant={y.year === year ? "dark" : "secondary"} aria-pressed={y.year === year} onClick={() => { setYear(y.year); setTicked(defaultTicked(y.items, today)); }}>{y.year}</Button>
                    ))}
                  </div>
                )}
              </div>
              <ul className="grid gap-1.5 sm:grid-cols-2" aria-label={`Holidays in ${year}`}>
                {shown.map((s) => {
                  const gone = s.day < today;
                  return (
                    <li key={s.key} className="space-y-0.5">
                      {s.closed ? (
                        <p className="text-sm text-muted"><span className="font-semibold">{closedDayDate(s.day)}</span> {s.name}: already closed</p>
                      ) : gone ? (
                        <p className="text-sm text-muted"><span className="font-semibold">{closedDayDate(s.day)}</span> {s.name}: passed</p>
                      ) : (
                        <Checkbox label={<><span className="font-semibold">{closedDayDate(s.day)}</span> {s.name}{s.observed ? " (on a weekend)" : ""}</>} checked={ticked.has(s.key)} onChange={(e) => tick(s.key, e.target.checked)} />
                      )}
                      {s.observed && s.observed_closed && <p className="pl-6 text-sm text-muted">Observed {closedDayDate(s.observed)}: already closed</p>}
                      {s.observed && !s.observed_closed && s.observed >= today && (
                        <div className="pl-6">
                          <Checkbox
                            label={<>Observed weekday, <span className="font-semibold">{closedDayDate(s.observed)}</span>{s.also ? ` (also ${s.also})` : ""}</>}
                            checked={ticked.has(`${s.key}:observed`)} onChange={(e) => tick(`${s.key}:observed`, e.target.checked)} />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {past.length > 0 && (
                <details className="text-sm text-muted">
                  <summary className="cursor-pointer">{past.length === 1 ? "1 holiday" : `${past.length} holidays`} already passed in {year}</summary>
                  <ul className="mt-1 space-y-0.5 pl-5" aria-label={`Holidays already passed in ${year}`}>
                    {past.map((s) => <li key={s.key}>{closedDayDate(s.day)} {s.name}</li>)}
                  </ul>
                </details>
              )}
              <Button onClick={() => add(tickedItems, "ticked")} loading={pending === "ticked"} disabled={tickedItems.length === 0}>
                {tickedItems.length > 1 ? `Add ${tickedItems.length} closed days` : "Add the ticked day"}
              </Button>
            </fieldset>
          )}

          <div className="flex flex-wrap items-end gap-3">
            <Field label="Another closed day" htmlFor="cd-day">
              <DateInput id="cd-day" min={today} value={day} onChange={(e) => setDay(e.target.value)} />
            </Field>
            <Field label="Name" htmlFor="cd-name">
              <Input id="cd-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="e.g. Company picnic" />
            </Field>
            <Button variant="secondary" onClick={() => add([{ day, name }], "one")} loading={pending === "one"} disabled={!day || !name.trim()}>Add closed day</Button>
          </div>
        </>
      )}
    </section>
  );
}
