"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { CheckCircle2, CornerDownRight, Forward } from "lucide-react";
import { toast } from "sonner";
import { Button, ButtonLink } from "@/components/ui/button";
import { FormError, Textarea } from "@/components/ui/form";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/dates";
import {
  CLOSE_OUT_SECTIONS, NOTE_MAX, dayLabel, fixAction, groupItems, itemDetail, itemTitle, nextStep, noteProblem,
  type CloseOutItem, type CloseOutState,
} from "@/lib/close-out";
import { carryOver, closeDay } from "@/app/(app)/close-out/actions";
import { withReturn } from "@/lib/safe-redirect";

type Can = { ticketsEdit: boolean; dispatch: boolean; reports: boolean };

/** The close-out checklist: the next step and the one main action first, then each open line with its fix or carry-over. */
export function CloseOutList({ state, isToday, can }: { state: CloseOutState; isToday: boolean; can: Can }) {
  const router = useRouter();
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { carried, sections } = groupItems(state.items);
  const shown = sections.filter((x) => x.items.length > 0);
  const clear = sections.filter((x) => x.items.length === 0);
  const closeLabel = isToday ? "Close today" : `Close ${dayLabel(state.day)}`;

  async function close() {
    setClosing(true);
    setError(null);
    const r = await closeDay({ baseId: state.base.id, day: state.day });
    setClosing(false);
    if (!r.ok) return setError(r.error);
    toast.success(r.message ?? "Day closed.");
    router.refresh();
  }

  return (
    <div>
      <div className={cn("flex flex-wrap items-center justify-between gap-3 border-b border-line/70 px-5 py-4 sm:px-6")}>
        <div className="min-w-0">
          {state.closed ? (
            <p className="flex items-center gap-2 text-sm font-semibold text-ink">
              <CheckCircle2 className="size-5 text-green-700" aria-hidden />
              {`Closed by ${state.closed.by ?? "someone"}, ${formatDateTime(state.closed.at, state.timezone)}`}
              {state.closed.carried > 0 && <span className="font-normal text-muted">{` · ${state.closed.carried} carried over`}</span>}
            </p>
          ) : (
            <p className="text-sm font-semibold text-ink" role="status">{nextStep(state, isToday)}</p>
          )}
          {state.closed && <p className="mt-0.5 text-sm text-muted">{nextStep(state, isToday)}</p>}
          {state.bases.length > 1 && <p className="mt-0.5 text-xs text-muted">{`${state.base.name} only. Each base is closed on its own.`}</p>}
        </div>
        {!state.closed && (
          <div className="flex flex-col items-end gap-1">
            <Button onClick={close} loading={closing} disabled={state.open > 0} aria-describedby={state.open > 0 ? "close-hint" : undefined}>
              {closeLabel}
            </Button>
            {state.open > 0 && <span id="close-hint" className="text-xs text-muted">{`${state.open} still open`}</span>}
          </div>
        )}
      </div>
      {error && <div className="px-5 pt-3 sm:px-6"><FormError message={error} /></div>}

      {state.items.length === 0 ? (
        <div className="flex items-center gap-3 px-5 py-6 text-sm sm:px-6">
          <CheckCircle2 className="size-6 shrink-0 text-green-700" aria-hidden />
          <p><span className="font-semibold text-ink">Nothing is open.</span> <span className="text-muted">Checked: delivered loads without a ticket, tickets waiting for review, trucks not released, open breakdowns and tomorrow&rsquo;s orders with no truck.</span></p>
        </div>
      ) : (
        <>
          {carried.length > 0 && (
            <Section title={`Carried over from ${dayLabel(carried[0].carried_from!.day)}`} count={carried.length} note="Still open from an earlier day: fix it, or carry it over again.">
              {carried.map((i) => <Line key={i.key} item={i} state={state} can={can} />)}
            </Section>
          )}
          {shown.map((x) => (
            <Section key={x.kind} title={CLOSE_OUT_SECTIONS[x.kind].title} count={x.items.length}>
              {x.items.map((i) => <Line key={i.key} item={i} state={state} can={can} />)}
            </Section>
          ))}
          {clear.length > 0 && (
            <p className="flex flex-wrap items-center gap-x-1.5 border-t border-line/70 px-5 py-3 text-sm text-muted sm:px-6">
              <CheckCircle2 className="size-4 text-green-700" aria-hidden />
              <span>Nothing open: {clear.map((x) => CLOSE_OUT_SECTIONS[x.kind].title.toLowerCase()).join(", ")}.</span>
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Section({ title, count, note, children }: { title: string; count: number; note?: string; children: ReactNode }) {
  const id = `close-out-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return (
    <section aria-labelledby={id} className="border-t border-line/70 first:border-t-0">
      <h2 id={id} className="flex items-center gap-2 bg-surface/60 px-5 py-2 text-xs font-semibold tracking-wide text-muted uppercase sm:px-6">
        {title}<span className="tabular text-ink">{count}</span>
      </h2>
      {note && <p className="px-5 pt-2 text-xs text-muted sm:px-6">{note}</p>}
      <ul className="divide-y divide-line/70">{children}</ul>
    </section>
  );
}

function Line({ item, state, can }: { item: CloseOutItem; state: CloseOutState; can: Can }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each fix opens its own screen with a way back to this day's close-out (dispatcher walkthrough 2026-11-29).
  const action = fixAction(item, can);
  const here = `/close-out?${new URLSearchParams({ day: state.day, ...(state.bases.length > 1 ? { base: state.base.id } : {}) })}`;
  const fix = action ? { ...action, href: withReturn(action.href, here) } : null;
  const detail = itemDetail(item);
  const noteId = `note-${item.key.replace(/[^a-zA-Z0-9]/g, "-")}`;

  async function save() {
    const problem = noteProblem(note);
    if (problem) return setError(problem);
    setSaving(true);
    setError(null);
    const r = await carryOver({ baseId: state.base.id, day: state.day, itemKey: item.key, note });
    setSaving(false);
    if (!r.ok) return setError(r.fieldErrors ? Object.values(r.fieldErrors)[0] ?? r.error : r.error);
    toast.success(r.message ?? "Carried over.");
    setOpen(false);
    router.refresh();
  }

  return (
    <li className="px-5 py-3 sm:px-6" aria-label={itemTitle(item)}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-ink">{itemTitle(item)}</p>
          {detail && <p className="mt-0.5 text-sm text-muted">{detail}</p>}
          {item.carried_from && !item.carried && (
            <p className="mt-1 flex items-start gap-1.5 text-xs text-muted">
              <CornerDownRight className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>{`Carried over ${dayLabel(item.carried_from.day)}${item.carried_from.by ? ` by ${item.carried_from.by}` : ""}: “${item.carried_from.note}”`}</span>
            </p>
          )}
          {item.carried && (
            <p className="mt-1 flex items-start gap-1.5 text-sm text-ink">
              <Forward className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
              <span><span className="font-semibold">Carried over to tomorrow</span>{` by ${item.carried.by ?? "someone"}: “${item.carried.note}”`}</span>
            </p>
          )}
        </div>
        {!open && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {fix && <ButtonLink href={fix.href} variant="secondary" size="sm">{fix.label}</ButtonLink>}
            {!item.carried && <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>Carry over</Button>}
          </div>
        )}
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          <label htmlFor={noteId} className="block text-sm font-semibold text-ink">Why does it wait, and who picks it up?</label>
          <Textarea id={noteId} rows={2} maxLength={NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} placeholder="For example: driver brings the paper ticket at 7 AM" autoFocus aria-invalid={Boolean(error)} />
          <FormError message={error} />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={save} loading={saving}>Carry over</Button>
            <Button size="sm" variant="ghost" onClick={() => { setOpen(false); setError(null); }}>Cancel</Button>
            <span className="text-xs text-muted">It shows first tomorrow, with your note.</span>
          </div>
        </div>
      )}
    </li>
  );
}
