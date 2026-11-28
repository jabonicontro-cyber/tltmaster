import "server-only";

// Reading Stripe objects defensively: webhook payloads arrive in the endpoint's API version, which the owner chooses
// in the Stripe dashboard, so both the 2024 shape (invoice.subscription, subscription.current_period_end) and the
// 2025 shape (invoice.parent.subscription_details.subscription, items.data[].current_period_end) are understood.
// Only ids, statuses, amounts and dates are taken; card and bank details are never read or kept.

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length < 500 ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const idOf = (v: unknown): string | null => str(v) ?? str(obj(v).id);
const isoOf = (seconds: unknown): string | null => (num(seconds) !== null ? new Date((seconds as number) * 1000).toISOString() : null);

export interface StripeEventFacts {
  id: string;
  type: string;
  livemode: boolean;
  created: number;
  object: Obj;
}

export function parseEvent(json: unknown): StripeEventFacts | null {
  const e = obj(json);
  const id = str(e.id);
  const type = str(e.type);
  if (!id || !/^evt_[A-Za-z0-9_]{6,120}$/.test(id) || !type || e.object !== "event") return null;
  return { id, type, livemode: e.livemode === true, created: num(e.created) ?? 0, object: obj(obj(e.data).object) };
}

export interface SubscriptionFacts {
  id: string;
  customer: string | null;
  status: string;
  trialEnd: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  lookupKey: string | null;
  itemId: string | null;
  companyId: string | null;
}

export function subscriptionFacts(raw: unknown): SubscriptionFacts | null {
  const s = obj(raw);
  const id = str(s.id);
  if (!id || !id.startsWith("sub_")) return null;
  const item = obj((obj(s.items).data as unknown[] | undefined)?.[0]);
  return {
    id,
    customer: idOf(s.customer),
    status: str(s.status) ?? "incomplete",
    trialEnd: isoOf(s.trial_end),
    currentPeriodEnd: isoOf(s.current_period_end) ?? isoOf(item.current_period_end),
    cancelAtPeriodEnd: s.cancel_at_period_end === true,
    lookupKey: str(obj(item.price).lookup_key),
    itemId: str(item.id),
    companyId: str(obj(s.metadata).company_id),
  };
}

export interface InvoiceFacts {
  id: string;
  customer: string | null;
  subscription: string | null;
  amountPaid: number;
  paidAt: string | null;
  hostedUrl: string | null;
  status: string | null;
}

export function invoiceFacts(raw: unknown): InvoiceFacts | null {
  const i = obj(raw);
  const id = str(i.id);
  if (!id || !id.startsWith("in_")) return null;
  const sub = idOf(i.subscription) ?? idOf(obj(obj(i.parent).subscription_details).subscription);
  return {
    id,
    customer: idOf(i.customer),
    subscription: sub,
    amountPaid: Math.max(0, Math.round(num(i.amount_paid) ?? 0)),
    paidAt: isoOf(obj(i.status_transitions).paid_at),
    hostedUrl: str(i.hosted_invoice_url),
    status: str(i.status),
  };
}

export interface CheckoutFacts {
  id: string;
  customer: string | null;
  mode: "payment" | "setup" | "subscription" | null;
  paymentStatus: string | null;
  paymentIntent: string | null;
  setupIntent: string | null;
  amountTotal: number;
  kind: string | null;
  companyId: string | null;
}

export function checkoutFacts(raw: unknown): CheckoutFacts | null {
  const c = obj(raw);
  const id = str(c.id);
  if (!id || !id.startsWith("cs_")) return null;
  const mode = str(c.mode);
  return {
    id,
    customer: idOf(c.customer),
    mode: mode === "payment" || mode === "setup" || mode === "subscription" ? mode : null,
    paymentStatus: str(c.payment_status),
    paymentIntent: idOf(c.payment_intent),
    setupIntent: idOf(c.setup_intent),
    amountTotal: Math.max(0, Math.round(num(c.amount_total) ?? 0)),
    kind: str(obj(c.metadata).kind),
    companyId: str(obj(c.metadata).company_id) ?? str(c.client_reference_id),
  };
}

/** The payment method a PaymentIntent or SetupIntent used (only its id). */
export function paymentMethodOf(raw: unknown): string | null {
  return idOf(obj(raw).payment_method);
}

export const customerOf = (raw: unknown): string | null => idOf(obj(raw).customer);
