// Stripe price lookup keys for Taviron's own plans (PAY1, docs/BILLING.md). No imports on purpose: the owner's setup
// script (scripts/stripe-setup.mjs) imports this file and src/lib/site/pricing.ts directly with Node, so the prices
// Stripe holds are made from the same published numbers and the same keys the app looks up.
//
// A key carries the amount in cents, so a price change on the website makes a NEW Stripe price (and key); a company
// already billed keeps the price it agreed to. Keys are never typed by people and never shown to customers.

export type PriceKind = "monthly" | "annual" | "onboarding";

export interface TierLike {
  key: string;
  name: string;
  monthlyCents: number;
  onboardingCents: number;
}

export interface PriceSpec {
  lookupKey: string;
  tier: string;
  kind: PriceKind;
  /** The Stripe product the price belongs to (custom id, created once). */
  productId: string;
  productName: string;
  /** Cents per month for monthly and annual (the annual commitment is paid monthly), once for onboarding. */
  unitAmount: number;
  recurring: boolean;
  nickname: string;
}

const KEY = /^taviron_([a-z]+)_(monthly|annual|onboarding)_(\d+)$/;

export function lookupKey(tier: string, kind: PriceKind, cents: number): string {
  if (!/^[a-z]+$/.test(tier) || !Number.isInteger(cents) || cents < 0) throw new Error("Invalid plan price.");
  return `taviron_${tier}_${kind}_${cents}`;
}

export function parseLookupKey(key: string | null | undefined): { tier: string; kind: PriceKind; cents: number } | null {
  const m = KEY.exec(key ?? "");
  return m ? { tier: m[1], kind: m[2] as PriceKind, cents: Number(m[3]) } : null;
}

/** Every price the tiers need: monthly, annual commitment (paid monthly) and the one-time onboarding fee. */
export function priceSpecs(tiers: readonly TierLike[], annualMonthly: (monthlyCents: number) => number): PriceSpec[] {
  return tiers.flatMap((t) => {
    const plan = { productId: `taviron_plan_${t.key}`, productName: `Taviron ${t.name} plan` };
    const annual = annualMonthly(t.monthlyCents);
    return [
      { ...plan, lookupKey: lookupKey(t.key, "monthly", t.monthlyCents), tier: t.key, kind: "monthly" as const, unitAmount: t.monthlyCents, recurring: true, nickname: `${t.name}, monthly` },
      { ...plan, lookupKey: lookupKey(t.key, "annual", annual), tier: t.key, kind: "annual" as const, unitAmount: annual, recurring: true, nickname: `${t.name}, annual commitment paid monthly` },
      { productId: `taviron_onboarding_${t.key}`, productName: `Taviron ${t.name} onboarding`, lookupKey: lookupKey(t.key, "onboarding", t.onboardingCents), tier: t.key,
        kind: "onboarding" as const, unitAmount: t.onboardingCents, recurring: false, nickname: `${t.name}, onboarding fee` },
    ];
  });
}
