import { markAgreementSigned, setFoundingDiscount, setNeverBill, syncWithStripe } from "@/app/admin/billing-actions";
import { Badge } from "@/components/ui/badge";
import { DateInput } from "@/components/ui/date-input";
import { Checkbox, Field, Input } from "@/components/ui/form";
import { Notice } from "@/components/ui/states";
import { SubmitButton } from "@/components/ui/submit-button";
import { formatDate, formatDateTime } from "@/lib/dates";
import { afterDiscount, pricesForPlan } from "@/lib/payments/plans";
import { EXEMPT_LABELS, STATUS_LABELS, statusTone, type BillingState } from "@/lib/payments/rules";
import { usd } from "@/lib/site/pricing";
import { PanelBody, PanelHeader } from "@/components/admin/ui";

const short = (id: string | null | undefined) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : "None");

/**
 * Taviron billing for one company (PAY1), Admin level: where it stands, what Stripe charges against what was agreed,
 * what was collected, and the Admin's steps (agreement signed, never bill, founding discount, sync). Go-live itself
 * stays on the subscription card above (it starts the monthly plan when it comes before day 30).
 */
export function BillingCard({ companyId, state, configured, notConfigured }: { companyId: string; state: BillingState; configured: boolean; notConfigured: string | null }) {
  const prices = pricesForPlan(state.plan?.key, state.terms);
  const pct = state.founding_percent_off === null ? null : Number(state.founding_percent_off);
  const stripeMonthly = prices ? afterDiscount(prices.monthlyCents, pct) : null;
  const mismatch = stripeMonthly !== null && state.agreed_monthly_cents !== null && stripeMonthly !== state.agreed_monthly_cents;
  const hidden = <input type="hidden" name="company" value={companyId} />;
  return (
    <>
      <PanelHeader
        title="Taviron billing"
        description="What Stripe charges this company and what it has paid. Card and bank details stay with Stripe."
        actions={<Badge tone={statusTone(state.status)}>{state.exempt ? EXEMPT_LABELS[state.exempt] : STATUS_LABELS[state.status]}</Badge>}
      />
      <PanelBody className="space-y-5 text-sm">
        {!configured ? <Notice title="Billing is not set up yet">{notConfigured} Plans, agreements and discounts can still be recorded; nothing reaches Stripe.</Notice> : null}
        {state.read_only ? <Notice tone="warning" title="Read-only: unpaid for more than 14 days">The company can see and download everything and its drivers keep working; nothing else can be changed until the bill is paid.</Notice> : null}
        {state.never_bill && state.has_subscription && !["canceled", "incomplete_expired"].includes(state.subscription_status) ? (
          <Notice tone="warning" title="Marked never bill, but a Stripe subscription is still running">Cancel it in the Stripe dashboard; Taviron does not cancel subscriptions on its own.</Notice>
        ) : null}
        {mismatch ? (
          <Notice tone="warning" title="Agreed amount and Stripe price differ">
            Agreed {usd(state.agreed_monthly_cents ?? 0)} a month; Stripe charges {usd(stripeMonthly ?? 0)} ({state.plan?.name}, {state.terms}{pct ? `, ${pct}% founding discount` : ""}). Correct the plan or the discount before billing starts.
          </Notice>
        ) : null}
        {state.duplicate_onboarding_at ? <Notice tone="warning" title="A second onboarding fee was paid">Stripe reported another onboarding payment on {formatDateTime(state.duplicate_onboarding_at)}. Check it in Stripe and refund it there if it is a duplicate; Taviron never refunds on its own.</Notice> : null}
        {state.stripe_mode === "test" ? <Notice title="Stripe test mode">These Stripe records are from test mode (Preview). Test payments are labelled and never counted as collected; once live keys are used, they are set aside.</Notice> : null}
        {state.upgrade?.stripe_status === "failed" ? <Notice tone="warning" title="The owner's plan change did not reach Stripe">Use Sync with Stripe, or change the price in the Stripe dashboard.</Notice> : null}
        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          <div><dt className="text-muted">Plan</dt><dd className="font-medium text-ink">{state.plan ? `${state.plan.name}, ${state.terms === "annual" ? "annual" : "monthly"}` : "No plan"}</dd></div>
          <div><dt className="text-muted">Agreed a month</dt><dd className="font-medium text-ink">{state.agreed_monthly_cents === null ? "Not recorded" : usd(state.agreed_monthly_cents)}</dd></div>
          <div><dt className="text-muted">Stripe charges a month</dt><dd className="font-medium text-ink">{stripeMonthly === null ? "Not billed through Stripe" : usd(stripeMonthly)}</dd></div>
          <div><dt className="text-muted">Collected so far</dt><dd className="font-medium text-ink">{usd(state.collected?.total_cents ?? 0)} <span className="text-muted">({state.collected?.count ?? 0} payments{state.collected?.test_cents ? `; ${usd(state.collected.test_cents)} in test mode, not counted` : ""})</span></dd></div>
          <div><dt className="text-muted">Agreement</dt><dd className="font-medium text-ink">{state.agreement_signed_on ? `Signed ${formatDate(state.agreement_signed_on)} (${state.agreement_signed_via === "owner" ? "accepted by the owner" : "recorded by Taviron"})` : "Not signed"}</dd></div>
          <div><dt className="text-muted">Monthly plan starts</dt><dd className="font-medium text-ink">{state.subscription_starts_at ? formatDate(state.subscription_starts_at.slice(0, 10)) : state.billing_starts_on ? formatDate(state.billing_starts_on) : "After signing"}</dd></div>
          <div><dt className="text-muted">Stripe subscription</dt><dd className="font-medium text-ink">{state.subscription_status === "none" ? "None yet" : state.subscription_status}{state.current_period_end ? ` · period ends ${formatDate(state.current_period_end.slice(0, 10))}` : ""}</dd></div>
          <div><dt className="text-muted">Payment failed</dt><dd className="font-medium text-ink">{state.payment_failed_at ? `${formatDateTime(state.payment_failed_at)} · full use until ${formatDateTime(state.grace_ends_at)}` : "No"}</dd></div>
          <div><dt className="text-muted">Stripe customer</dt><dd className="font-mono text-xs text-ink">{short(state.stripe_customer_id)}</dd></div>
          <div><dt className="text-muted">Founding discount</dt><dd className="font-medium text-ink">{pct ? `${pct}% off${state.founding_coupon_id ? "" : " (not in Stripe yet)"}` : "None"}</dd></div>
        </dl>

        {(state.payments ?? []).length ? (
          <div>
            <h3 className="mb-1 font-semibold text-ink">Payments Stripe reported</h3>
            <ul className="divide-y divide-line rounded-xl border border-line">
              {(state.payments ?? []).map((p) => (
                <li key={p.ref} className="flex flex-wrap justify-between gap-2 px-3 py-2"><span>{p.kind === "onboarding" ? "Onboarding fee" : "Plan"} · {formatDateTime(p.paid_at)}{p.livemode ? null : <> <Badge tone="gray">Test</Badge></>}</span><span className="font-medium">{usd(p.amount_paid_cents)}</span></li>
              ))}
            </ul>
          </div>
        ) : null}

        {(state.events ?? []).some((e) => e.status === "failed") ? (
          <Notice tone="warning" title="A Stripe event could not be processed">Stripe retries it automatically. Latest: {(state.events ?? []).find((e) => e.status === "failed")?.outcome}</Notice>
        ) : null}

        {state.exempt === "demo" ? null : (
          <div className="grid gap-5 lg:grid-cols-2">
            {!state.agreement_signed_on && !state.exempt && state.plan ? (
              <form action={markAgreementSigned} className="space-y-2 rounded-xl border border-line p-4">
                {hidden}
                <h3 className="font-semibold text-ink">Service agreement signed</h3>
                <p className="text-muted">The onboarding fee is due from this day; the monthly plan starts at go-live or 30 days later, whichever comes first.</p>
                <Field label="Signed on" htmlFor="signed_on"><DateInput id="signed_on" name="signed_on" defaultValue={state.today} /></Field>
                <SubmitButton size="sm">Record as signed</SubmitButton>
              </form>
            ) : null}
            <form action={setFoundingDiscount} className="space-y-2 rounded-xl border border-line p-4">
              {hidden}
              <h3 className="font-semibold text-ink">Founding price</h3>
              <p className="text-muted">Percent off the published plan price, applied by Stripe on every bill. Private: never shown outside this company&apos;s own billing page. Empty removes it.</p>
              <Field label="Discount (percent)" htmlFor="percent"><Input id="percent" name="percent" inputMode="decimal" defaultValue={pct ?? ""} className="max-w-32" /></Field>
              <Field label="Your password" htmlFor="founding_password"><Input id="founding_password" name="password" type="password" autoComplete="current-password" required /></Field>
              <div><Checkbox name="confirm" label="I confirm this founding price was agreed with the customer." /></div>
              <SubmitButton size="sm" variant="secondary">Save founding price</SubmitButton>
            </form>
            <form action={setNeverBill} className="space-y-2 rounded-xl border border-line p-4">
              {hidden}
              <h3 className="font-semibold text-ink">Never bill this company</h3>
              <p className="text-muted">For a written arrangement such as Top Line&apos;s free beta. Every billing step is refused and the company is never read-only.</p>
              <div><Checkbox name="never" label="Never bill" defaultChecked={state.never_bill} /></div>
              <Field label="Reason" htmlFor="never_reason"><Input id="never_reason" name="reason" defaultValue={state.never_bill_reason ?? ""} required /></Field>
              <Field label="Your password" htmlFor="never_password"><Input id="never_password" name="password" type="password" autoComplete="current-password" required /></Field>
              <SubmitButton size="sm" variant="secondary">Save</SubmitButton>
            </form>
            {configured ? (
              <form action={syncWithStripe} className="space-y-2 rounded-xl border border-line p-4">
                {hidden}
                <h3 className="font-semibold text-ink">Sync with Stripe</h3>
                <p className="text-muted">Reads the subscription back from Stripe and starts any plan whose company went live before day 30. Changes nothing in Stripe otherwise.{state.stripe_synced_at ? ` Last read ${formatDateTime(state.stripe_synced_at)}.` : ""}</p>
                <SubmitButton size="sm" variant="secondary">Sync with Stripe</SubmitButton>
              </form>
            ) : null}
          </div>
        )}
      </PanelBody>
    </>
  );
}
