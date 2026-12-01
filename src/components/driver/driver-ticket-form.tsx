"use client";

import Link from "next/link";
import { DateInput } from "@/components/ui/date-input";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Send } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { TICKET_FIELD_IDS, clearTicketErrors, deliveredLines, firstTicketError, preselectedUnit, serverTicketErrors, ticketFormErrors, type TicketErrors, type TicketField } from "@/lib/driver/ticket-form";
import { recordTicketLocation, submitDriverTicket } from "@/app/(app)/driver/actions";
import { announceOutbox, enqueueWithPhotos, readOutbox, removeItem } from "@/lib/offline/store";
import { sendQueued } from "@/lib/offline/send";
import { photoForPhone } from "@/lib/files/phone-photo";
import { implausibleQuantity } from "@/lib/driver/my-day";
import { Choice } from "./choice";
import { STICKY_ACTIONS, showAbove } from "./field-report-form";
import { PhotoAttachments, type PhotoState } from "./photo-attachments";

interface Props {
  assignmentId: string;
  loadDate: string;
  defaultTime: string;
  /** The order's per-unit lines; with their kind, hauling lines are left out when a material line exists. */
  lines: Array<{ id: string; description: string; unit_code: string; kind?: string | null }>;
  units: Array<{ code: string; label: string }>;
  existing: Array<{ number: string }>;
  /** Truck-day job (UX11): one ticket per trip, so earlier tickets are trips, not possible duplicates. */
  perTrip?: boolean;
  /** Offline driver app (B133): who is signed in and what the ticket is for, so it can wait on the phone without signal. */
  queue?: { userId: string; label: string };
  /** After the ticket is saved on the phone (the offline page returns to its list). */
  onQueued?: () => void;
  /** The load's planned quantity and unit: a quantity far above it is asked about before sending. */
  planned?: { quantity: number | string | null; unit: string | null };
}

type State = { kind: "idle" } | { kind: "sending" } | { kind: "failed"; message: string; offline: boolean } | { kind: "confirm"; message: string } | { kind: "queued"; photos: number } | { kind: "check"; message: string };

const field = "min-h-12 w-full rounded-2xl border-2 border-line bg-card px-4 text-lg focus:border-strong focus:outline-none";

export function DriverTicketForm({ assignmentId, loadDate, defaultTime, lines, units, existing, perTrip = false, queue, onQueued, planned }: Props) {
  const router = useRouter();
  // One key for this form: retries and double taps can never create a second ticket.
  const [submissionKey] = useState(() => crypto.randomUUID());
  // What the driver chooses from: the material, not its hauling line (walkthrough 2026-11-30); one line is chosen for them.
  const offered = deliveredLines(lines);
  const [lineId, setLineId] = useState(offered.preselected);
  const [quantity, setQuantity] = useState("");
  // The order line's unit until the driver taps another (UX6); null while they have not chosen.
  const [pickedUnit, setPickedUnit] = useState<string | null>(null);
  const [date, setDate] = useState(loadDate);
  const [time, setTime] = useState(defaultTime);
  const [reference, setReference] = useState("");
  const [pad, setPad] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<TicketErrors>({});
  const [state, setState] = useState<State>({ kind: "idle" });
  const [photos, setPhotos] = useState<PhotoState>({ ids: [], busy: false, failed: false, kept: [] });
  // The quantity the driver said is right after the "Is that right?" question ("152|ton"), so it is asked once.
  const [quantityOk, setQuantityOk] = useState<string | null>(null);
  // "Saved on this phone" or "no signal" is brought into view above the Send bar (it would otherwise sit behind it).
  const answer = useRef<HTMLParagraphElement>(null);
  const offlineAnswer = state.kind === "queued" || (state.kind === "failed" && state.offline);
  useEffect(() => { if (offlineAnswer) showAbove(answer.current); }, [offlineAnswer]);
  // A field's error goes as soon as the driver changes that field; the rest stay until the next send.
  const clear = (...fields: TicketField[]) => setErrors((e) => clearTicketErrors(e, ...fields));
  const onPhotos = useCallback((p: PhotoState) => {
    setPhotos(p);
    if (!p.busy && !p.failed) setErrors((e) => clearTicketErrors(e, "photos"));
  }, []);
  const line = lines.find((l) => l.id === lineId);
  const unit = pickedUnit ?? preselectedUnit(line, units);
  const setUnit = (code: string) => { setPickedUnit(code); clear("unit", ...(quantity.trim() ? (["quantity"] as const) : [])); if (state.kind === "check") setState({ kind: "idle" }); };
  // The order line's unit first (marked, and chosen until the driver taps another).
  const orderedUnits = line ? [...units].sort((a, b) => (a.code === line.unit_code ? -1 : b.code === line.unit_code ? 1 : 0)) : units;
  const HAUL_UNITS = ["ton", "cu_yd", "load"];
  const mainUnits = orderedUnits.filter((u) => u.code === line?.unit_code || HAUL_UNITS.includes(u.code));
  const otherUnits = orderedUnits.filter((u) => !mainUnits.includes(u));

  // A failed send takes the driver to the first error: above the sticky Send bar it would otherwise be out of view.
  function showErrors(e: TicketErrors) {
    setErrors(e);
    const first = firstTicketError(e);
    if (!first) return;
    window.requestAnimationFrame(() => {
      const el = document.getElementById(TICKET_FIELD_IDS[first]);
      if (!el) return;
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
      el.focus({ preventScroll: true });
    });
  }

  async function send(sendAnyway = false) {
    const e = ticketFormErrors({ lineId, quantity, unit, time, photos });
    if (firstTicketError(e)) { showErrors(e); return; }
    setErrors({});
    // A quantity far above the planned one is usually a typo (152 for 15.2): asked in plain words before sending.
    const odd = planned ? implausibleQuantity(quantity, unit, planned, { low: !perTrip && existing.length === 0 }) : null;
    if (odd && !sendAnyway && quantityOk !== `${quantity.trim()}|${unit}`) { setState({ kind: "check", message: odd }); return; }
    if (odd) setQuantityOk(`${quantity.trim()}|${unit}`);
    setState({ kind: "sending" });
    const input = {
      assignmentId, orderLineId: lineId, deliveredDate: date, deliveredTime: time, quantity, unitCode: unit,
      externalReference: reference, padNumber: pad.trim(), notes, submissionKey, confirmDuplicate: confirmed, photoIds: photos.ids,
    };
    const paper = reference.trim() ? ` (paper ticket ${reference.trim()})` : "";
    // No signal (B133): the ticket waits on this phone and sends itself later, with the same key, so it can never
    // arrive twice. Photos taken without signal wait with it (walkthrough P2) and are uploaded first, each with its own
    // key; photos already uploaded go by their ids.
    const keep = async (): Promise<"kept" | "refused" | false> => {
      if (!queue) return false;
      let kept: Array<{ key: string; data: string }>;
      try {
        kept = await Promise.all(photos.kept.map(async (p) => ({ key: p.key, data: await photoForPhone(p.blob) })));
      } catch {
        return "refused";
      }
      const item = { id: submissionKey, userId: queue.userId, kind: "ticket" as const, label: `${queue.label}${paper}`, payload: input };
      if (!enqueueWithPhotos(item, kept)) return kept.length ? "refused" : false;
      announceOutbox();
      return "kept";
    };
    const queued = () => {
      setState({ kind: "queued", photos: photos.kept.length + photos.ids.length });
      onQueued?.();
    };
    const notKept = () => setState({ kind: "failed", message: "Not sent: no connection, and this phone has no room to keep the photos. Remove the photos to save the ticket on this phone, or send it when you have signal.", offline: true });
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (queue && offline) {
      const k = await keep();
      if (k === "kept") return queued();
      if (k === "refused") return notKept();
    }
    // Signal now, but photos are still only on this phone: the ticket goes through the queue right away, photos first.
    if (queue && photos.kept.length && !offline) {
      const k = await keep();
      if (k === "refused" || !k) return notKept();
      const item = readOutbox(queue.userId).find((i) => i.id === submissionKey);
      const r = item ? await sendQueued(item, { quiet: true }) : ({ sent: false, network: true } as const);
      if (r.sent) {
        removeItem(submissionKey);
        announceOutbox();
        router.push(`/driver?sent=${encodeURIComponent(`Ticket${paper} and ${photos.kept.length + photos.ids.length === 1 ? "its photo" : "its photos"} sent to the office.`)}`);
        return;
      }
      if (r.network) return queued();
      // Refused: it never really waited, so it leaves the queue and the driver fixes it here, as on a live send.
      removeItem(submissionKey);
      announceOutbox();
      setState({ kind: "failed", message: r.error, offline: false });
      return;
    }
    // Where the ticket is submitted (proof of delivery, B98): asked for now so any permission prompt shows while
    // sending; never blocks the ticket, and nothing is recorded if the driver says no or the phone cannot tell.
    const position = currentPosition();
    try {
      const r = await submitDriverTicket(input);
      if (r.ok) {
        const pos = await position;
        if (pos && r.data.created) await recordTicketLocation({ ticketId: r.data.ticketId, ...pos }).catch(() => undefined);
        // Only now, after the server confirmed it. The paper number is repeated so a typo can be caught (walkthrough P8).
        router.push(`/driver?sent=${encodeURIComponent(`Ticket ${r.data.ticketNumber}${paper} sent to the office.`)}`);
        return;
      }
      if ("needsConfirmation" in r) { setState({ kind: "confirm", message: r.error }); return; }
      showErrors(serverTicketErrors(r.fieldErrors));
      setState({ kind: "failed", message: r.error, offline: false });
    } catch {
      const k = await keep();
      if (k === "kept") return queued();
      if (k === "refused") return notKept();
      setState({ kind: "failed", message: "Not sent: no connection to the office. Nothing was saved on this phone. Check your signal and tap Send again.", offline: true });
    }
  }

  const sending = state.kind === "sending";
  return (
    <form onSubmit={(ev) => { ev.preventDefault(); if (!sending) void send(); }} className="space-y-5" noValidate>
      {existing.length > 0 && perTrip && (
        <p className="rounded-xl bg-surface px-4 py-3 text-sm text-ink">
          Trip {existing.length + 1} today. Earlier trips: {existing.map((t) => t.number).join(", ")}.
        </p>
      )}
      {existing.length > 0 && !perTrip && (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-950 ring-1 ring-amber-200">
          This load already has ticket {existing.map((t) => t.number).join(", ")}. Only add one if this is a separate delivery.
        </p>
      )}

      {/* The number a driver copies first (UX6). */}
      <div>
        <label htmlFor="d-ref" className="mb-2 block text-base font-bold">Paper / scale ticket number <span className="font-normal text-muted">(optional)</span></label>
        <input id="d-ref" autoComplete="off" maxLength={60} value={reference} onChange={(e) => setReference(e.target.value)} className={field} />
      </div>
      {/* The company's own printed blank ticket (TKP1): its red number, kept apart from the pit's scale number. */}
      <div>
        <label htmlFor="d-pad" className="mb-2 block text-base font-bold">Pad ticket number <span className="font-normal text-muted">(the red number on our blank ticket, if you used one)</span></label>
        <input id="d-pad" autoComplete="off" inputMode="numeric" maxLength={9} value={pad} onChange={(e) => setPad(e.target.value.replace(/[^0-9]/g, ""))} className={field} />
      </div>

      <fieldset id="d-line" tabIndex={-1} aria-describedby={errors.line ? "d-line-error" : undefined} className="focus:outline-none">
        <legend className="mb-2 text-base font-bold">What did you deliver?</legend>
        <div className="space-y-2">
          {offered.lines.map((l) => (
            <Choice key={l.id} name="line" value={l.id} checked={lineId === l.id} onChange={(v) => { setLineId(v); clear("line", ...(pickedUnit ? [] : (["unit"] as const))); }}>{l.description}</Choice>
          ))}
        </div>
        {errors.line && <p id="d-line-error" className="mt-1 font-semibold text-red-700">{errors.line}</p>}
      </fieldset>

      <div>
        <label htmlFor="d-qty" className="mb-2 block text-base font-bold">Quantity on the ticket</label>
        <input id="d-qty" inputMode="decimal" autoComplete="off" value={quantity} onChange={(e) => { setQuantity(e.target.value); clear("quantity"); if (state.kind === "check") setState({ kind: "idle" }); }} className={cn(field, "text-right text-2xl font-bold tabular")} aria-invalid={Boolean(errors.quantity)} />
        {errors.quantity && <p className="mt-1 font-semibold text-red-700">{errors.quantity}</p>}
      </div>

      <fieldset id="d-unit" tabIndex={-1} aria-describedby={errors.unit ? "d-unit-error" : undefined} className="focus:outline-none">
        <legend className="mb-2 text-base font-bold">Unit</legend>
        {/* The order's unit and the usual haul units first; the rest behind "Other unit" (UX6). The order line's unit is
            chosen for the driver (UX6) and marked "Order unit"; they tap another if the paper ticket says so. */}
        <div className="grid grid-cols-2 gap-2">
          {mainUnits.map((u) => (
            <Choice key={u.code} name="unit" value={u.code} checked={unit === u.code} onChange={setUnit} hint={line && u.code === line.unit_code ? "Order unit" : undefined}>{u.label}</Choice>
          ))}
        </div>
        {otherUnits.length > 0 && (
          <details className="mt-2" open={otherUnits.some((u) => u.code === unit)}>
            <summary className="cursor-pointer py-2 text-sm font-semibold text-brand-fg">Other unit</summary>
            <div className="grid grid-cols-2 gap-2 pt-1">
              {otherUnits.map((u) => (
                <Choice key={u.code} name="unit" value={u.code} checked={unit === u.code} onChange={setUnit}>{u.label}</Choice>
              ))}
            </div>
          </details>
        )}
        {line && unit && unit === line.unit_code && pickedUnit === null && <p className="mt-2 text-sm text-muted">Set to the order unit. Tap another if the paper ticket shows a different one.</p>}
        {line && unit && unit !== line.unit_code && <p className="mt-2 text-sm text-amber-900">Different from the order unit. The office will check it. No conversion is made.</p>}
        {errors.unit && <p id="d-unit-error" className="mt-1 font-semibold text-red-700">{errors.unit}</p>}
      </fieldset>

      {/* One above the other on a phone, so the date and the time are never cut off (walkthrough P2). */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="d-date" className="mb-2 block text-base font-bold">Date</label>
          <DateInput id="d-date" value={date} onChange={(e) => { setDate(e.target.value); clear("date"); }} className={cn(field, "text-[18px]")} aria-invalid={Boolean(errors.date)} />
          {errors.date && <p className="mt-1 font-semibold text-red-700">{errors.date}</p>}
        </div>
        <div>
          <label htmlFor="d-time" className="mb-2 block text-base font-bold">Delivery time</label>
          <input id="d-time" type="time" value={time} onChange={(e) => { setTime(e.target.value); clear("time"); }} className={field} aria-invalid={Boolean(errors.time)} />
          {errors.time && <p className="mt-1 font-semibold text-red-700">{errors.time}</p>}
        </div>
      </div>

      {/* A photo is only sent with the ticket: leaving the form with one attached asks first (the app's unsaved-changes
          guard, for links and for closing the page). */}
      <div id="d-photos" tabIndex={-1} className="focus:outline-none" data-guard-unsaved>
        <PhotoAttachments assignmentId={assignmentId} onChange={onPhotos} disabled={sending} keepOffline={Boolean(queue)} />
        {errors.photos && <p className="mt-1 font-semibold text-red-700">{errors.photos}</p>}
        {photos.ids.length + photos.kept.length > 0 && <p className="mt-1 text-sm text-muted">The photo goes to the office with the ticket when you tap Send ticket.</p>}
      </div>

      <div>
        <label htmlFor="d-notes" className="mb-2 block text-base font-bold">Notes (optional)</label>
        <textarea id="d-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} className={cn(field, "py-3")} />
      </div>

      {state.kind === "confirm" && (
        <div role="alert" className="space-y-2 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-300">
          <p className="font-semibold">{state.message}</p>
          <label className="flex min-h-12 items-center gap-3 font-semibold">
            <input type="checkbox" className="size-6 accent-brand" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            Yes, this is a separate delivery
          </label>
        </div>
      )}
      {state.kind === "check" && (
        <div role="alert" className="space-y-3 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-300" data-testid="quantity-check">
          <p className="font-semibold">{state.message}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClasses("secondary", "md", "min-h-12 flex-1 justify-center text-base")} onClick={() => {
              setState({ kind: "idle" });
              window.requestAnimationFrame(() => { const el = document.getElementById("d-qty") as HTMLInputElement | null; el?.focus(); el?.select(); });
            }}>Fix it</button>
            <button type="button" className={buttonClasses("primary", "md", "min-h-12 flex-1 justify-center text-base")} onClick={() => void send(true)}>Send anyway</button>
          </div>
        </div>
      )}
      {state.kind === "queued" && (
        <p ref={answer} role="status" className="rounded-xl bg-amber-50 px-4 py-3 font-semibold text-amber-950 ring-1 ring-amber-200">
          Saved on this phone{state.photos ? ` with ${state.photos === 1 ? "its photo" : `its ${state.photos} photos`}` : ""}, not sent yet. It sends by itself when you have signal; My Day shows it under Waiting to send. Keep the paper ticket.
        </p>
      )}
      {state.kind === "failed" && (
        <p ref={answer} role="alert" className="rounded-xl bg-red-50 px-4 py-3 font-semibold text-red-900 ring-1 ring-red-200">{state.message}</p>
      )}

      <p className="text-sm text-muted">When you send, your phone&apos;s location is saved once with this ticket, as the customer&apos;s proof of delivery. The ticket goes through if you say no. (Location while on a load is separate: only when you turned it on in My Day.)</p>

      <div className={cn(STICKY_ACTIONS, "-mx-4 flex gap-2 border-t border-line bg-card/95 px-4 py-3 backdrop-blur")}>
        <Link href="/driver" className={buttonClasses("secondary", "md", "min-h-14 flex-1 justify-center text-base")}>Back</Link>
        <button type="submit" disabled={sending || state.kind === "queued" || state.kind === "check" || photos.busy || (state.kind === "confirm" && !confirmed)} className={buttonClasses("primary", "md", "min-h-14 flex-[2] justify-center text-lg")}>
          {sending ? <><Loader2 className="size-5 animate-spin" aria-hidden /> Sending…</> : <><Send className="size-5" aria-hidden /> {state.kind === "failed" ? "Send again" : "Send ticket"}</>}
        </button>
      </div>
    </form>
  );
}

/** The phone's position once (at most 8 seconds), or null: denied, unavailable or too slow. Also used by Scan ticket. */
export function currentPosition(): Promise<{ latitude: number; longitude: number; accuracy: number | null } | null> {
  if (typeof navigator === "undefined" || !navigator.geolocation) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 8000);
    navigator.geolocation.getCurrentPosition(
      (p) => { clearTimeout(timer); resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: Number.isFinite(p.coords.accuracy) ? Math.round(p.coords.accuracy) : null }); },
      () => { clearTimeout(timer); resolve(null); },
      { enableHighAccuracy: true, timeout: 7500, maximumAge: 60_000 },
    );
  });
}
