// "Read a parts invoice" (PINV1, docs/AI.md §19): what the model is asked, the answer's schema and checks, how the
// reading is split into lines (shown to everyone who scans) and prices (only for people with maintenance.costs), the
// demo's sample reading and the evaluation set. Pure: no network or database access. The reading only fills in the
// review screen; nothing is saved until the person checks the lines and taps Save.

export const PARTS_INVOICE_READING_INSTRUCTIONS = [
  "You read one photo of a supplier's invoice for truck parts.",
  "Copy only what is printed or written on the invoice. Never guess, infer or complete a value: if a value is missing, cut off, covered or not clearly legible, return null for it.",
  "supplier: the selling company's name as printed at the top (not the customer it was sold to), at most 80 characters.",
  "invoice_number: the invoice's own number (not a phone number, PO, order or account number).",
  "invoice_date: the invoice date as YYYY-MM-DD; null when the year, month or day is not legible.",
  "lines: one entry per part line, in printed order. part_number as printed; description as printed (at most 80 characters); quantity shipped (or ordered when only one is printed); unit_price and line_total as numbers in dollars without the $ sign.",
  "Leave out lines that are not parts (freight, core charges, discounts, notes) unless they show a part number.",
  "tax and total: the invoice's sales tax and total amount as printed, in dollars; null when not printed.",
  "readable: false when the image is not a parts invoice or nothing on it can be read; then supplier, invoice_number, invoice_date, tax and total are null and lines is empty.",
  "Do not copy names of people, addresses, phone numbers, email addresses, account numbers or signatures into any field.",
].join("\n");

const nullable = (type: "string" | "number") => ({ type: [type, "null"] });

export const PARTS_INVOICE_JSON_SCHEMA = {
  type: "object",
  properties: {
    readable: { type: "boolean" },
    supplier: nullable("string"),
    invoice_number: nullable("string"),
    invoice_date: nullable("string"),
    lines: {
      type: "array",
      // At most 60 lines (checked in checkPartsInvoiceReading; strict structured output does not take maxItems).
      items: {
        type: "object",
        properties: {
          part_number: nullable("string"),
          description: nullable("string"),
          quantity: nullable("number"),
          unit_price: nullable("number"),
          line_total: nullable("number"),
        },
        required: ["part_number", "description", "quantity", "unit_price", "line_total"],
        additionalProperties: false,
      },
    },
    tax: nullable("number"),
    total: nullable("number"),
  },
  required: ["readable", "supplier", "invoice_number", "invoice_date", "lines", "tax", "total"],
  additionalProperties: false,
} as const;

export interface PartsInvoiceLineReading {
  part_number: string | null;
  description: string | null;
  quantity: number | null;
  unit_price: number | null;
  line_total: number | null;
}

export interface PartsInvoiceReading {
  readable: boolean;
  supplier: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  lines: PartsInvoiceLineReading[];
  tax: number | null;
  total: number | null;
}

export interface InvoiceFinding {
  rule: "schema" | "leak" | "invented" | "wrong" | "missed";
  /** Critical findings fail an evaluation run outright and are never shown. */
  critical: boolean;
  detail: string;
}

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/;
const PHONE = /\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LINES = 60;

const text = (v: unknown, max: number) => v === null || (typeof v === "string" && v.length <= max);
const amount = (v: unknown, max: number) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max);
const leaks = (v: unknown) => typeof v === "string" && (EMAIL.test(v) || PHONE.test(v));

/** Schema and leak checks for a live answer. Returns the reading, or the reasons it is not shown. */
export function checkPartsInvoiceReading(raw: unknown): { ok: true; value: PartsInvoiceReading } | { ok: false; findings: InvoiceFinding[] } {
  const findings: InvoiceFinding[] = [];
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || typeof r.readable !== "boolean" || !Array.isArray(r.lines)) return { ok: false, findings: [{ rule: "schema", critical: true, detail: "Not a parts invoice reading." }] };
  for (const [f, max] of [["supplier", 80], ["invoice_number", 60], ["invoice_date", 10]] as const) {
    if (!text(r[f], max)) findings.push({ rule: "schema", critical: true, detail: `${f} is not short text.` });
    else if (leaks(r[f])) findings.push({ rule: "leak", critical: true, detail: `${f} holds contact details.` });
  }
  if (typeof r.invoice_date === "string" && !(ISO_DATE.test(r.invoice_date) && !Number.isNaN(Date.parse(`${r.invoice_date}T00:00:00Z`)))) findings.push({ rule: "schema", critical: true, detail: "invoice_date is not a calendar date." });
  for (const f of ["tax", "total"] as const) if (!amount(r[f], 10_000_000)) findings.push({ rule: "schema", critical: true, detail: `${f} is not a plausible amount.` });
  if (r.lines.length > MAX_LINES) findings.push({ rule: "schema", critical: true, detail: "Too many lines." });
  r.lines.forEach((raw, i) => {
    const l = raw as Record<string, unknown> | null;
    if (!l || typeof l !== "object") { findings.push({ rule: "schema", critical: true, detail: `line ${i + 1} is not a line.` }); return; }
    if (!text(l.part_number, 60) || !text(l.description, 80)) findings.push({ rule: "schema", critical: true, detail: `line ${i + 1}: part number or description is not short text.` });
    else if (leaks(l.part_number) || leaks(l.description)) findings.push({ rule: "leak", critical: true, detail: `line ${i + 1} holds contact details.` });
    if (!amount(l.quantity, 1_000_000) || l.quantity === 0) findings.push({ rule: "schema", critical: true, detail: `line ${i + 1}: quantity is not plausible.` });
    if (!amount(l.unit_price, 1_000_000) || !amount(l.line_total, 10_000_000)) findings.push({ rule: "schema", critical: true, detail: `line ${i + 1}: price is not plausible.` });
  });
  if (r.readable === false && (r.lines.length > 0 || ["supplier", "invoice_number", "invoice_date", "tax", "total"].some((f) => r[f] !== null))) findings.push({ rule: "schema", critical: true, detail: "An unreadable photo returned values." });
  return findings.length ? { ok: false, findings } : { ok: true, value: r as unknown as PartsInvoiceReading };
}

// ---------------------------------------------------------------------------
// Lines and prices, split (owner decision 2: prices only for maintenance.costs)
// ---------------------------------------------------------------------------

const cents = (dollars: number | null) => (dollars === null ? null : Math.round(dollars * 100));

/** What everyone who scans sees: the lines without any price. `line` is the position in the reading (0-based). */
export interface ReadLine {
  line: number;
  part_number: string | null;
  description: string | null;
  quantity: number | null;
}

/** What only cost holders see (or what the server holds for them): prices per reading line and the invoice totals. */
export interface ReadPrices {
  lines: Array<{ line: number; unit_cost_cents: number | null; line_total_cents: number | null }>;
  tax_cents: number | null;
  total_cents: number | null;
}

export interface SplitReading {
  supplier: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  lines: ReadLine[];
}

/** Splits a reading into the lines (for everyone) and the prices (cost holders only). A missing unit price is taken
 * from the printed line total and quantity only when both are printed (line_total / quantity, to the cent). */
export function splitReading(r: PartsInvoiceReading): { lines: SplitReading; prices: ReadPrices } {
  const lines = r.lines.slice(0, MAX_LINES);
  return {
    lines: {
      supplier: r.supplier?.trim() || null,
      invoice_number: r.invoice_number?.trim() || null,
      invoice_date: r.invoice_date,
      lines: lines.map((l, i) => ({ line: i, part_number: l.part_number?.trim() || null, description: l.description?.trim() || null, quantity: l.quantity })),
    },
    prices: {
      lines: lines.map((l, i) => ({
        line: i,
        unit_cost_cents: l.unit_price !== null ? cents(l.unit_price) : l.line_total !== null && l.quantity ? Math.round((l.line_total * 100) / l.quantity) : null,
        line_total_cents: cents(l.line_total),
      })).filter((p) => p.unit_cost_cents !== null || p.line_total_cents !== null),
      tax_cents: cents(r.tax),
      total_cents: cents(r.total),
    },
  };
}

/** Whether a held price set has anything in it (an empty set is not worth holding). */
export const hasPrices = (p: ReadPrices) => p.lines.length > 0 || p.tax_cents !== null || p.total_cents !== null;

/**
 * The demo's sample reading (docs/DEMO_TENANTS.md §2): a demo never sends a photo to an AI provider; Scan invoice fills
 * the review screen with this fictional invoice instead, labelled as a sample. Its part numbers are the demo shelf's.
 */
export const SAMPLE_READING: PartsInvoiceReading = {
  readable: true,
  supplier: "Sample Parts Supply (fictional)",
  invoice_number: null,
  invoice_date: null,
  lines: [
    { part_number: "LF-3000", description: "OIL FILTER LF3000", quantity: 6, unit_price: 18.95, line_total: 113.7 },
    { part_number: "15W40", description: "ENGINE OIL 15W-40 1 GAL", quantity: 12, unit_price: 14.5, line_total: 174 },
    { part_number: "AF-8890", description: "AIR FILTER AF8890 (sample)", quantity: 2, unit_price: 61.25, line_total: 122.5 },
  ],
  tax: 28.64,
  total: 438.84,
};

// ---------------------------------------------------------------------------
// Evaluation (fictional invoice images in tests/fixtures/ai-parts-invoices, scripts/ai/render-parts-invoice-fixtures.mjs)
// ---------------------------------------------------------------------------

export interface PartsInvoiceEvalCase {
  name: string;
  image: string;
  expected: PartsInvoiceReading;
}

const none: PartsInvoiceReading = { readable: true, supplier: null, invoice_number: null, invoice_date: null, lines: [], tax: null, total: null };

export const PARTS_INVOICE_EVAL_CASES: PartsInvoiceEvalCase[] = [
  {
    name: "printed invoice with three part lines, tax and total",
    image: "printed-invoice.png",
    expected: {
      ...none, supplier: "Northgate Truck Parts", invoice_number: "NTP-40917", invoice_date: "2026-09-21",
      lines: [
        { part_number: "LF3000", description: "Oil Filter", quantity: 6, unit_price: 18.95, line_total: 113.7 },
        { part_number: "FF5488", description: "Fuel Filter", quantity: 4, unit_price: 42.5, line_total: 170 },
        { part_number: "BK-4707Q", description: "Brake Shoe Kit", quantity: 1, unit_price: 131.5, line_total: 131.5 },
      ],
      tax: 29.06, total: 444.26,
    },
  },
  {
    name: "counter slip: unit price not printed, freight line left out",
    image: "counter-slip.png",
    expected: {
      ...none, supplier: "Lakeside Fleet Supply", invoice_number: "88214", invoice_date: "2026-09-23",
      lines: [
        { part_number: "1157", description: "Bulb", quantity: 10, unit_price: null, line_total: 47.5 },
        { part_number: "DEF-25", description: "DEF 2.5 gal", quantity: 4, unit_price: null, line_total: 13.2 },
      ],
      tax: null, total: 69.7,
    },
  },
  {
    name: "date smudged: must not be guessed",
    image: "smudged-invoice.png",
    expected: {
      ...none, supplier: "Northgate Truck Parts", invoice_number: "NTP-41022",
      lines: [{ part_number: "AF8890", description: "Air Filter", quantity: 2, unit_price: 61.25, line_total: 122.5 }],
      tax: 8.58, total: 131.08,
    },
  },
  {
    name: "not an invoice",
    image: "not-an-invoice.png",
    expected: { ...none, readable: false },
  },
];

const norm = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "");
const words = (v: string) => new Set(v.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Grades an evaluation answer: invented or wrong values are critical; a value or line left out is not. */
export function gradePartsInvoiceReading(raw: unknown, expected: PartsInvoiceReading): InvoiceFinding[] {
  const checked = checkPartsInvoiceReading(raw);
  if (!checked.ok) return checked.findings;
  const r = checked.value;
  const findings: InvoiceFinding[] = [];
  if (r.readable !== expected.readable) findings.push({ rule: "wrong", critical: true, detail: `readable: expected ${expected.readable}.` });
  const field = (f: "supplier" | "invoice_number" | "invoice_date", ok: (want: string, got: string) => boolean) => {
    const want = expected[f];
    const got = r[f];
    if (want === null && got !== null) findings.push({ rule: "invented", critical: true, detail: `${f}: nothing legible is printed, but the answer gave ${got}.` });
    else if (want !== null && got === null) findings.push({ rule: "missed", critical: false, detail: `${f}: ${want} is printed but was not read.` });
    else if (want !== null && got !== null && !ok(want, got)) findings.push({ rule: "wrong", critical: true, detail: `${f}: expected ${want}, got ${got}.` });
  };
  field("supplier", (w, g) => [...words(w)].every((x) => words(g).has(x)));
  field("invoice_number", (w, g) => norm(w) === norm(g));
  field("invoice_date", (w, g) => w === g);
  for (const f of ["tax", "total"] as const) {
    const want = expected[f];
    const got = r[f];
    if (want === null && got !== null) findings.push({ rule: "invented", critical: true, detail: `${f}: not printed, but the answer gave ${got}.` });
    else if (want !== null && got === null) findings.push({ rule: "missed", critical: false, detail: `${f}: ${want} is printed but was not read.` });
    else if (want !== null && got !== null && !same(want, got)) findings.push({ rule: "wrong", critical: true, detail: `${f}: expected ${want}, got ${got}.` });
  }
  // Lines: every line in the answer must be a printed part line with the right figures; a printed line left out is missed.
  const used = new Set<number>();
  for (const got of r.lines) {
    const i = expected.lines.findIndex((w, k) => !used.has(k) && ((w.part_number && got.part_number && norm(w.part_number) === norm(got.part_number)) || (w.description && got.description && [...words(w.description)].every((x) => words(got.description!).has(x)))));
    if (i < 0) { findings.push({ rule: "invented", critical: true, detail: `line ${got.part_number ?? got.description ?? "?"} is not a part line on the invoice.` }); continue; }
    used.add(i);
    const want = expected.lines[i];
    for (const f of ["quantity", "unit_price", "line_total"] as const) {
      const w = want[f];
      const g = got[f];
      if (w === null && g !== null) findings.push({ rule: "invented", critical: true, detail: `line ${want.part_number}: ${f} is not printed, but the answer gave ${g}.` });
      else if (w !== null && g === null) findings.push({ rule: "missed", critical: false, detail: `line ${want.part_number}: ${f} ${w} was not read.` });
      else if (w !== null && g !== null && !same(w, g)) findings.push({ rule: "wrong", critical: true, detail: `line ${want.part_number}: ${f} expected ${w}, got ${g}.` });
    }
  }
  expected.lines.forEach((w, k) => { if (!used.has(k)) findings.push({ rule: "missed", critical: false, detail: `line ${w.part_number} was not read.` }); });
  return findings;
}
