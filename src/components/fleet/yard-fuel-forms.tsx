"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { Field, FormError, Input, Select, Textarea } from "@/components/ui/form";
import { toJpeg } from "@/lib/files/to-jpeg";
import { refreshAfterAction } from "@/lib/refresh-after-action";
import {
  correctYardFill, recordDelivery, recordReading, recordYardFill, reviewCheck, saveTank, setGapThreshold, setTruckFuelType, voidDelivery, voidReading, voidYardFill,
} from "@/app/(app)/fleet/yard-fuel/actions";

// Yard fuel tanks (FUEL3): the office's forms. Every action is checked again on the server and in the database.

type Option = { id: string; label: string };

function useRun() {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void) => start(async () => {
    setError(null);
    const r = await fn().catch(() => ({ ok: false as const, error: "The server could not be reached. Try again." }));
    if (!r.ok) return setError(r.error);
    toast.success(r.message ?? "Saved.");
    after?.();
    refreshAfterAction(router);
  });
  return { busy, error, run, setError };
}

async function uploadPhoto(kind: "fill" | "delivery", id: string, file: File): Promise<boolean> {
  let blob: Blob = file;
  try { blob = await toJpeg(file); } catch { /* sent as is; the server checks the bytes */ }
  const body = new FormData();
  body.set("kind", kind);
  body.set("id", id);
  body.set("file", new File([blob], "photo.jpg", { type: blob.type || file.type }));
  const res = await fetch("/fleet/yard-fuel/photo", { method: "POST", body }).catch(() => null);
  return Boolean(res?.ok);
}

export interface TankValue { id?: string; name: string; fuelType: "diesel" | "gasoline"; capacity: string; locationId: string; active: boolean }

/** Add or change a tank (fleet.edit): name, diesel or gasoline, capacity, where it is. */
export function TankForm({ initial, locations, onDone }: { initial?: TankValue; locations: Option[]; onDone?: () => void }) {
  const { busy, error, run } = useRun();
  const [v, setV] = useState<TankValue>(initial ?? { name: "", fuelType: "diesel", capacity: "", locationId: locations[0]?.id ?? "", active: true });
  const id = initial?.id ?? "new";
  return (
    <form onSubmit={(e) => { e.preventDefault(); run(() => saveTank(v), () => { if (!initial) setV({ ...v, name: "", capacity: "" }); onDone?.(); }); }} className="space-y-3" aria-label={initial ? `Change ${initial.name}` : "Add a tank"} noValidate>
      <FormError message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" htmlFor={`tank-name-${id}`}><Input id={`tank-name-${id}`} value={v.name} maxLength={80} placeholder="Diesel tank" onChange={(e) => setV({ ...v, name: e.target.value })} /></Field>
        <Field label="Fuel" htmlFor={`tank-type-${id}`}>
          <Select id={`tank-type-${id}`} value={v.fuelType} onChange={(e) => setV({ ...v, fuelType: e.target.value as TankValue["fuelType"] })}>
            <option value="diesel">Diesel</option><option value="gasoline">Gasoline</option>
          </Select>
        </Field>
        <Field label="Capacity (gallons)" htmlFor={`tank-cap-${id}`}><Input id={`tank-cap-${id}`} value={v.capacity} inputMode="decimal" placeholder="4000" onChange={(e) => setV({ ...v, capacity: e.target.value })} /></Field>
        <Field label="Where it is" htmlFor={`tank-loc-${id}`} hint={locations.length ? "Optional" : "Add your yard in Fleet, Locations and hours to choose it here."}>
          <Select id={`tank-loc-${id}`} value={v.locationId} onChange={(e) => setV({ ...v, locationId: e.target.value })}>
            <option value="">Not set</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </Select>
        </Field>
      </div>
      {initial && (
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!v.active} onChange={(e) => setV({ ...v, active: !e.target.checked })} /> No longer in use (drivers stop seeing it; its history stays)</label>
      )}
      <Button type="submit" loading={busy}>{initial ? "Save tank" : "Add tank"}</Button>
    </form>
  );
}

/** A supplier delivery into a tank (Costs and profit): date, gallons, price per gallon or total, supplier, invoice photo. */
export function DeliveryForm({ tanks, today }: { tanks: Option[]; today: string }) {
  const { busy, error, run } = useRun();
  const blank = { tankId: tanks[0]?.id ?? "", day: today, time: "", gallons: "", priceKind: "per_gallon" as "per_gallon" | "total", price: "", supplier: "", invoiceRef: "" };
  const [v, setV] = useState(blank);
  const [file, setFile] = useState<File | null>(null);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((s) => ({ ...s, [k]: e.target.value }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        run(async () => {
          const r = await recordDelivery(v);
          if (!r.ok || !file) return r;
          const sent = await uploadPhoto("delivery", r.data.id, file);
          return sent ? { ok: true as const, message: "Delivery recorded with its invoice photo." } : { ok: true as const, message: "Delivery recorded. The invoice photo could not be added; try it again from the list." };
        }, () => { setV({ ...blank, tankId: v.tankId }); setFile(null); });
      }}
      className="space-y-3" aria-label="Record a delivery" noValidate
    >
      <FormError message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        {tanks.length > 1 && <Field label="Tank" htmlFor="del-tank"><Select id="del-tank" value={v.tankId} onChange={set("tankId")}>{tanks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select></Field>}
        <Field label="Delivered on" htmlFor="del-day"><DateInput id="del-day" value={v.day} max={today} onChange={set("day")} /></Field>
        <Field label="Time" htmlFor="del-time" hint="Optional, for the tank check"><Input id="del-time" type="time" value={v.time} onChange={set("time")} /></Field>
        <Field label="Gallons delivered" htmlFor="del-gal"><Input id="del-gal" value={v.gallons} inputMode="decimal" placeholder="3000" onChange={set("gallons")} /></Field>
        <Field label="Price as" htmlFor="del-kind">
          <Select id="del-kind" value={v.priceKind} onChange={set("priceKind")}><option value="per_gallon">Price per gallon</option><option value="total">Invoice total</option></Select>
        </Field>
        <Field label={v.priceKind === "per_gallon" ? "Price per gallon ($)" : "Invoice total ($)"} htmlFor="del-price">
          <Input id="del-price" value={v.price} inputMode="decimal" placeholder={v.priceKind === "per_gallon" ? "3.459" : "9,875.40"} onChange={set("price")} />
        </Field>
        <Field label="Supplier" htmlFor="del-supplier" hint="Optional"><Input id="del-supplier" value={v.supplier} maxLength={120} onChange={set("supplier")} /></Field>
        <Field label="Invoice #" htmlFor="del-invoice" hint="Optional"><Input id="del-invoice" value={v.invoiceRef} maxLength={80} onChange={set("invoiceRef")} /></Field>
        <Field label="Invoice photo" htmlFor="del-photo" hint="Optional">
          <Input id="del-photo" type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
      </div>
      <Button type="submit" loading={busy} disabled={!v.tankId}>Record delivery</Button>
    </form>
  );
}

/** The office adds a fill someone forgot to record (fleet.edit). */
export function OfficeFillForm({ tanks, trucks, drivers, today }: { tanks: Option[]; trucks: Option[]; drivers: Option[]; today: string }) {
  const { busy, error, run, setError } = useRun();
  const blank = { tankId: tanks[0]?.id ?? "", truckId: trucks[0]?.id ?? "", driverId: "", day: today, time: "", gallons: "", odometer: "" };
  const [v, setV] = useState(blank);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((s) => ({ ...s, [k]: e.target.value }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v.day)) return setError("Enter the day of the fill.");
        // The day and time are read in the company's time zone by the database; without a time: now for today, else noon.
        run(() => recordYardFill({ tankId: v.tankId, truckId: v.truckId, driverId: v.driverId, gallons: v.gallons, odometer: v.odometer, day: v.day, time: v.time }), () => setV({ ...blank, tankId: v.tankId }));
      }}
      className="space-y-3" aria-label="Add a fill" noValidate
    >
      <FormError message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        {tanks.length > 1 && <Field label="Tank" htmlFor="fill-tank"><Select id="fill-tank" value={v.tankId} onChange={set("tankId")}>{tanks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select></Field>}
        <Field label="Truck" htmlFor="fill-truck"><Select id="fill-truck" value={v.truckId} onChange={set("truckId")}>{trucks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select></Field>
        <Field label="Driver" htmlFor="fill-driver" hint="Optional">
          <Select id="fill-driver" value={v.driverId} onChange={set("driverId")}><option value="">Not recorded</option>{drivers.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}</Select>
        </Field>
        <Field label="Day" htmlFor="fill-day"><DateInput id="fill-day" value={v.day} max={today} onChange={set("day")} /></Field>
        <Field label="Time" htmlFor="fill-time" hint="Optional"><Input id="fill-time" type="time" value={v.time} onChange={set("time")} /></Field>
        <Field label="Gallons" htmlFor="fill-gal"><Input id="fill-gal" value={v.gallons} inputMode="decimal" placeholder="84.6" onChange={set("gallons")} /></Field>
        <Field label="Odometer" htmlFor="fill-odo" hint="Optional"><Input id="fill-odo" value={v.odometer} inputMode="numeric" onChange={set("odometer")} /></Field>
      </div>
      <Button type="submit" loading={busy} disabled={!v.tankId || !v.truckId}>Add fill</Button>
    </form>
  );
}

/** Correct a fill (fleet.edit): tank, truck, gallons, odometer, with the reason kept. */
export function CorrectFillForm({ fill, tanks, trucks }: { fill: { id: string; tankId: string; truckId: string; gallons: number; odometer: number | null }; tanks: Option[]; trucks: Option[] }) {
  const { busy, error, run } = useRun();
  const [v, setV] = useState({ tankId: fill.tankId, truckId: fill.truckId, gallons: String(fill.gallons), odometer: fill.odometer === null ? "" : String(fill.odometer), reason: "" });
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((s) => ({ ...s, [k]: e.target.value }));
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-semibold text-brand-fg">Correct</summary>
      <form onSubmit={(e) => { e.preventDefault(); run(() => correctYardFill({ id: fill.id, ...v })); }} className="mt-2 space-y-2" aria-label="Correct this fill" noValidate>
        <FormError message={error} />
        <div className="grid gap-2 sm:grid-cols-4">
          <Select aria-label="Tank" value={v.tankId} onChange={set("tankId")}>{tanks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select>
          <Select aria-label="Truck" value={v.truckId} onChange={set("truckId")}>{trucks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select>
          <Input aria-label="Gallons" value={v.gallons} inputMode="decimal" onChange={set("gallons")} />
          <Input aria-label="Odometer" value={v.odometer} inputMode="numeric" placeholder="Odometer" onChange={set("odometer")} />
        </div>
        <Input aria-label="Why it is corrected" value={v.reason} maxLength={300} placeholder="Why (kept with the fill)" onChange={set("reason")} />
        <Button type="submit" size="sm" loading={busy}>Save correction</Button>
      </form>
    </details>
  );
}

/** A tank reading for the weekly check (fleet.edit or Costs and profit): gallons, or a percent of the tank. */
export function ReadingForm({ tanks, today }: { tanks: Array<Option & { capacity: number }>; today: string }) {
  const { busy, error, run } = useRun();
  const blank = { tankId: tanks[0]?.id ?? "", day: today, time: "", kind: "gallons" as "gallons" | "percent", value: "", note: "" };
  const [v, setV] = useState(blank);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((s) => ({ ...s, [k]: e.target.value }));
  const cap = tanks.find((t) => t.id === v.tankId)?.capacity ?? null;
  const pct = Number(v.value.replace(/[,\s%]/g, ""));
  return (
    <form onSubmit={(e) => { e.preventDefault(); run(() => recordReading(v), () => setV({ ...blank, tankId: v.tankId })); }} className="space-y-3" aria-label="Record a tank reading" noValidate>
      <FormError message={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        {tanks.length > 1 && <Field label="Tank" htmlFor="read-tank"><Select id="read-tank" value={v.tankId} onChange={set("tankId")}>{tanks.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select></Field>}
        <Field label="Day" htmlFor="read-day"><DateInput id="read-day" value={v.day} max={today} onChange={set("day")} /></Field>
        <Field label="Time" htmlFor="read-time" hint="Optional (now when today)"><Input id="read-time" type="time" value={v.time} onChange={set("time")} /></Field>
        <Field label="Reading as" htmlFor="read-kind">
          <Select id="read-kind" value={v.kind} onChange={set("kind")}><option value="gallons">Gallons in the tank</option><option value="percent">Percent full</option></Select>
        </Field>
        <Field
          label={v.kind === "gallons" ? "Gallons" : "Percent full"}
          htmlFor="read-value"
          hint={v.kind === "percent" && cap !== null && Number.isFinite(pct) && v.value.trim() ? `About ${Math.round((cap * pct) / 10) / 10} gal of ${cap.toLocaleString("en-US")}` : v.kind === "gallons" ? "From the gauge or the stick chart" : undefined}
        >
          <Input id="read-value" value={v.value} inputMode="decimal" placeholder={v.kind === "gallons" ? "2140" : "55"} onChange={set("value")} />
        </Field>
        <Field label="Note" htmlFor="read-note" hint="Optional"><Input id="read-note" value={v.note} maxLength={300} onChange={set("note")} /></Field>
      </div>
      <Button type="submit" loading={busy} disabled={!v.tankId}>Save reading</Button>
    </form>
  );
}

/** The company's tank check threshold (Costs and profit): empty means the gap is only shown. */
export function ThresholdForm({ current }: { current: number | null }) {
  const { busy, error, run } = useRun();
  const [value, setValue] = useState(current === null ? "" : String(current));
  return (
    <form onSubmit={(e) => { e.preventDefault(); run(() => setGapThreshold(value)); }} className="flex flex-wrap items-end gap-3" aria-label="Tank check threshold" noValidate>
      <Field label="Put a gap on Fuel to check when it is more than (gallons)" htmlFor="gap-gal" hint="Leave empty to only show the gap.">
        <Input id="gap-gal" value={value} inputMode="decimal" placeholder="50" className="w-32" onChange={(e) => setValue(e.target.value)} />
      </Field>
      <Button type="submit" variant="secondary" loading={busy}>Save</Button>
      <FormError message={error} />
    </form>
  );
}

/** OK or Needs follow-up, with a note (Costs and profit). Never an accusation: what is wrong is for a person to find. */
export function ReviewForm({ readingId, status }: { readingId: string; status: "open" | "follow_up" | "ok" }) {
  const { busy, error, run } = useRun();
  const [note, setNote] = useState("");
  if (status === "ok") return null;
  return (
    <div className="space-y-2">
      <FormError message={error} />
      <label htmlFor={`note-${readingId}`} className="sr-only">Note</label>
      <Textarea id={`note-${readingId}`} rows={2} value={note} maxLength={500} placeholder="Note (what was found, or what will be checked)" onChange={(e) => setNote(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" loading={busy} onClick={() => run(() => reviewCheck(readingId, "ok", note))}>Mark OK</Button>
        <Button size="sm" variant="secondary" loading={busy} onClick={() => run(() => reviewCheck(readingId, "follow_up", note))}>Needs follow-up</Button>
      </div>
    </div>
  );
}

/** A truck's fuel (fleet.edit): diesel or gasoline. Its fuel price uses receipts and yard fills of that fuel only. */
export function TruckFuelSelect({ truckId, unit, value }: { truckId: string; unit: string; value: "diesel" | "gasoline" }) {
  const { busy, error, run } = useRun();
  return (
    <span className="inline-flex items-center gap-2">
      <label htmlFor={`fuel-${truckId}`} className="sr-only">Fuel for truck {unit}</label>
      <Select id={`fuel-${truckId}`} defaultValue={value} disabled={busy} className="w-36" onChange={(e) => run(() => setTruckFuelType(truckId, e.target.value))}>
        <option value="diesel">Diesel</option><option value="gasoline">Gasoline</option>
      </Select>
      {error && <span role="alert" className="text-sm text-critical">{error}</span>}
    </span>
  );
}

/** Void a delivery, fill or reading with the reason kept. */
export function VoidYardButton({ kind, id }: { kind: "delivery" | "fill" | "reading"; id: string }) {
  const { busy, run } = useRun();
  return (
    <Button
      type="button" size="sm" variant="ghost" loading={busy}
      onClick={() => {
        const reason = window.prompt("Why is this entry wrong? (kept with the record)");
        if (!reason?.trim()) return;
        run(() => (kind === "delivery" ? voidDelivery(id, reason) : kind === "fill" ? voidYardFill(id, reason) : voidReading(id, reason)));
      }}
    >
      Void
    </Button>
  );
}

/** Add the missing photo to a delivery or fill. */
export function AddPhotoButton({ kind, id }: { kind: "fill" | "delivery"; id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <label className="cursor-pointer text-sm font-semibold text-brand-fg hover:underline">
      {busy ? "Adding…" : kind === "delivery" ? "Add invoice photo" : "Add meter photo"}
      <input
        type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" disabled={busy}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          setBusy(true);
          const ok = await uploadPhoto(kind, id, file);
          setBusy(false);
          if (ok) { toast.success("Photo added."); router.refresh(); } else toast.error("The photo could not be added. Try again.");
        }}
      />
    </label>
  );
}
