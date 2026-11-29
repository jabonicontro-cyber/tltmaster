import { AlertOctagon, CreditCard, Receipt, TrendingUp } from "lucide-react";
import type { ReactNode } from "react";
import { acceptAgreement, confirmUpgrade, manageBilling, payBill, startPayment } from "@/app/(app)/settings/taviron-billing-actions";
import { Badge, SampleBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CardBody, CardHeader } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/form";
import { Notice } from "@/components/ui/states";
import { SubmitButton } from "@/components/ui/submit-button";
import { formatDate, formatDateTime } from "@/lib/dates";
import { afterDiscount, pricesForPlan, tierByKey } from "@/lib/payments/plans";
import type { BillingState } from "@/lib/payments/rules";
import { TIERS, annualMonthlyCents, tierFor, usd } from "@/lib/site/pricing";

/** The settings menu's icon for this section. */
export const TavironBillingIcon = CreditCard;

const FLASH: Record<string, string> = {
  agreement: "Service agreement accepted. Next: set up payment below.",
  upgrade: "Plan changed. Your next bill uses the new plan; nothing extra was charged.",
  upgrade_pending: "Your yes is recorded. Stripe is updated shortly; Taviron was told. Nothing extra was charged.",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 py-2 text-sm">
      <dt className="text-muted">{label}</dt>
      <dd className="font-medium text-ink">{children}</dd>
    </div>
  );
}

function Step({ tone = "info", icon, title, children }: { tone?: "info" | "warning" | "critical"; icon: ReactNode; title: string; children: ReactNode }) {
  const chip = tone === "critical" ? "bg-critical text-white" : tone === "warning" ? "bg-amber-50 text-amber-700" : "bg-brand-light text-brand-fg";
  return (
    <section aria-label={title} className={tone === "critical" ? "urgent-edge rounded-2xl border bg-card p-4" : "rounded-2xl border border-line bg-card p-4"}>
      <div className="flex items-start gap-3">
        <span className={`flex size-8 shrink-0 items-center justify-center rounded-full ${chip}`} aria-hidden>{icon}</span>
        <div className="min-w-0 flex-1">
          <h3 className={tone === "critical" ? "font-semibold text-critical" : "font-semibold text-ink"}>{title}</h3>
          <div className="mt-1 space-y-3 text-sm text-ink/85">{children}</div>
        </div>
      </div>
    </section>
  );
}

const monthly = (cents: number | null | undefined) => (typeof cents === "number" ? `${usd(cents)} a month` : "Not recorded");

/**
 * Settings → Your Taviron plan (PAY1). The company's owner sees the plan, what is charged and when, and the next step,
 * with one main button. Paying always happens on Stripe's own pages. Without a Stripe key: "Billing is not set up yet",
 * with the plan still shown, and nothing to click that would fail.
 */
export function TavironBillingPanel({ state, error, configured, saved, stripeReturn, timeZone }: {
  state: BillingState | null; error: "not_installed" | "refused" | "failed" | null; configured: boolean; saved?: string; stripeReturn?: string; timeZone: string;
}) {
  return (
    <>
      <CardHeader title="Your Taviron plan" description="What your company pays Taviron, and how. Only the company's owners see this page. Card and bank details are entered on Stripe's secure page, never in Taviron." />
      <CardBody className="space-y-5">
        {saved && FLASH[saved] ? <Notice title="Done">{FLASH[saved]}</Notice> : null}
        {stripeReturn === "done" ? <Notice title="Thank you">Stripe is confirming the payment details. This page shows the result within a minute; bank account debits can take a few business days to clear.</Notice> : null}
        {stripeReturn === "canceled" ? <Notice title="Nothing was charged">You left Stripe&apos;s page before finishing. You can start again at any time.</Notice> : null}
        {error === "not_installed" ? <Notice title="Not available yet">Your Taviron plan needs a database update that has not been installed yet. Nothing is charged.</Notice>
          : error === "refused" ? <Notice title="Owners only">Only the company&apos;s owner can see the Taviron plan and billing. A Taviron support visit cannot.</Notice>
          : error || !state ? <Notice tone="warning" title="Your plan could not be loaded">Nothing was changed or charged. Reload the page to try again.</Notice>
          : <Body state={state} configured={configured} timeZone={timeZone} />}
      </CardBody>
    </>
  );
}

function Body({ state: s, configured, timeZone }: { state: BillingState; configured: boolean; timeZone: string }) {
  const prices = pricesForPlan(s.plan?.key, s.terms);
  const pct = s.founding_percent_off === null ? null : Number(s.founding_percent_off);
  const planMonthly = prices ? afterDiscount(prices.monthlyCents, pct) : null;
  const starts = s.subscription_starts_at ?? s.billing_starts_at;
  return (
    <>
      {s.stripe_mode === "test" ? <Notice title="Stripe test mode">Payments on this page are Stripe test payments: nothing real is charged.</Notice> : null}
      <NextStep s={s} configured={configured} planMonthly={planMonthly} prices={prices} starts={starts} timeZone={timeZone} />
      {s.plan ? (
        <dl className="divide-y divide-line rounded-2xl border border-line px-4" aria-label="Plan details">
          <Row label="Plan">{s.plan.name}{s.terms === "annual" ? ", annual commitment paid monthly (10% off)" : ", month to month"}</Row>
          <Row label="Monthly price">{prices ? <>{monthly(planMonthly)}{pct ? <span className="ml-2 text-xs text-muted">founding customer discount {pct}% off {usd(prices.monthlyCents)}</span> : null}</> : monthly(s.agreed_monthly_cents)}</Row>
          {s.plan.trucks ? <Row label="Covers">{`Up to ${s.plan.trucks} trucks and ${s.plan.bases} dispatch ${s.plan.bases === 1 ? "base" : "bases"}`}</Row> : null}
          {s.usage ? <Row label="You have">{`${s.usage.trucks} ${s.usage.trucks === 1 ? "truck" : "trucks"} and ${s.usage.bases} dispatch ${s.usage.bases === 1 ? "base" : "bases"}`}</Row> : null}
          <Row label="Onboarding fee">{typeof s.onboarding_fee_cents === "number" ? `${usd(s.onboarding_fee_cents)}, ${s.onboarding_fee_status === "waived" ? "waived" : s.onboarding_fee_status === "paid" ? "paid" : s.onboarding_paid_at ? "paid (Stripe test mode)" : "due at signing"}` : "Not recorded"}</Row>
          <Row label="Service agreement">{s.agreement_signed_on ? `Signed ${formatDate(s.agreement_signed_on)}` : "Not signed yet"}</Row>
          {starts ? <Row label="Monthly plan starts">{formatDate(starts.slice(0, 10))}</Row> : null}
          {s.current_period_end && s.subscription_status === "active" ? <Row label="Next bill">{formatDate(s.current_period_end.slice(0, 10))}</Row> : null}
          {s.last_payment_at ? <Row label="Last payment">{formatDateTime(s.last_payment_at, timeZone)}</Row> : null}
        </dl>
      ) : null}
      <Upgrade s={s} pct={pct} />
      <p className="text-xs text-muted">
        Prices are before applicable taxes. Pay by card or by bank account (ACH); you choose on Stripe&apos;s page. Stripe emails receipts and reminders.
        If a payment fails, Stripe tries again and you keep full use for 14 days; after that your account becomes read-only until it is paid. Nothing is ever deleted, and drivers keep working.
      </p>
    </>
  );
}

function NextStep({ s, configured, planMonthly, prices, starts, timeZone }: {
  s: BillingState; configured: boolean; planMonthly: number | null; prices: ReturnType<typeof pricesForPlan>; starts: string | null; timeZone: string;
}) {
  const notSetUp = !configured ? <Notice title="Billing is not set up yet">Taviron has not turned on online payment yet, so there is nothing to pay here and nothing is charged. Taviron will tell you when it is ready.</Notice> : null;
  const manage = configured && s.has_customer ? <form action={manageBilling}><SubmitButton variant="secondary" pendingLabel="Opening Stripe…">Manage billing</SubmitButton></form> : null;
  const payNow = configured && s.open_invoice_url ? <form action={payBill}><SubmitButton pendingLabel="Opening Stripe…">Pay the bill now</SubmitButton></form> : null;
  switch (s.status) {
    case "exempt":
      return <Step icon={<Receipt className="size-4" />} title="Your company is not billed through Taviron">{s.exempt === "free_beta" ? "You are on Taviron's free beta arrangement. Nothing is charged." : "Taviron does not bill your company on this page. Nothing is charged."}</Step>;
    case "no_plan":
      return <Step icon={<Receipt className="size-4" />} title="Your plan is not set up yet">Taviron sets up your plan with you when you sign the service agreement. Nothing is charged until then.</Step>;
    case "custom_plan":
      return <Step icon={<Receipt className="size-4" />} title="Your plan is priced for your company">Taviron bills a custom plan directly, as agreed with you. Nothing is charged on this page.</Step>;
    case "canceled":
      return <Step icon={<Receipt className="size-4" />} title="Your subscription has ended">Nothing more is charged. Your records stay available. Contact Taviron to start again.</Step>;
    case "awaiting_agreement":
      return (
        <Step icon={<Receipt className="size-4" />} title="Next: accept the service agreement">
          <p>
            Taviron has set up the {s.plan?.name} plan for you{planMonthly !== null ? ` at ${usd(planMonthly)} a month` : ""}
            {typeof s.onboarding_fee_cents === "number" && s.onboarding_fee_status === "due" ? `, with a one-time onboarding fee of ${usd(s.onboarding_fee_cents)} at signing` : ""}.
            The monthly plan starts when you go live, or 30 days after signing, whichever comes first.
          </p>
          <form action={acceptAgreement} className="space-y-3">
            <input type="hidden" name="plan_key" value={s.plan?.key ?? ""} />
            <div><Checkbox name="confirm" label={`I accept the Taviron service agreement for the ${s.plan?.name ?? ""} plan on behalf of ${s.company_name}.`} /></div>
            <SubmitButton pendingLabel="Saving…">Accept the agreement</SubmitButton>
          </form>
          <p className="text-xs text-muted">Signed on paper instead? Taviron records it for you.</p>
        </Step>
      );
    case "onboarding_fee_due":
      return (
        <Step icon={<CreditCard className="size-4" />} title={`Next: pay the onboarding fee${typeof s.onboarding_fee_cents === "number" ? ` of ${usd(s.onboarding_fee_cents)}` : ""}`}>
          <p>
            On Stripe&apos;s page you pay the onboarding fee and save the card or bank account for your monthly plan
            {planMonthly !== null ? ` (${usd(planMonthly)} a month)` : ""}. The plan starts {starts ? `on ${formatDate(starts.slice(0, 10))}` : "when you go live or 30 days after signing"}, or sooner if you go live sooner; nothing is charged for it before then.
          </p>
          {s.onboarding_failed_at ? <Notice tone="warning" title="The last payment did not go through">Try again with another card or bank account. Nothing else changed.</Notice> : null}
          {notSetUp ?? <form action={startPayment}><SubmitButton pendingLabel="Opening Stripe…">Pay with card or bank account</SubmitButton></form>}
        </Step>
      );
    case "payment_setup_due":
      return (
        <Step icon={<CreditCard className="size-4" />} title="Next: add a card or bank account for your plan">
          <p>Your monthly plan{planMonthly !== null ? ` of ${usd(planMonthly)}` : ""} starts {starts ? `on ${formatDate(starts.slice(0, 10))}` : "when you go live or 30 days after signing"}, or sooner if you go live sooner. Nothing is charged before then.</p>
          {notSetUp ?? <form action={startPayment}><SubmitButton pendingLabel="Opening Stripe…">Add card or bank account</SubmitButton></form>}
        </Step>
      );
    case "scheduled":
      return (
        <Step icon={<CreditCard className="size-4" />} title="Payment is set up">
          <p>Your plan starts {starts ? `on ${formatDate(starts.slice(0, 10))}` : "when you go live"}{prices ? `, at ${usd(planMonthly ?? prices.monthlyCents)} a month` : ""}. Nothing is charged before then.</p>
          {notSetUp ?? manage}
        </Step>
      );
    case "active":
      return (
        <Step icon={<CreditCard className="size-4" />} title="You are paid up">
          <p>{s.current_period_end ? `Your next bill is on ${formatDate(s.current_period_end.slice(0, 10))}.` : "Stripe bills your plan every month."} Change the card or bank account and download bills on Stripe.</p>
          {notSetUp ?? manage}
        </Step>
      );
    case "payment_failed":
      return (
        <Step tone="warning" icon={<AlertOctagon className="size-4" />} title="Your last Taviron payment did not go through">
          <p>
            Stripe tries again automatically and emails you. You keep full use {s.grace_ends_at ? `until ${formatDateTime(s.grace_ends_at, timeZone)}` : "for 14 days"}; after that your account becomes read-only until it is paid.
            Nothing is deleted, and drivers keep working.
          </p>
          {notSetUp ?? <div className="flex flex-wrap gap-2">{payNow}{manage}</div>}
        </Step>
      );
    case "read_only":
      return (
        <Step tone="critical" icon={<AlertOctagon className="size-4" />} title="Your account is read-only until the bill is paid">
          <p>
            The Taviron payment has not gone through for more than 14 days. Everyone can still see and download everything, and drivers can keep working,
            but nothing new can be added or changed. Paying restores everything at once.
          </p>
          {notSetUp ?? <div className="flex flex-wrap gap-2">{payNow}{manage}</div>}
        </Step>
      );
  }
}

function Upgrade({ s, pct }: { s: BillingState; pct: number | null }) {
  if (s.status === "exempt" || s.status === "custom_plan" || s.status === "canceled" || s.status === "no_plan") return null;
  if (s.upgrade && s.upgrade.stripe_status === "failed") {
    return <Notice tone="warning" title="Your plan change is recorded">Stripe could not be updated yet. Taviron was told and will finish it; nothing extra is charged.</Notice>;
  }
  if (!s.next_plan_key || !s.plan || !s.usage) return null;
  const over = `You have ${s.usage.trucks} ${s.usage.trucks === 1 ? "truck" : "trucks"} and ${s.usage.bases} dispatch ${s.usage.bases === 1 ? "base" : "bases"}; the ${s.plan.name} plan covers ${s.plan.trucks ?? "any number of"} trucks and ${s.plan.bases ?? "any number of"} ${s.plan.bases === 1 ? "base" : "bases"}.`;
  if (s.next_plan_key === "custom") {
    return <Step icon={<TrendingUp className="size-4" />} title="You have grown past our listed plans"><p>{over} Your work is never blocked. Taviron will contact you about a plan priced for your company.</p></Step>;
  }
  const next = pricesForPlan(s.next_plan_key, s.terms);
  const tier = tierByKey(s.next_plan_key);
  if (!next || !tier) return null;
  return (
    <Step icon={<TrendingUp className="size-4" />} title={`You have grown past your plan: ${tier.name} fits`}>
      <p>{over} Your work is never blocked.</p>
      <p>
        The {tier.name} plan covers up to {tier.trucks} trucks and {tier.bases} dispatch {tier.bases === 1 ? "base" : "bases"} for{" "}
        <span className="font-semibold">{usd(afterDiscount(next.monthlyCents, pct))} a month</span>
        {s.terms === "annual" ? " (annual commitment, 10% off)" : ""}{pct ? `, with your ${pct}% founding discount` : ""}. It applies from your next bill.
        Nothing changes and nothing is charged until you confirm.
      </p>
      <form action={confirmUpgrade} className="space-y-3">
        <input type="hidden" name="plan_key" value={tier.key} />
        <div><Checkbox name="confirm" label={`Move ${s.company_name} to the ${tier.name} plan.`} /></div>
        <SubmitButton pendingLabel="Saving…">Confirm the change</SubmitButton>
      </form>
    </Step>
  );
}

/**
 * Demo companies are never billed (DEMO_TENANTS §2): a labelled sample of the same page, built from the published
 * prices, with buttons that do nothing. No figure here is a real company's. The sample plan is the one that fits the
 * demo's own trucks and dispatch bases (owner walkthrough 2026-11-29: a 10-truck demo showed Growth, up to 50 trucks).
 */
export function TavironBillingDemo({ trucks, bases }: { trucks: number; bases: number }) {
  const tier = tierFor(trucks, bases) ?? TIERS[TIERS.length - 1];
  const next = TIERS[TIERS.indexOf(tier) + 1];
  return (
    <>
      <CardHeader title="Your Taviron plan" description="What your company pays Taviron, and how. Only the company's owners see this page." actions={<SampleBadge />} />
      <CardBody className="space-y-5">
        <Notice title="Demo: sample billing page">This is a demo company: it is never billed and nothing here is charged. The figures below are a sample built from Taviron&apos;s published prices.</Notice>
        <Step icon={<CreditCard className="size-4" />} title="You are paid up">
          <p>Your next bill is on the 1st of next month. Change the card or bank account and download bills on Stripe.</p>
          <Button variant="secondary" disabled>Manage billing (demo)</Button>
        </Step>
        <dl className="divide-y divide-line rounded-2xl border border-line px-4" aria-label="Plan details">
          <Row label="Plan">{tier.name}, annual commitment paid monthly (10% off)</Row>
          <Row label="Monthly price">{usd(annualMonthlyCents(tier.monthlyCents))} a month</Row>
          <Row label="Covers">{`Up to ${tier.trucks} trucks and ${tier.bases} dispatch ${tier.bases === 1 ? "base" : "bases"} (this demo has ${trucks === 1 ? "1 truck" : `${trucks} trucks`})`}</Row>
          <Row label="Onboarding fee">{usd(tier.onboardingCents)}, paid</Row>
        </dl>
        {next ? (
          <Step icon={<TrendingUp className="size-4" />} title={`When you grow past your plan: ${next.name} fits`}>
            <p>The owner sees the next plan and its price ({usd(annualMonthlyCents(next.monthlyCents))} a month here) and confirms it. Nothing changes and nothing is charged without that yes, and work is never blocked.</p>
            <Button disabled>Confirm the change (demo)</Button>
          </Step>
        ) : null}
        <p className="text-xs"><Badge tone="gray">Sample</Badge> <span className="text-muted">Real companies pay on Stripe&apos;s secure page by card or bank account.</span></p>
      </CardBody>
    </>
  );
}
