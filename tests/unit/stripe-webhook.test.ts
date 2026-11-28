import { describe, expect, it, vi } from "vitest";
import { signatureHeader, signPayload, verifyStripeSignature, SIGNATURE_TOLERANCE_SECONDS } from "@/server/payments/signature";
import { handleWebhook } from "@/server/payments/webhook";
import type { StripeBilling } from "@/server/payments/stripe";
import { checkoutFacts, invoiceFacts, parseEvent, subscriptionFacts } from "@/server/payments/objects";

// PAY1: Stripe webhook signatures (Stripe's documented scheme) and the handler's idempotency. Stripe is never called:
// the "admin" database client and the Stripe interface are fakes.

const SECRET = "whsec_test_0123456789abcdefghij";
const NOW = 1_800_000_000;
const body = JSON.stringify({ id: "evt_test_123456", object: "event", type: "invoice.paid", livemode: false, created: NOW, data: { object: { id: "in_test_123456", customer: "cus_test_123456", subscription: "sub_test_123456", amount_paid: 24900, status_transitions: { paid_at: NOW } } } });

describe("Stripe signature verification", () => {
  it("accepts the exact body signed with the endpoint secret", () => {
    expect(verifyStripeSignature(body, signatureHeader(body, SECRET, NOW), SECRET, NOW)).toEqual({ ok: true, timestamp: NOW });
  });
  it("refuses a bad signature, another secret, and a body changed by one character", () => {
    expect(verifyStripeSignature(body, `t=${NOW},v1=${"0".repeat(64)}`, SECRET, NOW)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyStripeSignature(body, signatureHeader(body, "whsec_other_0123456789", NOW), SECRET, NOW)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyStripeSignature(body.replace("24900", "24901"), signatureHeader(body, SECRET, NOW), SECRET, NOW)).toEqual({ ok: false, reason: "mismatch" });
  });
  it("refuses an old (replayed) or future timestamp outside the 5-minute tolerance", () => {
    const old = NOW - SIGNATURE_TOLERANCE_SECONDS - 1;
    expect(verifyStripeSignature(body, signatureHeader(body, SECRET, old), SECRET, NOW)).toEqual({ ok: false, reason: "timestamp" });
    expect(verifyStripeSignature(body, signatureHeader(body, SECRET, NOW + 400), SECRET, NOW)).toEqual({ ok: false, reason: "timestamp" });
    expect(verifyStripeSignature(body, signatureHeader(body, SECRET, NOW - 299), SECRET, NOW).ok).toBe(true);
  });
  it("refuses a missing or malformed header and a missing secret; accepts any valid v1 during a secret roll", () => {
    expect(verifyStripeSignature(body, null, SECRET, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(verifyStripeSignature(body, "v1=abc", SECRET, NOW)).toEqual({ ok: false, reason: "malformed" });
    expect(verifyStripeSignature(body, `t=${NOW}`, SECRET, NOW)).toEqual({ ok: false, reason: "malformed" });
    expect(verifyStripeSignature(body, signatureHeader(body, SECRET, NOW), null, NOW)).toEqual({ ok: false, reason: "no_secret" });
    const rolled = `t=${NOW},v1=${signPayload(body, "whsec_old_secret_000000", NOW)},v1=${signPayload(body, SECRET, NOW)},v0=ignored`;
    expect(verifyStripeSignature(body, rolled, SECRET, NOW).ok).toBe(true);
  });
});

describe("Stripe objects in both API shapes", () => {
  it("reads the subscription of an invoice from 2024 and 2025 payloads, and only ids and amounts", () => {
    expect(invoiceFacts({ id: "in_a12345", subscription: "sub_a12345", amount_paid: 100 })?.subscription).toBe("sub_a12345");
    expect(invoiceFacts({ id: "in_a12345", parent: { subscription_details: { subscription: "sub_b12345" } }, amount_paid: 100 })?.subscription).toBe("sub_b12345");
    expect(invoiceFacts({ id: "in_a12345" })?.subscription).toBeNull();
    const s = subscriptionFacts({ id: "sub_a12345", status: "active", items: { data: [{ id: "si_1", current_period_end: NOW, price: { lookup_key: "taviron_starter_monthly_24900" } }] } });
    expect(s).toMatchObject({ status: "active", lookupKey: "taviron_starter_monthly_24900", itemId: "si_1", currentPeriodEnd: new Date(NOW * 1000).toISOString() });
    expect(checkoutFacts({ id: "cs_test_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", metadata: { kind: "onboarding", company_id: "c" } })).toMatchObject({ kind: "onboarding", paymentIntent: "pi_1" });
    expect(parseEvent({ id: "nope", object: "event", type: "x" })).toBeNull();
  });
});

function fakes(beginResult: "new" | "done" | "busy" = "new") {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const admin = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push([fn, args]);
      if (fn === "billing_service_event_begin") return { data: beginResult, error: null };
      if (fn === "billing_service_company_for_customer") return { data: args.p_customer === "cus_test_123456" ? "00000000-0000-4000-8000-00000000c0de" : null, error: null };
      return { data: {}, error: null };
    }),
  };
  const stripe = {
    config: { configured: true, mode: "test", secretKey: "sk_test_x", webhookSecret: SECRET, apiBase: "https://api.stripe.com", taxEnabled: false, mocked: false },
    getSubscription: vi.fn(async () => ({ id: "sub_test_123456", customer: "cus_test_123456", status: "active", trialEnd: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, lookupKey: null, itemId: "si_1", companyId: null })),
  } as unknown as StripeBilling;
  return { admin: admin as never, stripe, calls };
}

describe("webhook handler", () => {
  it("records an invoice payment once, for the company of the recorded Stripe customer", async () => {
    const f = fakes();
    const r = await handleWebhook(f.admin, f.stripe, body, signatureHeader(body, SECRET, NOW), NOW);
    expect(r).toEqual({ status: 200, body: { received: true, outcome: "payment recorded" } });
    expect(f.calls.map((c) => c[0])).toEqual(["billing_service_event_begin", "billing_service_company_for_customer", "billing_service_invoice_paid", "billing_service_sync_subscription", "billing_service_event_finish"]);
    expect(f.calls[2][1]).toMatchObject({ p_invoice: "in_test_123456", p_amount_cents: 24900 });
  });
  it("does nothing for a bad signature, and nothing again for a replayed (already processed) event", async () => {
    const bad = fakes();
    expect((await handleWebhook(bad.admin, bad.stripe, body, `t=${NOW},v1=${"a".repeat(64)}`, NOW)).status).toBe(400);
    expect(bad.calls).toEqual([]);
    const replay = fakes("done");
    expect(await handleWebhook(replay.admin, replay.stripe, body, signatureHeader(body, SECRET, NOW), NOW)).toEqual({ status: 200, body: { received: true, outcome: "already processed" } });
    expect(replay.calls.map((c) => c[0])).toEqual(["billing_service_event_begin"]);
    const busy = fakes("busy");
    expect((await handleWebhook(busy.admin, busy.stripe, body, signatureHeader(body, SECRET, NOW), NOW)).status).toBe(409);
  });
  it("ignores live events on test keys and customers Taviron does not know", async () => {
    const live = body.replace('"livemode":false', '"livemode":true');
    const f = fakes();
    expect((await handleWebhook(f.admin, f.stripe, live, signatureHeader(live, SECRET, NOW), NOW)).body.outcome).toBe("ignored: other Stripe mode");
    expect(f.calls).toEqual([]);
    const stranger = body.replace(/cus_test_123456/g, "cus_someone_else");
    const g = fakes();
    expect((await handleWebhook(g.admin, g.stripe, stranger, signatureHeader(stranger, SECRET, NOW), NOW)).body.outcome).toBe("ignored: not a Taviron customer");
    expect(g.calls.map((c) => c[0])).not.toContain("billing_service_invoice_paid");
  });
});
