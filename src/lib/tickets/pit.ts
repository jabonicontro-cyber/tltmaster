// Pit ticket matching (PT1, owner decisions 2026-11-28; migration 20261120025500). Shared by the upload page (preview),
// the server (the authoritative reading of the file) and the pit ticket pages. Pure, so it is tested without a database.
// The database checks every row again and decides matching (private.pit_ticket_states); tests/db/pit-tickets.test.ts
// checks the rules below agree with it.

import { can, type Access } from "@/lib/permissions";
import { parseImportDate } from "@/lib/platform/imports";
import { trimNumber } from "@/lib/fleet/labels";
import { formatUnitQuantity } from "@/lib/units";

/** Files: Vercel refuses request bodies over about 4.5 MB; the app keeps uploads at 4 MB (src/lib/files/images.ts). */
export const PIT_MAX_BYTES = 4 * 1024 * 1024;
/** Rows per upload (the database refuses more). */
export const PIT_MAX_ROWS = 2000;

/**
 * How close two quantities must be, as a share of the pit's quantity, for Taviron to SUGGEST that a pit ticket and a
 * delivery ticket of the same truck on the same day are the same load. 0.10 = within 10 %.
 *
 * A display aid for suggestions only, not a business rule: it never pairs, changes or flags anything, a person confirms
 * or rejects every suggestion, and it is not a billing or scale tolerance. The database has the same number
 * (private.pit_suggest_tolerance()).
 */
export const PIT_SUGGEST_TOLERANCE = 0.1;

/**
 * FIN1 hook (PT1 decision 4): who may see and record pit prices (the load's actual material cost): FIN1's "Costs and
 * profit" (costs.view), the same rule as the database's private.pit_costs_ok() (since 20261120026000). A demo role
 * preview narrows it, because the preview's permissions are the ones in `access`.
 */
export function canSeePitCosts(access: Pick<Access, "permissions"> | null | undefined): boolean {
  return can(access, "costs.view");
}

/** A ticket number as compared: capitals, letters and digits only (the database's private.pit_key and ticket_ref_key). */
export const pitKey = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** A truck unit as compared for suggestions: lower case, letters and digits only (private.pit_truck_key). */
export const pitTruckKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export const PIT_FIELDS = [
  { key: "ticket_number", label: "Ticket number", required: true, hint: "The pit's scale ticket number" },
  { key: "truck", label: "Truck", required: true, hint: "Truck or unit number" },
  { key: "quantity", label: "Quantity", required: true, hint: "Tons, yards or loads" },
  { key: "unit", label: "Unit", required: true, hint: "t, tons, yd…" },
  { key: "date", label: "Date", required: true, hint: "The day it was loaded" },
  { key: "time", label: "Time", required: false, hint: "Optional" },
  { key: "material", label: "Material", required: false, hint: "Optional" },
  { key: "price", label: "Price per unit", required: false, hint: "Optional. Your material cost" },
] as const;
export type PitField = (typeof PIT_FIELDS)[number]["key"];
export const PIT_FIELD_KEYS = PIT_FIELDS.map((f) => f.key) as PitField[];
export const pitFieldLabel = (k: string) => PIT_FIELDS.find((f) => f.key === k)?.label ?? k;

// Column names pits use, compared without spaces and punctuation.
const ALIASES: Record<PitField, string[]> = {
  ticket_number: ["ticket", "ticketnumber", "ticketno", "ticketnum", "tkt", "tktno", "tktnumber", "scaleticket", "scaleticketnumber", "ticketid", "number", "no", "weighticket", "weightticket"],
  truck: ["truck", "trucknumber", "truckno", "truckid", "unit", "unitnumber", "unitno", "vehicle", "truckunit", "hauler unit", "haulerunit"],
  quantity: ["quantity", "qty", "net", "nettons", "netton", "tons", "tonnage", "nettonnage", "netweight", "weight", "yards", "amount", "netqty", "netquantity"],
  unit: ["unit", "uom", "units", "unitofmeasure", "measure", "um"],
  date: ["date", "ticketdate", "loaddate", "shipdate", "day", "datein", "dateout", "transactiondate"],
  time: ["time", "timeout", "timein", "tickettime", "loadtime", "weighedat"],
  material: ["material", "product", "item", "productname", "materialname", "description", "itemdescription"],
  price: ["price", "priceperunit", "pricepertons", "priceperton", "priceton", "pricetn", "priceyd", "priceperyard", "unitprice", "rate", "unitrate", "pricepert", "materialprice", "cost", "unitcost"],
};
const squash = (s: string) => s.toLowerCase().replace(/#/g, "number").replace(/[^a-z0-9]/g, "");

/** Header index → field ("" to ignore), guessed from the column names. Each field once; "unit" is not the truck. */
export function guessPitMapping(headers: string[], withPrice: boolean): string[] {
  const used = new Set<string>();
  const order: PitField[] = ["ticket_number", "quantity", "date", "time", "material", "price", "unit", "truck"];
  const out = headers.map(() => "");
  for (const f of order) {
    if (f === "price" && !withPrice) continue;
    const i = headers.findIndex((h, j) => !out[j] && ALIASES[f].map(squash).includes(squash(h)));
    if (i >= 0 && !used.has(f)) {
      out[i] = f;
      used.add(f);
    }
  }
  return out;
}

/** The remembered layout of a pit (header text → field) applied to this file's headers; the rest guessed. */
export function mappingFromLayout(headers: string[], layout: Record<string, string>, withPrice: boolean): string[] {
  const saved = new Map(Object.entries(layout).map(([h, f]) => [squash(h), f]));
  const fromLayout = headers.map((h) => {
    const f = saved.get(squash(h)) ?? "";
    return f === "price" && !withPrice ? "" : PIT_FIELD_KEYS.includes(f as PitField) ? f : "";
  });
  const guessed = guessPitMapping(headers, withPrice);
  if (!fromLayout.some(Boolean)) return guessed;
  // Fields the remembered layout does not place (a column renamed, or not in the last file) are guessed from the
  // column names, as for a new pit (owner walkthrough 2026-11-29: "Unit" and "Material" stayed empty).
  const placed = new Set(fromLayout.filter(Boolean));
  return fromLayout.map((f, i) => f || (guessed[i] && !placed.has(guessed[i]) ? guessed[i] : ""));
}

/** What is missing or doubled in the column choices, in plain words (empty when they can be saved). */
export function pitMappingProblems(mapping: string[]): string[] {
  const out: string[] = [];
  for (const f of PIT_FIELDS) if (f.required && !mapping.includes(f.key)) out.push(`Choose the column for "${f.label}".`);
  const keys = mapping.filter(Boolean);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) out.push(`Two columns are set to "${pitFieldLabel(dup)}". Choose one.`);
  return out;
}

/** The layout to remember: header text → field, for the columns that were used. */
export function layoutOf(headers: string[], mapping: string[]): Record<string, string> {
  return Object.fromEntries(headers.map((h, i) => [h.trim().slice(0, 100) || `Column ${i + 1}`, mapping[i] ?? ""]).filter(([, f]) => f));
}

/** "7:40", "07:40:12", "7:40 AM", "1940" → "07:40"; a date and time cell keeps only the time; null when not a time. */
export function parsePitTime(value: string): string | null {
  const v = value.trim().toLowerCase().replace(/\s+/g, " ").replace(/^\d{4}-\d{2}-\d{2}[ t]/, "").replace(/^\d{1,2}\/\d{1,2}\/\d{2,4} /, "");
  let m = v.match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)? ?([ap])\.?m?\.?$/);
  if (m) {
    let h = Number(m[1]) % 12;
    if (m[3] === "p") h += 12;
    return Number(m[1]) <= 12 && Number(m[2]) < 60 ? `${String(h).padStart(2, "0")}:${m[2]}` : null;
  }
  m = v.match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/) ?? v.match(/^(\d{2})(\d{2})$/);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) return `${m[1].padStart(2, "0")}:${m[2]}`;
  return null;
}

/** "22.4", "1,234.5" → "22.4" / "1234.5"; null when not a positive number with at most 3 decimals. */
export function parsePitQuantity(value: string): string | null {
  const v = value.trim().replace(/,(?=\d{3}(\D|$))/g, "").replace(/\s/g, "");
  if (!/^\d{1,6}(\.\d+)?$/.test(v)) return null;
  const [whole, f = ""] = v.split(".");
  const frac = f.replace(/0+$/, "");
  if (frac.length > 3 || !(Number(v) > 0)) return null;
  return frac ? `${Number(whole)}.${frac}` : String(Number(whole));
}

/** "$12.50", "12.5", "1,150.00" → cents; null when empty; "fraction" with more than two decimals (never rounded). */
export function parsePitPrice(value: string): number | null | "invalid" | "fraction" {
  const v = value.trim().replace(/^\$/, "").replace(/,(?=\d{3}(\D|$))/g, "").replace(/\s/g, "");
  if (!v) return null;
  if (!/^\d{1,7}(\.\d+)?$/.test(v)) return "invalid";
  const [whole, frac = ""] = v.split(".");
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > 2) return "fraction";
  return Number(whole) * 100 + Number(trimmed.padEnd(2, "0") || "0");
}

export interface PitRowInput {
  row_number: number;
  ticket_number: string;
  ticket_date: string;
  ticket_time: string;
  truck: string;
  quantity: string;
  unit: string;
  material: string;
  price_per_unit_cents: number | null;
}

export interface PreparedPitRow {
  row: number;
  data: PitRowInput;
  /** The row cannot be saved; each says what to fix. */
  errors: string[];
  /** Saved, with a note (a price left out, a repeat in the file). */
  warnings: string[];
}

const EXCEL_ERROR = /^#(N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!|SPILL!|CALC!)$/i;
const clean = (v: string | undefined) => (v ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/[\u00a0\u2007\u202f]/g, " ").trim();

/**
 * Apply the column choices and check every row as the database will. `today` is the company's business day
 * (YYYY-MM-DD): a pit ticket is from the last two years and not after today. A ticket number repeated for the same day
 * in the file is saved once.
 */
export function preparePitRows(table: string[][], mapping: string[], today: string, rowNumbers?: number[], opts: { withPrice?: boolean } = {}): PreparedPitRow[] {
  const col = (f: PitField) => mapping.indexOf(f);
  const at = (cells: string[], f: PitField) => (col(f) >= 0 ? clean(cells[col(f)]) : "");
  const earliest = (() => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 730);
    return d.toISOString().slice(0, 10);
  })();
  const seen = new Set<string>();
  const now = new Date(`${today}T12:00:00Z`);
  return table.slice(1).map((cells, i) => {
    const row = rowNumbers?.[i + 1] ?? i + 2;
    const errors: string[] = [];
    const warnings: string[] = [];
    const number = at(cells, "ticket_number");
    const truck = at(cells, "truck");
    const unit = at(cells, "unit");
    const rawDate = at(cells, "date");
    const rawTime = at(cells, "time");
    const rawQty = at(cells, "quantity");
    for (const [label, v] of [["Ticket number", number], ["Date", rawDate], ["Quantity", rawQty]] as const) {
      if (EXCEL_ERROR.test(v)) errors.push(`${label} shows a spreadsheet error (${v}). Fix that cell or remove the row.`);
    }
    if (!number || !pitKey(number)) errors.push("The ticket number is missing.");
    else if (number.length > 40) errors.push("The ticket number is longer than 40 characters.");
    if (truck.length > 40) errors.push("The truck is longer than 40 characters.");
    let date = "";
    // A date and time in one cell ("11/3/2026 7:40") gives the time too when no time column is chosen.
    const d = rawDate ? parseImportDate(rawDate, now) : null;
    if (!rawDate) errors.push("The date is missing.");
    else if (d === "serial") errors.push(`The date "${rawDate}" is an Excel date number. In Excel, format the column as a date and save the file again.`);
    else if (!d) errors.push(`The date "${rawDate}" is not a date. Use month/day/year, like 11/3/2026.`);
    else if (d > today) errors.push(`The date ${d} is after today.`);
    else if (d < earliest) errors.push(`The date ${d} is more than two years ago.`);
    else date = d;
    let time = "";
    const timeSource = rawTime || (col("time") < 0 && /\d:\d{2}/.test(rawDate) ? rawDate : "");
    if (timeSource) {
      const t = parsePitTime(timeSource);
      if (t) time = t;
      else if (rawTime) warnings.push(`The time "${rawTime}" is not a time; the row is saved without it.`);
    }
    const qty = rawQty ? parsePitQuantity(rawQty) : null;
    if (!rawQty) errors.push("The quantity is missing.");
    else if (!qty) errors.push(`The quantity "${rawQty}" is not a number above 0 with at most 3 decimals.`);
    if (!unit) errors.push("The unit is missing (t, tons, yd…).");
    let price: number | null = null;
    if (opts.withPrice && col("price") >= 0) {
      const raw = at(cells, "price");
      const p = parsePitPrice(raw);
      if (p === "fraction") warnings.push(`The price "${raw}" has more than two decimals; prices are recorded to the cent, so it is left out for this row.`);
      else if (p === "invalid") warnings.push(`The price "${raw}" is not an amount; it is left out for this row.`);
      else price = p;
    }
    const key = `${pitKey(number)}|${date}`;
    if (!errors.length) {
      if (seen.has(key)) warnings.push("The same ticket number and date are on an earlier row of this file; saved once.");
      seen.add(key);
    }
    return {
      row,
      errors,
      warnings,
      data: {
        row_number: row, ticket_number: number, ticket_date: date, ticket_time: time, truck: truck.slice(0, 40), quantity: qty ?? "",
        unit: unit.slice(0, 30), material: at(cells, "material").slice(0, 120), price_per_unit_cents: price,
      },
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The pages

export const PIT_STATES = ["difference", "not_ticketed", "suggested", "matched", "not_ours"] as const;
export type PitState = (typeof PIT_STATES)[number];

export const PIT_STATE_LABELS: Record<PitState, string> = {
  difference: "Differences",
  not_ticketed: "Hauled but not ticketed",
  suggested: "Suggested matches",
  matched: "Matched",
  not_ours: "Not ours",
};

/** What each list is and what to do with it (shown above the list). */
export const PIT_STATE_HELP: Record<PitState, string> = {
  difference: "The pit's ticket and your ticket have the same number but not the same quantity. Check the scale ticket, then correct your ticket or keep its figure. Nothing changes by itself.",
  not_ticketed: "The pit loaded these trucks but nobody entered a ticket. Create the ticket (it opens the normal ticket entry, filled in from the pit's figures), or mark it Not ours.",
  suggested: "Taviron found a ticket that may be this load, but not for certain: each card says why. Confirm it if it is the same load, or choose Not this ticket.",
  matched: "Your ticket has the pit's ticket number (or someone confirmed the pair), and the same quantity or a figure the office checked and kept.",
  not_ours: "Marked as not your company's load, with the reason.",
};

/** The short way a unit is written in the comparison ("t" for tons). */
export function shortUnit(code: string | null | undefined, text?: string): string {
  if (code === "ton") return "t";
  if (code === "cu_yd") return "yd";
  if (code) return code.replace(/_/g, " ");
  return text || "(no unit)";
}

/** A quantity as the pit pages show it: "22.4 t", "3 yd", "1 load", "2 loads"; the file's own unit word when it is not one of yours. */
export function pitQuantity(quantity: number | string, code: string | null | undefined, text?: string): string {
  const n = Number(quantity);
  if (code === "ton" || code === "cu_yd") return `${trimNumber(n)} ${shortUnit(code)}`;
  if (code) return formatUnitQuantity(n, code);
  return `${trimNumber(n)} ${text || "(no unit)"}`;
}

/** "Pit says 22.4 t, driver entered 21.4 t": the pit's figure first; "ticket says" when the office entered it. */
export function differenceText(pit: { quantity: number | string; unit_code: string | null; unit_text?: string }, ticket: { quantity: number | string; unit_code: string | null; entered_by_driver?: boolean }): string {
  const who = ticket.entered_by_driver ? "driver entered" : "ticket says";
  const units = pit.unit_code && ticket.unit_code && pit.unit_code !== ticket.unit_code ? " (different units: nothing is converted)" : !pit.unit_code ? " (the pit's unit is not one of yours: nothing is compared)" : "";
  return `Pit says ${pitQuantity(pit.quantity, pit.unit_code, pit.unit_text)}, ${who} ${pitQuantity(ticket.quantity, ticket.unit_code)}${units}`;
}

/** The figures differ (quantity, or unit): confirming such a pair puts it under Differences. */
export function pitFiguresDiffer(pit: { quantity: number | string; unit_code: string | null }, ticket: { quantity: number | string; unit_code: string | null }): boolean {
  return pit.unit_code !== ticket.unit_code || Number(pit.quantity) !== Number(ticket.quantity);
}

/** Why a ticket is suggested for a pit ticket, in plain words (never claims more than the database found). */
export function pitReasonText(reason: string | undefined, pickupName?: string | null): string {
  switch (reason) {
    case "same_number_many":
      return "Same number, but more than one of your tickets for this load has it. Pick the right one";
    case "same_number_other_pit":
      return `Same number, but this order loads at ${pickupName || "another pit"}`;
    case "same_number_other_day":
      return "Same number, but delivered on another day";
    case "same_number":
      return "Same paper number, but not certainly the same load";
    default:
      return "Same truck, same day, similar quantity. Suggestion only";
  }
}

const materialKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The pit's material is not what the load's order carries (a hint to check the load, never a block). False when either
 * side is unknown; a match is either name containing the other, ignoring case, spaces and punctuation.
 */
export function materialDiffers(pitMaterial: string | null | undefined, orderMaterials: Array<string | null | undefined>): boolean {
  const p = materialKey(pitMaterial ?? "");
  const mine = orderMaterials.map((m) => materialKey(m ?? "")).filter(Boolean);
  if (!p || mine.length === 0) return false;
  return !mine.some((m) => m.includes(p) || p.includes(m));
}
