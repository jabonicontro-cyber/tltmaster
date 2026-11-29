// Cash coming in (CASH1, owner decisions 2026-11-28): the next 30 days by week, from each open invoice's due date moved by
// the customer's own paying habit. Pure, so the page and the tests agree and nothing here reads the database.
//
// An estimate, and labelled as one everywhere it is shown:
// - "habit": the customer has at least the minimum number of invoices paid in full in the last year; the expected day is
//   the due date plus their typical days late (the median, computed by the database: customer_paying_habits()).
// - "due_date": too little payment history; the due date itself is used, and the page says so.
// - An overdue invoice already later than the customer's usual payment day has no expected day: it is listed apart as
//   "later than usual", never given an invented date.

import { addDays } from "@/lib/dates";
import { daysBetween } from "./invoices";

/**
 * The next 30 days counted from today inclusive: today plus 30 days, so a Net 30 invoice issued today (due in exactly 30
 * days) is inside the view (walkthrough 2026-11-29: it fell into "after", and the headline read $0.00).
 */
export const CASH_HORIZON_DAYS = 31;

export interface OpenInvoice {
  id: string;
  number: string | null;
  customer_id: string;
  customer_name: string;
  due_date: string;
  balance_cents: number;
}

export interface PayingHabit {
  customer_id: string;
  paid_count: number;
  /** Median days between the due date and full payment (negative = early); null = not enough history. */
  typical_days_late: number | null;
}

export type ExpectedBasis = "habit" | "due_date";

export interface ExpectedInvoice extends OpenInvoice {
  basis: ExpectedBasis;
  paidCount: number;
  typicalDaysLate: number | null;
  /** The expected day (habit or due date); null when an overdue invoice is already later than usual. */
  expected: string | null;
  /** Expected now: the customer usually pays before the due date and that day has passed (the invoice is not due yet). */
  dueSoonEarlyPayer: boolean;
}

export interface CashWeek {
  /** 1 to 5 */
  index: number;
  start: string;
  end: string;
  cents: number;
  byHabitCents: number;
  byDueDateCents: number;
  invoices: ExpectedInvoice[];
}

export interface CashProjection {
  today: string;
  horizonEnd: string;
  weeks: CashWeek[];
  /** Expected within the next 30 days (the weeks' sum). */
  horizonCents: number;
  /** Overdue and already later than the customer's usual payment day: no expected day. */
  late: { cents: number; invoices: ExpectedInvoice[] };
  /** Expected after the next 30 days. */
  later: { cents: number; invoices: ExpectedInvoice[] };
  /** How many of the invoices expected in the next 30 days were placed by habit and by due date (the headline's figures). */
  counts: { habit: number; dueDate: number };
}

/** Where one invoice is expected, by the customer's habit when known, else by its due date. */
export function expectInvoice(inv: OpenInvoice, habit: PayingHabit | undefined, today: string): ExpectedInvoice {
  const typical = habit?.typical_days_late ?? null;
  const basis: ExpectedBasis = typical === null ? "due_date" : "habit";
  let expected: string | null = addDays(inv.due_date, typical ?? 0);
  let dueSoonEarlyPayer = false;
  if (expected < today) {
    if (inv.due_date < today) expected = null; // overdue and later than usual: no date is invented
    else {
      expected = today; // not due yet, and this customer usually pays before the due date
      dueSoonEarlyPayer = true;
    }
  }
  return { ...inv, basis, paidCount: habit?.paid_count ?? 0, typicalDaysLate: typical, expected, dueSoonEarlyPayer };
}

/** The next 30 days (today inclusive) in weeks starting today (the last one is three days), with what is expected in each. */
export function cashProjection(invoices: OpenInvoice[], habits: PayingHabit[], today: string, horizonDays = CASH_HORIZON_DAYS): CashProjection {
  const byCustomer = new Map(habits.map((h) => [h.customer_id, h]));
  const horizonEnd = addDays(today, horizonDays - 1);
  const weeks: CashWeek[] = [];
  for (let start = 0, i = 1; start < horizonDays; start += 7, i++) {
    weeks.push({ index: i, start: addDays(today, start), end: addDays(today, Math.min(start + 6, horizonDays - 1)), cents: 0, byHabitCents: 0, byDueDateCents: 0, invoices: [] });
  }
  const out: CashProjection = { today, horizonEnd, weeks, horizonCents: 0, late: { cents: 0, invoices: [] }, later: { cents: 0, invoices: [] }, counts: { habit: 0, dueDate: 0 } };
  for (const inv of invoices) {
    if (!(inv.balance_cents > 0)) continue;
    const e = expectInvoice(inv, byCustomer.get(inv.customer_id), today);
    if (e.expected === null) {
      out.late.cents += e.balance_cents;
      out.late.invoices.push(e);
      continue;
    }
    const offset = daysBetween(today, e.expected);
    if (offset >= horizonDays) {
      out.later.cents += e.balance_cents;
      out.later.invoices.push(e);
      continue;
    }
    const w = weeks[Math.floor(offset / 7)];
    w.cents += e.balance_cents;
    if (e.basis === "habit") w.byHabitCents += e.balance_cents;
    else w.byDueDateCents += e.balance_cents;
    w.invoices.push(e);
    out.horizonCents += e.balance_cents;
    if (e.basis === "habit") out.counts.habit++;
    else out.counts.dueDate++;
  }
  for (const w of weeks) w.invoices.sort((a, b) => (a.expected ?? "").localeCompare(b.expected ?? "") || a.id.localeCompare(b.id));
  return out;
}

/** "Usually pays 12 days late (5 paid invoices)", "Usually pays on time", or why the due date was used. */
export function habitLabel(h: { typicalDaysLate: number | null; paidCount: number }, minHistory = 3): string {
  const paid = `${h.paidCount} paid invoice${h.paidCount === 1 ? "" : "s"}`;
  if (h.typicalDaysLate === null) {
    return h.paidCount === 0 ? "Due date used: no payment history yet" : `Due date used: only ${paid} in the last year (needs ${minHistory})`;
  }
  const d = h.typicalDaysLate;
  const word = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  if (d === 0) return `Usually pays on the due date (${paid})`;
  return d > 0 ? `Usually pays ${word(d)} late (${paid})` : `Usually pays ${word(-d)} early (${paid})`;
}
