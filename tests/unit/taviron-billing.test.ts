import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TIERS, annualMonthlyCents } from "@/lib/site/pricing";
import { ALL_PRICE_SPECS, afterDiscount, planRecordMatches, pricesForPlan } from "@/lib/payments/plans";
import { lookupKey, parseLookupKey } from "@/lib/payments/price-keys";
import { BILLING_GRACE_DAYS, billingStartOn, graceEndsAt, readOnlyAllows, trialEndFor } from "@/lib/payments/rules";
import { parseStripeConfig } from "@/server/payments/config";
import { encodeForm } from "@/server/payments/client";
import { hostedUrl } from "@/server/payments/billing";
import { MONEY_PERMISSIONS, PERMISSIONS } from "@/lib/permissions";

// PAY1 (docs/BILLING.md): prices only from pricing.ts, billing-state rules, and the live-key refusal.

const migration = readFileSync(join(__dirname, "../../supabase/migrations/20261120025700_taviron_billing.sql"), "utf8");

describe("plans as Stripe prices", () => {
  it("has a monthly, an annual (10% off, paid monthly) and an onboarding price for every published tier", () => {
    expect(ALL_PRICE_SPECS).toHaveLength(TIERS.length * 3);
    for (const t of TIERS) {
      const monthly = pricesForPlan(t.key, "monthly")!;
      const annual = pricesForPlan(t.key, "annual")!;
      expect(monthly.monthlyCents).toBe(t.monthlyCents);
      expect(annual.monthlyCents).toBe(annualMonthlyCents(t.monthlyCents));
      expect(annual.monthlyCents).toBe(Math.round(t.monthlyCents * 0.9));
      expect(monthly.onboardingCents).toBe(t.onboardingCents);
      expect(ALL_PRICE_SPECS.map((s) => s.lookupKey)).toEqual(expect.arrayContaining([monthly.recurringKey, annual.recurringKey, monthly.onboardingKey]));
    }
    expect(pricesForPlan("starter", "monthly")?.recurringKey).toBe("taviron_starter_monthly_24900");
    expect(pricesForPlan("starter", "annual")?.recurringKey).toBe("taviron_starter_annual_22410");
    expect(pricesForPlan("starter", "monthly")?.onboardingKey).toBe("taviron_starter_onboarding_9900");
  });
  it("has no price for a custom plan or unknown terms, and keys carry the amount (a price change is a new key)", () => {
    expect(pricesForPlan("custom", "monthly")).toBeNull();
    expect(pricesForPlan("growth", "weekly")).toBeNull();
    expect(parseLookupKey("taviron_growth_annual_67410")).toEqual({ tier: "growth", kind: "annual", cents: 67410 });
    expect(parseLookupKey("growth")).toBeNull();
    expect(() => lookupKey("Growth", "monthly", 1)).toThrow();
    // The database accepts only these keys (recurring kinds).
    expect(migration).toContain("price_lookup_key ~ '^taviron_[a-z]+_(monthly|annual)_[0-9]+$'");
  });
  it("applies a founding discount only as a percentage set per company, and stops when the plan record differs", () => {
    expect(afterDiscount(74_900, 20)).toBe(59_920);
    expect(afterDiscount(74_900, null)).toBe(74_900);
    const p = pricesForPlan("growth", "monthly")!;
    expect(planRecordMatches(p, { monthly_cents: 74_900, onboarding_cents: 29_900 })).toBe(true);
    expect(planRecordMatches(p, { monthly_cents: 70_000, onboarding_cents: 29_900 })).toBe(false);
  });
  it("keeps founding discounts out of the site code", () => {
    const pricing = readFileSync(join(__dirname, "../../src/lib/site/pricing.ts"), "utf8");
    const plans = readFileSync(join(__dirname, "../../src/lib/payments/plans.ts"), "utf8");
    for (const src of [pricing, plans]) expect(src).not.toMatch(/founding[^\n]*\d+\s*%|FOUNDING_[A-Z_]*\s*=/i);
  });
});

describe("billing rules", () => {
  it("starts the plan at go-live or day 30 after signing, whichever comes first", () => {
    expect(billingStartOn(null, null)).toBeNull();
    expect(billingStartOn("2026-12-01", null)).toBe("2026-12-31");
    expect(billingStartOn("2026-12-01", "2026-12-10")).toBe("2026-12-10");
    expect(billingStartOn("2026-12-01", "2027-02-01")).toBe("2026-12-31");
    expect(migration).toMatch(/least\(b\.agreement_signed_on \+ 30,/);
  });
  it("gives Stripe a trial_end only while the start is in the future", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(trialEndFor("2026-12-31T06:00:00Z", now)).toBe(Date.parse("2026-12-31T06:00:00Z") / 1000);
    expect(trialEndFor("2026-12-01T12:01:00Z", now)).toBeNull();
    expect(trialEndFor(null, now)).toBeNull();
  });
  it("has 14 days of normal use after a failed payment, the same number as the database", () => {
    expect(BILLING_GRACE_DAYS).toBe(14);
    expect(migration).toContain("select interval '14 days'");
    expect(graceEndsAt("2026-12-01T00:00:00Z").toISOString()).toBe("2026-12-15T00:00:00.000Z");
  });
  it("while read-only lets reading, the drivers' day and the owner's own billing through, nothing else", () => {
    const owner = ["orders.view", "orders.edit", "taviron_billing.manage", "driver.portal"];
    expect(readOnlyAllows(["orders.view"], owner)).toBe(true);
    expect(readOnlyAllows(["orders.edit"], owner)).toBe(false);
    expect(readOnlyAllows(["taviron_billing.manage"], owner)).toBe(true);
    expect(readOnlyAllows(["driver.portal", "fleet.edit"], ["driver.portal"])).toBe(true);
    expect(readOnlyAllows(["driver.portal", "fleet.edit"], ["fleet.edit"])).toBe(false);
    expect(readOnlyAllows(["driver.portal"], [])).toBe(false);
  });
  it("is an owner-only money permission", () => {
    expect(PERMISSIONS).toContain("taviron_billing.manage");
    expect(MONEY_PERMISSIONS).toContain("taviron_billing.manage");
    expect(migration).toMatch(/'taviron_billing\.manage'\n {2}\]::text\[\]/);
  });
});

describe("Stripe settings", () => {
  it("refuses live keys unless the owner set STRIPE_LIVE_APPROVED=yes", () => {
    expect(parseStripeConfig({})).toMatchObject({ configured: false, reason: "missing" });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "pk_test_abcdefghijk" })).toMatchObject({ configured: false, reason: "invalid" });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_live_abcdefghijk1234" })).toMatchObject({ configured: false, reason: "live_not_approved" });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "rk_live_abcdefghijk1234", STRIPE_LIVE_APPROVED: "true" })).toMatchObject({ configured: false, reason: "live_not_approved" });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_live_abcdefghijk1234", STRIPE_LIVE_APPROVED: "yes" })).toMatchObject({ configured: true, mode: "live" });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_test_abcdefghijk1234" })).toMatchObject({ configured: true, mode: "test", taxEnabled: false, webhookSecret: null });
  });
  it("keeps Stripe Tax off unless STRIPE_TAX_ENABLED=yes, and uses a mock API only locally with a test key", () => {
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_test_abcdefghijk1234", STRIPE_TAX_ENABLED: "yes" })).toMatchObject({ taxEnabled: true });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_test_abcdefghijk1234", STRIPE_API_BASE: "http://127.0.0.1:12111" })).toMatchObject({ apiBase: "http://127.0.0.1:12111", mocked: true });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_test_abcdefghijk1234", STRIPE_API_BASE: "https://evil.example" })).toMatchObject({ apiBase: "https://api.stripe.com", mocked: false });
    expect(parseStripeConfig({ STRIPE_SECRET_KEY: "sk_live_abcdefghijk1234", STRIPE_LIVE_APPROVED: "yes", STRIPE_API_BASE: "http://127.0.0.1:12111" })).toMatchObject({ apiBase: "https://api.stripe.com" });
  });
  it("opens only Stripe's own pages", () => {
    const real = { config: { mocked: false, apiBase: "https://api.stripe.com" } } as Parameters<typeof hostedUrl>[0];
    expect(hostedUrl(real, "https://checkout.stripe.com/c/pay/cs_test_1")).toMatch(/^https:\/\/checkout/);
    expect(() => hostedUrl(real, "https://evil.example/pay")).toThrow();
    expect(() => hostedUrl(real, "http://127.0.0.1:12111/checkout/x")).toThrow();
  });
  it("form-encodes nested parameters the way Stripe reads them", () => {
    expect(decodeURIComponent(encodeForm({ items: [{ price: "price_1" }], metadata: { company_id: "c" }, trial_end: undefined, a: true }).join("&")))
      .toBe("items[0][price]=price_1&metadata[company_id]=c&a=true");
    expect(decodeURIComponent(encodeForm({ payment_method_types: ["card", "us_bank_account"] }).join("&"))).toBe("payment_method_types[0]=card&payment_method_types[1]=us_bank_account");
  });
});
