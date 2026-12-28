"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { confirmInvoicePrices } from "@/app/(app)/maintenance/parts/invoice-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, FormError, Input, describedBy } from "@/components/ui/form";
import { toast } from "@/components/ui/toaster";
import { centsFromText } from "@/lib/maintenance/parts-invoice";
import { formatCents } from "@/lib/money";
import type { InvoicePrice } from "@/server/data/parts-invoices";

// PINV1 "Invoices to price-check": a person with maintenance.costs compares each line with the invoice photo and confirms
// the prices. Prices read from the photo (AI or the demo's sample reading) are filled in and labelled until confirmed;
// nothing counts until Confirm prices. The sum of the lines and tax is computed here only to compare with the printed
// total.

export interface CheckLine { id: string; position: number; name: string; partNumber: string; unit: string; printed: string; quantity: number; where: string; price: InvoicePrice | null }

const dollars = (c: number | null | undefined) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));
const qty = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

export function InvoicePriceCheck({ invoiceId, hasPhoto, lines, totals }: { invoiceId: string; hasPhoto: boolean; lines: CheckLine[]; totals: InvoicePrice | null }) {
  const router = useRouter();
  const [cost, setCost] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, dollars(l.price?.unit_cost_cents)])));
  const [tax, setTax] = useState(dollars(totals?.tax_cents));
  const [total, setTotal] = useState(dollars(totals?.total_cents));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const suggested = lines.some((l) => l.price && !l.price.confirmed && l.price.source !== "entered");

  const sum = lines.reduce<number | null>((n, l) => { const c = centsFromText(cost[l.id] ?? ""); return n === null || c === null || c === undefined ? null : n + Math.round(c * l.quantity); }, 0);
  const taxCents = centsFromText(tax);
  const computed = sum === null ? null : sum + (typeof taxCents === "number" ? taxCents : 0);
  const printed = centsFromText(total);

  async function confirm() {
    const e: Record<string, string> = {};
    for (const l of lines) { const c = centsFromText(cost[l.id] ?? ""); if (c === null || c === undefined) e[l.id] = "Enter the price each (0 when it was free)."; }
    if (centsFromText(tax) === undefined) e.tax = "Enter the tax in dollars, or leave it empty.";
    if (centsFromText(total) === undefined) e.total = "Enter the total in dollars, or leave it empty.";
    setErrors(e);
    if (Object.keys(e).length) { setFormError("Check the fields marked below."); return; }
    setFormError(null);
    setSending(true);
    const res = await confirmInvoicePrices(invoiceId, {
      lines: lines.map((l) => ({ line_id: l.id, unit_cost_cents: centsFromText(cost[l.id]) as number })),
      tax_cents: centsFromText(tax) ?? null, total_cents: centsFromText(total) ?? null,
    });
    setSending(false);
    if (!res.ok) { setFormError(res.error); return; }
    toast.success(res.message ?? "Prices saved.");
    router.refresh();
  }

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_20rem]" data-testid="price-check">
      <Card>
        <CardHeader title="Check the prices" description={suggested ? "Prices marked “From the photo” were read from the invoice and are not saved until you confirm them." : "Enter the price each from the invoice."} />
        <div className="space-y-3 px-5 pb-5 sm:px-6">
          <FormError message={formError} />
          <ol className="divide-y divide-line border-y border-line" aria-label="Lines to price">
            {lines.map((l) => {
              const fromPhoto = l.price && !l.price.confirmed && l.price.source !== "entered";
              return (
                <li key={l.id} className="grid gap-3 py-3 sm:grid-cols-[1fr_10rem] sm:items-end">
                  <div>
                    <p className="font-medium text-ink">{l.name}{l.partNumber && <span className="ml-2 text-sm font-normal text-muted tabular">{l.partNumber}</span>}</p>
                    <p className="text-sm text-muted"><span className="tabular">{qty(l.quantity)} {l.unit}</span> · {l.where}{l.printed ? ` · On the invoice: ${l.printed}` : ""}</p>
                    {fromPhoto && <Badge tone="brand" className="mt-1">{l.price!.source === "sample_reading" ? "From the photo (sample)" : "From the photo (AI)"}</Badge>}
                  </div>
                  <Field label={`Price each for line ${l.position}`} htmlFor={`pc-${l.id}`} error={errors[l.id]}>
                    <Input id={`pc-${l.id}`} inputMode="decimal" value={cost[l.id] ?? ""} onChange={(e) => setCost((c) => ({ ...c, [l.id]: e.target.value }))} placeholder="0.00" {...describedBy(`pc-${l.id}`, errors[l.id])} />
                  </Field>
                </li>
              );
            })}
          </ol>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Sales tax ($)" htmlFor="pc-tax" error={errors.tax}><Input id="pc-tax" inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} placeholder="0.00" {...describedBy("pc-tax", errors.tax)} /></Field>
            <Field label="Invoice total ($)" htmlFor="pc-total" error={errors.total}><Input id="pc-total" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} placeholder="0.00" {...describedBy("pc-total", errors.total)} /></Field>
          </div>
          {computed !== null && (
            <p className={typeof printed === "number" && printed !== computed ? "text-sm font-semibold text-amber-800" : "text-sm text-muted"} data-testid="price-sum">
              The lines and tax add up to {formatCents(computed)}{typeof printed === "number" && printed !== computed ? `, not the ${formatCents(printed)} total. Check the prices against the photo.` : "."}
            </p>
          )}
          <div className="flex justify-end pt-1">
            <Button size="lg" onClick={() => void confirm()} loading={sending} disabled={sending}>Confirm prices</Button>
          </div>
        </div>
      </Card>
      <Card className="h-fit p-4">
        {hasPhoto ? (
          <a href={`/maintenance/parts/invoices/${invoiceId}/photo`} target="_blank" rel="noreferrer" className="block">
            {/* eslint-disable-next-line @next/next/no-img-element -- a private photo behind a one-minute signed link */}
            <img src={`/maintenance/parts/invoices/${invoiceId}/photo`} alt="Photo of the invoice" className="max-h-[32rem] w-full rounded-control border border-line object-contain" />
            <span className="mt-2 block text-sm font-semibold text-brand-fg">Open the photo full size</span>
          </a>
        ) : (
          <p className="text-sm text-muted">No photo was saved with this invoice. Check the prices against the paper invoice.</p>
        )}
      </Card>
    </div>
  );
}
