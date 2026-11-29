"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { CheckCircle2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, FormError, Input, Select, Textarea } from "@/components/ui/form";
import { cn } from "@/lib/cn";
import { ALL_INSPECTION_ITEMS, itemsFor, KIND_LABEL, type InspectionKind } from "@/lib/inspections/items";
import { PhotoPicker, uploadPhotos } from "@/components/ui/photo-picker";
import { submitInspection } from "@/app/(app)/fleet/inspections/actions";
import { announceOutbox, enqueue, isNetworkError } from "@/lib/offline/store";
import { pickInspectionTruck } from "@/lib/driver/my-day";
import { refreshAfterAction } from "@/lib/refresh-after-action";

type Truck = { id: string; label: string; pending: InspectionKind[]; /** Dump trucks also check the dump body (UX9). */ dump?: boolean };
type Mark = { ok: boolean | null; note: string };

/**
 * A pre-trip or post-trip inspection (B132): every item marked OK or Defect, each defect described. Defects open a
 * work order for the shop; a defect in a safety item (marked) takes the truck out of service. Never blocks dispatch.
 */
export function InspectionForm({ trucks: given, queue, preferredTruckId, neededTruckIds }: {
  trucks: Truck[];
  queue?: { userId: string; day: string };
  /** My Day: the next load's truck, chosen first while its pre-trip is due. */
  preferredTruckId?: string | null;
  /** My Day: the trucks on today's loads, chosen before any other truck the driver may inspect. */
  neededTruckIds?: string[];
}) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Save was tapped with items still unmarked: the count by the button stays until every item is marked.
  const [tried, setTried] = useState(false);
  // Unique per form, so every picker and item keeps its own label even with two forms on one page (walkthrough P16).
  const uid = useId().replace(/:/g, "");
  // Inspections saved on this phone without signal (B133) count as done here, so the same one is not entered twice.
  const [kept, setKept] = useState<string[]>([]);
  const trucks = given.map((t) => ({ ...t, pending: t.pending.filter((k) => !kept.includes(`${t.id}:${k}`)) }));
  const [savedOffline, setSavedOffline] = useState(false);
  // The inspection just saved (driver walkthrough 2026-11-29: after Save the form came back blank and open, as if
  // nothing had happened): the form folds and says what was saved until the driver starts the next one.
  const [saved, setSaved] = useState<{ text: string; offline: boolean; warning: boolean } | null>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!saved) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => doneRef.current?.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" }));
  }, [saved]);
  // null = chosen for the driver: the next load's truck while its pre-trip is due, then the next truck still due. After a
  // save it goes back to null, so the form moves on to the truck still to inspect.
  const [picked, setTruckId] = useState<string | null>(null);
  const truckId = picked && trucks.some((t) => t.id === picked) ? picked : pickInspectionTruck(trucks, preferredTruckId, neededTruckIds);
  const truck = trucks.find((t) => t.id === truckId);
  const [chosenKind, setKind] = useState<InspectionKind>(truck?.pending[0] ?? "pre_trip");
  // After a save (or a truck change) the chosen inspection may be done: move to the next one due for this truck.
  const kind: InspectionKind = !truck || truck.pending.includes(chosenKind) ? chosenKind : truck.pending[0] ?? chosenKind;
  const [odometer, setOdometer] = useState("");
  const [remarks, setRemarks] = useState("");
  // The truck's own list: the DVIR items, plus the dump body on dump trucks.
  const items = itemsFor(Boolean(truck?.dump));
  const blank = () => Object.fromEntries(ALL_INSPECTION_ITEMS.map((i) => [i.key, { ok: null, note: "" } as Mark]));
  // Photos of defects (UX9): sent after the inspection is saved, to the work order it opens.
  const [photos, setPhotos] = useState<File[]>([]);
  const [marks, setMarks] = useState<Record<string, Mark>>(blank);
  const mark = (key: string, m: Partial<Mark>) => setMarks((s) => ({ ...s, [key]: { ...s[key], ...m } }));
  const unchecked = items.filter((i) => marks[i.key].ok === null).length;
  const safetyDefect = items.some((i) => i.safety && marks[i.key].ok === false);
  const anyDefect = items.some((i) => marks[i.key].ok === false);

  // Walkthrough P5: what is left is said next to Save (where the driver is looking), counts down as items are marked,
  // and the screen moves to the first item still to mark.
  const goTo = (key: string, what: "item" | "note") => window.requestAnimationFrame(() => {
    const el = document.getElementById(`${uid}-${what}-${key}`);
    if (!el) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    (what === "note" ? el : el.querySelector("button"))?.focus({ preventScroll: true });
  });
  const submit = () => start(async () => {
    setError(null);
    if (unchecked > 0) {
      setTried(true);
      const first = items.find((i) => marks[i.key].ok === null);
      if (first) goTo(first.key, "item");
      return;
    }
    const undescribed = items.find((i) => marks[i.key].ok === false && marks[i.key].note.trim().length < 3);
    if (undescribed) {
      setError(`Say what is wrong with ${undescribed.label.toLowerCase()}.`);
      goTo(undescribed.key, "note");
      return;
    }
    setTried(false);
    setSavedOffline(false);
    const input = { truckId, kind, odometer, remarks, items: items.map((i) => ({ key: i.key, ok: marks[i.key].ok === true, note: marks[i.key].note })) };
    const keep = () => {
      if (!queue) return false;
      const label = `${kind === "pre_trip" ? "Pre-trip" : "Post-trip"} inspection, ${truck?.label ?? "truck"}`;
      if (!enqueue({ id: crypto.randomUUID(), userId: queue.userId, kind: "inspection", label, payload: { ...input, inspectedOn: queue.day } })) return false;
      announceOutbox();
      setKept((k) => [...k, `${truckId}:${kind}`]);
      setTruckId(null);
      setKind("pre_trip");
      if (photos.length) toast.warning("Photos need signal and were not kept. Show the shop the defect, or add photos when you are back in signal.");
      setPhotos([]);
      setMarks(blank());
      setOdometer("");
      setRemarks("");
      setSavedOffline(true);
      setSaved({ text: `${KIND_LABEL[kind]} inspection of ${truck?.label ?? "the truck"} saved on this phone, not sent yet. It sends by itself when you have signal.${safetyDefect ? " Tell dispatch now about the safety defect." : ""}`, offline: true, warning: safetyDefect });
      return true;
    };
    if (typeof navigator !== "undefined" && navigator.onLine === false && keep()) return;
    let r: Awaited<ReturnType<typeof submitInspection>>;
    try {
      r = await submitInspection(input);
    } catch (e) {
      if (isNetworkError(e) && keep()) return;
      return setError("Not sent: no connection to the office. Check your signal and try again.");
    }
    if (!r.ok) return setError(r.error);
    const failed = r.data.defects > 0 && photos.length ? await uploadPhotos("/maintenance/photos", { inspection: r.data.id }, photos) : 0;
    const note = failed ? ` ${failed} photo${failed === 1 ? "" : "s"} could not be sent.` : "";
    if (r.data.safety || failed) toast.warning((r.message ?? "Saved.") + note); else toast.success(r.message ?? "Saved.");
    setPhotos([]);
    setMarks(blank());
    setOdometer("");
    setRemarks("");
    // Counted as done here at once, so the form moves on before My Day is read again (walkthrough P9).
    setKept((k) => [...k, `${truckId}:${kind}`]);
    setTruckId(null);
    setKind("pre_trip");
    setSaved({ text: `${KIND_LABEL[kind]} inspection of ${truck?.label ?? "the truck"} saved. ${(r.message ?? "").replace(/^Inspection saved\.\s*/, "")}${note}`.trim(), offline: false, warning: Boolean(r.data.safety) });
    refreshAfterAction(router);
  });

  if (saved) {
    const nextTruck = trucks.find((t) => t.id === truckId && t.pending.length > 0);
    const nextKind = nextTruck ? (nextTruck.pending.includes("pre_trip") ? "pre_trip" : nextTruck.pending[0]) : null;
    return (
      <div ref={doneRef} className="space-y-3" data-testid="inspection-done">
        <p role="status" className={cn("flex gap-2 rounded-xl px-4 py-3 text-base font-semibold ring-1", saved.warning ? "bg-critical/5 text-critical ring-critical/30" : saved.offline ? "bg-amber-50 text-amber-950 ring-amber-200" : "bg-green-50 text-green-900 ring-green-200")}>
          <CheckCircle2 className="mt-0.5 size-5 shrink-0" aria-hidden /><span>{saved.text}</span>
        </p>
        {nextTruck && nextKind && (
          <Button type="button" variant="secondary" className="min-h-12 w-full justify-center text-base sm:w-auto" onClick={() => { setSaved(null); setSavedOffline(false); setKind(nextKind); }}>
            Next: {KIND_LABEL[nextKind].toLowerCase()} inspection of {nextTruck.label}
          </Button>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="space-y-4" aria-label="Vehicle inspection">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {trucks.length > 1 && (
          <Field label="Truck" htmlFor={`${uid}-truck`}>
            <Select id={`${uid}-truck`} value={truckId} onChange={(e) => setTruckId(e.target.value)}>
              {trucks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Inspection" htmlFor={`${uid}-kind`}>
          <Select id={`${uid}-kind`} value={kind} onChange={(e) => setKind(e.target.value as InspectionKind)}>
            {(["pre_trip", "post_trip"] as const).map((k) => <option key={k} value={k} disabled={truck ? !truck.pending.includes(k) : false}>{KIND_LABEL[k]}{truck && !truck.pending.includes(k) ? " (done)" : ""}</option>)}
          </Select>
        </Field>
        <Field label="Odometer" htmlFor={`${uid}-odo`} hint="Optional"><Input id={`${uid}-odo`} aria-describedby={`${uid}-odo-hint`} inputMode="numeric" value={odometer} onChange={(e) => setOdometer(e.target.value)} /></Field>
      </div>

      <ul className="divide-y divide-line rounded-xl border border-line" aria-label="Inspection items">
        {items.map((i) => {
          const m = marks[i.key];
          return (
            <li key={i.key} id={`${uid}-item-${i.key}`} className={cn("scroll-mt-20 px-4 py-3", tried && m.ok === null && "bg-amber-50/60")}>
              <div className="flex items-center gap-3">
                <span className="min-w-0 flex-1 text-sm font-semibold text-ink">
                  {i.label}
                  {i.safety && <span className="ml-2 text-xs font-medium text-muted">Safety</span>}
                  {tried && m.ok === null && <span className="block text-xs font-semibold text-amber-900">Not marked yet</span>}
                </span>
                <div role="group" aria-label={i.label} className="flex gap-1 rounded-full bg-ink/[0.05] p-1">
                  <button type="button" aria-pressed={m.ok === true} onClick={() => mark(i.key, { ok: true, note: "" })}
                    className={cn("h-12 min-w-20 rounded-full px-4 text-base font-semibold", m.ok === true ? "bg-card text-ink shadow-xs" : "text-muted")}>OK</button>
                  <button type="button" aria-pressed={m.ok === false} onClick={() => mark(i.key, { ok: false })}
                    className={cn("h-12 min-w-20 rounded-full px-4 text-base font-semibold", m.ok === false ? "bg-critical text-white" : "text-muted")}>Defect</button>
                </div>
              </div>
              {m.ok === false && (
                <Input id={`${uid}-note-${i.key}`} aria-label={`What is wrong with ${i.label.toLowerCase()}`} placeholder="What is wrong?" className="mt-2" maxLength={300} value={m.note} onChange={(e) => mark(i.key, { note: e.target.value })} />
              )}
            </li>
          );
        })}
      </ul>
      <button type="button" className="-ml-2 inline-flex min-h-11 items-center rounded-lg px-2 text-base font-semibold text-brand-fg hover:underline" onClick={() => setMarks((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.ok === null ? { ok: true, note: "" } : v])))}>
        Mark the rest OK
      </button>
      {anyDefect && <PhotoPicker id="insp-photos" label="Photos of the defect (optional)" files={photos} onChange={setPhotos} hint="Up to 8. They go to the shop with the work order." />}
      <Field label="Remarks" htmlFor="insp-remarks" hint="Optional"><Textarea id="insp-remarks" rows={2} maxLength={1000} value={remarks} onChange={(e) => setRemarks(e.target.value)} /></Field>
      {savedOffline && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200" role="status">Saved on this phone, not sent yet. It sends by itself when you have signal. Tell dispatch now about any safety defect.</p>}
      {safetyDefect && <p className="text-sm font-semibold text-critical" role="status">A safety defect takes this truck out of service until the shop clears it.</p>}
      {/* Next to Save, where the driver is looking; it counts down as items are marked (walkthrough P5). */}
      {tried && unchecked > 0 && (
        <p role="alert" data-testid="inspection-left" className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200">
          {unchecked === 1 ? "1 item is" : `${unchecked} items are`} not marked yet. Mark each one OK or Defect, then tap Save inspection.
        </p>
      )}
      <FormError message={error} />
      <Button type="submit" loading={busy} disabled={!truckId || (truck ? !truck.pending.includes(kind) : false)}>Save inspection</Button>
    </form>
  );
}
