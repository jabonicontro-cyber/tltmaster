import "server-only";
import { stripeClient, type StripeClient, type StripeError, type StripeParams } from "@/server/payments/client";
import { stripeConfig, type StripeConfig } from "@/server/payments/config";
import { paymentMethodOf, subscriptionFacts, type SubscriptionFacts } from "@/server/payments/objects";

// The narrow interface Taviron uses to talk to Stripe (PAY1). Nothing else in the app calls Stripe. Card and bank
// details are only ever entered on Stripe-hosted pages (Checkout, Customer Portal, hosted invoice page); these calls
// pass ids, prices and dates only.

/** Card and ACH bank debit (US bank account); the owner chooses on Stripe's page. */
export const PAYMENT_METHOD_TYPES = ["card", "us_bank_account"];

export class BillingError extends Error {
  constructor(message: string, readonly stripe?: StripeError) {
    super(message);
    this.name = "BillingError";
  }
}

type Configured = Extract<StripeConfig, { configured: true }>;

export interface StripeBilling {
  readonly config: Configured;
  findPrices(lookupKeys: string[]): Promise<Map<string, string>>;
  createCustomer(input: { companyId: string; name: string; email: string | null }): Promise<string>;
  checkoutOnboarding(input: { customer: string; priceId: string; companyId: string; successUrl: string; cancelUrl: string }): Promise<{ id: string; url: string }>;
  checkoutSetup(input: { customer: string; companyId: string; successUrl: string; cancelUrl: string }): Promise<{ id: string; url: string }>;
  portal(input: { customer: string; returnUrl: string }): Promise<string>;
  getCheckout(id: string): Promise<{ id: string; status: "open" | "complete" | "expired"; url: string | null }>;
  expireCheckout(id: string): Promise<"expired" | "complete">;
  getSubscription(id: string): Promise<SubscriptionFacts>;
  createSubscription(input: { customer: string; priceId: string; paymentMethod: string; trialEnd: number | null; coupon: string | null; companyId: string; idempotencyKey: string }): Promise<SubscriptionFacts>;
  endTrialNow(subscriptionId: string, idempotencyKey: string): Promise<SubscriptionFacts>;
  changePrice(subscriptionId: string, itemId: string, priceId: string, idempotencyKey: string): Promise<SubscriptionFacts>;
  ensureCoupon(id: string, percentOff: number): Promise<void>;
  setCoupon(subscriptionId: string, coupon: string | null, idempotencyKey: string): Promise<void>;
  paymentMethodOfPaymentIntent(id: string): Promise<string | null>;
  paymentMethodOfSetupIntent(id: string): Promise<string | null>;
}

const fail = (what: string, e: StripeError): never => {
  // Type, code and status only (never the key, never the request).
  console.error("stripe: request failed", { what, status: e.status, type: e.type, code: e.code });
  throw new BillingError("Stripe could not complete this right now. Nothing was charged twice; try again in a moment.", e);
};

async function call<T>(client: StripeClient, what: string, method: "GET" | "POST" | "DELETE", path: string, params?: StripeParams, idempotencyKey?: string): Promise<T> {
  const r = await client.request<T>(method, path, params, { idempotencyKey });
  if (!r.ok) return fail(what, r.error);
  return r.data;
}

const sub = (raw: unknown): SubscriptionFacts => {
  const s = subscriptionFacts(raw);
  if (!s) throw new BillingError("Stripe returned something unexpected.");
  return s;
};

const ident = (v: string, prefix: string) => {
  if (!new RegExp(`^${prefix}_[A-Za-z0-9_]{3,120}$`).test(v)) throw new BillingError("Invalid Stripe reference.");
  return v;
};

export function stripeBilling(config: Configured, fetchImpl?: typeof fetch): StripeBilling {
  const client = stripeClient(config, fetchImpl);
  const tax = config.taxEnabled ? { automatic_tax: { enabled: true } } : {};
  return {
    config,
    async findPrices(lookupKeys) {
      const r = await call<{ data: Array<{ id: string; lookup_key: string | null; active: boolean }> }>(client, "prices", "GET", "/v1/prices",
        { active: true, limit: 100, lookup_keys: lookupKeys });
      return new Map(r.data.filter((p) => p.active && p.lookup_key).map((p) => [p.lookup_key as string, p.id]));
    },
    async createCustomer({ companyId, name, email }) {
      const r = await call<{ id: string }>(client, "customer", "POST", "/v1/customers",
        { name: name.slice(0, 200), email: email ?? undefined, metadata: { company_id: companyId } }, `taviron-customer-${companyId}`);
      return ident(r.id, "cus");
    },
    async checkoutOnboarding({ customer, priceId, companyId, successUrl, cancelUrl }) {
      const r = await call<{ id: string; url: string }>(client, "checkout", "POST", "/v1/checkout/sessions", {
        mode: "payment", customer, client_reference_id: companyId,
        line_items: [{ price: priceId, quantity: 1 }],
        payment_method_types: PAYMENT_METHOD_TYPES,
        // Saved for the monthly plan (charged later, off-session; ACH collects the mandate on Stripe's page).
        payment_intent_data: { setup_future_usage: "off_session", metadata: { company_id: companyId, kind: "onboarding" } },
        metadata: { company_id: companyId, kind: "onboarding" },
        success_url: successUrl, cancel_url: cancelUrl,
        ...(config.taxEnabled ? { ...tax, billing_address_collection: "required", customer_update: { address: "auto", name: "auto" } } : {}),
      });
      return { id: ident(r.id, "cs"), url: r.url };
    },
    async checkoutSetup({ customer, companyId, successUrl, cancelUrl }) {
      const r = await call<{ id: string; url: string }>(client, "checkout", "POST", "/v1/checkout/sessions", {
        mode: "setup", customer, client_reference_id: companyId,
        payment_method_types: PAYMENT_METHOD_TYPES,
        setup_intent_data: { metadata: { company_id: companyId, kind: "setup" } },
        metadata: { company_id: companyId, kind: "setup" },
        success_url: successUrl, cancel_url: cancelUrl,
        ...(config.taxEnabled ? { billing_address_collection: "required", customer_update: { address: "auto", name: "auto" } } : {}),
      });
      return { id: ident(r.id, "cs"), url: r.url };
    },
    async portal({ customer, returnUrl }) {
      const r = await call<{ url: string }>(client, "portal", "POST", "/v1/billing_portal/sessions", { customer, return_url: returnUrl });
      return r.url;
    },
    async getCheckout(id) {
      const r = await call<{ id: string; status: string; url?: string | null }>(client, "checkout", "GET", `/v1/checkout/sessions/${ident(id, "cs")}`);
      const status = r.status === "open" || r.status === "complete" ? r.status : "expired";
      return { id: r.id, status, url: r.url ?? null };
    },
    async expireCheckout(id) {
      const r = await client.request<{ status: string }>("POST", `/v1/checkout/sessions/${ident(id, "cs")}/expire`, {}, { idempotencyKey: `taviron-expire-${id}` });
      if (r.ok) return r.data.status === "complete" ? "complete" : "expired";
      // Already expired is fine; a completed session cannot be expired (it was paid).
      if (r.error.status === 400 && /complete/i.test(r.error.message)) return "complete";
      if (r.error.status === 400 || r.error.status === 404) return "expired";
      return fail("checkout_expire", r.error);
    },
    async getSubscription(id) {
      return sub(await call(client, "subscription", "GET", `/v1/subscriptions/${ident(id, "sub")}`));
    },
    async createSubscription({ customer, priceId, paymentMethod, trialEnd, coupon, companyId, idempotencyKey }) {
      return sub(await call(client, "subscription", "POST", "/v1/subscriptions", {
        customer, items: [{ price: priceId }], default_payment_method: paymentMethod, off_session: true,
        collection_method: "charge_automatically",
        // Before the start (go-live or day 30) nothing is charged; the billing cycle is anchored on trial_end.
        trial_end: trialEnd ?? undefined,
        discounts: coupon ? [{ coupon }] : undefined,
        metadata: { company_id: companyId }, ...tax,
      }, idempotencyKey));
    },
    async endTrialNow(subscriptionId, idempotencyKey) {
      return sub(await call(client, "subscription", "POST", `/v1/subscriptions/${ident(subscriptionId, "sub")}`, { trial_end: "now" }, idempotencyKey));
    },
    async changePrice(subscriptionId, itemId, priceId, idempotencyKey) {
      // From the next bill; nothing is charged for the change itself (no proration).
      return sub(await call(client, "subscription", "POST", `/v1/subscriptions/${ident(subscriptionId, "sub")}`,
        { items: [{ id: itemId, price: priceId }], proration_behavior: "none" }, idempotencyKey));
    },
    async ensureCoupon(id, percentOff) {
      const r = await client.request<{ id: string }>("POST", "/v1/coupons", { id, percent_off: percentOff, duration: "forever", name: "Founding customer" }, { idempotencyKey: `taviron-coupon-${id}` });
      if (!r.ok && r.error.code !== "resource_already_exists") fail("coupon", r.error);
    },
    async setCoupon(subscriptionId, coupon, idempotencyKey) {
      if (coupon) await call(client, "subscription", "POST", `/v1/subscriptions/${ident(subscriptionId, "sub")}`, { discounts: [{ coupon }] }, idempotencyKey);
      else {
        const r = await client.request("DELETE", `/v1/subscriptions/${ident(subscriptionId, "sub")}/discount`);
        if (!r.ok && r.error.status !== 404) fail("discount", r.error);
      }
    },
    async paymentMethodOfPaymentIntent(id) {
      return paymentMethodOf(await call(client, "payment_intent", "GET", `/v1/payment_intents/${ident(id, "pi")}`));
    },
    async paymentMethodOfSetupIntent(id) {
      return paymentMethodOf(await call(client, "setup_intent", "GET", `/v1/setup_intents/${ident(id, "seti")}`));
    },
  };
}

/** The configured Stripe connection, or null when billing is not set up (no key, an invalid key, an unapproved live key). */
export function stripeOrNull(): StripeBilling | null {
  const c = stripeConfig();
  return c.configured ? stripeBilling(c) : null;
}
