import { TIERS, annualMonthlyCents, type Tier } from "@/lib/site/pricing";
import { lookupKey, priceSpecs, type PriceSpec } from "@/lib/payments/price-keys";

// Taviron's plans as Stripe prices (PAY1). Prices come only from src/lib/site/pricing.ts (the published tiers);
// founding discounts are never here (an Admin sets them per company; they live in the database and in Stripe).

export type Terms = "monthly" | "annual";

export interface PlanPrices {
  tier: Tier;
  terms: Terms;
  /** What the plan costs per month (annual: 10% off, paid monthly), before any per-company discount. */
  monthlyCents: number;
  recurringKey: string;
  onboardingCents: number;
  onboardingKey: string;
}

export function tierByKey(key: string | null | undefined): Tier | null {
  return TIERS.find((t) => t.key === key) ?? null;
}

/** The Stripe prices of a plan, or null for a custom plan (billed by Taviron directly, not through Stripe here). */
export function pricesForPlan(planKey: string | null | undefined, terms: string | null | undefined): PlanPrices | null {
  const tier = tierByKey(planKey);
  if (!tier || (terms !== "monthly" && terms !== "annual")) return null;
  const monthlyCents = terms === "annual" ? annualMonthlyCents(tier.monthlyCents) : tier.monthlyCents;
  return {
    tier,
    terms,
    monthlyCents,
    recurringKey: lookupKey(tier.key, terms, monthlyCents),
    onboardingCents: tier.onboardingCents,
    onboardingKey: lookupKey(tier.key, "onboarding", tier.onboardingCents),
  };
}

/** The price after a founding discount, rounded to the cent (Stripe applies the coupon on each bill). */
export function afterDiscount(cents: number, percentOff: number | null | undefined): number {
  if (!percentOff) return cents;
  return Math.round((cents * (100 - percentOff)) / 100);
}

/**
 * Taviron's records (the plan version in the console) must match the published price before anything is charged.
 * A mismatch is stopped and explained, never guessed.
 */
export function planRecordMatches(prices: PlanPrices, record: { monthly_cents: number | null; onboarding_cents: number | null }): boolean {
  return record.monthly_cents === prices.tier.monthlyCents && record.onboarding_cents === prices.tier.onboardingCents;
}

export const ALL_PRICE_SPECS: PriceSpec[] = priceSpecs(TIERS, annualMonthlyCents);
