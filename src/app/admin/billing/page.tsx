import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { ErrorState, Notice } from "@/components/ui/states";
import { ConsolePageHeader, DataCell, DataHead, DataRow, DataTable, Panel, PanelHeader, StatGrid, groupOf, type Stat } from "@/components/admin/ui";
import { formatDateTime } from "@/lib/dates";
import { tierByKey } from "@/lib/payments/plans";
import { EXEMPT_LABELS, STATUS_LABELS, statusTone, type BillingStatus, type ExemptReason } from "@/lib/payments/rules";
import { usd } from "@/lib/site/pricing";
import { notConfiguredReason, stripeConfig } from "@/server/payments/config";
import { requirePlatformAdmin } from "@/server/platform";
import { createClient } from "@/server/supabase/server";

export const metadata = { title: "Billing" };

interface Overview {
  as_of: string;
  companies: Array<{
    id: string; name: string; status: BillingStatus; exempt: ExemptReason | null; read_only: boolean; stage: string | null; terms: string | null; plan: string | null;
    agreed_monthly_cents: number | null; founding_percent_off: number | null; subscription_status: string; payment_failed_at: string | null;
    collected_this_month_cents: number; collected_total_cents: number; last_payment_at: string | null; next_plan_key: string | null;
    upgrade_unconfirmed: boolean; upgrade_stripe_failed: boolean; test_total_cents: number; stripe_mode: "test" | "live" | null; duplicate_onboarding_at: string | null;
  }>;
  totals: { agreed_live_cents: number; collected_this_month_cents: number; collected_last_month_cents: number; test_this_month_cents: number; payment_failed: number; read_only: number };
}

/**
 * Taviron billing across customers (PAY1, Admin only here and in the database): status, agreed against collected,
 * failed payments and read-only companies, and the notes for the team (decision 3: a company over its plan for 30 days
 * without the owner's yes; a plan change that did not reach Stripe). Demo and practice companies never appear.
 */
export default async function BillingOverviewPage() {
  await requirePlatformAdmin();
  const { data, error } = await (await createClient()).rpc("platform_billing_overview");
  const stripe = stripeConfig();
  const header = (
    <ConsolePageHeader eyebrow={groupOf("/admin/billing")} title="Billing" description="Who pays Taviron through Stripe, card or bank account. Collected figures are what Stripe reported as paid; agreed figures are the recorded agreements."
      badges={<Badge tone={stripe.configured ? (stripe.mode === "live" ? "green" : "blue") : "gray"}>{stripe.configured ? (stripe.mode === "live" ? "Stripe live" : "Stripe test mode") : "Stripe not set up"}</Badge>} />
  );
  if (error) {
    const missing = ["PGRST202", "42883"].includes(error.code ?? "");
    return <>{header}<ErrorState title={missing ? "Not available yet" : "Billing could not be loaded"} description={missing ? "Billing needs a database update that has not been installed yet." : "Nothing is shown rather than guessed. Reload to try again."} /></>;
  }
  const o = data as Overview;
  const stats: Stat[] = [
    { label: "Agreed monthly (live)", value: usd(o.totals.agreed_live_cents), sub: "From the recorded agreements" },
    { label: "Collected this month", value: usd(o.totals.collected_this_month_cents), sub: `Last month ${usd(o.totals.collected_last_month_cents)}${o.totals.test_this_month_cents ? ` · test payments ${usd(o.totals.test_this_month_cents)} not counted` : ""}` },
    { label: "Payment failed", value: o.totals.payment_failed, sub: "Within 14 days of normal use, or past it", tone: o.totals.payment_failed ? "attention" : "default" },
    { label: "Read-only now", value: o.totals.read_only, sub: "Unpaid for more than 14 days", tone: o.totals.read_only ? "critical" : "default" },
  ];
  const notes = o.companies.filter((c) => c.upgrade_unconfirmed || c.upgrade_stripe_failed || c.duplicate_onboarding_at);
  return (
    <>
      {header}
      {!stripe.configured ? <div className="mb-5"><Notice title="Billing is not set up yet">{notConfiguredReason(stripe)} Owners see &quot;Billing is not set up yet&quot;; plans and agreements can still be recorded. See docs/BILLING.md.</Notice></div> : null}
      <StatGrid label="Billing now" stats={stats} className="mb-5" />
      {notes.length ? (
        <Panel className="mb-5" aria-label="Notes for the team">
          <PanelHeader title="Notes for the team" description="Grown past the plan for 30 days without the owner's yes, a confirmed plan change that did not reach Stripe, or a second onboarding payment. Nothing is charged without the owner's yes and nothing is refunded automatically." />
          <ul className="divide-y divide-line border-t border-line">
            {notes.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-sm sm:px-6">
                <Link href={`/admin/companies/${c.id}#billing`} className="font-semibold text-ink hover:underline">{c.name}</Link>
                <span className="text-muted">{c.duplicate_onboarding_at ? "A second onboarding fee was paid: check it in Stripe and refund it there if it is a duplicate." : c.upgrade_stripe_failed ? "The owner confirmed a plan change; Stripe was not updated." : `Over the ${c.plan ?? "current"} plan for 30 days; ${tierByKey(c.next_plan_key)?.name ?? "a custom plan"} fits. The owner has not confirmed.`}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      <Panel>
        <PanelHeader title="Customer companies" description="Every real customer company with a plan or a billing record." />
        {o.companies.length === 0 ? <p className="px-5 pb-5 text-sm text-muted sm:px-6">No customer company has a plan yet.</p> : (
          <DataTable frame={false} aria-label="Billing by company" head={<><DataHead>Company</DataHead><DataHead>Status</DataHead><DataHead>Plan</DataHead><DataHead align="right">Agreed a month</DataHead><DataHead align="right">Collected this month</DataHead><DataHead align="right">Collected in all</DataHead><DataHead>Last payment</DataHead></>}>
            {o.companies.map((c) => (
              <DataRow key={c.id}>
                <DataCell primary><Link href={`/admin/companies/${c.id}#billing`} className="font-semibold hover:underline">{c.name}</Link></DataCell>
                <DataCell label="Status"><span className="inline-flex flex-wrap gap-1"><Badge tone={statusTone(c.status)}>{c.exempt ? EXEMPT_LABELS[c.exempt] : STATUS_LABELS[c.status]}</Badge>{c.stripe_mode === "test" ? <Badge tone="gray">Test</Badge> : null}</span></DataCell>
                <DataCell label="Plan">{c.plan ? `${c.plan}${c.terms === "annual" ? ", annual" : ""}${c.founding_percent_off ? `, ${Number(c.founding_percent_off)}% founding` : ""}` : "No plan"}</DataCell>
                <DataCell label="Agreed a month" align="right">{c.agreed_monthly_cents === null ? "Not recorded" : usd(c.agreed_monthly_cents)}</DataCell>
                <DataCell label="Collected this month" align="right">{usd(c.collected_this_month_cents)}</DataCell>
                <DataCell label="Collected in all" align="right">{usd(c.collected_total_cents)}{c.test_total_cents ? <span className="block text-xs text-muted">Test {usd(c.test_total_cents)}, not counted</span> : null}</DataCell>
                <DataCell label="Last payment" className="whitespace-nowrap">{c.last_payment_at ? formatDateTime(c.last_payment_at) : "None yet"}</DataCell>
              </DataRow>
            ))}
          </DataTable>
        )}
      </Panel>
    </>
  );
}
