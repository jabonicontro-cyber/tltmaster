"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Plus, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { Field, FormError, Input, Select } from "@/components/ui/form";
import { cn } from "@/lib/cn";
import { formatDate } from "@/lib/dates";
import { WEEKDAYS, planLabel, truckRows, truckStarts, weekdayName } from "@/lib/orders/standing-jobs";
import { saveStandingJob } from "@/app/(app)/orders/standing-actions";

export interface StandingJobFormValues {
  id?: string;
  editSeq?: number;
  name: string;
  sourceOrderId: string;
  weekdays: number[];
  jobType: "loads" | "truck_day";
  loadsPerDay: number | null;
  startTimes: string[];
  startDate: string;
  endDate: string;
  paused: boolean;
  skippedDates: string[];
}

/**
 * A standing job (RO1): the order copied each week, the days it runs, how it runs (a set number of loads, or trucks for
 * the day with their start times), and when it starts and ends. Days to skip and pausing are folded away until wanted.
 */
export function StandingJobForm({ initial, orders, fixedOrder, prepareDay, today }: {
  initial: StandingJobFormValues;
  orders: Array<{ id: string; label: string }>;
  /** Started from an order ("Make this a standing job"): shown, not chosen. */
  fixedOrder?: { id: string; label: string } | null;
  prepareDay: number;
  today: string;
}) {
  const router = useRouter();
  const [v, setV] = useState<StandingJobFormValues>(initial);
  const [rows, setRows] = useState(() => (initial.jobType === "truck_day" && initial.startTimes.length ? truckRows(initial.startTimes) : [{ trucks: 2, time: "07:00" }]));
  const [firstLoad, setFirstLoad] = useState(initial.jobType === "loads" ? initial.startTimes[0] ?? "" : "");
  const [skip, setSkip] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const set = <K extends keyof StandingJobFormValues>(k: K, value: StandingJobFormValues[K]) => setV((x) => ({ ...x, [k]: value }));
  const starts = v.jobType === "truck_day" ? truckStarts(rows) : firstLoad ? [firstLoad] : [];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErrors({});
    setFormError(null);
    if (!v.weekdays.length) { setErrors({ weekdays: "Choose at least one day." }); setFormError("Choose the days of the week it runs."); return; }
    setPending(true);
    const r = await saveStandingJob({
      id: v.id, expectedEditSeq: v.editSeq, name: v.name, sourceOrderId: v.sourceOrderId, weekdays: v.weekdays, jobType: v.jobType,
      loadsPerDay: v.jobType === "loads" ? v.loadsPerDay : null, startTimes: starts, startDate: v.startDate, endDate: v.endDate, paused: v.paused, skippedDates: v.skippedDates,
    }).finally(() => setPending(false));
    if (!r.ok) {
      setErrors(r.fieldErrors ?? {});
      setFormError(r.error);
      return;
    }
    toast.success(r.message ?? "Standing job saved.");
    router.push("/orders/standing");
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="space-y-6" noValidate data-guard-unsaved aria-label="Standing job">
      <FormError message={formError} />
      <section className="space-y-4">
        {fixedOrder ? (
          <div>
            <p className="text-sm font-semibold text-ink">Order copied each week</p>
            <p className="mt-0.5 text-sm text-muted">{fixedOrder.label}</p>
          </div>
        ) : (
          <Field label="Order copied each week" htmlFor="sj-order" required error={errors.sourceOrderId} hint="Its customer, job site, contact, instructions, materials and rates are copied. The PO is left empty. Quantities follow the loads a day (below).">
            <Select id="sj-order" value={v.sourceOrderId} onChange={(e) => set("sourceOrderId", e.target.value)}>
              <option value="">Choose an order…</option>
              {orders.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Name" htmlFor="sj-name" required error={errors.name} hint="What the office calls it, for example “Weekly gravel to Riverside”.">
          <Input id="sj-name" value={v.name} maxLength={120} onChange={(e) => set("name", e.target.value)} />
        </Field>
      </section>

      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-ink">Days it runs <span className="ml-0.5 text-brand-fg" aria-hidden>*</span></legend>
        <div className="flex flex-wrap gap-2">
          {WEEKDAYS.map((d) => {
            const on = v.weekdays.includes(d.value);
            return (
              <label key={d.value} className={cn("inline-flex h-10 min-w-14 cursor-pointer items-center justify-center rounded-full border px-3 text-sm font-semibold transition-colors", on ? "border-strong bg-strong text-white" : "border-line bg-card text-ink hover:bg-surface")}>
                <input type="checkbox" className="sr-only" checked={on} aria-label={d.long} onChange={() => set("weekdays", on ? v.weekdays.filter((x) => x !== d.value) : [...v.weekdays, d.value].sort())} />
                <span className="pill-text">{d.short}</span>
              </label>
            );
          })}
        </div>
        {errors.weekdays && <p className="text-sm text-red-700" role="alert">{errors.weekdays}</p>}
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-ink">How it runs</legend>
        <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
          <label className="flex min-h-10 items-center gap-2 text-sm"><input type="radio" name="sj-type" checked={v.jobType === "loads"} onChange={() => set("jobType", "loads")} className="size-4" /> A set number of loads</label>
          <label className="flex min-h-10 items-center gap-2 text-sm"><input type="radio" name="sj-type" checked={v.jobType === "truck_day"} onChange={() => set("jobType", "truck_day")} className="size-4" /> Trucks for the day</label>
        </div>
        {v.jobType === "loads" ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Loads a day" htmlFor="sj-loads" required error={errors.loadsPerDay} hint="Each day's order gets this many loads. Lines priced per load get this quantity; lines in tons or yards get loads a day times the tons or yards each load of the copied order carries (when all its loads carry the same). Otherwise the copied quantity stays, to check before confirming.">
              <Input id="sj-loads" type="number" inputMode="numeric" min={1} max={200} value={v.loadsPerDay ?? ""} onChange={(e) => set("loadsPerDay", e.target.value === "" ? null : Number(e.target.value))} />
            </Field>
            <Field label="First load at" htmlFor="sj-first" hint="Optional">
              <Input id="sj-first" type="time" value={firstLoad} onChange={(e) => setFirstLoad(e.target.value)} />
            </Field>
          </div>
        ) : (
          <div className="space-y-2">
            {rows.map((r, i) => (
              <div key={i} className="flex flex-wrap items-end gap-2">
                <Field label={i === 0 ? "Trucks" : `Trucks (${i + 1})`} htmlFor={`sj-trucks-${i}`}>
                  <Input id={`sj-trucks-${i}`} type="number" inputMode="numeric" min={1} max={50} className="w-24" value={r.trucks} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, trucks: Number(e.target.value) } : x)))} />
                </Field>
                <Field label={i === 0 ? "Start at" : `Start at (${i + 1})`} htmlFor={`sj-time-${i}`}>
                  <Input id={`sj-time-${i}`} type="time" value={r.time} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, time: e.target.value } : x)))} />
                </Field>
                {rows.length > 1 && (
                  <button type="button" className="mb-1 rounded-full p-2 text-muted hover:bg-surface hover:text-ink" aria-label={`Remove start time ${i + 1}`} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}><X className="size-4" /></button>
                )}
              </div>
            ))}
            <Button size="sm" variant="ghost" icon={<Plus className="size-4" />} onClick={() => setRows((rs) => [...rs, { trucks: 1, time: "08:00" }])}>Add another start time</Button>
            {errors.startTimes && <p className="text-sm text-red-700" role="alert">{errors.startTimes}</p>}
          </div>
        )}
        <p className="text-sm text-muted">Each day&apos;s draft says: {planLabel({ job_type: v.jobType, loads_per_day: v.loadsPerDay, start_times: starts }) || "nothing yet"}. When someone confirms it, the order is scheduled on its day with these {v.jobType === "truck_day" ? "trucks" : "loads"}, ready to assign.</p>
      </fieldset>

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="First day" htmlFor="sj-start" required error={errors.startDate}>
          <DateInput id="sj-start" value={v.startDate} onChange={(e) => set("startDate", e.target.value)} />
        </Field>
        <Field label="Last day" htmlFor="sj-end" error={errors.endDate} hint="Optional. Leave empty to keep it running.">
          <DateInput id="sj-end" min={v.startDate || undefined} value={v.endDate} onChange={(e) => set("endDate", e.target.value)} />
        </Field>
      </section>

      <details className="rounded-2xl border border-line/70 bg-surface/50 px-4 py-3" open={v.skippedDates.length > 0 || v.paused}>
        <summary className="cursor-pointer text-sm font-semibold text-ink">Skip days or pause</summary>
        <div className="mt-3 space-y-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Skip a day (a holiday, a shutdown)" htmlFor="sj-skip">
                <DateInput id="sj-skip" min={today} value={skip} onChange={(e) => setSkip(e.target.value)} />
              </Field>
              <Button variant="secondary" size="sm" className="mb-0.5" disabled={!skip} onClick={() => { if (skip && !v.skippedDates.includes(skip)) set("skippedDates", [...v.skippedDates, skip].sort()); setSkip(""); }}>Add</Button>
            </div>
            {v.skippedDates.length > 0 && (
              <ul className="flex flex-wrap gap-2" aria-label="Days skipped">
                {v.skippedDates.map((d) => (
                  <li key={d} className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-card pl-3 pr-1 text-sm">
                    <span className="pill-text">{formatDate(d)}</span>
                    <button type="button" className="rounded-full p-1 text-muted hover:text-ink" aria-label={`Do not skip ${formatDate(d)}`} onClick={() => set("skippedDates", v.skippedDates.filter((x) => x !== d))}><X className="size-3.5" /></button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {v.id && (
            <label className="flex min-h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={v.paused} onChange={(e) => set("paused", e.target.checked)} className="size-4" />
              Paused: prepare no drafts until it is resumed
            </label>
          )}
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" loading={pending}>{v.id ? "Save changes" : "Save standing job"}</Button>
        <p className="text-sm text-muted">Each {weekdayName(prepareDay)}, next week&apos;s orders are prepared as drafts for you to confirm.</p>
      </div>
    </form>
  );
}
