import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSubscriptionIfNeeded, syncSubscription } from "@/server/payments/billing";
import { checkoutFacts, customerOf, invoiceFacts, parseEvent, subscriptionFacts, type StripeEventFacts } from "@/server/payments/objects";
import { verifyStripeSignature } from "@/server/payments/signature";
import type { StripeBilling } from "@/server/payments/stripe";

// The Stripe webhook (PAY1): signature first, then each event id is handled once (private.stripe_events). The company
// is found from the Stripe customer Taviron recorded, never from anything the event merely claims. Subscription state
// is read back from Stripe, so the order in which events arrive does not matter. Taviron sends no email: Stripe's own
// receipts and reminder emails are configured in Stripe (docs/BILLING.md).

export const HANDLED_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
] as const;

export type WebhookOutcome = { status: number; body: { received: boolean; outcome?: string; error?: string } };

const out = (status: number, outcome: string, received = status < 300): WebhookOutcome => ({ status, body: received ? { received, outcome } : { received, error: outcome } });

export async function handleWebhook(admin: SupabaseClient, stripe: StripeBilling, rawBody: string, signature: string | null, nowSeconds = Math.floor(Date.now() / 1000)): Promise<WebhookOutcome> {
  const check = verifyStripeSignature(rawBody, signature, stripe.config.webhookSecret, nowSeconds);
  if (!check.ok) return out(check.reason === "no_secret" ? 503 : 400, check.reason === "no_secret" ? "The webhook secret is not set." : "Invalid signature.", false);
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return out(400, "Not JSON.", false);
  }
  const event = parseEvent(json);
  if (!event) return out(400, "Not a Stripe event.", false);
  // A live event never changes anything while Taviron runs on test keys (and the other way round).
  if (event.livemode !== (stripe.config.mode === "live")) return out(200, "ignored: other Stripe mode");

  const begin = await admin.rpc("billing_service_event_begin", { p_id: event.id, p_type: event.type });
  if (begin.error) return out(500, "Could not record the event.", false);
  if (begin.data === "done") return out(200, "already processed");
  if (begin.data === "busy") return out(409, "Being processed.", false);

  let company: string | null = null;
  try {
    const r = await apply(admin, stripe, event);
    company = r.company;
    await admin.rpc("billing_service_event_finish", { p_id: event.id, p_ok: true, p_outcome: r.outcome, p_company: company });
    return out(200, r.outcome);
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 200) : "failed";
    await admin.rpc("billing_service_event_finish", { p_id: event.id, p_ok: false, p_outcome: msg, p_company: company });
    console.error("stripe webhook: event failed", { type: event.type });
    // Stripe retries a non-2xx delivery; every step is idempotent.
    return out(500, "Processing failed; Stripe will retry.", false);
  }
}

async function companyFor(admin: SupabaseClient, customer: string | null, live: boolean): Promise<string | null> {
  if (!customer) return null;
  const { data, error } = await admin.rpc("billing_service_company_for_customer", { p_customer: customer, p_live: live });
  if (error) throw new Error("Could not look up the customer.");
  return (data as string | null) ?? null;
}

async function apply(admin: SupabaseClient, stripe: StripeBilling, event: StripeEventFacts): Promise<{ company: string | null; outcome: string }> {
  if (!(HANDLED_EVENTS as readonly string[]).includes(event.type)) return { company: null, outcome: "ignored: not used by Taviron" };
  const live = event.livemode;
  const company = await companyFor(admin, customerOf(event.object), live);
  if (!company) return { company: null, outcome: "ignored: not a Taviron customer" };
  const at = new Date((event.created || Math.floor(Date.now() / 1000)) * 1000).toISOString();

  if (event.type.startsWith("checkout.session.")) {
    const c = checkoutFacts(event.object);
    if (!c) return { company, outcome: "ignored: unreadable checkout" };
    if (c.companyId && c.companyId !== company) return { company, outcome: "ignored: company does not match the customer" };
    if (event.type === "checkout.session.async_payment_failed") {
      await rpc(admin, "billing_service_onboarding_failed", { p_company: company, p_at: at, p_live: live });
      return { company, outcome: "onboarding payment failed" };
    }
    if (c.mode === "payment" && c.kind === "onboarding") {
      // Card: paid at once. ACH: "unpaid" until the bank debit clears (async_payment_succeeded follows).
      if (c.paymentStatus !== "paid" || !c.paymentIntent) return { company, outcome: "waiting for the bank debit" };
      const paid = await rpcData<string>(admin, "billing_service_onboarding_paid", { p_company: company, p_ref: c.paymentIntent, p_amount_cents: c.amountTotal, p_paid_at: at, p_live: live });
      // A second onboarding payment: recorded and flagged for the team (refund decided by a person), nothing else.
      if (paid === "duplicate") return { company, outcome: "second onboarding payment flagged for Taviron" };
      const pm = await stripe.paymentMethodOfPaymentIntent(c.paymentIntent);
      if (!pm) return { company, outcome: "onboarding paid; no saved payment method" };
      return { company, outcome: `onboarding paid; ${await createSubscriptionIfNeeded(admin, stripe, company, pm)}` };
    }
    if (c.mode === "setup" && c.kind === "setup" && c.setupIntent) {
      const pm = await stripe.paymentMethodOfSetupIntent(c.setupIntent);
      if (!pm) return { company, outcome: "no payment method saved" };
      return { company, outcome: `payment method saved; ${await createSubscriptionIfNeeded(admin, stripe, company, pm)}` };
    }
    return { company, outcome: "ignored: not a Taviron checkout" };
  }

  if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
    const inv = invoiceFacts(event.object);
    if (!inv) return { company, outcome: "ignored: unreadable invoice" };
    if (!inv.subscription) return { company, outcome: "ignored: not a plan invoice" };
    // Stripe's current subscription state first: a failure already recovered (paid meanwhile) starts no grace.
    const current = await stripe.getSubscription(inv.subscription);
    if (event.type === "invoice.paid") {
      await rpc(admin, "billing_service_invoice_paid", { p_company: company, p_invoice: inv.id, p_amount_cents: inv.amountPaid, p_paid_at: inv.paidAt ?? at, p_live: live });
      await syncSubscription(admin, company, current, live);
      return { company, outcome: "payment recorded" };
    }
    // A failure notice for an invoice that is paid or void by now, or while the subscription is in good standing,
    // changes nothing (the 14 days must not start, or restart, by mistake).
    if (inv.status === "paid" || inv.status === "void" || current.status === "active" || current.status === "trialing") {
      await syncSubscription(admin, company, current, live);
      return { company, outcome: "ignored: invoice paid, void or subscription in good standing" };
    }
    await rpc(admin, "billing_service_invoice_failed", { p_company: company, p_invoice: inv.id, p_url: inv.hostedUrl ?? "", p_at: at, p_live: live });
    await syncSubscription(admin, company, current, live);
    return { company, outcome: "payment failure recorded" };
  }

  // customer.subscription.*: read the current state back from Stripe (events can arrive out of order).
  const s = subscriptionFacts(event.object);
  if (!s) return { company, outcome: "ignored: unreadable subscription" };
  const current = event.type === "customer.subscription.deleted" ? s : await stripe.getSubscription(s.id);
  await syncSubscription(admin, company, current, live);
  return { company, outcome: `subscription ${current.status}` };
}

async function rpc(admin: SupabaseClient, fn: string, args: Record<string, unknown>) {
  await rpcData(admin, fn, args);
}

async function rpcData<T>(admin: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw new Error(`${fn} failed (${error.code ?? "error"})`);
  return data as T;
}
