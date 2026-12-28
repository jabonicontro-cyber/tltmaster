// Scan a parts invoice (PINV1): the review screen's rules, shared by the form and the server action. Pure.
// The database checks everything again (parts_invoice_submit); these rules only give the person their answer where they
// are looking, before anything is sent.

import type { ReadLine, ReadPrices } from "@/lib/ai/parts-invoice-reading";

export type Disposition = "stock" | "truck" | "work_order";

export const DISPOSITION_LABEL: Record<Disposition, string> = {
  stock: "Into stock",
  truck: "Used on a truck",
  work_order: "For a work order",
};

export const STATUS_LABEL = { needs_price_check: "Waiting for prices", complete: "Priced" } as const;

export const SOURCE_LABEL = { typed: "Typed in", ai_reading: "Read from the photo (AI)", sample_reading: "Sample reading (demo)" } as const;

export interface PartChoice { id: string; part_number: string; name: string; unit: string }

/** One line on the review screen. `partId` "" means a new part (named by `name` and `partNumber`). */
export interface DraftLine {
  key: string;
  partId: string;
  name: string;
  partNumber: string;
  description: string;
  quantity: string;
  disposition: Disposition;
  truckId: string;
  workOrderId: string;
  /** Dollars as typed; only shown to and sent by people with maintenance.costs. */
  unitCost: string;
  /** The reading line this came from (0-based), so held prices can follow it. */
  readingLine: number | null;
}

const norm = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** The company's part for a read line: same part number (ignoring spaces, dashes and case); else none (a new part). */
export function matchPart(parts: readonly PartChoice[], partNumber: string | null): PartChoice | null {
  const n = partNumber ? norm(partNumber) : "";
  if (!n) return null;
  return parts.find((p) => p.part_number && norm(p.part_number) === n) ?? null;
}

const dollars = (cents: number | null | undefined) => (cents === null || cents === undefined ? "" : (cents / 100).toFixed(2));

export function emptyLine(key: string): DraftLine {
  return { key, partId: "", name: "", partNumber: "", description: "", quantity: "", disposition: "stock", truckId: "", workOrderId: "", unitCost: "", readingLine: null };
}

/** Review lines from a reading: matched to the company's parts, into stock by default, with prices when given. */
export function linesFromReading(read: readonly ReadLine[], parts: readonly PartChoice[], prices: ReadPrices | null, key: (i: number) => string): DraftLine[] {
  return read.map((l, i) => {
    const part = matchPart(parts, l.part_number);
    const price = prices?.lines.find((p) => p.line === l.line);
    return {
      ...emptyLine(key(i)),
      partId: part?.id ?? "",
      name: part ? "" : (l.description ?? "").slice(0, 160),
      partNumber: part ? "" : (l.part_number ?? "").slice(0, 60),
      description: [l.part_number, l.description].filter(Boolean).join(" ").slice(0, 200),
      quantity: l.quantity === null ? "" : String(Math.round(l.quantity * 100) / 100),
      unitCost: dollars(price?.unit_cost_cents),
      readingLine: l.line,
    };
  });
}

const QTY = /^\d{1,7}(\.\d{1,2})?$/;
const MONEY = /^\$?\s*(\d{1,3}(,\d{3})+|\d{1,9})(\.\d{1,2})?$/;

/** Cents from typed dollars ("$1,234.50" → 123450); null when empty; undefined when not a price. */
export function centsFromText(v: string): number | null | undefined {
  const t = v.trim();
  if (!t) return null;
  if (!MONEY.test(t)) return undefined;
  const [whole, frac = ""] = t.replace(/[$,\s]/g, "").split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/** Plain-words problems with the review screen, keyed by field ("supplier", "line-<key>-quantity", ...). */
export function draftErrors(d: { supplier: string; lines: readonly DraftLine[] }, withPrices: boolean): Record<string, string> {
  const e: Record<string, string> = {};
  if (!d.supplier.trim()) e.supplier = "Enter who the invoice is from.";
  if (d.lines.length === 0) e.lines = "Add at least one part line.";
  if (d.lines.length > 60) e.lines = "An invoice can have at most 60 lines. Enter the rest as a second invoice.";
  for (const l of d.lines) {
    if (!l.partId && !l.name.trim()) e[`line-${l.key}-name`] = "Enter the part's name, or choose one of your parts.";
    if (!QTY.test(l.quantity.trim()) || Number(l.quantity) <= 0) e[`line-${l.key}-quantity`] = "Enter how many came.";
    if (l.disposition === "truck" && !l.truckId) e[`line-${l.key}-truck`] = "Choose the truck.";
    if (l.disposition === "work_order" && !l.workOrderId) e[`line-${l.key}-work_order`] = "Choose the work order.";
    if (withPrices && centsFromText(l.unitCost) === undefined) e[`line-${l.key}-cost`] = "Enter the price in dollars, like 18.95.";
  }
  return e;
}

/**
 * The payload for parts_invoice_submit. Prices only when the person may enter them. No source label: the database works
 * it out from the held reading (`reading_id`), which is sent for everyone who scanned.
 */
export function submitPayload(d: {
  submissionKey: string; supplier: string; invoiceNumber: string; invoiceDate: string; baseId: string; note: string;
  readingId: string | null; lines: readonly DraftLine[]; tax: string; total: string;
}, withPrices: boolean) {
  return {
    submission_key: d.submissionKey,
    supplier: d.supplier.trim(),
    invoice_number: d.invoiceNumber.trim(),
    invoice_date: d.invoiceDate || null,
    base_id: d.baseId || null,
    note: d.note.trim(),
    reading_id: d.readingId,
    with_prices: withPrices,
    ...(withPrices ? { tax_cents: centsFromText(d.tax) ?? null, total_cents: centsFromText(d.total) ?? null } : {}),
    lines: d.lines.map((l) => ({
      ...(l.partId ? { part_id: l.partId } : { part_name: l.name.trim(), part_number: l.partNumber.trim() }),
      description: l.description.trim(),
      quantity: l.quantity.trim(),
      disposition: l.disposition,
      truck_id: l.disposition === "truck" ? l.truckId : null,
      work_order_id: l.disposition === "work_order" ? l.workOrderId : null,
      reading_line: l.readingLine,
      ...(withPrices ? { unit_cost_cents: centsFromText(l.unitCost) ?? null } : {}),
    })),
  };
}
