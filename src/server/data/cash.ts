import "server-only";
import type { OpenInvoice, PayingHabit } from "@/lib/billing/cash-projection";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";

// Cash coming in (CASH1, migration 20261120026700), read through the person's session: the database checks billing.view
// in every function and row-level security on every table. Before the migration is installed the loaders return null and
// the page says "not available yet".

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202"]);
const n = (v: unknown) => Number(v ?? 0);

export interface CashData {
  today: string;
  issuer: "quickbooks" | "taviron";
  minHistory: number;
  open: Array<OpenInvoice & { total_cents: number; sent: boolean }>;
  openCents: number;
  openCount: number;
  overdueCents: number;
  overdueCount: number;
  overdueByCustomer: Array<{ customer_id: string; customer_name: string; cents: number; count: number; oldest_due: string }>;
  habits: Array<PayingHabit & { customer_name: string; earliest_days_late: number | null; latest_days_late: number | null }>;
  notInvoiced: {
    /** null when QuickBooks issues the invoices (handed-off orders are then in QuickBooks). */
    handedOffCents: number | null;
    handedOffCount: number | null;
    /** Delivered in billing review, at the orders' rates: an estimate. */
    inReviewCents: number;
    inReviewCount: number;
    /** Orders in review whose delivered value could not be worked out (other units, no per-unit lines). */
    inReviewUnpriced: number;
    byCustomer: Array<{ customer_id: string; customer_name: string; handed_off_cents: number; in_review_cents: number; orders: number }>;
  };
}

/** Everything the page shows except the reminders, in one database answer (one JSON value: never cut at 1000 rows). */
export async function loadCash(): Promise<CashData | null> {
  const { data, error } = await (await createClient()).rpc("cash_coming_in");
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error(`Cash coming in: ${error.message}`);
  }
  const d = data as Record<string, unknown>;
  const ni = (d.not_invoiced ?? {}) as Record<string, unknown>;
  return {
    today: String(d.today),
    issuer: d.issuer === "taviron" ? "taviron" : "quickbooks",
    minHistory: n(d.min_history) || 3,
    open: ((d.open ?? []) as Array<Record<string, unknown>>).map((o) => ({
      id: String(o.id), number: (o.number as string | null) ?? null, customer_id: String(o.customer_id), customer_name: String(o.customer_name ?? "Customer"),
      due_date: String(o.due_date), balance_cents: n(o.balance_cents), total_cents: n(o.total_cents), sent: Boolean(o.sent),
    })),
    openCents: n(d.open_cents),
    openCount: n(d.open_count),
    overdueCents: n(d.overdue_cents),
    overdueCount: n(d.overdue_count),
    overdueByCustomer: ((d.overdue_by_customer ?? []) as Array<Record<string, unknown>>).map((o) => ({
      customer_id: String(o.customer_id), customer_name: String(o.customer_name ?? "Customer"), cents: n(o.cents), count: n(o.count), oldest_due: String(o.oldest_due),
    })),
    habits: ((d.habits ?? []) as Array<Record<string, unknown>>).map((h) => ({
      customer_id: String(h.customer_id), customer_name: String(h.customer_name ?? ""), paid_count: n(h.paid_count),
      typical_days_late: h.typical_days_late === null || h.typical_days_late === undefined ? null : n(h.typical_days_late),
      earliest_days_late: h.earliest_days_late == null ? null : n(h.earliest_days_late), latest_days_late: h.latest_days_late == null ? null : n(h.latest_days_late),
    })),
    notInvoiced: {
      handedOffCents: ni.handed_off_cents == null ? null : n(ni.handed_off_cents),
      handedOffCount: ni.handed_off_count == null ? null : n(ni.handed_off_count),
      inReviewCents: n(ni.in_review_cents),
      inReviewCount: n(ni.in_review_count),
      inReviewUnpriced: n(ni.in_review_unpriced),
      byCustomer: ((ni.by_customer ?? []) as Array<Record<string, unknown>>).map((c) => ({
        customer_id: String(c.customer_id), customer_name: String(c.customer_name ?? "Customer"), handed_off_cents: n(c.handed_off_cents), in_review_cents: n(c.in_review_cents), orders: n(c.orders),
      })),
    },
  };
}

export interface ReminderDraft {
  invoice_id: string;
  invoice_number: string | null;
  customer_id: string;
  customer_name: string;
  order_number: string;
  customer_po: string;
  issue_date: string | null;
  due_date: string;
  total_cents: number;
  balance_cents: number;
  days_from_due: number;
  stage: number;
  to_emails: string[];
  dont_remind: boolean;
  invoice_sent: boolean;
  last_sent_at: string | null;
  last_stage: number | null;
}

export const draftReady = (d: Pick<ReminderDraft, "dont_remind" | "to_emails">) => !d.dont_remind && d.to_emails.length > 0;

/** Reminder drafts (every page of them: the count is shown). Null before the migration. */
export async function reminderDrafts(): Promise<ReminderDraft[] | null> {
  const supabase = await createClient();
  const { data, error } = await allRows<Record<string, unknown>>(() => supabase.rpc("payment_reminder_drafts").order("due_date").order("invoice_id"));
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error(`Payment reminders: ${error.message}`);
  }
  return (data ?? []).map((r) => ({
    ...(r as unknown as ReminderDraft),
    total_cents: n(r.total_cents), balance_cents: n(r.balance_cents), days_from_due: n(r.days_from_due), stage: n(r.stage),
    to_emails: (r.to_emails as string[] | null) ?? [], last_stage: r.last_stage == null ? null : n(r.last_stage),
  }));
}

/** How many reminders are ready to send (Command Center); null when it cannot be read. */
export async function remindersReadyCount(): Promise<number | null> {
  try {
    const drafts = await reminderDrafts();
    return drafts ? drafts.filter(draftReady).length : null;
  } catch {
    return null;
  }
}

export interface ReminderSettings {
  schedule: number[];
  dontRemind: Array<{ customer_id: string; customer_name: string; note: string; updated_at: string }>;
}

export async function reminderSettings(): Promise<ReminderSettings | null> {
  const supabase = await createClient();
  const [s, d] = await Promise.all([
    supabase.from("payment_reminder_settings").select("schedule").maybeSingle(),
    allRows<Record<string, unknown>>(() => supabase.from("customer_reminder_settings").select("customer_id, note, updated_at, customers(name)").eq("dont_remind", true).order("customer_id")),
  ]);
  if (s.error || d.error) {
    if (MISSING.has(s.error?.code ?? d.error?.code ?? "")) return null;
    throw new Error(`Payment reminder settings: ${(s.error ?? d.error)!.message}`);
  }
  return {
    schedule: ((s.data as { schedule: number[] } | null)?.schedule ?? [-3, 7, 15, 30]).map(Number).sort((a, b) => a - b),
    dontRemind: (d.data ?? []).map((r) => ({
      customer_id: String(r.customer_id), note: String(r.note ?? ""), updated_at: String(r.updated_at),
      customer_name: (r.customers as { name?: string } | null)?.name ?? "Customer",
    })).sort((a, b) => a.customer_name.localeCompare(b.customer_name)),
  };
}

export interface ReminderSent {
  id: string;
  invoice_id: string;
  invoice_number: string | null;
  customer_name: string;
  stage: number;
  status: "sending" | "sent" | "test_sent" | "preview" | "demo_simulated" | "failed";
  to_emails: string[];
  error: string;
  sent_by: string;
  created_at: string;
}

/** The latest reminders sent (or tried), newest first. A history list, not a total. */
export async function recentReminders(limit = 25): Promise<ReminderSent[] | null> {
  const { data, error } = await (await createClient()).from("payment_reminders")
    .select("id, invoice_id, stage, status, to_emails, error, sent_by, created_at, invoices(number, bill_to)")
    .order("created_at", { ascending: false }).order("id").limit(limit);
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error(`Payment reminders: ${error.message}`);
  }
  return ((data ?? []) as unknown as Array<Omit<ReminderSent, "invoice_number" | "customer_name"> & { invoices: { number: string | null; bill_to: { name?: string } } | null }>).map((r) => ({
    ...r, invoice_number: r.invoices?.number ?? null, customer_name: r.invoices?.bill_to?.name ?? "Customer",
  }));
}
