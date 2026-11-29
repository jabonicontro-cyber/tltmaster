"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Camera, Fuel, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { recordYardFill } from "@/app/(app)/fleet/yard-fuel/actions";
import { buttonClasses } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { photoForPhone } from "@/lib/files/phone-photo";
import { toJpeg } from "@/lib/files/to-jpeg";
import { parseGallons } from "@/lib/fuel/yard";
import { announceOutbox, enqueueWithPhotos, isNetworkError } from "@/lib/offline/store";
import { useOutbox } from "@/components/companion/offline-support";
import { Choice } from "./choice";
import { showAbove } from "./field-report-form";

export type YardTankOption = { id: string; name: string; fuelType: "diesel" | "gasoline" };
export type YardTruckOption = { id: string; unit: string };
export type YardFillToday = { id: string; tankName: string; truckUnit: string; gallons: number; time: string };

type State = { kind: "idle" } | { kind: "sending" } | { kind: "failed"; message: string } | { kind: "queued"; photo: boolean };

const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });

/**
 * "Filled from yard tank" on My Day (FUEL3, owner decision 2026-11-28): the driver picks the tank and the truck (their
 * truck today first) and types the gallons from the pump display; the odometer and a meter photo are optional. Without
 * signal it is kept on the phone and sent by itself later with the same submission key, so it is recorded once
 * (src/lib/offline). The database checks the truck is one the driver may fuel today. No prices here: drivers never see
 * what fuel costs.
 */
export function YardFuelFill({ tanks, trucks, preferredTruckId, today, queue }: {
  tanks: YardTankOption[];
  trucks: YardTruckOption[];
  preferredTruckId: string | null;
  today: YardFillToday[];
  queue: { userId: string };
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [tankId, setTankId] = useState(tanks.length === 1 ? tanks[0].id : "");
  const [truckId, setTruckId] = useState(preferredTruckId && trucks.some((t) => t.id === preferredTruckId) ? preferredTruckId : trucks[0]?.id ?? "");
  const [gallons, setGallons] = useState("");
  const [odometer, setOdometer] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });
  const answer = useRef<HTMLParagraphElement>(null);
  // The fill kept on this phone, while it waits (driver walkthrough 2026-11-29: once the outbox had sent it, the form
  // still said "not sent yet"). Gone from the phone means Taviron has it; a refusal is shown as such.
  const waiting = useOutbox(queue.userId).find((i) => i.id === key);
  useEffect(() => { if (state.kind === "queued" || state.kind === "failed" || error) showAbove(answer.current); }, [state.kind, error]);

  if (!tanks.length || !trucks.length) return null;
  const tank = tanks.find((t) => t.id === tankId);
  const truck = trucks.find((t) => t.id === truckId);
  const label = `Yard fuel: ${gallons.trim()} gal into truck ${truck?.unit ?? ""}`;

  const reset = () => {
    setKey(crypto.randomUUID());
    setGallons("");
    setOdometer("");
    setFile(null);
    setError(null);
    setState({ kind: "idle" });
  };

  const payload = (filledAt: string) => ({ tankId, truckId, gallons: gallons.trim(), odometer: odometer.trim(), filledAt });

  /** Kept on the phone with its photo (the moment of the tap is kept); false when the phone cannot keep it. */
  async function keep(filledAt: string): Promise<boolean> {
    let photos: Array<{ key: string; data: string }> = [];
    try {
      photos = file ? [{ key: crypto.randomUUID(), data: await photoForPhone(file) }] : [];
    } catch {
      photos = [];
    }
    const item = { id: key, userId: queue.userId, kind: "yard_fill" as const, label, createdAt: filledAt, payload: payload(filledAt) };
    const kept = enqueueWithPhotos(item, photos) ? photos.length > 0 : enqueueWithPhotos(item, []) ? false : null;
    if (kept === null) return false;
    announceOutbox();
    setState({ kind: "queued", photo: kept });
    return true;
  }

  async function send() {
    if (!tankId) return setError("Choose the tank you filled from.");
    if (!truckId) return setError("Choose the truck you filled.");
    if (parseGallons(gallons, 1000) === null) return setError("Enter the gallons from the pump display, for example 84.6.");
    if (odometer.trim() && !/^\d{1,7}$/.test(odometer.replace(/[,\s]/g, ""))) return setError("Enter the odometer in whole miles, or leave it empty.");
    setError(null);
    setState({ kind: "sending" });
    const filledAt = new Date().toISOString();
    if (typeof navigator !== "undefined" && navigator.onLine === false && (await keep(filledAt))) return;
    try {
      const r = await recordYardFill({ ...payload(filledAt), myDay: true, submissionKey: key });
      if (!r.ok) return setState({ kind: "failed", message: r.error });
      let photo = "";
      if (file) {
        let blob: Blob = file;
        try { blob = await toJpeg(file); } catch { /* sent as is; the server checks the bytes */ }
        const body = new FormData();
        body.set("kind", "fill");
        body.set("id", r.data.fillId);
        body.set("file", new File([blob], "meter.jpg", { type: blob.type || file.type }));
        const res = await fetch("/fleet/yard-fuel/photo", { method: "POST", body }).catch(() => null);
        photo = res?.ok ? " with the meter photo" : ". The meter photo could not be added";
      }
      toast.success(`Fill recorded${photo}: ${fmt(Number(gallons.replace(/[,\s]/g, "")))} gal into truck ${truck?.unit} from ${tank?.name}.`);
      reset();
      setOpen(false);
      router.refresh();
    } catch (e) {
      if (isNetworkError(e) && (await keep(filledAt))) return;
      setState({ kind: "failed", message: "Not sent: no connection to the office. Nothing was saved on this phone. Check your signal and tap Save fill again." });
    }
  }

  const sending = state.kind === "sending";
  const queued = state.kind === "queued";
  return (
    <section aria-label="Yard fuel" className="space-y-3" data-testid="yard-fuel">
      {today.length > 0 && (
        <ul className="space-y-1 text-sm text-muted" aria-label="Your yard fills today">
          {today.map((f) => <li key={f.id}>Filled {f.time}: <strong className="text-ink tabular">{fmt(f.gallons)} gal</strong> into truck {f.truckUnit} from {f.tankName}</li>)}
        </ul>
      )}
      {!open ? (
        <button type="button" onClick={() => { reset(); setOpen(true); }} className={buttonClasses("secondary", "md", "min-h-12 w-full justify-center text-base sm:w-auto")}>
          <Fuel className="size-5" aria-hidden /> Filled from yard tank
        </button>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (!sending && !queued) void send(); }} className="space-y-5 rounded-2xl border border-line bg-card p-4" noValidate aria-label="Filled from yard tank">
          <h3 className="text-lg font-bold">Filled from yard tank</h3>
          {tanks.length > 1 ? (
            <fieldset>
              <legend className="mb-2 text-base font-bold">Which tank?</legend>
              <div className="space-y-2">
                {tanks.map((t) => <Choice key={t.id} name="yard-tank" value={t.id} checked={tankId === t.id} onChange={(v) => { setTankId(v); setError(null); }} hint={t.fuelType === "diesel" ? "Diesel" : "Gasoline"}>{t.name}</Choice>)}
              </div>
            </fieldset>
          ) : <p className="text-base">From <strong>{tanks[0].name}</strong></p>}
          {trucks.length > 1 ? (
            <fieldset>
              <legend className="mb-2 text-base font-bold">Which truck?</legend>
              <div className="space-y-2">
                {trucks.map((t) => <Choice key={t.id} name="yard-truck" value={t.id} checked={truckId === t.id} onChange={(v) => { setTruckId(v); setError(null); }} hint={t.id === preferredTruckId ? "Your truck today" : undefined}>Truck {t.unit}</Choice>)}
              </div>
            </fieldset>
          ) : <p className="text-base">Into <strong>truck {trucks[0].unit}</strong></p>}
          <div>
            <label htmlFor="yard-gallons" className="mb-2 block text-base font-bold">Gallons on the pump display</label>
            {/* No placeholder number: it read as a value already filled in (driver walkthrough 2026-11-29). */}
            <input id="yard-gallons" value={gallons} inputMode="decimal" autoComplete="off" aria-describedby="yard-gallons-hint" onChange={(e) => { setGallons(e.target.value); setError(null); }}
              className="h-14 w-full rounded-2xl border-2 border-line bg-card px-4 text-2xl font-semibold tabular focus:border-strong focus:outline-none" />
            <p id="yard-gallons-hint" className="mt-1 text-sm text-muted">The number on the pump, for example 84.6</p>
          </div>
          <details className="rounded-xl border border-line px-4 py-1">
            <summary className="cursor-pointer py-3 text-sm font-semibold text-ink">Odometer and meter photo (optional)</summary>
            <div className="space-y-4 pb-3">
              <div>
                <label htmlFor="yard-odometer" className="mb-2 block text-base font-bold">Odometer (optional)</label>
                <input id="yard-odometer" value={odometer} inputMode="numeric" autoComplete="off" onChange={(e) => { setOdometer(e.target.value); setError(null); }}
                  className="h-14 w-full rounded-2xl border-2 border-line bg-card px-4 text-lg tabular focus:border-strong focus:outline-none" />
                <p className="mt-1 text-sm text-muted">Helps work out the truck&apos;s miles per gallon.</p>
              </div>
              <div>
                <label htmlFor="yard-photo" className="mb-2 block text-base font-bold">Photo of the pump meter (optional)</label>
                <label htmlFor="yard-photo" className="flex min-h-14 cursor-pointer items-center gap-2 rounded-2xl border-2 border-dashed border-line bg-surface px-4 text-base text-muted hover:border-strong">
                  <Camera className="size-5" aria-hidden />
                  {file ? "1 photo chosen" : "Take or choose a photo"}
                </label>
                <input id="yard-photo" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" className="sr-only" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              </div>
            </div>
          </details>
          {(error || state.kind === "failed") && (
            <p ref={answer} role="alert" className="rounded-xl bg-critical/5 px-4 py-3 font-semibold text-critical ring-1 ring-critical/30">{error ?? (state.kind === "failed" ? state.message : "")}</p>
          )}
          {queued && !waiting && (
            <p ref={answer} role="status" className="rounded-xl bg-green-50 px-4 py-3 font-semibold text-green-900 ring-1 ring-green-200" data-testid="yard-fill-sent">
              Sent to the office{state.photo ? " with its photo" : ""}. The fill is recorded.
            </p>
          )}
          {queued && waiting?.status === "failed" && (
            <p ref={answer} role="alert" className="rounded-xl bg-critical/5 px-4 py-3 font-semibold text-critical ring-1 ring-critical/30" data-testid="yard-fill-refused">
              Not accepted: {waiting.error}. It stays under Waiting to send until you delete it; tell the office.
            </p>
          )}
          {queued && waiting && waiting.status !== "failed" && (
            <p ref={answer} role="status" className="rounded-xl bg-surface px-4 py-3 font-semibold text-ink ring-1 ring-line" data-testid="yard-fill-queued">
              Saved on this phone{state.photo ? " with its photo" : ""}, not sent yet. It sends by itself when you have signal; My Day shows it under Waiting to send.
            </p>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={() => { setOpen(false); reset(); }} className={buttonClasses("secondary", "md", "min-h-14 flex-1 justify-center text-base")}>{queued ? "Close" : "Cancel"}</button>
            {!queued && (
              <button type="submit" disabled={sending} className={cn(buttonClasses("primary", "md", "min-h-14 flex-[2] justify-center text-lg"))}>
                {sending ? <><Loader2 className="size-5 animate-spin" aria-hidden /> Saving…</> : state.kind === "failed" ? "Save fill again" : "Save fill"}
              </button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
