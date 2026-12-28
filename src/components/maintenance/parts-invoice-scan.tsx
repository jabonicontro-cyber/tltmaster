"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Camera, CheckCircle2, Keyboard, Loader2, Plus, Sparkles, Trash2 } from "lucide-react";
import { submitPartsInvoice, type SubmitResult } from "@/app/(app)/maintenance/parts/invoice-actions";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClasses } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DateInput } from "@/components/ui/date-input";
import { Field, FormError, Input, Select, describedBy } from "@/components/ui/form";
import { Notice } from "@/components/ui/states";
import { toast } from "@/components/ui/toaster";
import type { ReadLine, ReadPrices, SplitReading } from "@/lib/ai/parts-invoice-reading";
import { cn } from "@/lib/cn";
import { toJpeg } from "@/lib/files/to-jpeg";
import { DISPOSITION_LABEL, draftErrors, emptyLine, linesFromReading, submitPayload, type DraftLine, type Disposition } from "@/lib/maintenance/parts-invoice";
import { takePhoto, useNativeApp } from "@/lib/native";
import type { ScanOptions } from "@/server/data/parts-invoices";

// PINV1 "Scan invoice" (owner decisions 2026-12): photograph a supplier's parts invoice, check the lines Taviron read
// (or type them), choose where each part goes, and save them into parts. One main action per step: take the photo,
// then Save to parts. Prices are shown and entered only by people who see maintenance costs (`canCosts`); for everyone
// else the prices wait for a cost holder's price check and the screen says so. Nothing is saved before Save.

type Step = "start" | "reading" | "review" | "saved";
type ReadAnswer =
  | { ai: "read"; simulated: boolean; reading: SplitReading; prices?: ReadPrices; readingId?: string | null }
  | { ai: "off" }
  | { ai: "failed"; message: string };

const IMAGES = "image/jpeg,image/png,image/webp,image/*";
let counter = 0;
const newKey = () => `l${Date.now().toString(36)}${(counter++).toString(36)}`;

async function aiReady(): Promise<{ ready: boolean; simulated: boolean }> {
  try {
    const r = await fetch("/maintenance/parts/scan/read", { method: "GET", cache: "no-store" });
    if (!r.ok) return { ready: false, simulated: false };
    const j = (await r.json()) as { ready?: unknown; simulated?: unknown };
    return { ready: Boolean(j.ready), simulated: Boolean(j.simulated) };
  } catch {
    return { ready: false, simulated: false };
  }
}

async function readPhoto(blob: Blob): Promise<ReadAnswer> {
  const body = new FormData();
  body.set("file", new File([blob], "invoice.jpg", { type: blob.type || "image/jpeg" }));
  try {
    const res = await fetch("/maintenance/parts/scan/read", { method: "POST", body });
    const json = (await res.json().catch(() => ({}))) as Partial<ReadAnswer> & { error?: string; message?: string };
    if (res.ok && json.ai === "read" && "reading" in json && json.reading) return json as ReadAnswer;
    if (res.ok && json.ai === "off") return { ai: "off" };
    return { ai: "failed", message: json.message ?? json.error ?? "The photo could not be read. Type the lines from the paper invoice." };
  } catch {
    return { ai: "failed", message: "No connection, so the photo was not read. Type the lines from the paper invoice." };
  }
}

export function PartsInvoiceScan({ options, canCosts }: { options: ScanOptions; canCosts: boolean }) {
  const router = useRouter();
  const native = useNativeApp();
  const [step, setStep] = useState<Step>("start");
  const [ready, setReady] = useState<{ ready: boolean; simulated: boolean } | null>(null);
  const [photo, setPhoto] = useState<{ blob: Blob; preview: string } | null>(null);
  const [answer, setAnswer] = useState<ReadAnswer | null>(null);
  const [submissionKey, setSubmissionKey] = useState(() => crypto.randomUUID());
  const [supplier, setSupplier] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [baseId, setBaseId] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [tax, setTax] = useState("");
  const [total, setTotal] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [saved, setSaved] = useState<(SubmitResult & { photo: "none" | "sending" | "attached" | "failed"; photoMessage?: string }) | null>(null);
  const topRef = useRef<HTMLDivElement>(null);

  useEffect(() => { void aiReady().then(setReady); }, []);
  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.preview); }, [photo]);

  function startReview(a: ReadAnswer | null) {
    setAnswer(a);
    if (a?.ai === "read") {
      setSupplier(a.reading.supplier ?? "");
      setInvoiceNumber(a.reading.invoice_number ?? "");
      setInvoiceDate(a.reading.invoice_date ?? "");
      const read: ReadLine[] = a.reading.lines;
      setLines(read.length ? linesFromReading(read, options.parts, canCosts ? a.prices ?? null : null, () => newKey()) : [emptyLine(newKey())]);
      if (canCosts && a.prices) {
        setTax(a.prices.tax_cents === null ? "" : (a.prices.tax_cents / 100).toFixed(2));
        setTotal(a.prices.total_cents === null ? "" : (a.prices.total_cents / 100).toFixed(2));
      }
    } else setLines([emptyLine(newKey())]);
    if (options.bases.length === 1) setBaseId(options.bases[0].id);
    setStep("review");
  }

  async function takeInvoicePhoto(file: Blob) {
    setPhotoError(null);
    let blob: Blob;
    try {
      // Smaller, and without the photo's location data, before anything is sent.
      blob = await toJpeg(file);
    } catch {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) { setPhotoError("This photo is in a format that cannot be read here. Use a JPEG, PNG or WebP photo."); return; }
      blob = file;
    }
    setPhoto({ blob, preview: URL.createObjectURL(blob) });
    const r = ready ?? (await aiReady());
    if (!r.ready) { startReview({ ai: "off" }); return; }
    setStep("reading");
    startReview(await readPhoto(blob));
  }

  async function camera() {
    const r = await takePhoto();
    if (r.status === "photo") await takeInvoicePhoto(r.file);
    else if (r.status === "failed") setPhotoError(r.message);
    else if (r.status === "unavailable") document.getElementById("invoice-photo")?.click();
  }

  const update = (key: string, patch: Partial<DraftLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  async function save() {
    const e = draftErrors({ supplier, lines }, canCosts);
    setErrors(e);
    setFormError(null);
    if (Object.keys(e).length) {
      setFormError("Check the fields marked below.");
      topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    setSending(true);
    const source = answer?.ai === "read" ? (answer.simulated ? "sample_reading" : "ai_reading") : "typed";
    const readingId = answer?.ai === "read" ? answer.readingId ?? null : null;
    const res = await submitPartsInvoice(submitPayload({ submissionKey, supplier, invoiceNumber, invoiceDate, baseId, note: "", source, readingId, lines, tax, total }, canCosts));
    setSending(false);
    if (!res.ok) { setFormError(res.error); topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    toast.success(res.message ?? "Saved to parts.");
    setSaved({ ...res.data, photo: photo ? "sending" : "none" });
    setStep("saved");
    router.refresh();
    if (photo) {
      const body = new FormData();
      body.set("file", new File([photo.blob], "invoice.jpg", { type: photo.blob.type || "image/jpeg" }));
      try {
        const up = await fetch(`/maintenance/parts/invoices/${res.data.invoiceId}/photo`, { method: "POST", body });
        const j = (await up.json().catch(() => ({}))) as { error?: string };
        setSaved((s) => s && { ...s, photo: up.ok ? "attached" : "failed", photoMessage: j.error });
      } catch {
        setSaved((s) => s && { ...s, photo: "failed", photoMessage: "No connection." });
      }
    }
  }

  function again() {
    setStep("start");
    setPhoto(null);
    setAnswer(null);
    setSubmissionKey(crypto.randomUUID());
    setSupplier(""); setInvoiceNumber(""); setInvoiceDate(""); setTax(""); setTotal("");
    setLines([]); setErrors({}); setFormError(null); setSaved(null);
  }

  const photoButton = buttonClasses("primary", "lg", "min-h-14 w-full cursor-pointer justify-center text-lg sm:w-auto");

  if (step === "start") {
    return (
      <Card className="mx-auto max-w-2xl p-6 sm:p-8">
        <input id="invoice-photo" type="file" accept={IMAGES} {...(!native ? { capture: "environment" as const } : {})} className="sr-only" aria-label="Choose a photo of the invoice"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void takeInvoicePhoto(f); e.target.value = ""; }} />
        <h2 className="text-xl font-semibold text-ink">Add the parts from a supplier&apos;s invoice</h2>
        <ol className="mt-3 space-y-1.5 text-[15px] text-muted">
          <li>1. Take a photo of the paper invoice.</li>
          <li>2. {ready?.ready ? "Taviron reads the parts and quantities. Check each line." : "Type the parts and quantities from the invoice."}</li>
          <li>3. Choose where each part goes (into stock, on a truck, or for a work order), then save.</li>
        </ol>
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
          {native ? (
            <button type="button" onClick={() => void camera()} className={photoButton}><Camera className="size-6" aria-hidden /> Take a photo of the invoice</button>
          ) : (
            <label htmlFor="invoice-photo" className={photoButton}><Camera className="size-6" aria-hidden /> Take a photo of the invoice</label>
          )}
          <Button variant="ghost" icon={<Keyboard className="size-4" aria-hidden />} onClick={() => startReview(null)}>Type it in instead</Button>
        </div>
        {ready?.simulated && <p className="mt-4 text-sm text-muted">This is a demo company: the photo is not sent anywhere. Taviron fills in a sample invoice so you can see the steps.</p>}
        {ready && !ready.ready && <p className="mt-4 text-sm text-muted">Photo reading is not turned on for your company, so you type the lines. The photo is still kept with the invoice.</p>}
        {photoError && <p role="alert" className="mt-3 text-sm font-semibold text-critical">{photoError}</p>}
      </Card>
    );
  }

  if (step === "reading") {
    return (
      <Card className="mx-auto max-w-2xl p-8 text-center">
        <Loader2 className="mx-auto size-8 animate-spin text-brand-fg" aria-hidden />
        <p className="mt-3 text-lg font-semibold text-ink" role="status">Reading the invoice…</p>
        <p className="mt-1 text-sm text-muted">This takes a few seconds. You check every line before anything is saved.</p>
      </Card>
    );
  }

  if (step === "saved" && saved) {
    return (
      <Card className="mx-auto max-w-2xl p-6 sm:p-8">
        <div className="flex items-start gap-3">
          <CheckCircle2 className="mt-0.5 size-7 shrink-0 text-green-700" aria-hidden />
          <div>
            <h2 className="text-xl font-semibold text-ink" role="status">Saved to parts</h2>
            <p className="mt-1 text-[15px] text-muted">
              {saved.lines} {saved.lines === 1 ? "line was" : "lines were"} added.{" "}
              {saved.status === "complete" ? "The prices are saved too." : canCosts ? "Some prices are missing: the invoice is on Invoices to price-check." : "Someone who handles costs will check the prices."}
            </p>
            {saved.photo === "sending" && <p className="mt-2 text-sm text-muted">Saving the photo with the invoice…</p>}
            {saved.photo === "attached" && <p className="mt-2 text-sm text-muted">The photo is kept with the invoice{canCosts ? "" : " for the price check"}.</p>}
            {saved.photo === "failed" && <p role="alert" className="mt-2 text-sm font-semibold text-critical">The photo was not saved{saved.photoMessage ? `: ${saved.photoMessage}` : "."} The lines are saved.</p>}
          </div>
        </div>
        <div className="mt-6 flex flex-wrap gap-2">
          <Button size="lg" icon={<Camera className="size-5" aria-hidden />} onClick={again}>Scan another invoice</Button>
          <Link href={`/maintenance/parts/invoices/${saved.invoiceId}`} className={buttonClasses("secondary", "lg")}>See the invoice</Link>
        </div>
      </Card>
    );
  }

  const read = answer?.ai === "read" ? answer : null;
  return (
    <div ref={topRef} className="mx-auto max-w-4xl scroll-mt-20 space-y-4" data-testid="invoice-review">
      {read && (
        <Notice title={read.simulated ? "Sample reading (demo)" : "Read from the photo by AI"}>
          {read.simulated ? "This demo filled in a fictional invoice. Nothing was sent anywhere. " : "Check every line against the paper invoice. "}
          {canCosts ? "Fix anything that is wrong before you save." : "Prices are not shown here: someone who handles costs checks them after you save."}
        </Notice>
      )}
      {answer?.ai === "failed" && <Notice tone="warning" title="The photo could not be read">{answer.message}</Notice>}
      {answer?.ai === "off" && photo && <Notice title="Type the lines">Photo reading is not turned on, so type the parts from the invoice. The photo is kept with the invoice.</Notice>}
      {!canCosts && !read && <p className="text-sm text-muted">You enter the parts and quantities. Someone who handles costs adds the prices afterwards.</p>}
      <FormError message={formError} />

      <Card className="p-5 sm:p-6">
        <div className="flex flex-col gap-5 sm:flex-row">
          {photo && (
            // eslint-disable-next-line @next/next/no-img-element -- a local preview (blob URL) of the person's own photo
            <img src={photo.preview} alt="Your photo of the invoice" className="h-40 w-full rounded-control border border-line object-contain sm:h-44 sm:w-36" />
          )}
          <div className="grid flex-1 gap-4 sm:grid-cols-2">
            <Field label="Who the invoice is from" htmlFor="inv-supplier" required error={errors.supplier} className="sm:col-span-2">
              <Input id="inv-supplier" value={supplier} maxLength={120} onChange={(e) => setSupplier(e.target.value)} placeholder="Supplier name" {...describedBy("inv-supplier", errors.supplier)} />
            </Field>
            <Field label="Invoice number" htmlFor="inv-number" hint="So the same invoice is not entered twice.">
              <Input id="inv-number" value={invoiceNumber} maxLength={60} onChange={(e) => setInvoiceNumber(e.target.value)} {...describedBy("inv-number", undefined, true)} />
            </Field>
            <Field label="Invoice date" htmlFor="inv-date">
              <DateInput id="inv-date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
            </Field>
            {options.bases.length > 1 && (
              <Field label="Base" htmlFor="inv-base" className="sm:col-span-2">
                <Select id="inv-base" value={baseId} onChange={(e) => setBaseId(e.target.value)}>
                  <option value="">No particular base</option>
                  {options.bases.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </Select>
              </Field>
            )}
          </div>
        </div>
      </Card>

      <section aria-labelledby="inv-lines" className="space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="inv-lines" className="text-lg font-semibold text-ink">Parts on the invoice</h2>
          <span className="text-sm text-muted">{lines.length} {lines.length === 1 ? "line" : "lines"}</span>
        </div>
        {errors.lines && <p role="alert" className="text-sm text-red-700">{errors.lines}</p>}
        <ol className="space-y-3" aria-label="Invoice lines">
          {lines.map((l, i) => (
            <LineCard key={l.key} line={l} index={i} options={options} canCosts={canCosts} errors={errors} read={Boolean(read && l.readingLine !== null)}
              onChange={(patch) => update(l.key, patch)} onRemove={lines.length > 1 ? () => setLines((ls) => ls.filter((x) => x.key !== l.key)) : undefined} />
          ))}
        </ol>
        <Button variant="secondary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setLines((ls) => [...ls, emptyLine(newKey())])} disabled={lines.length >= 60}>Add a line</Button>
      </section>

      {canCosts && (
        <Card className="p-5 sm:p-6">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Sales tax ($)" htmlFor="inv-tax"><Input id="inv-tax" inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} placeholder="0.00" /></Field>
            <Field label="Invoice total ($)" htmlFor="inv-total"><Input id="inv-total" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} placeholder="0.00" /></Field>
          </div>
        </Card>
      )}

      <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
        <Button variant="ghost" onClick={again} disabled={sending}>Start over</Button>
        <Button size="lg" onClick={() => void save()} loading={sending} disabled={sending} className="min-h-12 sm:min-w-52">Save to parts</Button>
      </div>
    </div>
  );
}

function LineCard({ line: l, index, options, canCosts, errors, read, onChange, onRemove }: {
  line: DraftLine; index: number; options: ScanOptions; canCosts: boolean; errors: Record<string, string>; read: boolean;
  onChange: (patch: Partial<DraftLine>) => void; onRemove?: () => void;
}) {
  const id = (f: string) => `ln-${l.key}-${f}`;
  const err = (f: string) => errors[`line-${l.key}-${f}`];
  const part = options.parts.find((p) => p.id === l.partId);
  return (
    <li className="rounded-panel border border-line/70 bg-card p-4 shadow-card sm:p-5" aria-label={`Line ${index + 1}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-semibold text-ink">
          Line {index + 1}
          {read && <Badge tone="brand"><Sparkles className="size-3" aria-hidden /> Read from photo</Badge>}
        </span>
        {onRemove && <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" aria-hidden />} onClick={onRemove} aria-label={`Remove line ${index + 1}`}>Remove</Button>}
      </div>
      {l.description && <p className="mb-3 text-sm text-muted">On the invoice: <span className="text-ink">{l.description}</span></p>}
      <div className="grid gap-4 sm:grid-cols-6">
        <Field label="Part" htmlFor={id("part")} className="sm:col-span-4">
          <Select id={id("part")} value={l.partId} onChange={(e) => onChange({ partId: e.target.value })}>
            <option value="">New part (not on your list yet)</option>
            {options.parts.map((p) => <option key={p.id} value={p.id}>{p.name}{p.part_number ? ` (${p.part_number})` : ""}</option>)}
          </Select>
        </Field>
        <Field label={`How many${part ? ` (${part.unit})` : ""}`} htmlFor={id("quantity")} required error={err("quantity")} className="sm:col-span-2">
          <Input id={id("quantity")} inputMode="decimal" value={l.quantity} onChange={(e) => onChange({ quantity: e.target.value })} {...describedBy(id("quantity"), err("quantity"))} />
        </Field>
        {!l.partId && (
          <>
            <Field label="New part's name" htmlFor={id("name")} required error={err("name")} className="sm:col-span-4">
              <Input id={id("name")} value={l.name} maxLength={160} onChange={(e) => onChange({ name: e.target.value })} {...describedBy(id("name"), err("name"))} />
            </Field>
            <Field label="Part number" htmlFor={id("number")} className="sm:col-span-2">
              <Input id={id("number")} value={l.partNumber} maxLength={60} onChange={(e) => onChange({ partNumber: e.target.value })} />
            </Field>
          </>
        )}
      </div>
      <fieldset className="mt-4">
        <legend className="mb-1.5 text-sm font-medium text-ink">Where it goes</legend>
        <div className="grid gap-1 rounded-control bg-ink/[0.05] p-1 sm:flex sm:w-fit sm:rounded-full" role="radiogroup">
          {(Object.keys(DISPOSITION_LABEL) as Disposition[]).map((d) => (
            <label key={d} className={cn("flex h-10 cursor-pointer items-center justify-center rounded-control px-4 sm:rounded-full text-sm font-semibold whitespace-nowrap transition-colors pointer-coarse:h-11",
              l.disposition === d ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink")}>
              <input type="radio" name={id("disposition")} value={d} checked={l.disposition === d} onChange={() => onChange({ disposition: d })} className="sr-only" />
              <span className="pill-text">{DISPOSITION_LABEL[d]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {l.disposition === "truck" && (
        <Field label="Which truck" htmlFor={id("truck")} required error={err("truck")} className="mt-3 sm:max-w-sm" hint="Parts used straight on a truck cannot be put back into stock later. To be able to return them, choose a work order.">
          <Select id={id("truck")} value={l.truckId} onChange={(e) => onChange({ truckId: e.target.value })} {...describedBy(id("truck"), err("truck"), true)}>
            <option value="">Choose a truck</option>
            {options.trucks.map((t) => <option key={t.id} value={t.id}>{t.unit_number}</option>)}
          </Select>
        </Field>
      )}
      {l.disposition === "work_order" && (
        <Field label="Which work order" htmlFor={id("work_order")} required error={err("work_order")} className="mt-3 sm:max-w-lg">
          {options.workOrders.length === 0 ? (
            <p className="text-sm text-muted">There are no open work orders. Choose Into stock, or open a work order first.</p>
          ) : (
            <Select id={id("work_order")} value={l.workOrderId} onChange={(e) => onChange({ workOrderId: e.target.value })} {...describedBy(id("work_order"), err("work_order"))}>
              <option value="">Choose an open work order</option>
              {options.workOrders.map((w) => <option key={w.id} value={w.id}>{w.number} · {w.title}{w.truck_unit ? ` (truck ${w.truck_unit})` : ""}</option>)}
            </Select>
          )}
        </Field>
      )}
      {canCosts && (
        <Field label="Price each ($)" htmlFor={id("cost")} error={err("cost")} className="mt-3 sm:max-w-48">
          <Input id={id("cost")} inputMode="decimal" value={l.unitCost} onChange={(e) => onChange({ unitCost: e.target.value })} placeholder="0.00" {...describedBy(id("cost"), err("cost"))} />
        </Field>
      )}
    </li>
  );
}
