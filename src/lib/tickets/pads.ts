// Printable delivery tickets (TKP1, owner 2026-11-28; migration 20261120026100). Pure: the numbering rules the
// database applies (tests/db/printable-tickets.test.ts checks they agree), the page layout and the ticket copy's
// fields. Nothing here reads data or prints anything.

/** The first pad number of a company that never set its own starting number (ticket_pad_counters default). */
export const PAD_DEFAULT_FIRST = 1001;
/** At most this many blank tickets per print (ticket_pad_reserve). */
export const PAD_MAX_COUNT = 200;
/** The choices offered on the print page; any count from 1 to PAD_MAX_COUNT can be typed. */
export const PAD_PRESETS = [10, 20, 50, 100, 200] as const;
/** Two tickets per letter page (the owner-approved layout). */
export const TICKETS_PER_PAGE = 2;
/** The highest starting number a company may set (ticket_pad_set_start). */
export const PAD_MAX_START = 999_999_000;

/** The company as printed at the top of a ticket. */
export interface PrintedCompany {
  name: string;
  phone: string;
  /** The company's own logo (/brand/logo), or "" for the initials. */
  logoUrl: string;
}

/** The unit boxes printed on a blank ticket (the approved mockup): ticked by hand. */
export const PAD_UNITS = ["tons", "yd³", "loads"] as const;

/** The labelled lines of a blank ticket, in print order. Labels are plain words so a person and the AI reader agree. */
export const PAD_FIELDS = [
  { key: "date", label: "Date" },
  { key: "truck", label: "Truck" },
  { key: "driver", label: "Driver" },
  { key: "customer", label: "Customer" },
  { key: "site", label: "Job site", wide: true },
  { key: "material", label: "Material" },
  { key: "quantity", label: "Quantity" },
  { key: "time_in", label: "Time in" },
  { key: "time_out", label: "Time out" },
] as const;

export const PAD_FOOTER = "Photograph this ticket in the Taviron app";
export const COPY_FOOTER = "Printed from Taviron";

/** A typed count, or the reason it cannot be printed. */
export function parsePadCount(value: unknown): { ok: true; count: number } | { ok: false; error: string } {
  const text = String(value ?? "").trim();
  if (!/^\d{1,4}$/.test(text)) return { ok: false, error: `Type a number of tickets from 1 to ${PAD_MAX_COUNT}.` };
  const count = Number(text);
  if (count < 1 || count > PAD_MAX_COUNT) return { ok: false, error: `Choose from 1 to ${PAD_MAX_COUNT} tickets.` };
  return { ok: true, count };
}

/** A typed starting number, or the reason it cannot be used. */
export function parsePadStart(value: unknown): { ok: true; first: number } | { ok: false; error: string } {
  const text = String(value ?? "").trim().replace(/[\s,]/g, "");
  if (!/^\d{1,9}$/.test(text)) return { ok: false, error: "Type the number of your next paper ticket, digits only." };
  const first = Number(text);
  if (first < 1 || first > PAD_MAX_START) return { ok: false, error: "Choose a starting number from 1 to 999,999,000." };
  return { ok: true, first };
}

/** The numbers of a range, in print order. */
export function padNumbers(first: number, last: number): number[] {
  if (!Number.isInteger(first) || !Number.isInteger(last) || last < first || last - first >= PAD_MAX_COUNT) return [];
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** The numbers grouped by printed page (two per page; the last page may hold one). */
export function padPages(first: number, last: number): number[][] {
  const numbers = padNumbers(first, last);
  const pages: number[][] = [];
  for (let i = 0; i < numbers.length; i += TICKETS_PER_PAGE) pages.push(numbers.slice(i, i + TICKETS_PER_PAGE));
  return pages;
}

/** "1001 to 1100" or "1001" for one ticket. */
export function rangeLabel(first: number, last: number): string {
  return first === last ? String(first) : `${first} to ${last}`;
}

/** The right of a printed copy's footer: "Printed from Taviron · Nov 29, 2026", with "· SAMPLE" in a demo company. */
export function copyFooterRight(sample: boolean, printedOn: string): string {
  return [COPY_FOOTER, printedOn, sample ? "SAMPLE" : ""].filter(Boolean).join(" · ");
}

/** "9:42 AM" in the company's time zone; "" when not recorded. */
export function timeOfDay(value: string | null | undefined, timeZone: string): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(d);
}

/** The pad ticket number typed on a ticket: "" (none) or digits only (delivery_tickets.pad_number). */
export function padNumberError(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  // Printed pad numbers never start with 0 (walkthrough 2026-11-29: "01001" was saved as 1001 without a word). The
  // database refuses them too (ticket_pad_number_apply, 20261120027000).
  if (/^0\d*$/.test(v)) return "Pad ticket numbers have no zeros in front: type the red number exactly as printed, for example 1001.";
  return /^[1-9]\d{0,8}$/.test(v) ? null : "The pad ticket number is the red number on your printed blank ticket: digits only.";
}

/** Pages a count prints on. */
export function pageCount(count: number): number {
  return Math.ceil(Math.max(0, count) / TICKETS_PER_PAGE);
}
