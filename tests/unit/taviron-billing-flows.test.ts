import { describe, expect, it, vi } from "vitest";
import { checkoutUrl, createSubscriptionIfNeeded } from "@/server/payments/billing";
import { BillingError, type StripeBilling } from "@/server/payments/stripe";
import { handleWebhook } from "@/server/payments/webhook";
import { signatureHeader } from "@/server/payments/signature";
import type { BillingState } from "@/lib/payments/rules";

// PAY1 security review fixes (2026-11-28), with fakes for the database and Stripe (Stripe is never called):
// the founding discount is in Stripe before any subscription, one Checkout at a time, one subscription per agreement,
// and a payment failure that is already resolved never starts the 14 days.

const COMPANY = "00000000-0000-4000-8000-00000000c0de";
const SECRET = "whsec_test_0123456789abcdefghij";

function ctx(over: Partial<BillingState> = {}): BillingState {
  return {
    company_id: COMPANY, company_name: "Copperleaf Haul", demo: false, status: "payment_setup_due", exempt: null, read_only: false, stage: "onboarding",
    terms: "monthly", offer: "founding", agreed_monthly_cents: 19920, onboarding_fee_cents: 9900, onboarding_fee_status: "paid", go_live_on: null, live_at: null,
    plan: { key: "starter", name: "Starter", version: 1, monthly_cents: 24900, onboarding_cents: 9900, trucks: 10, bases: 1, from_price: false },
    agreement_signed_on: "2026-11-28", agreement_signed_via: "console", agreement_signed_at: "2026-11-28T15:00:00.123+00:00",
    billing_starts_on: "2026-12-28", billing_starts_at: "2026-12-28T06:00:00Z", subscription_status: "none", subscription_starts_at: null, current_period_end: null,
    cancel_at_period_end: false, onboarding_paid_at: "2026-11-28T15:01:00Z", onboarding_failed_at: null, payment_failed_at: null, grace_ends_at: null, open_invoice_url: null,
    last_payment_at: null, has_customer: true, has_subscription: false, price_lookup_key: null, founding_percent_off: 20, usage: { trucks: 3, bases: 1 }, next_plan_key: null,
    upgrade: null, today: "2026-11-28", stripe_mode: "test", stripe_customer_id: "cus_test1234567", stripe_subscription_id: null, founding_coupon_id: null,
    ...over,
  };
}

function fakes(state: BillingState, opts: { couponFails?: boolean; checkout?: { status: "open" | "complete" | "expired"; url: string | null } } = {}) {
  const calls: string[] = [];
  const rpcs: Array<[string, Record<string, unknown>]> = [];
  const admin = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcs.push([fn, args]);
      if (fn === "billing_service_context") return { data: state, error: null };
      if (fn === "billing_service_company_for_customer") return { data: COMPANY, error: null };
      if (fn === "billing_service_event_begin") return { data: "new", error: null };
      if (fn === "billing_service_onboarding_paid") return { data: "duplicate", error: null };
      return { data: state, error: null };
    }),
  };
  const sub = { id: "sub_test1234567", customer: "cus_test1234567", status: "trialing", trialEnd: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, lookupKey: "taviron_starter_monthly_24900", itemId: "si_1", companyId: COMPANY };
  const stripe = {
    config: { configured: true, mode: "test", secretKey: "sk_test_x", webhookSecret: SECRET, apiBase: "http://127.0.0.1:12111", taxEnabled: false, mocked: true },
    ensureCoupon: vi.fn(async () => { calls.push("ensureCoupon"); if (opts.couponFails) throw new BillingError("Stripe could not complete this right now."); }),
    findPrices: vi.fn(async (keys: string[]) => new Map(keys.map((k) => [k, `price_${k}`]))),
    createSubscription: vi.fn(async (input: unknown) => { calls.push("createSubscription"); return { ...sub, input }; }),
    getCheckout: vi.fn(async (id: string) => ({ id, ...(opts.checkout ?? { status: "expired", url: null }) })),
    expireCheckout: vi.fn(async () => { calls.push("expireCheckout"); return "expired" as const; }),
    checkoutOnboarding: vi.fn(async () => { calls.push("checkoutOnboarding"); return { id: "cs_test_new1", url: "http://127.0.0.1:12111/checkout/cs_test_new1" }; }),
    checkoutSetup: vi.fn(async () => { calls.push("checkoutSetup"); return { id: "cs_test_new2", url: "http://127.0.0.1:12111/checkout/cs_test_new2" }; }),
    getSubscription: vi.fn(async () => sub),
    paymentMethodOfPaymentIntent: vi.fn(async () => "pm_test1"),
  } as unknown as StripeBilling;
  return { admin: admin as never, stripe, calls, rpcs, sub };
}

describe("founding discount before the subscription (HIGH)", () => {
  it("creates and records the coupon first, then the subscription with it, keyed per company and agreement", async () => {
    const f = fakes(ctx());
    await createSubscriptionIfNeeded(f.admin, f.stripe, COMPANY, "pm_test1", Date.parse("2026-11-28T16:00:00Z"));
    expect(f.calls).toEqual(["ensureCoupon", "createSubscription"]);
    expect(f.rpcs.find(([fn]) => fn === "billing_service_store_coupon")?.[1]).toMatchObject({ p_percent: 20, p_live: false, p_coupon: expect.stringMatching(/^taviron_founding_.+_2000$/) });
    const input = (f.stripe.createSubscription as ReturnType<typeof vi.fn>).mock.calls[0][0] as { coupon: string; idempotencyKey: string; trialEnd: number };
    expect(input.coupon).toMatch(/_2000$/);
    expect(input.idempotencyKey).toBe(`taviron-subscription-${COMPANY}-20261128150000123000`);
    expect(input.trialEnd).toBe(Date.parse("2026-12-28T06:00:00Z") / 1000);
  });
  it("creates no subscription when the coupon cannot be made (the webhook fails and Stripe retries later)", async () => {
    const f = fakes(ctx(), { couponFails: true });
    await expect(createSubscriptionIfNeeded(f.admin, f.stripe, COMPANY, "pm_test1")).rejects.toThrow(BillingError);
    expect(f.calls).toEqual(["ensureCoupon"]);
  });
  it("uses a coupon already in Stripe, and none without a founding price", async () => {
    const a = fakes(ctx({ founding_coupon_id: "taviron_founding_x_2000" }));
    await createSubscriptionIfNeeded(a.admin, a.stripe, COMPANY, "pm_test1");
    expect(a.calls).toEqual(["createSubscription"]);
    const b = fakes(ctx({ founding_percent_off: null }));
    await createSubscriptionIfNeeded(b.admin, b.stripe, COMPANY, "pm_test1");
    expect(b.calls).toEqual(["createSubscription"]);
    expect(((b.stripe.createSubscription as ReturnType<typeof vi.fn>).mock.calls[0][0] as { coupon: string | null }).coupon).toBeNull();
  });
});

describe("one payment page at a time (no double onboarding fee)", () => {
  const due = { status: "onboarding_fee_due" as const, onboarding_fee_status: "due" as const, onboarding_paid_at: null, checkout_session_id: "cs_test_open1", checkout_kind: "onboarding" as const };
  it("reuses the open Checkout of the same kind", async () => {
    const f = fakes(ctx(due), { checkout: { status: "open", url: "http://127.0.0.1:12111/checkout/cs_test_open1" } });
    expect(await checkoutUrl(f.admin, f.stripe, COMPANY, "http://localhost")).toBe("http://127.0.0.1:12111/checkout/cs_test_open1");
    expect(f.calls).toEqual([]);
  });
  it("expires an open Checkout of another kind before making a new one, and records the new one", async () => {
    const f = fakes(ctx({ ...due, checkout_kind: "setup" }), { checkout: { status: "open", url: "http://127.0.0.1:12111/checkout/cs_test_open1" } });
    expect(await checkoutUrl(f.admin, f.stripe, COMPANY, "http://localhost")).toBe("http://127.0.0.1:12111/checkout/cs_test_new1");
    expect(f.calls).toEqual(["expireCheckout", "checkoutOnboarding"]);
    expect(f.rpcs.find(([fn]) => fn === "billing_service_set_checkout")?.[1]).toMatchObject({ p_session: "cs_test_new1", p_kind: "onboarding" });
  });
  it("stops when the last Checkout was just paid (the webhook is about to record it)", async () => {
    const f = fakes(ctx(due), { checkout: { status: "complete", url: null } });
    await expect(checkoutUrl(f.admin, f.stripe, COMPANY, "http://localhost")).rejects.toThrow(/just received/);
    expect(f.calls).toEqual([]);
  });
});

async function post(f: ReturnType<typeof fakes>, type: string, object: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: `evt_test_${now}${Math.random().toString(36).slice(2, 8)}`, object: "event", type, livemode: false, created: now, data: { object } });
  return handleWebhook(f.admin, f.stripe, body, signatureHeader(body, SECRET, now), now);
}

describe("payment failures that are already resolved change nothing (LOW)", () => {
  const invoice = { id: "in_test_1234567", customer: "cus_test1234567", subscription: "sub_test1234567", hosted_invoice_url: "https://invoice.stripe.com/i/x" };
  it("ignores a failure notice for a paid or void invoice, or while the subscription is active", async () => {
    for (const [inv, status] of [[{ ...invoice, status: "paid" }, "past_due"], [{ ...invoice, status: "void" }, "past_due"], [{ ...invoice, status: "open" }, "active"]] as const) {
      const f = fakes(ctx());
      f.sub.status = status;
      const r = await post(f, "invoice.payment_failed", inv);
      expect(r.body.outcome).toMatch(/^ignored/);
      expect(f.rpcs.map(([fn]) => fn)).not.toContain("billing_service_invoice_failed");
    }
  });
  it("records a failure for an open invoice while Stripe says past due, with the mode", async () => {
    const f = fakes(ctx());
    f.sub.status = "past_due";
    expect((await post(f, "invoice.payment_failed", { ...invoice, status: "open" })).body.outcome).toBe("payment failure recorded");
    expect(f.rpcs.find(([fn]) => fn === "billing_service_invoice_failed")?.[1]).toMatchObject({ p_live: false });
  });
  it("a second onboarding payment is flagged and creates nothing", async () => {
    const f = fakes(ctx());
    const r = await post(f, "checkout.session.completed", { id: "cs_test_x1", mode: "payment", customer: "cus_test1234567", payment_status: "paid", payment_intent: "pi_test_dup1", amount_total: 9900, metadata: { kind: "onboarding", company_id: COMPANY } });
    expect(r.body.outcome).toBe("second onboarding payment flagged for Taviron");
    expect(f.calls).toEqual([]);
  });
});
