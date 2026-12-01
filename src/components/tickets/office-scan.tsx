"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog as D } from "radix-ui";
import { CheckCircle2, Loader2, RotateCcw, ScanLine, Sparkles, X } from "lucide-react";
import { findScanLoad, saveScannedTicket, type ScanLookup } from "@/app/(app)/tickets/scan-actions";
import { Choice } from "@/components/driver/choice";
import { useAppRoot } from "@/components/ui/app-root";
import { buttonClasses } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { unitCode, type TicketReading } from "@/lib/ai/ticket-reading";
import { cn } from "@/lib/cn";
import { formatDate } from "@/lib/dates";
import { implausibleQuantity } from "@/lib/driver/my-day";
import { toJpeg } from "@/lib/files/to-jpeg";
import { takePhoto, useNativeApp } from "@/lib/native";
import { formatTime } from "@/lib/orders/schedule";
import { loadName, officeScanSummary, SHORT_LIST, type OfficeCandidate } from "@/lib/tickets/office-scan-match";
import { padNumberError } from "@/lib/tickets/pads";
import { quantityError } from "@/lib/tickets/rules";
import { formatUnitQuantity } from "@/lib/units";

// SCAN2 "Scan ticket" for owners and the office (owner 2026-11-29: "If I'm the owner or office I should just be able to
// do a quick scan and ai takes care of rest"). On the phone's Today screen and the Tickets page, for people who enter
// tickets (tickets.edit). The person photographs or chooses one or more paper tickets; each is read by the existing AI
// ticket reading when it is available for them (/tickets/scan, the same capability, gate and budgets as the drivers'
// scan); Taviron matches the load across the company's drivers and trucks with fixed rules and says why
// (src/lib/tickets/office-scan-match.ts), or asks the person to choose from a short list; the person checks the
// filled-in ticket and taps Confirm. Nothing is saved without that tap. The save is the normal office ticket entry for
// that load (the driver and truck from the load's assignment) and the photo is attached through the normal ticket scan
// upload. With AI off the same screen asks for the numbers, and the load is still matched from what is typed.

type Field = "paper" | "pad" | "truck" | "quantity" | "unit" | "date";
type Shot = { key: string; blob: Blob; preview: string };
type Reading = { ai: "read"; reading: TicketReading } | { ai: "off" } | { ai: "failed"; message: string };
type Saved = { ticketId: string; ticketNumber: string; where: string; photo: "attached" | "failed" | "sending"; photoError?: string };

const field = "min-h-12 w-full rounded-2xl border-2 border-line bg-card px-4 text-lg focus:border-strong focus:outline-none";
/** The quantity's unit as written on a ticket ("22.4 t"). */
const SHORT_UNIT: Record<string, string> = { ton: "t", cu_yd: "yd³", load: "load", hour: "h", mile: "mi", each: "each" };
const IMAGES = "image/jpeg,image/png,image/webp,image/*";

async function aiReady(): Promise<boolean> {
  try {
    const r = await fetch("/tickets/scan", { method: "GET", cache: "no-store" });
    if (!r.ok) return false;
    return Boolean(((await r.json()) as { ready?: unknown }).ready);
  } catch {
    return false;
  }
}

async function readWithAi(blob: Blob): Promise<Reading> {
  const body = new FormData();
  body.set("file", new File([blob], "ticket.jpg", { type: blob.type || "image/jpeg" }));
  let res: Response;
  try {
    res = await fetch("/tickets/scan", { method: "POST", body });
  } catch {
    return { ai: "failed", message: "No connection, so the photo was not read. Type the numbers from the paper ticket." };
  }
  const json = (await res.json().catch(() => ({}))) as { ai?: string; reading?: TicketReading; message?: string; error?: string };
  if (res.ok && json.ai === "read" && json.reading) return { ai: "read", reading: json.reading };
  if (res.ok && json.ai === "off") return { ai: "off" };
  return { ai: "failed", message: json.message ?? json.error ?? "The AI reading did not work. Type the numbers from the paper ticket." };
}

/** One reading per photo: a second render of the same sheet reuses the answer instead of spending a second AI call. */
const readings = new Map<string, Promise<{ ready: boolean; reading: Reading }>>();
function readOnce(key: string, blob: Blob) {
  let p = readings.get(key);
  if (!p) {
    p = aiReady().then(async (ready) => ({ ready, reading: ready ? await readWithAi(blob) : ({ ai: "off" } as const) }));
    readings.set(key, p);
    void p.finally(() => setTimeout(() => readings.delete(key), 30_000));
  }
  return p;
}

/** The photo onto the saved ticket (the normal office scan upload; the same key never stores it twice). */
async function attachPhoto(ticketId: string, shot: Shot): Promise<{ ok: true } | { ok: false; error: string }> {
  const body = new FormData();
  body.set("file", new File([shot.blob], "ticket.jpg", { type: shot.blob.type || "image/jpeg" }));
  body.set("upload_key", shot.key);
  try {
    const res = await fetch(`/tickets/${ticketId}/scans`, { method: "POST", body });
    if (res.ok) return { ok: true };
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: json.error ?? "The photo was not accepted." };
  } catch {
    return { ok: false, error: "No connection." };
  }
}

async function toShot(file: File | Blob): Promise<Shot | null> {
  let blob: Blob;
  try {
    // Smaller, and without the photo's location data, before anything is sent.
    blob = await toJpeg(file);
  } catch {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return null;
    blob = file;
  }
  return { key: crypto.randomUUID(), blob, preview: URL.createObjectURL(blob) };
}

/** The Scan ticket button and its sheet. `big` on the phone's Today screen, a normal page button on Tickets. */
export function OfficeScan({ big = false }: { big?: boolean }) {
  const native = useNativeApp();
  const [queue, setQueue] = useState<Shot[]>([]);
  // Which ticket of the stack is shown (1 for the first), for "Ticket 2 · 1 more waiting".
  const [index, setIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);

  async function add(files: ArrayLike<File | Blob>) {
    setError(null);
    const shots: Shot[] = [];
    let unreadable = 0;
    for (const f of Array.from(files).slice(0, 20)) {
      const s = await toShot(f);
      if (s) shots.push(s);
      else unreadable++;
    }
    if (unreadable) setError(unreadable === 1 ? "One photo is in a format that cannot be read here. Use a JPEG, PNG or WebP photo." : `${unreadable} photos are in a format that cannot be read here. Use JPEG, PNG or WebP photos.`);
    if (shots.length) setQueue((q) => [...q, ...shots]);
  }

  async function camera() {
    setError(null);
    const r = await takePhoto();
    if (r.status === "photo") await add([r.file]);
    else if (r.status === "failed") setError(r.message);
    else if (r.status === "unavailable") document.getElementById("office-scan-photo")?.click();
  }

  const next = () => { setIndex((i) => i + 1); setQueue((q) => { if (q[0]) URL.revokeObjectURL(q[0].preview); return q.slice(1); }); };
  const stop = () => setQueue((q) => { q.forEach((s) => URL.revokeObjectURL(s.preview)); return []; });
  const button = big ? buttonClasses("primary", "lg", "min-h-14 w-full cursor-pointer justify-center text-lg") : buttonClasses("primary", "md", "cursor-pointer");

  return (
    <div className={cn(big && "space-y-2")} data-testid="office-scan">
      <input id="office-scan-photo" type="file" accept={IMAGES} multiple {...(big && !native ? { capture: "environment" as const } : {})} className="sr-only" aria-label="Choose photos of paper tickets"
        onChange={(e) => { const f = e.target.files; if (f?.length) void add(Array.from(f)); e.target.value = ""; }} />
      {native ? (
        <button type="button" onClick={() => void camera()} className={button} data-testid="office-scan-button"><ScanLine className={big ? "size-6" : "size-4"} aria-hidden /> Scan ticket</button>
      ) : (
        <label htmlFor="office-scan-photo" className={button} data-testid="office-scan-button"><ScanLine className={big ? "size-6" : "size-4"} aria-hidden /> Scan ticket</label>
      )}
      {big && <p className="text-center text-sm text-muted">Photograph a paper ticket, or several in a row. Taviron finds the load; you check it and confirm.</p>}
      {error && <p role="alert" className="text-sm font-semibold text-critical">{error}</p>}
      {queue[0] && (
        <ScanSheet key={queue[0].key} shot={queue[0]} position={index + 1} waiting={queue.length - 1} native={native} big={big}
          onNext={next} onStop={() => { stop(); setIndex(0); }}
          onMore={(files) => void add(files).then(next)} onCamera={() => void camera().then(next)} />
      )}
    </div>
  );
}

function ScanSheet({ shot, position, waiting, native, big, onNext, onStop, onMore, onCamera }: {
  shot: Shot; position: number; waiting: number; native: boolean; big: boolean;
  onNext: () => void; onStop: () => void; onMore: (files: File[]) => void; onCamera: () => void;
}) {
  const router = useRouter();
  const appRoot = useAppRoot();
  const [submissionKey] = useState(() => crypto.randomUUID());
  const [ai, setAi] = useState<"reading" | "read" | "off" | "failed">("reading");
  const [aiAsked, setAiAsked] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [reading, setReading] = useState<TicketReading | null>(null);
  const [aiValue, setAiValue] = useState<Partial<Record<Field, string>>>({});
  const [paper, setPaper] = useState("");
  const [pad, setPad] = useState("");
  const [truck, setTruck] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unit, setUnit] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [time, setTime] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [lineId, setLineId] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [lookup, setLookup] = useState<ScanLookup | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [separate, setSeparate] = useState(false);
  const [dbDuplicate, setDbDuplicate] = useState<string | null>(null);
  const [quantityOk, setQuantityOk] = useState<string | null>(null);
  const [check, setCheck] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const seq = useRef(0);
  const started = useRef(false);

  // 1. The AI reading (when it is available for this person), then Taviron's first match with the number sorted into
  // the pad or the paper / scale field.
  useEffect(() => {
    let live = true;
    void readOnce(shot.key, shot.blob).then(async ({ ready, reading: r }) => {
      if (!live) return;
      setAiAsked(ready);
      setAi(r.ai);
      if (r.ai === "failed") setAiMessage(r.message);
      const read = r.ai === "read" ? r.reading : null;
      setReading(read);
      const values: Partial<Record<Field, string>> = {};
      if (read?.truck) { values.truck = read.truck.slice(0, 40); setTruck(values.truck); }
      if (read?.quantity !== null && read?.quantity !== undefined) { values.quantity = String(read.quantity); setQuantity(values.quantity); }
      if (read?.date) { values.date = read.date; setDate(read.date); }
      const res = await findScanLoad({ classify: read?.ticket_number ?? null, truck: values.truck ?? "", material: read?.material ?? "", date: read?.date ?? null, time: null }).catch(() => null);
      if (!live) return;
      if (res?.ok) {
        if (res.data.classified?.pad) { values.pad = res.data.classified.pad; setPad(values.pad); }
        if (res.data.classified?.paper) { values.paper = res.data.classified.paper; setPaper(values.paper); }
        setLookup(res.data);
      } else setLookupError(res && !res.ok ? res.error : "Taviron could not look for the load. Check the connection and try again.");
      setAiValue(values);
      started.current = true;
    });
    return () => { live = false; };
  }, [shot.key, shot.blob]);

  // 2. The match again whenever what the ticket shows changes (typed or corrected), so it always follows the screen.
  useEffect(() => {
    if (!started.current || saved) return;
    const id = ++seq.current;
    const t = setTimeout(() => {
      setLooking(true);
      void findScanLoad({ paper, pad, truck, material: reading?.material ?? "", date, time }).then((res) => {
        if (id !== seq.current) return;
        setLooking(false);
        if (res.ok) { setLookup(res.data); setLookupError(null); } else setLookupError(res.error);
      }).catch(() => { if (id === seq.current) { setLooking(false); setLookupError("Taviron could not look for the load. Check the connection and try again."); } });
    }, 400);
    return () => clearTimeout(t);
  }, [paper, pad, truck, date, time, reading, saved]);

  const match = lookup?.match ?? null;
  const all = match?.candidates ?? [];
  const chosen: OfficeCandidate | null = all.find((c) => c.load.loadId === picked) ?? (match?.kind === "pick" ? match.pick : null);
  const load = chosen?.load ?? null;
  const byTaviron = Boolean(chosen && !picked && match?.kind === "pick");
  const units = lookup?.units ?? [];
  const effectiveLine = load && lineId && load.lines.some((l) => l.id === lineId) ? lineId : chosen?.lineId ?? "";
  const line = load?.lines.find((l) => l.id === effectiveLine);
  const readUnit = reading && unitCode(reading.unit) && units.some((u) => u.code === unitCode(reading.unit)) ? unitCode(reading.unit)! : null;
  const effectiveUnit = unit ?? readUnit ?? (line && units.some((u) => u.code === line.unit_code) ? line.unit_code : "");
  const effectiveDate = date ?? load?.date ?? lookup?.today ?? "";
  // Not on a ticket photo: the load's planned end, said so beside the field until the person changes it. A load still
  // under way today gets the time now instead (a delivery time cannot be in the future).
  const plannedEnd = load ? load.end.slice(0, 5) : "";
  const nowHere = lookup?.timezone ? new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: lookup.timezone }).format(new Date()) : null;
  const endIsLater = Boolean(plannedEnd && nowHere && effectiveDate === lookup?.today && plannedEnd > nowHere);
  const effectiveTime = time ?? (endIsLater && nowHere ? nowHere : plannedEnd);
  const unitLabel = (code: string) => SHORT_UNIT[code] ?? units.find((u) => u.code === code)?.label.toLowerCase() ?? code;
  const unitWords = (code: string) => units.find((u) => u.code === code)?.label ?? code;
  const ticketNumber = pad.trim() || paper.trim();
  const duplicates = match?.duplicates ?? [];
  const needsSeparate = duplicates.length > 0 || dbDuplicate !== null;
  // A tick or a database warning answers one number and one list of second copies: when either changes, ask again.
  const duplicateKey = `${pad.trim()}|${paper.trim()}|${duplicates.map((d) => d.ticket.id).join(",")}`;
  const [answeredFor, setAnsweredFor] = useState(duplicateKey);
  if (answeredFor !== duplicateKey) {
    setAnsweredFor(duplicateKey);
    setSeparate(false);
    setDbDuplicate(null);
  }
  // The database's own warning is shown unless the same ticket is already listed above it.
  const dbDuplicateShown = dbDuplicate !== null && !duplicates.some((d) => dbDuplicate.includes(d.ticket.number));
  const current: Record<Field, string> = { paper, pad, truck, quantity, unit: effectiveUnit, date: effectiveDate };
  const values: Partial<Record<Field, string>> = { ...aiValue, ...(readUnit ? { unit: readUnit } : {}) };
  const tag = (f: Field) => {
    const v = values[f];
    if (ai !== "read" || !v) return null;
    return current[f] === v
      ? <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs font-semibold text-muted ring-1 ring-line" data-testid={`ai-${f}`}><Sparkles className="size-3" aria-hidden />Read by AI</span>
      : <span className="ml-2 rounded-full bg-surface px-2 py-0.5 text-xs font-semibold text-muted ring-1 ring-line">Changed by you</span>;
  };

  function choose(loadId: string) {
    setPicked(loadId);
    setLineId(null);
    setShowAll(false);
    setSeparate(false);
    setDbDuplicate(null);
    setFailure(null);
  }

  async function confirm(anyway = false) {
    if (!load) return;
    const e: Record<string, string> = {};
    if (!effectiveLine) e.line = "Choose what was delivered.";
    const q = quantityError(quantity, effectiveUnit || null);
    if (q) e.quantity = q;
    if (!effectiveUnit) e.unit = "Choose the unit on the ticket.";
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(effectiveTime)) e.time = "Enter the delivery time.";
    const p = padNumberError(pad);
    if (p) e.pad = p;
    setErrors(e);
    if (Object.keys(e).length) { setFailure("Check the fields marked in red."); return; }
    if (needsSeparate && !separate) { setFailure("Tick \"Yes, this is a separate delivery\", or close without saving."); return; }
    const odd = load.planned ? implausibleQuantity(quantity, effectiveUnit, load.planned, { low: !needsSeparate }) : null;
    if (odd && !anyway && quantityOk !== `${quantity.trim()}|${effectiveUnit}`) { setCheck(odd); return; }
    if (odd) setQuantityOk(`${quantity.trim()}|${effectiveUnit}`);
    setCheck(null);
    setFailure(null);
    setSending(true);
    const r = await saveScannedTicket({
      loadId: load.loadId, orderLineId: effectiveLine, deliveredDate: effectiveDate, deliveredTime: effectiveTime, quantity, unitCode: effectiveUnit,
      paper: paper.trim(), pad: pad.trim(), notes, submissionKey, confirmDuplicate: separate,
    }).catch(() => ({ ok: false as const, error: "No connection. Nothing was saved. Try again." }));
    if (!r.ok) {
      setSending(false);
      if ("needsConfirmation" in r) { setDbDuplicate(r.error); return; }
      const f = (r as { fieldErrors?: Record<string, string> }).fieldErrors ?? {};
      setErrors({ line: f.orderLineId, quantity: f.quantity, unit: f.unitCode, time: f.deliveredTime, pad: f.padNumber, paper: f.externalReference, date: f.deliveredDate } as Record<string, string>);
      setFailure(r.error);
      return;
    }
    const where = `${loadName(load)}${load.truck ? `, truck ${load.truck}` : ""}`;
    setSaved({ ticketId: r.data.ticketId, ticketNumber: r.data.ticketNumber, where, photo: "sending" });
    const up = await attachPhoto(r.data.ticketId, shot);
    setSaved({ ticketId: r.data.ticketId, ticketNumber: r.data.ticketNumber, where, ...(up.ok ? { photo: "attached" } : { photo: "failed", photoError: up.error }) });
    setSending(false);
    router.refresh();
  }

  async function retryPhoto() {
    if (!saved) return;
    setSaved({ ...saved, photo: "sending" });
    const up = await attachPhoto(saved.ticketId, shot);
    setSaved({ ...saved, ...(up.ok ? { photo: "attached", photoError: undefined } : { photo: "failed", photoError: up.error }) });
  }

  const ready = ai !== "reading" && (lookup !== null || lookupError !== null);
  const amount = effectiveUnit && /^\d+(\.\d+)?$/.test(quantity.trim()) ? formatUnitQuantity(quantity.trim(), unitWords(effectiveUnit)) : "";
  const summary = load ? officeScanSummary({ truck: load.truck, loadNumber: load.loadNumber, customer: load.customer, quantity, unitLabel: effectiveUnit ? unitLabel(effectiveUnit) : null, ticketNumber }) : null;
  // The loads that fit about as well as the best first; the rest one tap away.
  const shortList = showAll || match?.kind !== "choose" ? all.slice(0, showAll ? all.length : SHORT_LIST) : all.slice(0, match.shortList);
  const more = waiting > 0;

  const scanMore = native ? (
    <button type="button" onClick={onCamera} className={buttonClasses("secondary", "lg", "min-h-12 w-full justify-center")} data-testid="office-scan-another"><ScanLine className="size-5" aria-hidden /> Scan another</button>
  ) : (
    <>
      <input id="office-scan-more" type="file" accept={IMAGES} multiple {...(big ? { capture: "environment" as const } : {})} className="sr-only" aria-label="Choose another photo of a paper ticket"
        onChange={(e) => { const f = e.target.files; if (f?.length) onMore(Array.from(f)); e.target.value = ""; }} />
      <label htmlFor="office-scan-more" className={buttonClasses("secondary", "lg", "min-h-12 w-full cursor-pointer justify-center")} data-testid="office-scan-another"><ScanLine className="size-5" aria-hidden /> Scan another</label>
    </>
  );

  return (
    <D.Root open onOpenChange={(o) => { if (!o && !sending) onStop(); }}>
      <D.Portal container={appRoot}>
        <D.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <D.Content className="fixed inset-0 z-50 flex flex-col bg-surface focus:outline-none sm:inset-x-auto sm:left-1/2 sm:w-full sm:max-w-xl sm:-translate-x-1/2" aria-describedby="office-scan-how">
          <div className="flex items-center gap-3 border-b border-line bg-card px-4 pt-[max(env(safe-area-inset-top),0.75rem)] pb-3">
            {/* eslint-disable-next-line @next/next/no-img-element -- local preview of the photo just taken */}
            <img src={shot.preview} alt="The ticket photo" className="size-14 shrink-0 rounded-lg object-cover ring-1 ring-line" />
            <div className="min-w-0 flex-1">
              <D.Title className="text-lg font-bold text-ink">{saved ? "Ticket saved" : "Check the ticket"}</D.Title>
              <p id="office-scan-how" className="text-sm text-muted">{position > 1 || more ? `Ticket ${position}${more ? ` · ${waiting} more waiting` : ""}` : "Taviron finds the load; you confirm."}</p>
            </div>
            <D.Close disabled={sending} className="rounded-full p-2 text-muted hover:bg-surface hover:text-ink" aria-label={saved ? "Close" : "Close without saving"}><X className="size-6" /></D.Close>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
            {saved ? (
              <div className="space-y-3" data-testid="office-scan-saved">
                <p role="status" className="flex gap-2 rounded-2xl bg-card px-4 py-4 text-lg font-semibold text-ink ring-1 ring-line">
                  <CheckCircle2 className="mt-1 size-5 shrink-0 text-green-700" aria-hidden />
                  <span>Ticket {saved.ticketNumber} saved on {saved.where}{saved.photo === "attached" ? " with its photo." : "."}</span>
                </p>
                {saved.photo === "sending" && <p role="status" className="flex items-center gap-2 text-sm text-muted"><Loader2 className="size-4 animate-spin" aria-hidden /> Adding the photo…</p>}
                {saved.photo === "failed" && (
                  <div role="alert" className="space-y-2 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-200">
                    <p className="font-semibold">The ticket is saved, but its photo was not added: {saved.photoError}</p>
                    <button type="button" className={buttonClasses("secondary", "md", "min-h-12")} onClick={() => void retryPhoto()}><RotateCcw className="size-4" aria-hidden /> Try the photo again</button>
                  </div>
                )}
                <p className="text-sm text-muted">It waits in Tickets to check, as every entered ticket does.</p>
              </div>
            ) : !ready ? (
              <p role="status" className="flex items-center gap-2 rounded-xl bg-card px-4 py-4 font-semibold text-ink ring-1 ring-line">
                <Loader2 className="size-5 animate-spin" aria-hidden /> {ai === "reading" && aiAsked ? "Reading the ticket…" : "Finding the load…"}
              </p>
            ) : (
              <>
                {ai === "read" && <p className="flex gap-2 rounded-xl bg-card px-4 py-3 text-sm text-ink ring-1 ring-line" data-testid="office-scan-ai"><Sparkles className="mt-0.5 size-4 shrink-0" aria-hidden />Numbers marked &quot;Read by AI&quot; were read from the photo. Check each one against the paper ticket before you confirm.</p>}
                {ai === "off" && <p className="rounded-xl bg-card px-4 py-3 text-sm text-ink ring-1 ring-line" data-testid="office-scan-ai">Taviron doesn&apos;t read the photo for you yet: type the numbers from the paper ticket. The load is found from what you type.</p>}
                {ai === "failed" && <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200" data-testid="office-scan-ai">{aiMessage}</p>}

                {duplicates.map((d) => <p key={d.ticket.id} role="alert" className="rounded-xl bg-amber-50 px-4 py-3 font-semibold text-amber-950 ring-1 ring-amber-300" data-testid="office-scan-duplicate">{d.message}</p>)}
                {dbDuplicateShown && <p role="alert" className="rounded-xl bg-amber-50 px-4 py-3 font-semibold text-amber-950 ring-1 ring-amber-300" data-testid="office-scan-duplicate">{dbDuplicate}</p>}

                {/* The load: Taviron's pick with its reasons, or a short list to choose from. Never a silent guess. */}
                <div className="rounded-2xl bg-card px-4 py-4 ring-1 ring-line" data-testid="office-scan-load" aria-busy={looking}>
                  {lookupError ? (
                    <p role="alert" className="font-semibold text-critical">{lookupError}</p>
                  ) : match?.kind === "none" ? (
                    <p className="font-semibold text-ink" data-testid="office-scan-none">{match.message}</p>
                  ) : load && chosen ? (
                    <>
                      <p className="text-xl font-bold text-ink tabular" data-testid="office-scan-summary">{summary}</p>
                      <p className="mt-1 text-sm text-muted">{load.orderNumber}{load.project ? ` · ${load.project}` : ""} · {formatDate(load.date)}, {formatTime(load.start)}–{formatTime(load.end)}{load.driver ? ` · ${load.driver}` : ""}</p>
                      <div className="mt-3 border-t border-line pt-3 text-sm" data-testid="office-scan-why">
                        <p className="font-semibold text-ink">{byTaviron ? "Load picked by Taviron" : "Load you chose"}</p>
                        {chosen.why.length > 0 && <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink">{chosen.why.map((w) => <li key={w}>{w}</li>)}</ul>}
                        {chosen.warnings.map((w) => <p key={w} className="mt-1 font-semibold text-amber-900">{w}</p>)}
                      </div>
                    </>
                  ) : (
                    <p className="font-semibold text-ink" data-testid="office-scan-choose">{match?.message ?? "Choose the load."}</p>
                  )}
                  {all.length > 0 && (match?.kind === "choose" || picked !== null || showAll) && (
                    <fieldset className="mt-3 space-y-2" data-testid="office-scan-list">
                      <legend className="mb-1 text-base font-bold">{match?.kind === "choose" && !picked ? "Which load is it?" : "Loads waiting for a ticket"}</legend>
                      {shortList.map((c) => (
                        <Choice key={c.load.loadId} name="office-scan-load" value={c.load.loadId} checked={c.load.loadId === load?.loadId} onChange={choose}
                          hint={`${c.load.orderNumber} · ${formatDate(c.load.date)}, ${formatTime(c.load.start)}–${formatTime(c.load.end)}${c.load.driver ? ` · ${c.load.driver}` : ""}${c.warnings[0] ? ` · ${c.warnings[0]}` : ""}`}>
                          {c.load.truck ? `Truck ${c.load.truck} · ` : ""}{loadName(c.load)}
                        </Choice>
                      ))}
                      {!showAll && all.length > shortList.length && <button type="button" className={buttonClasses("ghost", "sm", "min-h-11")} onClick={() => setShowAll(true)}>Show all {all.length} loads</button>}
                    </fieldset>
                  )}
                  {match?.kind === "pick" && picked === null && !showAll && all.length > 1 && (
                    <button type="button" onClick={() => setShowAll(true)} className={buttonClasses("secondary", "md", "mt-3 min-h-12 w-full justify-center text-base")} disabled={sending}>Choose another load</button>
                  )}
                </div>

                {/* What identifies the load: the numbers and the truck on the paper (the match follows them as they change). */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="os-pad" className="mb-2 flex items-center text-base font-bold">Pad ticket # {tag("pad")}</label>
                    <input id="os-pad" inputMode="numeric" autoComplete="off" maxLength={9} value={pad} onChange={(e) => setPad(e.target.value)} className={field} aria-invalid={Boolean(errors.pad)} aria-describedby="os-pad-hint" />
                    <p id="os-pad-hint" className={cn("mt-1 text-sm", errors.pad ? "font-semibold text-critical" : "text-muted")}>{errors.pad ?? "The red number on your company's printed tickets."}</p>
                  </div>
                  <div>
                    <label htmlFor="os-paper" className="mb-2 flex items-center text-base font-bold">Paper / scale ticket # {tag("paper")}</label>
                    <input id="os-paper" autoComplete="off" maxLength={60} value={paper} onChange={(e) => setPaper(e.target.value)} className={field} />
                  </div>
                </div>
                <div>
                  <label htmlFor="os-truck" className="mb-2 flex items-center text-base font-bold">Truck on the ticket {tag("truck")}</label>
                  <input id="os-truck" autoComplete="off" maxLength={40} value={truck} onChange={(e) => setTruck(e.target.value)} className={field} />
                </div>

                {load && (
                  <>
                    {load.lines.length !== 1 && (
                      <fieldset aria-describedby={errors.line ? "os-line-error" : undefined}>
                        <legend className="mb-2 text-base font-bold">What was delivered?</legend>
                        <div className="space-y-2">
                          {load.lines.map((l) => <Choice key={l.id} name="office-scan-line" value={l.id} checked={effectiveLine === l.id} onChange={(v) => { setLineId(v); setErrors((x) => ({ ...x, line: "" })); }}>{l.description}</Choice>)}
                        </div>
                        {errors.line && <p id="os-line-error" className="mt-1 font-semibold text-critical">{errors.line}</p>}
                      </fieldset>
                    )}
                    {load.lines.length === 1 && <p className="text-sm text-muted">Delivered: <span className="font-semibold text-ink">{load.lines[0].description}</span></p>}

                    {/* The quantity with its unit right beside it, and Confirm saying the amount in words (SCAN1 driver fix). */}
                    <div className="space-y-2">
                      <label htmlFor="os-qty" className="flex items-center text-base font-bold">Quantity on the ticket {tag("quantity")}</label>
                      <div className="flex items-stretch gap-2">
                        <input id="os-qty" inputMode="decimal" autoComplete="off" value={quantity} onChange={(e) => { setQuantity(e.target.value); setCheck(null); setErrors((x) => ({ ...x, quantity: "" })); }} className={cn(field, "flex-1 text-right text-2xl font-bold tabular")} aria-invalid={Boolean(errors.quantity)} aria-describedby="os-qty-unit" />
                        <span id="os-qty-unit" className="flex min-w-16 items-center justify-center rounded-2xl bg-surface px-3 text-lg font-bold text-ink ring-1 ring-line" data-testid="office-scan-unit-shown">{effectiveUnit ? unitLabel(effectiveUnit) : "unit?"}</span>
                      </div>
                      {errors.quantity && <p className="font-semibold text-critical">{errors.quantity}</p>}
                      <fieldset aria-describedby={errors.unit ? "os-unit-error" : undefined} data-testid="office-scan-unit">
                        <legend className="mb-2 flex items-center text-base font-bold">Unit on the ticket {tag("unit")}</legend>
                        <div className="grid grid-cols-2 gap-2">
                          {units.filter((u) => u.code === line?.unit_code || u.code === effectiveUnit || (u.active && ["ton", "cu_yd", "load"].includes(u.code))).map((u) => (
                            <Choice key={u.code} name="office-scan-unit" value={u.code} checked={effectiveUnit === u.code} onChange={(v) => { setUnit(v); setCheck(null); setErrors((x) => ({ ...x, unit: "" })); }} hint={line && u.code === line.unit_code ? "Order unit" : undefined}>{u.label}</Choice>
                          ))}
                        </div>
                        {line && effectiveUnit && effectiveUnit !== line.unit_code && <p className="mt-2 text-sm text-amber-900">Different from the order unit. No conversion is made; the ticket is checked in Tickets.</p>}
                        {errors.unit && <p id="os-unit-error" className="mt-1 font-semibold text-critical">{errors.unit}</p>}
                      </fieldset>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label htmlFor="os-date" className="mb-2 flex items-center text-base font-bold">Date {tag("date")}</label>
                        <DateInput id="os-date" value={effectiveDate} onChange={(e) => setDate(e.target.value || null)} className={cn(field, "text-[18px]")} />
                      </div>
                      <div>
                        <label htmlFor="os-time" className="mb-2 block text-base font-bold">Delivery time</label>
                        <input id="os-time" type="time" value={effectiveTime} onChange={(e) => { setTime(e.target.value || null); setErrors((x) => ({ ...x, time: "" })); }} className={field} aria-invalid={Boolean(errors.time)} aria-describedby="os-time-hint" />
                        <p id="os-time-hint" className={cn("mt-1 text-sm", errors.time ? "font-semibold text-critical" : "text-muted")}>{errors.time || (time === null ? (endIsLater ? "Set to now: the load's planned end is still to come. Change it to the time on the ticket." : "Set to the load's planned end. Change it to the time on the ticket.") : "")}</p>
                      </div>
                    </div>
                    {reading?.date && date !== reading.date && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-950 ring-1 ring-amber-200">The photo shows the date {formatDate(reading.date)}. Check the date above.</p>}

                    <details>
                      <summary className="cursor-pointer py-2 text-sm font-semibold text-brand-fg">Add a note (optional)</summary>
                      <label htmlFor="os-notes" className="sr-only">Notes</label>
                      <textarea id="os-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} className={cn(field, "mt-1 py-3")} />
                    </details>

                    {needsSeparate && (
                      <label className="flex min-h-12 items-center gap-3 rounded-xl bg-amber-50 px-4 py-2 font-semibold text-amber-950 ring-1 ring-amber-300">
                        <input type="checkbox" className="size-6 accent-brand" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
                        Yes, this is a separate delivery
                      </label>
                    )}
                    {check && (
                      <div role="alert" className="space-y-3 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-300" data-testid="office-scan-quantity-check">
                        <p className="font-semibold">{check}</p>
                        <div className="flex gap-2">
                          <button type="button" className={buttonClasses("secondary", "md", "min-h-12 flex-1 justify-center")} onClick={() => { setCheck(null); document.getElementById("os-qty")?.focus(); }}>Fix it</button>
                          <button type="button" className={buttonClasses("primary", "md", "min-h-12 flex-1 justify-center")} onClick={() => void confirm(true)}>Confirm anyway</button>
                        </div>
                      </div>
                    )}
                  </>
                )}
                {failure && <p role="alert" className="rounded-xl bg-red-50 px-4 py-3 font-semibold text-red-900 ring-1 ring-red-200">{failure}</p>}
              </>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-line bg-card px-4 pt-3 pb-[max(env(safe-area-inset-bottom),0.75rem)]">
            {saved ? (
              <>
                {more && <button type="button" onClick={onNext} disabled={saved.photo === "sending"} className={buttonClasses("primary", "lg", "min-h-14 w-full justify-center text-lg")}>Next ticket ({waiting} waiting)</button>}
                {scanMore}
                <button type="button" onClick={onStop} disabled={saved.photo === "sending"} className={buttonClasses(more ? "ghost" : "primary", "lg", "min-h-12 w-full justify-center")}>{more ? `Stop here (${waiting} not checked)` : "Done"}</button>
              </>
            ) : ready ? (
              <>
                <button type="button" disabled={sending || !load || check !== null} onClick={() => void confirm()} className={buttonClasses("primary", "lg", "min-h-14 w-full justify-center text-lg")} data-testid="office-scan-confirm">
                  {sending ? <><Loader2 className="size-5 animate-spin" aria-hidden /> Saving…</> : !load ? "Choose the load first" : amount ? `Confirm ${amount}` : "Confirm"}
                </button>
                {more && <button type="button" disabled={sending} onClick={onNext} className={buttonClasses("ghost", "md", "min-h-12 w-full justify-center")}>Skip this ticket (nothing is saved)</button>}
              </>
            ) : null}
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
