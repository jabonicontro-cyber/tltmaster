// Taviron billing rules (PAY1, owner decisions 2026-11-28; docs/BILLING.md). Pure, unit tested. The database is the
// authority (migrations 20261120025700 and 20261120025710); these mirror it for the screens and the server's checks.

/** Decision 2: 14 days of normal use after the first failed payment, then read-only (private.billing_grace()). */
export const BILLING_GRACE_DAYS = 14;
/** Decision 1: the monthly plan starts at go-live or on day 30 after signing, whichever comes first. */
export const START_AFTER_SIGNING_DAYS = 30;

export type BillingStatus =
  | "exempt"
  | "no_plan"
  | "canceled"
  | "custom_plan"
  | "read_only"
  | "payment_failed"
  | "active"
  | "scheduled"
  | "awaiting_agreement"
  | "onboarding_fee_due"
  | "payment_setup_due";

export type ExemptReason = "missing" | "demo" | "practice" | "never_bill" | "free_beta";

/** public.taviron_billing() (owner) and public.platform_billing() (Admin: the extra fields). */
export interface BillingState {
  company_id: string;
  company_name: string;
  demo: boolean;
  status: BillingStatus;
  exempt: ExemptReason | null;
  read_only: boolean;
  stage: "fee_due" | "onboarding" | "live" | "canceled" | null;
  terms: "monthly" | "annual" | null;
  offer: "standard" | "founding" | "free_beta" | null;
  agreed_monthly_cents: number | null;
  onboarding_fee_cents: number | null;
  onboarding_fee_status: "due" | "paid" | "waived" | null;
  go_live_on: string | null;
  live_at: string | null;
  plan: { key: string; name: string; version: number; monthly_cents: number | null; onboarding_cents: number | null; trucks: number | null; bases: number | null; from_price: boolean } | null;
  agreement_signed_on: string | null;
  agreement_signed_via: "console" | "owner" | null;
  billing_starts_on: string | null;
  billing_starts_at: string | null;
  subscription_status: string;
  subscription_starts_at: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  onboarding_paid_at: string | null;
  onboarding_failed_at: string | null;
  payment_failed_at: string | null;
  grace_ends_at: string | null;
  open_invoice_url: string | null;
  last_payment_at: string | null;
  has_customer: boolean;
  has_subscription: boolean;
  price_lookup_key: string | null;
  founding_percent_off: number | null;
  usage: { trucks: number; bases: number } | null;
  next_plan_key: string | null;
  upgrade: { plan_key: string; confirmed_at: string; stripe_status: "pending" | "applied" | "failed" | "not_needed" } | null;
  today: string;
  /** Which Stripe mode the stored ids belong to (Preview runs test keys, Production live keys, one database). */
  stripe_mode: "test" | "live" | null;
  // Admin and service only.
  never_bill?: boolean;
  never_bill_reason?: string;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  founding_coupon_id?: string | null;
  stripe_synced_at?: string | null;
  /** Live payments only; test-mode payments are `test_cents` and never counted. */
  collected?: { total_cents: number; count: number; last_at: string | null; test_cents: number };
  payments?: Array<{ ref: string; kind: "onboarding" | "subscription"; amount_paid_cents: number; paid_at: string; livemode: boolean }>;
  duplicate_onboarding_at?: string | null;
  checkout_session_id?: string | null;
  checkout_kind?: "onboarding" | "setup" | null;
  agreement_signed_at?: string | null;
  events?: Array<{ type: string; status: string; outcome: string; at: string }>;
  owner_email?: string | null;
  timezone?: string;
}

const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/** The first day of the monthly plan (private.billing_start_on): go-live day or signing + 30, whichever is first. */
export function billingStartOn(signedOn: string | null, liveOn: string | null): string | null {
  if (!signedOn) return null;
  const day30 = addDays(signedOn, START_AFTER_SIGNING_DAYS);
  return liveOn && liveOn < day30 ? liveOn : day30;
}

/** When the grace after a failed payment ends (read-only from then on, while still unpaid). */
export function graceEndsAt(paymentFailedAt: string): Date {
  return new Date(Date.parse(paymentFailedAt) + BILLING_GRACE_DAYS * 86_400_000);
}

/**
 * Stripe's trial_end for a subscription that should start at `startsAt`: nothing is charged before it, and the billing
 * cycle is anchored on it. null means the start has come: the subscription bills at once.
 */
export function trialEndFor(startsAt: string | null, nowMs: number): number | null {
  if (!startsAt) return null;
  const at = Date.parse(startsAt);
  if (!Number.isFinite(at) || at <= nowMs + 120_000) return null;
  return Math.floor(at / 1000);
}

export const READ_ONLY_MESSAGE =
  "Your Taviron account is read-only until the overdue Taviron bill is paid. Nothing was changed. Everything stays visible and downloadable, and drivers can keep working.";

/**
 * While read-only, which server actions still run (the database checks the same, 20261120025710): reading (*.view),
 * the drivers' day (driver.portal), and the owner's own billing (to pay). Everything else is refused before it starts.
 */
export function readOnlyAllows(asserted: readonly string[], held: readonly string[]): boolean {
  return asserted.some((p) => held.includes(p) && (p.endsWith(".view") || p === "driver.portal" || p === "taviron_billing.manage"));
}

/** Stripe statuses Taviron stores (anything else is refused by the database). */
export const SUBSCRIPTION_STATUSES = ["incomplete", "incomplete_expired", "trialing", "active", "past_due", "unpaid", "canceled", "paused"] as const;

/** Plain words for the console (Admin and Support). */
export const STATUS_LABELS: Record<BillingStatus, string> = {
  exempt: "Not billed",
  no_plan: "No plan yet",
  canceled: "Canceled",
  custom_plan: "Custom plan (billed directly)",
  read_only: "Read-only: unpaid",
  payment_failed: "Payment failed",
  active: "Paid up",
  scheduled: "Starts later",
  awaiting_agreement: "Agreement not signed",
  onboarding_fee_due: "Onboarding fee due",
  payment_setup_due: "Payment not set up",
};

export const EXEMPT_LABELS: Record<ExemptReason, string> = {
  missing: "Company not found",
  demo: "Demo company: never billed",
  practice: "Practice company: never billed",
  never_bill: "Marked never bill",
  free_beta: "Free beta",
};

export function statusTone(status: BillingStatus): "green" | "amber" | "red" | "gray" | "blue" {
  if (status === "read_only") return "red";
  if (status === "payment_failed" || status === "onboarding_fee_due" || status === "awaiting_agreement" || status === "payment_setup_due") return "amber";
  if (status === "active") return "green";
  if (status === "scheduled") return "blue";
  return "gray";
}
