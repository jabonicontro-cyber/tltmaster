"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog as D } from "radix-ui";
import { Camera, CloudOff, Loader2, ScanLine, Sparkles, Trash2, X } from "lucide-react";
import { recordTicketLocation, submitDriverTicket } from "@/app/(app)/driver/actions";
import { loadOfflineDay } from "@/app/(app)/driver/offline-actions";
import { useOutbox } from "@/components/companion/offline-support";
import { useAppRoot } from "@/components/ui/app-root";
import { buttonClasses } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { unitCode, type TicketReading } from "@/lib/ai/ticket-reading";
import { cn } from "@/lib/cn";
import { formatDate } from "@/lib/dates";
import { implausibleQuantity } from "@/lib/driver/my-day";
import { matchScan, queuedTaps, scanSummary, unitFor, type ScanFacts } from "@/lib/driver/scan-match";
import { firstTicketError, serverTicketErrors, ticketFormErrors, type TicketErrors } from "@/lib/driver/ticket-form";
import { dataUrlToBlob, photoForPhone } from "@/lib/files/phone-photo";
import { toJpeg } from "@/lib/files/to-jpeg";
import { takePhoto, useNativeApp } from "@/lib/native";
import { announceOutbox, enqueue, enqueueWithPhotos, outboxTime, readDay, readPhoto, removeItem, type DaySnapshot, type OutboxItem, type SnapshotLoad } from "@/lib/offline/store";
import { formatTime } from "@/lib/orders/schedule";
import { formatUnitQuantity } from "@/lib/units";
import { Choice } from "./choice";
import { showAbove } from "./field-report-form";
import { currentPosition } from "./driver-ticket-form";

// SCAN1 "Scan ticket" (owner 2026-11-28, docs/COMPANION_APP.md §4): one tap on My Day opens the camera; the photo is
// read by the existing AI ticket reading when it is available for the driver (src/server/ai/ticket-scan.ts); Taviron
// picks the load with fixed rules (src/lib/driver/scan-match.ts); the driver checks the filled-in ticket and taps
// Confirm, or picks another load. Nothing is saved without that tap, and the save is the normal driver ticket
// (submitDriverTicket) with the photo attached through the normal ticket photo upload. Without signal the ticket waits
// in the phone's outbox (B133), or the photo waits as "Ticket photo waiting to be checked" until the driver checks it.
// Kept in its own component so My Day changes by one line (the phone-mode rework touches the same page).

type Field = "reference" | "quantity" | "unit" | "line";
type AiState = "reading" | "read" | "off" | "failed" | "offline";
type Send =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "failed"; message: string }
  | { kind: "duplicate"; message: string }
  | { kind: "check"; message: string }
  | { kind: "queued" };

interface Shot {
  /** Also the photo's upload key, so a retry never stores a second copy. */
  key: string;
  blob: Blob;
  preview: string;
  /** The waiting photo this came from ("Ticket photo waiting to be checked"), removed once the ticket is saved or queued. */
  fromScan?: string;
  /** The load the driver chose when the photo was kept. */
  preferred?: string;
}

const offlineNow = () => typeof navigator !== "undefined" && navigator.onLine === false;
const field = "min-h-12 w-full rounded-2xl border-2 border-line bg-card px-4 text-lg focus:border-strong focus:outline-none";

/** "HH:MM" now in the company's time zone. */
function clockNow(timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  }
}

/** The quantity's unit as written on a ticket line ("22.4 t"). */
const SHORT_UNIT: Record<string, string> = { ton: "t", cu_yd: "yd³", load: "load", hour: "h", mile: "mi", each: "each" };

const loadLabel = (l: SnapshotLoad) => `${l.orderNumber} load ${l.loadNumber}`;

/** Whether AI reading is available for this person (no photo is sent to find out). */
async function aiReady(): Promise<boolean> {
  try {
    const r = await fetch("/driver/scan", { method: "GET", cache: "no-store" });
    if (!r.ok) return false;
    return Boolean(((await r.json()) as { ready?: unknown }).ready);
  } catch {
    return false;
  }
}

type Reading = { ai: "read"; reading: TicketReading } | { ai: "off" } | { ai: "failed"; message: string } | { ai: "offline" };

/**
 * One reading per photo: a second render of the same sheet (React's development double run, a quick reopen) reuses the
 * answer instead of spending a second AI call.
 */
const readings = new Map<string, { ready: Promise<boolean>; reading: Promise<Reading> }>();
function readOnce(key: string, blob: Blob): { ready: Promise<boolean>; reading: Promise<Reading> } {
  let p = readings.get(key);
  if (!p) {
    const ready = aiReady();
    p = { ready, reading: ready.then((ok) => (ok ? readPhotoWithAi(blob) : { ai: "off" as const })) };
    readings.set(key, p);
    // Kept briefly; a later "Check it now" of the same photo reads it again.
    void p.reading.finally(() => setTimeout(() => readings.delete(key), 30_000));
  }
  return p;
}

async function readPhotoWithAi(blob: Blob): Promise<Reading> {
  const body = new FormData();
  body.set("file", new File([blob], "ticket.jpg", { type: blob.type || "image/jpeg" }));
  let res: Response;
  try {
    res = await fetch("/driver/scan", { method: "POST", body });
  } catch {
    return { ai: "offline" };
  }
  const json = (await res.json().catch(() => ({}))) as { ai?: string; reading?: TicketReading; message?: string; error?: string };
  if (res.ok && json.ai === "read" && json.reading) return { ai: "read", reading: json.reading };
  if (res.ok && json.ai === "off") return { ai: "off" };
  return { ai: "failed", message: json.message ?? json.error ?? "The AI reading did not work. Type the numbers from the paper ticket." };
}

/** The photo to the driver's chosen load (the normal ticket photo upload, B84 bucket); the id, or why not. */
async function uploadPhoto(assignmentId: string, shot: Shot): Promise<{ ok: true; id: string } | { ok: false; network: boolean; error: string }> {
  const body = new FormData();
  body.set("file", new File([shot.blob], "ticket.jpg", { type: shot.blob.type || "image/jpeg" }));
  body.set("assignment_id", assignmentId);
  body.set("upload_key", shot.key);
  let res: Response;
  try {
    res = await fetch("/driver/photos", { method: "POST", body });
  } catch {
    return { ok: false, network: true, error: "" };
  }
  const json = (await res.json().catch(() => ({}))) as { attachmentId?: string; error?: string };
  if (res.ok && json.attachmentId) return { ok: true, id: json.attachmentId };
  if (res.status >= 500) return { ok: false, network: true, error: "" };
  return { ok: false, network: false, error: json.error ?? "The photo was not accepted." };
}

export function ScanTicket({ userId, timeZone, enabled, preferred, label = "Scan ticket", hint = "Take a photo of the paper ticket. Taviron finds the load; you check it and confirm." }: {
  userId: string; timeZone: string; /** A load today takes a ticket. */ enabled: boolean;
  /** The load's ticket page (PHONE1): this load is chosen first; the driver can still pick another. */ preferred?: string;
  label?: string; hint?: string;
}) {
  const native = useNativeApp();
  const input = useRef<HTMLInputElement>(null);
  const [shot, setShot] = useState<Shot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const waiting = useOutbox(userId).filter((i) => i.kind === "scan");

  async function open(file: File | Blob, extra: Partial<Shot> = {}) {
    setError(null);
    let blob: Blob;
    try {
      blob = await toJpeg(file);
    } catch {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) { setError("This photo format cannot be read here. Take the photo with the Scan ticket button."); return; }
      blob = file;
    }
    setShot({ key: extra.key ?? crypto.randomUUID(), blob, preview: URL.createObjectURL(blob), preferred, ...extra });
  }

  async function camera() {
    setError(null);
    const r = await takePhoto();
    if (r.status === "photo") await open(r.file);
    else if (r.status === "failed") setError(r.message);
    else if (r.status === "unavailable") input.current?.click();
  }

  function checkWaiting(item: OutboxItem) {
    const key = item.photos?.[0];
    const kept = key ? readPhoto(key, userId) : null;
    if (!key || !kept) { setError("The photo is no longer on this phone. Enter the ticket from the load instead."); return; }
    void open(dataUrlToBlob(kept.data), { key, fromScan: item.id, preferred: String(item.payload.assignmentId ?? "") || undefined });
  }

  return (
    <section aria-label="Scan ticket" className="space-y-2">
      {enabled && (
        <>
          <input ref={input} id="scan-ticket-photo" type="file" accept="image/jpeg,image/png,image/webp,image/*" {...(native ? {} : { capture: "environment" as const })} className="sr-only"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void open(f); }} />
          {native ? (
            <button type="button" onClick={() => void camera()} className={buttonClasses("primary", "lg", "min-h-16 w-full justify-center text-lg")} data-testid="scan-ticket">
              <ScanLine className="size-6" aria-hidden /> {label}
            </button>
          ) : (
            <label htmlFor="scan-ticket-photo" className={buttonClasses("primary", "lg", "min-h-16 w-full cursor-pointer justify-center text-lg")} data-testid="scan-ticket">
              <ScanLine className="size-6" aria-hidden /> {label}
            </label>
          )}
          <p className="text-center text-sm text-muted">{hint}</p>
        </>
      )}
      {error && <p role="alert" className="font-semibold text-critical">{error}</p>}
      {waiting.length > 0 && (
        <div className="space-y-2 rounded-panel bg-amber-50 p-4 text-amber-950 ring-1 ring-amber-200" data-testid="scan-waiting">
          <p className="flex items-center gap-2 text-base font-bold"><CloudOff className="size-5 shrink-0" aria-hidden /> {waiting.length === 1 ? "Ticket photo waiting to be checked" : `${waiting.length} ticket photos waiting to be checked`}</p>
          <p className="text-sm">Taken without signal. Nothing is sent until you check the ticket and tap Confirm.</p>
          <ul className="space-y-2">
            {waiting.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-card px-3 py-2 text-sm text-ink ring-1 ring-line">
                <span className="min-w-0 flex-1 font-semibold">{i.label} <span className="font-normal text-muted tabular">· {outboxTime(i.createdAt, timeZone)}</span></span>
                <button type="button" className={buttonClasses("primary", "sm", "min-h-11")} onClick={() => checkWaiting(i)}>Check it now</button>
                <button type="button" aria-label={`Delete ${i.label}`} className={buttonClasses("ghost", "sm", "min-h-11")}
                  onClick={() => { if (window.confirm("Delete this photo from the phone? No ticket was sent for it.")) { removeItem(i.id); announceOutbox(); } }}>
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {shot && <ScanSheet key={shot.key} shot={shot} userId={userId} timeZone={timeZone} onClose={() => { URL.revokeObjectURL(shot.preview); setShot(null); }} />}
    </section>
  );
}

function ScanSheet({ shot, userId, timeZone, onClose }: { shot: Shot; userId: string; timeZone: string; onClose: () => void }) {
  const router = useRouter();
  const appRoot = useAppRoot();
  const [submissionKey] = useState(() => crypto.randomUUID());
  const [day, setDay] = useState<DaySnapshot | null | undefined>(undefined);
  const [ai, setAi] = useState<AiState>(offlineNow() ? "offline" : "reading");
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiReading, setAiReading] = useState(false);
  const [reading, setReading] = useState<TicketReading | null>(null);
  const [pickedLoad, setPickedLoad] = useState<string | null>(shot.preferred ?? null);
  const [picking, setPicking] = useState(false);
  const [reference, setReference] = useState("");
  const [lineId, setLineId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [time, setTime] = useState(() => clockNow(timeZone));
  const [notes, setNotes] = useState("");
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [quantityOk, setQuantityOk] = useState<string | null>(null);
  const [errors, setErrors] = useState<TicketErrors>({});
  const [send, setSend] = useState<Send>({ kind: "idle" });
  const queued = queuedTaps(useOutbox(userId));
  const qtyBlock = useRef<HTMLDivElement>(null);

  // The day (fresh from Taviron when there is signal, else the one saved on the phone) and the AI reading, together.
  useEffect(() => {
    let live = true;
    const offline = offlineNow();
    const dayP = (offline ? Promise.resolve(null) : loadOfflineDay().catch(() => null)).then((d) => d ?? readDay(Date.now(), userId));
    const once = offline ? null : readOnce(shot.key, shot.blob);
    const readP: Promise<Reading> = once ? once.reading : Promise.resolve({ ai: "offline" });
    // "Reading the ticket…" only once Taviron says it reads tickets; with AI off it never claims to (walkthrough 2026-11-29).
    void once?.ready.then((ok) => { if (live && ok) setAiReading(true); });
    void Promise.all([dayP, readP]).then(([d, r]) => {
      if (!live) return;
      setDay(d);
      setAi(r.ai);
      if (r.ai === "read") {
        setReading(r.reading);
        if (r.reading.ticket_number) setReference(r.reading.ticket_number.slice(0, 60));
        if (r.reading.quantity !== null) setQuantity(String(r.reading.quantity));
      }
      if (r.ai === "failed") setAiMessage(r.message);
    });
    return () => { live = false; };
  }, [shot.blob, shot.key, userId]);

  const facts: ScanFacts = { ticketNumber: reference.trim() || null, material: reading?.material ?? null, truck: reading?.truck ?? null };
  // Cheap and pure: worked out again on every change, so a typed ticket number or a tap still waiting is taken into account.
  const match = day ? matchScan({ loads: day.loads, today: day.today, timeZone: day.timezone, nowClock: clockNow(day.timezone), facts, queued }) : null;
  const all = match ? [match.pick, ...match.others].filter((m): m is NonNullable<typeof m> => Boolean(m)) : [];
  const chosen = all.find((m) => m.load.assignmentId === pickedLoad) ?? match?.pick ?? null;
  const load = chosen?.load ?? null;
  const byTaviron = chosen !== null && chosen === match?.pick && !all.some((m) => m.load.assignmentId === pickedLoad);
  const effectiveLine = load && lineId && load.lines.some((l) => l.id === lineId) ? lineId : chosen?.lineId ?? "";
  const line = load?.lines.find((l) => l.id === effectiveLine);
  const units = day?.units ?? [];
  const aiUnit = reading ? unitFor(reading.unit, line, units) : "";
  // Only a printed unit Taviron recognises counts as read by AI; otherwise the order unit is preselected as usual.
  const readUnit = reading && unitCode(reading.unit) && units.some((u) => u.code === unitCode(reading.unit)) ? unitCode(reading.unit)! : null;
  const effectiveUnit = unit ?? (reading ? aiUnit : line && units.some((u) => u.code === line.unit_code) ? line.unit_code : "");
  const effectiveDate = date ?? day?.today ?? "";
  const unitLabel = (code: string) => SHORT_UNIT[code] ?? units.find((u) => u.code === code)?.label.toLowerCase() ?? code;

  const aiValue: Partial<Record<Field, string>> = reading
    ? { reference: reading.ticket_number?.slice(0, 60) ?? undefined, quantity: reading.quantity !== null ? String(reading.quantity) : undefined, unit: readUnit ?? undefined, line: reading.material && chosen?.lineId ? chosen.lineId : undefined }
    : {};
  const current: Record<Field, string> = { reference, quantity, unit: effectiveUnit, line: effectiveLine };
  const tag = (f: Field) => {
    const v = aiValue[f];
    if (!v) return null;
    return current[f] === v
      ? <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs font-semibold text-muted ring-1 ring-line" data-testid={`ai-${f}`}><Sparkles className="size-3" aria-hidden />Read by AI</span>
      : <span className="ml-2 rounded-full bg-surface px-2 py-0.5 text-xs font-semibold text-muted ring-1 ring-line">Changed by you</span>;
  };

  async function confirm(sendAnyway = false) {
    if (!load || !day) return;
    const e = ticketFormErrors({ lineId: effectiveLine, quantity, unit: effectiveUnit, time, photos: { busy: false, failed: false } });
    if (firstTicketError(e)) { setErrors(e); setSend({ kind: "failed", message: "Check the fields marked in red." }); return; }
    setErrors({});
    const odd = load.planned ? implausibleQuantity(quantity, effectiveUnit, load.planned, { low: load.tickets.length === 0 }) : null;
    if (odd && !sendAnyway && quantityOk !== `${quantity.trim()}|${effectiveUnit}`) { setSend({ kind: "check", message: odd }); return; }
    if (odd) setQuantityOk(`${quantity.trim()}|${effectiveUnit}`);
    setSend({ kind: "sending" });
    const payload = {
      assignmentId: load.assignmentId, orderLineId: effectiveLine, deliveredDate: effectiveDate, deliveredTime: time, quantity, unitCode: effectiveUnit,
      externalReference: reference.trim(), notes, submissionKey, confirmDuplicate, photoIds: [] as string[],
    };
    const paper = reference.trim() ? ` (paper ticket ${reference.trim()})` : "";
    const label = `Ticket for ${loadLabel(load)}${paper}`;
    const done = () => { if (shot.fromScan) removeItem(shot.fromScan); announceOutbox(); };
    // No signal: the ticket waits in the outbox with its photo (B133) and sends itself, with the same key, later.
    const keep = async (photoIds: string[]) => {
      let ok: boolean;
      if (photoIds.length) ok = enqueue({ id: submissionKey, userId, kind: "ticket", label, payload: { ...payload, photoIds } });
      else {
        let data: string;
        try { data = await photoForPhone(shot.blob); } catch { data = ""; }
        ok = data ? enqueueWithPhotos({ id: submissionKey, userId, kind: "ticket", label, payload }, [{ key: shot.key, data }]) : false;
      }
      if (!ok) { setSend({ kind: "failed", message: "Not sent: no connection, and this phone has no room to keep the photo. Send it when you have signal." }); return; }
      done();
      setSend({ kind: "queued" });
    };
    if (offlineNow()) return keep([]);
    const up = await uploadPhoto(load.assignmentId, shot);
    if (!up.ok && up.network) return keep([]);
    if (!up.ok) { setSend({ kind: "failed", message: `The photo could not be added: ${up.error}` }); return; }
    const position = currentPosition();
    try {
      const r = await submitDriverTicket({ ...payload, photoIds: [up.id] });
      if (r.ok) {
        const pos = await position;
        if (pos && r.data.created) await recordTicketLocation({ ticketId: r.data.ticketId, ...pos }).catch(() => undefined);
        done();
        router.push(`/driver?sent=${encodeURIComponent(`Ticket ${r.data.ticketNumber}${paper} and its photo sent to the office for ${loadLabel(load)}.`)}`);
        onClose();
        return;
      }
      if ("needsConfirmation" in r) { setSend({ kind: "duplicate", message: r.error }); return; }
      setErrors(serverTicketErrors(r.fieldErrors));
      setSend({ kind: "failed", message: r.error });
    } catch {
      await keep([up.id]);
    }
  }

  /** Without signal: keep the photo and the chosen load; My Day asks the driver to check it once there is signal. */
  async function later() {
    if (!load) return;
    let data: string;
    try { data = await photoForPhone(shot.blob); } catch { setSend({ kind: "failed", message: "This phone has no room to keep the photo." }); return; }
    if (shot.fromScan) { onClose(); return; }
    if (!enqueueWithPhotos({ id: crypto.randomUUID(), userId, kind: "scan", label: `Ticket photo for ${loadLabel(load)}`, payload: { assignmentId: load.assignmentId, loadId: load.loadId } }, [{ key: shot.key, data }])) {
      setSend({ kind: "failed", message: "This phone has no room to keep the photo. Enter the ticket when you have signal." });
      return;
    }
    announceOutbox();
    onClose();
  }

  const sending = send.kind === "sending";
  const ready = day !== undefined && ai !== "reading";
  // The button says what is saved, unit in words: "Confirm 11.8 tons".
  const amount = effectiveUnit && /^\d+(\.\d+)?$/.test(quantity.trim()) ? formatUnitQuantity(quantity.trim(), units.find((u) => u.code === effectiveUnit)?.label ?? effectiveUnit) : "";
  const confirmLabel = amount ? `Confirm ${amount}` : "Confirm";
  const summary = load ? scanSummary({ loadNumber: load.loadNumber, customer: load.customer, quantity, unitLabel: effectiveUnit ? unitLabel(effectiveUnit) : null, ticketNumber: reference }) : null;

  return (
    <D.Root open onOpenChange={(o) => { if (!o && !sending) onClose(); }}>
      <D.Portal container={appRoot}>
        <D.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <D.Content className="fixed inset-0 z-50 flex flex-col bg-surface focus:outline-none sm:inset-x-auto sm:left-1/2 sm:w-full sm:max-w-xl sm:-translate-x-1/2" aria-describedby="scan-safety">
          <div className="flex items-center gap-3 border-b border-line bg-card px-4 pt-[max(env(safe-area-inset-top),0.75rem)] pb-3">
            {/* eslint-disable-next-line @next/next/no-img-element -- local preview of the photo just taken */}
            <img src={shot.preview} alt="The ticket photo" className="size-14 shrink-0 rounded-lg object-cover ring-1 ring-line" />
            <div className="min-w-0 flex-1">
              <D.Title className="text-lg font-bold text-ink">Check the ticket</D.Title>
              <p id="scan-safety" className="text-sm text-muted">Only when you are parked.</p>
            </div>
            <D.Close disabled={sending} className="rounded-full p-2 text-muted hover:bg-surface hover:text-ink" aria-label="Close without saving"><X className="size-6" /></D.Close>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
            {!ready ? (
              <p role="status" className="flex items-center gap-2 rounded-xl bg-card px-4 py-4 font-semibold text-ink ring-1 ring-line">
                <Loader2 className="size-5 animate-spin" aria-hidden /> {ai === "reading" && aiReading ? "Reading the ticket…" : "Finding your load…"}
              </p>
            ) : !match?.pick || !load ? (
              <div role="alert" className="space-y-3 rounded-xl bg-card px-4 py-4 ring-1 ring-line">
                <p className="font-semibold text-ink">{day === null ? "Your loads could not be read on this phone. Enter the ticket from the load on My Day when you have signal." : match?.none}</p>
                <button type="button" className={buttonClasses("secondary", "md", "min-h-12 w-full justify-center")} onClick={onClose}>Back to My Day</button>
              </div>
            ) : (
              <>
                {/* The filled-in ticket in one line, from what is on the screen now. */}
                <div className="rounded-2xl bg-card px-4 py-4 ring-1 ring-line" data-testid="scan-summary">
                  <p className="text-xl font-bold text-ink tabular">{summary}</p>
                  <p className="mt-1 text-sm text-muted">{load.orderNumber}{load.project ? ` · ${load.project}` : ""} · {formatTime(load.start)}–{formatTime(load.end)}{load.truck ? ` · Truck ${load.truck}` : ""}</p>
                  <div className="mt-3 border-t border-line pt-3 text-sm" data-testid="scan-why">
                    <p className="font-semibold text-ink">{byTaviron ? "Load picked by Taviron" : "Load you picked"}</p>
                    {byTaviron && <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink">{chosen!.why.map((w) => <li key={w}>{w}</li>)}</ul>}
                    {byTaviron && match.close && <p className="mt-1 font-semibold text-amber-900">Another load today fits too. Check this is the right one.</p>}
                    {chosen!.warnings.map((w) => <p key={w} className="mt-1 font-semibold text-amber-900">{w}</p>)}
                  </div>
                  <button type="button" onClick={() => setPicking((p) => !p)} aria-expanded={picking} className={buttonClasses("secondary", "md", "mt-3 min-h-12 w-full justify-center text-base")} disabled={sending}>
                    {picking ? "Keep this load" : "Pick another load"}
                  </button>
                  {picking && (
                    <fieldset className="mt-3 space-y-2">
                      <legend className="mb-1 text-base font-bold">Today&apos;s loads</legend>
                      {all.map((m) => (
                        <Choice key={m.load.assignmentId} name="scan-load" value={m.load.assignmentId} checked={m.load.assignmentId === load.assignmentId}
                          onChange={(v) => { setPickedLoad(v); setLineId(null); setPicking(false); setConfirmDuplicate(false); setSend({ kind: "idle" }); }}
                          hint={`${formatTime(m.load.start)}–${formatTime(m.load.end)}${m.load.truck ? ` · Truck ${m.load.truck}` : ""}${m.load.tickets.length ? ` · has ticket ${m.load.tickets.join(", ")}` : ""}`}>
                          Load {m.load.loadNumber} · {m.load.orderNumber}{m.load.customer ? ` · ${m.load.customer}` : ""}
                        </Choice>
                      ))}
                    </fieldset>
                  )}
                </div>

                {/* What the AI did, in plain words; the fields it filled carry "Read by AI". */}
                {ai === "read" && <p className="flex gap-2 rounded-xl bg-card px-4 py-3 text-sm text-ink ring-1 ring-line" data-testid="scan-ai"><Sparkles className="mt-0.5 size-4 shrink-0" aria-hidden />Numbers marked &quot;Read by AI&quot; were read from the photo. Check each one against the paper ticket before you confirm.</p>}
                {ai === "off" && <p className="rounded-xl bg-card px-4 py-3 text-sm text-ink ring-1 ring-line" data-testid="scan-ai">Taviron doesn&apos;t read the numbers yet: type them from the paper.</p>}
                {ai === "failed" && <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200" data-testid="scan-ai">{aiMessage}</p>}
                {ai === "offline" && <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200" data-testid="scan-ai">No signal. Type the numbers now and confirm (it sends when you have signal), or tap Check it later to keep the photo on this phone.</p>}
                {reading?.date && reading.date !== effectiveDate && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200">The photo shows the date {formatDate(reading.date)}. Check the date below.</p>}

                <div>
                  <label htmlFor="s-ref" className="mb-2 flex items-center text-base font-bold">Paper / scale ticket number {tag("reference")}</label>
                  <input id="s-ref" autoComplete="off" maxLength={60} value={reference} onChange={(e) => setReference(e.target.value)} className={field} />
                </div>

                <fieldset id="s-line" aria-describedby={errors.line ? "s-line-error" : undefined}>
                  <legend className="mb-2 flex items-center text-base font-bold">What did you deliver? {tag("line")}</legend>
                  <div className="space-y-2">
                    {load.lines.map((l) => <Choice key={l.id} name="scan-line" value={l.id} checked={effectiveLine === l.id} onChange={(v) => { setLineId(v); setErrors((e) => ({ ...e, line: undefined })); }}>{l.description}</Choice>)}
                  </div>
                  {errors.line && <p id="s-line-error" className="mt-1 font-semibold text-critical">{errors.line}</p>}
                </fieldset>

                {/* The quantity and its unit together (driver walkthrough 2026-11-29: the unit sat below, under the Confirm
                    bar, and tons were saved as the order's cubic yards). The unit the AI read is chosen when Taviron
                    knows it; otherwise the order unit, with the same hint as the ticket form. */}
                <div ref={qtyBlock} className="space-y-2">
                  <label htmlFor="s-qty" className="flex items-center text-base font-bold">Quantity on the ticket {tag("quantity")}</label>
                  <input id="s-qty" inputMode="decimal" autoComplete="off" value={quantity} onFocus={() => showAbove(qtyBlock.current)} onChange={(e) => { setQuantity(e.target.value); setErrors((x) => ({ ...x, quantity: undefined })); if (send.kind === "check") setSend({ kind: "idle" }); }} className={cn(field, "text-right text-2xl font-bold tabular")} aria-invalid={Boolean(errors.quantity)} />
                  {errors.quantity && <p className="font-semibold text-critical">{errors.quantity}</p>}
                  <fieldset aria-describedby={errors.unit ? "s-unit-error" : "s-unit-hint"} data-testid="scan-unit">
                    <legend className="mb-2 flex items-center text-base font-bold">Unit on the ticket {tag("unit")}</legend>
                    <div className="grid grid-cols-2 gap-2">
                      {units.filter((u) => u.code === line?.unit_code || u.code === effectiveUnit || ["ton", "cu_yd", "load"].includes(u.code)).map((u) => (
                        <Choice key={u.code} name="scan-unit" value={u.code} checked={effectiveUnit === u.code} onChange={(v) => { setUnit(v); setErrors((x) => ({ ...x, unit: undefined })); if (send.kind === "check") setSend({ kind: "idle" }); }} hint={line && u.code === line.unit_code ? "Order unit" : undefined}>{u.label}</Choice>
                      ))}
                    </div>
                    {line && effectiveUnit && effectiveUnit === line.unit_code && unit === null && !readUnit && <p id="s-unit-hint" className="mt-2 text-sm text-muted">Set to the order unit. Tap another if the paper ticket shows a different one.</p>}
                    {line && effectiveUnit && effectiveUnit !== line.unit_code && <p id="s-unit-hint" className="mt-2 text-sm text-amber-900">Different from the order unit. The office will check it. No conversion is made.</p>}
                    {errors.unit && <p id="s-unit-error" className="mt-1 font-semibold text-critical">{errors.unit}</p>}
                  </fieldset>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="s-date" className="mb-2 block text-base font-bold">Date</label>
                    <DateInput id="s-date" value={effectiveDate} onChange={(e) => setDate(e.target.value)} className={cn(field, "text-[18px]")} />
                  </div>
                  <div>
                    <label htmlFor="s-time" className="mb-2 block text-base font-bold">Delivery time</label>
                    <input id="s-time" type="time" value={time} onChange={(e) => { setTime(e.target.value); setErrors((x) => ({ ...x, time: undefined })); }} className={field} aria-invalid={Boolean(errors.time)} />
                    {errors.time && <p className="mt-1 font-semibold text-critical">{errors.time}</p>}
                  </div>
                </div>

                <details>
                  <summary className="cursor-pointer py-2 text-sm font-semibold text-brand-fg">Add a note (optional)</summary>
                  <label htmlFor="s-notes" className="sr-only">Notes</label>
                  <textarea id="s-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} className={cn(field, "mt-1 py-3")} />
                </details>

                {send.kind === "duplicate" && (
                  <div role="alert" className="space-y-2 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-300">
                    <p className="font-semibold">{send.message}</p>
                    <label className="flex min-h-12 items-center gap-3 font-semibold">
                      <input type="checkbox" className="size-6 accent-brand" checked={confirmDuplicate} onChange={(e) => setConfirmDuplicate(e.target.checked)} />
                      Yes, this is a separate delivery
                    </label>
                  </div>
                )}
                {send.kind === "check" && (
                  <div role="alert" className="space-y-3 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-300" data-testid="quantity-check">
                    <p className="font-semibold">{send.message}</p>
                    <div className="flex gap-2">
                      <button type="button" className={buttonClasses("secondary", "md", "min-h-12 flex-1 justify-center")} onClick={() => { setSend({ kind: "idle" }); document.getElementById("s-qty")?.focus(); }}>Fix it</button>
                      <button type="button" className={buttonClasses("primary", "md", "min-h-12 flex-1 justify-center")} onClick={() => void confirm(true)}>Confirm anyway</button>
                    </div>
                  </div>
                )}
                {send.kind === "failed" && <p role="alert" className="rounded-xl bg-red-50 px-4 py-3 font-semibold text-red-900 ring-1 ring-red-200">{send.message}</p>}
                {send.kind === "queued" && (
                  <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 font-semibold text-amber-950 ring-1 ring-amber-200">
                    Saved on this phone with its photo, not sent yet. It sends by itself when you have signal; My Day shows it under Waiting to send. Keep the paper ticket.
                  </p>
                )}
                <p className="text-sm text-muted">When you confirm, your phone&apos;s location is saved once with this ticket, as the customer&apos;s proof of delivery. The ticket goes through if you say no. (Location while on a load is separate: only when you turned it on in My Day.)</p>
              </>
            )}
          </div>

          {ready && load && (
            <div className="flex flex-col gap-2 border-t border-line bg-card px-4 pt-3 pb-[max(env(safe-area-inset-bottom),0.75rem)]">
              {send.kind === "queued" ? (
                <button type="button" className={buttonClasses("primary", "lg", "min-h-14 w-full justify-center text-lg")} onClick={onClose}>Done</button>
              ) : (
                <>
                  <button type="button" disabled={sending || send.kind === "check" || (send.kind === "duplicate" && !confirmDuplicate)} onClick={() => void confirm()} className={buttonClasses("primary", "lg", "min-h-14 w-full justify-center text-lg")}>
                    {sending ? <><Loader2 className="size-5 animate-spin" aria-hidden /> Saving…</> : <>{confirmLabel}</>}
                  </button>
                  {ai === "offline" && !shot.fromScan && (
                    <button type="button" disabled={sending} onClick={() => void later()} className={buttonClasses("secondary", "md", "min-h-12 w-full justify-center text-base")}>
                      <Camera className="size-5" aria-hidden /> Check it later
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
