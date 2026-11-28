import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { pricesForPlan, planRecordMatches } from "@/lib/payments/plans";
import { trialEndFor, type BillingState } from "@/lib/payments/rules";
import { BillingError, type StripeBilling } from "@/server/payments/stripe";
import type { SubscriptionFacts } from "@/server/payments/objects";

// The billing steps (PAY1), shared by the owner's actions, the console, the webhook and the daily job. The database
// decides who may do what and records everything; Stripe is called only from here, with idempotency keys, and its
// answer is written back with the service role. `admin` is always the service-role client.
//
// Test and live mode share one database (Preview and Production): every write says which Stripe mode it comes from,
// and the database treats ids stored from the other mode as none (private.billing_mode_reset).

const isLive = (stripe: Pick<StripeBilling, "config">) => stripe.config.mode === "live";

export async function serviceContext(admin: SupabaseClient, companyId: string, live: boolean): Promise<BillingState> {
  const { data, error } = await admin.rpc("billing_service_context", { p_company: companyId, p_live: live });
  if (error || !data) throw new BillingError("The billing record could not be read. Nothing was charged.");
  return data as BillingState;
}

/** The Stripe prices for the company's plan, checked against Taviron's own record of the plan. */
export function planPrices(ctx: BillingState) {
  const prices = pricesForPlan(ctx.plan?.key, ctx.terms);
  if (!prices || !ctx.plan) throw new BillingError("This plan is billed by Taviron directly, not through this page.");
  if (!planRecordMatches(prices, ctx.plan)) {
    throw new BillingError("The plan's price in Taviron's records is different from the published price. Taviron has to correct it before anything is charged.");
  }
  return prices;
}

async function priceId(stripe: StripeBilling, key: string): Promise<string> {
  const id = (await stripe.findPrices([key])).get(key);
  if (!id) throw new BillingError("Taviron's prices are not set up in Stripe yet (run scripts/stripe-setup.mjs). Nothing was charged.");
  return id;
}

async function ensureCustomer(admin: SupabaseClient, stripe: StripeBilling, ctx: BillingState): Promise<string> {
  if (ctx.stripe_customer_id) return ctx.stripe_customer_id;
  const customer = await stripe.createCustomer({ companyId: ctx.company_id, name: ctx.company_name, email: ctx.owner_email ?? null });
  const { error } = await admin.rpc("billing_service_set_customer", { p_company: ctx.company_id, p_customer: customer, p_live: isLive(stripe) });
  if (error) throw new BillingError("The Stripe customer could not be recorded. Nothing was charged.");
  return customer;
}

/**
 * A Stripe-hosted page to pay the onboarding fee (saving the card or bank account for the plan) or to save one. Never
 * two open payment pages for one company: an open session of the same kind is reused, any other open one is expired
 * first, and one that was just paid stops here (the webhook is about to record it), so the fee cannot be paid twice.
 */
export async function checkoutUrl(admin: SupabaseClient, stripe: StripeBilling, companyId: string, baseUrl: string): Promise<string> {
  const live = isLive(stripe);
  const ctx = await serviceContext(admin, companyId, live);
  if (ctx.exempt) throw new BillingError("This company is not billed through Taviron.");
  const prices = planPrices(ctx);
  const kind = ctx.status === "onboarding_fee_due" ? "onboarding" : "setup";
  if (ctx.checkout_session_id) {
    const open = await stripe.getCheckout(ctx.checkout_session_id);
    if (open.status === "complete") throw new BillingError("Your payment details were just received. Stripe is confirming them: reload this page in a minute.");
    if (open.status === "open" && ctx.checkout_kind === kind && open.url) return hostedUrl(stripe, open.url);
    if (open.status === "open" && (await stripe.expireCheckout(open.id)) === "complete") {
      throw new BillingError("Your payment details were just received. Stripe is confirming them: reload this page in a minute.");
    }
  }
  const customer = await ensureCustomer(admin, stripe, ctx);
  const back = `${baseUrl}/settings?tab=plan`;
  const s = kind === "onboarding"
    ? await stripe.checkoutOnboarding({ customer, priceId: await priceId(stripe, prices.onboardingKey), companyId, successUrl: `${back}&stripe=done`, cancelUrl: `${back}&stripe=canceled` })
    : await stripe.checkoutSetup({ customer, companyId, successUrl: `${back}&stripe=done`, cancelUrl: `${back}&stripe=canceled` });
  const { error } = await admin.rpc("billing_service_set_checkout", { p_company: companyId, p_session: s.id, p_kind: kind, p_live: live });
  if (error) {
    await stripe.expireCheckout(s.id).catch(() => undefined);
    throw new BillingError("The payment page could not be recorded. Nothing was charged; try again.");
  }
  return hostedUrl(stripe, s.url);
}

export async function portalUrl(admin: SupabaseClient, stripe: StripeBilling, companyId: string, baseUrl: string): Promise<string> {
  const ctx = await serviceContext(admin, companyId, isLive(stripe));
  if (!ctx.stripe_customer_id) throw new BillingError("There is nothing to manage yet: set up payment first.");
  return hostedUrl(stripe, await stripe.portal({ customer: ctx.stripe_customer_id, returnUrl: `${baseUrl}/settings?tab=plan` }));
}

/** Only Stripe's own pages (or the local mock in tests) are ever opened. */
export function hostedUrl(stripe: Pick<StripeBilling, "config">, url: string): string {
  const ok = /^https:\/\/(checkout|billing|invoice|pay)\.stripe\.com\//.test(url) || (stripe.config.mocked && url.startsWith(`${stripe.config.apiBase}/`));
  if (!ok) throw new BillingError("Stripe returned an unexpected address. Nothing was charged.");
  return url;
}

export async function syncSubscription(admin: SupabaseClient, companyId: string, s: SubscriptionFacts, live: boolean): Promise<BillingState> {
  const { data, error } = await admin.rpc("billing_service_sync_subscription", {
    p_company: companyId,
    p: { id: s.id, status: s.status, lookup_key: s.lookupKey, trial_end: s.trialEnd, current_period_end: s.currentPeriodEnd, cancel_at_period_end: s.cancelAtPeriodEnd },
    p_live: live,
  });
  if (error) throw new BillingError(`The subscription could not be recorded (${error.code ?? "error"}).`);
  return data as BillingState;
}

/**
 * The founding discount as a Stripe coupon, created and recorded if it is not yet (set before Stripe was configured,
 * or a Stripe call failed when the Admin saved it). Throws when it cannot be done: nothing is billed without it.
 */
export async function ensureFoundingCoupon(admin: SupabaseClient, stripe: StripeBilling, ctx: BillingState): Promise<string | null> {
  const pct = ctx.founding_percent_off === null ? null : Number(ctx.founding_percent_off);
  if (pct === null) return null;
  if (ctx.founding_coupon_id) return ctx.founding_coupon_id;
  const coupon = `taviron_founding_${ctx.company_id.replace(/-/g, "").slice(0, 16)}_${Math.round(pct * 100)}`;
  await stripe.ensureCoupon(coupon, pct);
  const { error } = await admin.rpc("billing_service_store_coupon", { p_company: ctx.company_id, p_coupon: coupon, p_percent: pct, p_live: isLive(stripe) });
  if (error) throw new BillingError("The founding discount could not be recorded. Nothing was charged.");
  return coupon;
}

/**
 * Create the monthly subscription once a payment method is saved (decision 1): it starts at go-live or day 30 after
 * signing, whichever is first (Stripe trial_end; nothing is charged before it). Never twice: a company with a live
 * subscription gets none, and the idempotency key is per company and signed agreement, so two Checkout sessions or a
 * retried webhook cannot make a second one. The founding discount must be in Stripe first, or nothing is created.
 */
export async function createSubscriptionIfNeeded(admin: SupabaseClient, stripe: StripeBilling, companyId: string, paymentMethod: string, nowMs = Date.now()): Promise<string> {
  const live = isLive(stripe);
  const ctx = await serviceContext(admin, companyId, live);
  if (ctx.exempt) return "not billed";
  if (ctx.has_subscription && !["canceled", "incomplete_expired"].includes(ctx.subscription_status)) return "subscription exists";
  if (!ctx.agreement_signed_on || !ctx.billing_starts_at || !ctx.agreement_signed_at) return "agreement not signed";
  if (!ctx.stripe_customer_id) throw new BillingError("No Stripe customer recorded.");
  const prices = planPrices(ctx);
  const coupon = await ensureFoundingCoupon(admin, stripe, ctx);
  const signed = ctx.agreement_signed_at.replace(/[^0-9]/g, "").slice(0, 20);
  const s = await stripe.createSubscription({
    customer: ctx.stripe_customer_id, priceId: await priceId(stripe, prices.recurringKey), paymentMethod,
    trialEnd: trialEndFor(ctx.billing_starts_at, nowMs), coupon, companyId,
    idempotencyKey: `taviron-subscription-${companyId}-${signed}`,
  });
  await syncSubscription(admin, companyId, s, live);
  return s.status === "trialing" ? "subscription created, starts later" : "subscription created";
}

/** Go-live came before day 30: the plan starts now (ends Stripe's trial). Idempotent; run by go-live and the daily job. */
export async function startDueSubscriptions(admin: SupabaseClient, stripe: StripeBilling): Promise<{ started: number; failed: number }> {
  const live = isLive(stripe);
  const { data, error } = await admin.rpc("billing_service_starts_due", { p_live: live });
  if (error) return { started: 0, failed: 0 };
  let started = 0;
  let failed = 0;
  for (const row of (data ?? []) as Array<{ company_id: string; subscription_id: string }>) {
    try {
      const s = await stripe.endTrialNow(row.subscription_id, `taviron-start-${row.subscription_id}`);
      await syncSubscription(admin, row.company_id, s, live);
      started++;
    } catch {
      failed++;
    }
  }
  return { started, failed };
}

/** After the owner confirmed the next plan: the Stripe subscription moves to it from the next bill. */
export async function applyUpgrade(admin: SupabaseClient, stripe: StripeBilling, companyId: string): Promise<"applied" | "not_needed" | "failed"> {
  const live = isLive(stripe);
  const ctx = await serviceContext(admin, companyId, live);
  if (!ctx.stripe_subscription_id || ctx.upgrade?.stripe_status === "not_needed") return "not_needed";
  try {
    const prices = planPrices(ctx);
    const current = await stripe.getSubscription(ctx.stripe_subscription_id);
    if (!current.itemId) throw new BillingError("The subscription has no plan item.");
    const s = current.lookupKey === prices.recurringKey ? current
      : await stripe.changePrice(current.id, current.itemId, await priceId(stripe, prices.recurringKey), `taviron-upgrade-${companyId}-${ctx.upgrade?.confirmed_at ?? "now"}`);
    await syncSubscription(admin, companyId, s, live);
    await admin.rpc("billing_service_upgrade_result", { p_company: companyId, p_status: "applied" });
    return "applied";
  } catch {
    await admin.rpc("billing_service_upgrade_result", { p_company: companyId, p_status: "failed" });
    return "failed";
  }
}

/** The founding discount an Admin set: a Stripe coupon (percent off, forever) on the subscription. */
export async function applyFounding(admin: SupabaseClient, stripe: StripeBilling, companyId: string): Promise<string> {
  const ctx = await serviceContext(admin, companyId, isLive(stripe));
  const coupon = await ensureFoundingCoupon(admin, stripe, ctx);
  if (ctx.stripe_subscription_id && !["canceled", "incomplete_expired"].includes(ctx.subscription_status)) {
    await stripe.setCoupon(ctx.stripe_subscription_id, coupon, `taviron-discount-${ctx.stripe_subscription_id}-${coupon ?? "none"}`);
    return coupon ? "Discount applied to the subscription from the next bill." : "Discount removed from the subscription from the next bill.";
  }
  return coupon ? "Discount saved; it applies when the subscription starts." : "Discount removed.";
}
