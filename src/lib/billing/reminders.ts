// Payment reminders (CASH1, owner decisions 2026-11-28): the schedule's wording and the reminder email. Pure: the page
// shows exactly the email the server sends. Reminders are only drafted here; a person sends them (the database refuses
// anything else, migration 20261120026700).

import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { ordersWord } from "./invoices";

export const DEFAULT_REMINDER_SCHEDULE = [-3, 7, 15, 30];

/** "3 days before the due date", "On the due date", "7 days late". */
export function stageLabel(stage: number): string {
  const d = Math.abs(stage);
  const days = `${d} day${d === 1 ? "" : "s"}`;
  if (stage === 0) return "On the due date";
  return stage < 0 ? `${days} before the due date` : `${days} late`;
}

/** "-3, 7, 15, 30" → [-3, 7, 15, 30]; null when a value is not a whole number from -30 to 120 or there are more than 6. */
export function parseSchedule(text: string): number[] | null {
  const parts = text.split(/[,;\s]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 6) return null;
  const values: number[] = [];
  for (const p of parts) {
    if (!/^[-+]?\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < -30 || n > 120) return null;
    values.push(n);
  }
  return [...new Set(values)].sort((a, b) => a - b);
}

/**
 * The email service's idempotency key for one reminder: the same for the same invoice, step and mode, so a send whose
 * recording failed (and is tried again, by the same or another person) never reaches the customer twice; the email
 * service keeps a key for 24 hours. The mode keeps a test-inbox send from standing in for the real one.
 */
export function reminderIdempotencyKey(invoiceId: string, stage: number, mode: "live" | "test"): string {
  return `payment-reminder-${invoiceId}-${stage}-${mode}`;
}

export interface ReminderDetails {
  invoiceNumber: string | null;
  orderNumber: string;
  customerPo: string;
  customerName: string;
  issueDate: string | null;
  dueDate: string;
  totalCents: number;
  balanceCents: number;
  /** Days from the due date today (negative = not due yet). */
  daysFromDue: number;
  companyName: string;
  /**
   * The secure pay link (PAY2, planned). Always null until online payments exist; the email then simply has no link
   * (src/server/invoices/pay-link.ts).
   */
  payLink: string | null;
}

/** The polite reminder: what is owed on which invoice, by when, and how to reach the company. Plain text. */
export function reminderEmail(r: ReminderDetails): { subject: string; text: string } {
  const number = r.invoiceNumber ?? "your invoice";
  const owed = formatCents(r.balanceCents);
  const due = formatDate(r.dueDate);
  const late = r.daysFromDue;
  const subject = late < 0
    ? `Reminder: invoice ${number} from ${r.companyName} is due ${due}`
    : late === 0
      ? `Reminder: invoice ${number} from ${r.companyName} is due today`
      : `Invoice ${number} from ${r.companyName} is past due`;
  const opening = late < 0
    ? `This is a friendly reminder that invoice ${number} is due on ${due}.`
    : late === 0
      ? `This is a friendly reminder that invoice ${number} is due today.`
      : `Our records show that invoice ${number} was due on ${due} and still has a balance. If you have already sent the payment, thank you, and please disregard this reminder.`;
  const details = [
    `Invoice: ${number}`,
    `${ordersWord(r.orderNumber, true)}: ${r.orderNumber}`,
    r.customerPo ? `PO: ${r.customerPo}` : null,
    r.issueDate ? `Invoice date: ${formatDate(r.issueDate)}` : null,
    `Due date: ${due}`,
    `Invoice total: ${formatCents(r.totalCents)}`,
    `Balance due: ${owed}`,
  ].filter((l): l is string => Boolean(l));
  const text = [
    `Hello ${r.customerName},`,
    "",
    opening,
    "",
    ...details,
    ...(r.payLink ? ["", `Pay online: ${r.payLink}`] : []),
    "",
    "If you have any questions about this invoice, please reply to this email.",
    "",
    "Thank you,",
    r.companyName,
  ].join("\n");
  return { subject, text };
}
