import Link from "next/link";
import { CompanyLifecycleControls, type DeletePreview } from "@/components/admin/company-lifecycle-controls";
import { notFound } from "next/navigation";
import { CheckCircle2, Circle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { FlashToast } from "@/components/ui/flash-toast";
import { ErrorState, Notice } from "@/components/ui/states";
import { SubscriptionCard } from "@/components/admin/subscription-card";
import { PlanUsageCard, type SubscriptionState } from "@/components/admin/plan-usage-card";
import { PortalEntitlementCard, type PortalEntitlement } from "@/components/admin/portal-entitlement-card";
import { StartingSetupCard, type CompanyModules } from "@/components/admin/starting-setup-card";
import { HiredTrucksCard, type HiredTrucksEntitlement } from "@/components/admin/hired-trucks-card";
import { OwnerInviteCard, type OwnerInviteState } from "@/components/admin/owner-invite-card";
import { BillingCard } from "@/components/admin/billing-card";
import type { BillingState } from "@/lib/payments/rules";
import { notConfiguredReason, stripeConfig } from "@/server/payments/config";
import { OwnerTwoStepResetCard, type OwnerTwoStepTarget } from "@/components/admin/owner-two-step-reset-card";
import type { Lifecycle, PlanVersion } from "@/lib/platform/lifecycle";
import { formatDate, formatDateTime } from "@/lib/dates";
import { activityText } from "@/lib/platform/launchpad";
import { LEAD_STATUS_LABELS, ONBOARDING_LABELS, type LeadStatus, type OnboardingStage } from "@/lib/platform/leads";
import { CompanyHealthCard, CompanyTimeline, UsageTrends } from "@/components/admin/company-insights";
import { companyHealth, companyTimeline, companyUsage } from "@/server/data/console";
import { createClient } from "@/server/supabase/server";
import { ConsolePageHeader, DataCell, DataHead, DataRow, DataTable, Panel, PanelBody, PanelHeader, groupOf } from "@/components/admin/ui";

export const metadata = { title: "Company" };

interface CompanyDetail {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  is_demo: boolean;
  created_at: string;
  timezone: string | null;
  setup: { owner_login: boolean; customers: number; trucks: number; drivers: number; members: number; imports_in_review: number };
  missing: string[];
  members: Array<{ name: string; email: string; role: string | null; active: boolean }>;
  imports: Array<{ id: string; entity: string; status: string; file_name: string; created_at: string; rows: number; errors: number }>;
  lead: { id: string; name: string; status: LeadStatus; onboarding_stage: OnboardingStage } | null;
  audit: Array<{ at: string; action: string; summary: string; actor: string }>;
}

const IMPORT_STATUS: Record<string, string> = { review: "Waiting for review", approved: "Approved", reverted: "Reverted", discarded: "Discarded" };

/**
 * One customer company for the platform team: setup progress, who can sign in, imports and the platform actions taken
 * on it. Operational records (orders, tickets, money) are not shown here — they belong to the company.
 */
const SAVED: Record<string, string> = {
  classified: "Classification saved.",
  archived: "Company archived. Its people cannot open it until it is restored.",
  restored: "Company restored.",
  portal_on: "Customer portal entitlement granted. The company turns its portal on itself.",
  hired_on: "Hired trucks switched on for this company.",
  hired_off: "Hired trucks switched off. Haulers and past offers are kept.",
  portal_off: "Customer portal entitlement removed. The portal is off; accounts and records are kept.",
  modules: "Starting setup saved. The owner can adjust it in Settings → What you use.",
  billing_signed: "Agreement recorded as signed. The owner can now pay the onboarding fee in Settings, Your Taviron plan.",
  billing_never: "Marked never bill. Every billing step is refused for this company.",
  billing_billable: "This company can be billed again.",
  billing_founding: "Founding price saved and sent to Stripe.",
  billing_founding_later: "Founding price saved. It reaches Stripe once billing is set up.",
  billing_synced: "Read back from Stripe.",
};

export default async function CompanyPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; saved?: string; before?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_company", { p_id: id });
  if (error?.code === "P0002" || (!error && !data)) notFound();
  if (error) {
    // Before 20261118000100 the company page's function does not exist: say so instead of the error screen.
    const missing = ["PGRST202", "42883"].includes(error.code ?? "");
    return (
      <>
        <ConsolePageHeader eyebrow={groupOf("/admin/companies")} title="Company" crumbs={[{ label: "Launchpad", href: "/admin" }, { label: "Companies", href: "/admin/companies" }, { label: "Company" }]} />
        <ErrorState
          title={missing ? "Not available yet" : "The company could not be loaded"}
          description={missing ? "The company page is not available on this database yet. The company directory and Onboarding still work." : "Nothing was changed. Try again in a moment."}
        />
      </>
    );
  }
  const c = data as CompanyDetail;
  // Subscription lifecycle (20261118000300); before that update is installed the card says so.
  const [life, plans] = c.is_demo ? [null, null] : await Promise.all([supabase.rpc("platform_lifecycle", { p_company: id }), supabase.rpc("platform_plans")]);
  // Classification, archive and delete (20261120000500); not shown before that update or for demo companies.
  const pv = c.is_demo ? null : await supabase.rpc("platform_company_delete_preview", { p_company: id });
  const preview = pv && !pv.error ? (pv.data as DeletePreview) : null;
  // Customer portal entitlement (20261120000700); not shown before that update.
  const pe = await supabase.rpc("platform_portal_entitlement", { p_company: id });
  const portal = pe.error ? null : (pe.data as PortalEntitlement);
  // Hired trucks add-on (20261120003700); not shown before that update.
  const he = await supabase.rpc("platform_hired_trucks_entitlement", { p_company: id });
  const hired = he.error ? null : (he.data as HiredTrucksEntitlement);
  // Starting setup (MOD1, 20261120023000); not shown before that update.
  const mo = await supabase.rpc("platform_company_modules", { p_company: id });
  const modules = mo.error ? null : (mo.data as CompanyModules);
  const lifecycleMissing = life?.error?.code === "PGRST202" || plans?.error?.code === "PGRST202";
  // Subscription notices (20261120008800): live customer companies only; not shown before that update.
  const lifeData = (life?.data ?? null) as Lifecycle | null;
  const subRes = !c.is_demo && lifeData?.stage === "live" ? await supabase.rpc("platform_subscription_state", { p_company: id }) : null;
  const subState = subRes && !subRes.error ? (subRes.data as SubscriptionState | null) : null;
  // The first owner's invitation (PC2, 20261120022300): real companies only; not shown before that update.
  const oi = c.is_demo ? null : await supabase.rpc("platform_owner_invites", { p_company: id });
  const ownerInvites = oi && !oi.error ? (oi.data as OwnerInviteState) : null;
  // Taviron billing (PAY1, 20261120025700): real companies only; not shown before that update.
  const bi = c.is_demo ? null : await supabase.rpc("platform_billing", { p_company: id });
  const billing = bi && !bi.error ? (bi.data as BillingState) : null;
  const stripe = stripeConfig();
  // Owners' two-step reset (MFA2, 20261120025900): Admin level only; not shown before that update.
  const tr = await supabase.rpc("platform_mfa_reset_targets", { p_company: id });
  const twoStepOwners = tr.error ? null : (tr.data as OwnerTwoStepTarget[]);
  // Health, usage and the customer timeline (PC1, 20261120020300 and 20261120020400): counts and history only.
  const before = sp.before && !Number.isNaN(Date.parse(sp.before)) ? sp.before : undefined;
  const [health, usage, timeline] = await Promise.all([companyHealth(id), companyUsage(id), companyTimeline(id, before)]);

  const timelineItems = timeline.ok ? timeline.data : [];
  const olderHref = timeline.ok && timelineItems.length >= 60 ? `/admin/companies/${id}?before=${encodeURIComponent(timelineItems[timelineItems.length - 1].at)}#timeline` : null;
  const steps = [
    { label: "Owner login", done: c.setup.owner_login, hint: c.is_demo ? "Demo owners are added from Demo management." : "Invite the owner below; they then invite their team from People." },
    { label: "Customers", done: c.setup.customers > 0, hint: `${c.setup.customers} active` },
    { label: "Trucks", done: c.setup.trucks > 0, hint: `${c.setup.trucks} active` },
    { label: "Drivers", done: c.setup.drivers > 0, hint: `${c.setup.drivers} active` },
  ];
  return (
    <>
      <ConsolePageHeader eyebrow={groupOf("/admin/companies")}
        title={c.name}
        description={`${c.active ? "Active" : "Inactive"} · created ${formatDate(c.created_at.slice(0, 10))}${c.timezone ? ` · ${c.timezone}` : ""}`}
        crumbs={[{ label: "Launchpad", href: "/admin" }, { label: "Companies", href: "/admin/companies" }, { label: c.name }]}
        actions={
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            <Link href={`/admin/onboarding/${c.id}`} className="text-sm font-semibold text-brand-fg hover:underline">Imports for this company</Link>
            <Link href={`/staff?q=${encodeURIComponent(c.name)}`} className="text-sm font-semibold text-brand-fg hover:underline">Company access</Link>
            <Link href={`/admin/platform?company=${c.id}#audit`} className="text-sm font-semibold text-brand-fg hover:underline">Audit log</Link>
          </span>
        }
      />
      <FlashToast messages={{ saved: { text: SAVED[sp.saved ?? ""] ?? "Saved." } }} />
      {sp.error && <div className="mb-4"><Notice tone="warning" title="Not saved">{sp.error}</Notice></div>}
      {health.ok && health.data.rows[0] ? (
        <Panel className="mb-5"><CompanyHealthCard health={health.data.rows[0]} now={health.data.now} /></Panel>
      ) : !health.ok && health.reason === "error" ? (
        <div className="mb-5"><Notice tone="warning" title="Health could not be loaded">{health.message}</Notice></div>
      ) : null}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Panel>
          <PanelHeader title="Setup" description={c.missing.length ? `Missing: ${c.missing.join(", ")}.` : "Every setup step is done."} />
          <ul className="divide-y divide-line" aria-label="Setup steps">
            {steps.map((s) => (
              <li key={s.label} className="flex items-center gap-3 px-5 py-2.5 text-sm sm:px-6">
                {s.done ? <CheckCircle2 className="size-4 text-green-700" aria-hidden /> : <Circle className="size-4 text-muted" aria-hidden />}
                <span className="font-medium text-ink">{s.label}</span>
                <span className="ml-auto text-xs text-muted">{s.done ? "Done" : "Not yet"} · {s.hint}</span>
              </li>
            ))}
          </ul>
          {c.lead && (
            <PanelBody className="border-t border-line text-sm">
              From lead <Link href={`/admin/leads/${c.lead.id}`} className="font-semibold hover:underline">{c.lead.name}</Link> · {LEAD_STATUS_LABELS[c.lead.status] ?? c.lead.status} · onboarding {ONBOARDING_LABELS[c.lead.onboarding_stage] ?? c.lead.onboarding_stage}
            </PanelBody>
          )}
        </Panel>
        <Panel>
          <PanelHeader title="People who can sign in" description="Names and roles only. Roles are managed by the company's owner in People." />
          {c.members.length === 0 ? (
            <p className="px-5 py-4 text-sm text-muted sm:px-6">Nobody can sign in to this company yet.</p>
          ) : (
            <ul className="divide-y divide-line">
              {c.members.map((m) => (
                <li key={m.email} className="flex flex-wrap items-center gap-2 px-5 py-2.5 text-sm sm:px-6">
                  <span className="font-medium text-ink">{m.name}</span>
                  <span className="text-xs text-muted">{m.email}</span>
                  <span className="ml-auto flex gap-1.5">{m.role ? <Badge>{m.role}</Badge> : <Badge tone="amber">No role</Badge>}{!m.active && <Badge>Inactive</Badge>}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      {ownerInvites && (!ownerInvites.has_owner || ownerInvites.invites.length > 0) ? (
        <Panel className="mt-5" id="owner" aria-label="Owner">
          <OwnerInviteCard companyId={c.id} companyName={c.name} state={ownerInvites} />
        </Panel>
      ) : null}

      {twoStepOwners ? (
        <Panel className="mt-5" id="two-step"><OwnerTwoStepResetCard companyId={c.id} owners={twoStepOwners} /></Panel>
      ) : null}

      {!c.is_demo && (lifecycleMissing ? (
        <div className="mt-5"><Notice title="Subscriptions are not available yet">Plans, onboarding fees and go-live dates cannot be recorded on this database yet.</Notice></div>
      ) : life?.error || plans?.error ? (
        <div className="mt-5"><Notice tone="warning" title="The subscription could not be loaded">Nothing is shown rather than guessed. Reload to try again.</Notice></div>
      ) : (
        <SubscriptionCard companyId={c.id} life={(life?.data ?? null) as Lifecycle | null} plans={(plans?.data ?? []) as PlanVersion[]} />
      ))}
      {subState && lifeData && <PlanUsageCard companyId={c.id} state={subState} plans={(plans?.data ?? []) as PlanVersion[]} terms={lifeData.terms} />}
      {billing ? <Panel className="mt-5" id="billing" aria-label="Taviron billing"><BillingCard companyId={c.id} state={billing} configured={stripe.configured} notConfigured={notConfiguredReason(stripe)} /></Panel> : null}

      <Panel className="mt-5">
        <PanelHeader title="Imports" />
        {c.imports.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted sm:px-6">No imports yet.</p>
        ) : (
          <DataTable frame={false} aria-label="Imports" head={<><DataHead>Records</DataHead><DataHead>Status</DataHead><DataHead align="right">Rows</DataHead><DataHead align="right">With problems</DataHead><DataHead>Uploaded</DataHead></>}>
                {c.imports.map((b) => (
                  <DataRow key={b.id}>
                    <DataCell primary><Link href={`/admin/onboarding/batch/${b.id}`} className="font-semibold capitalize hover:underline">{b.entity}</Link>{b.file_name ? <span className="block text-xs text-muted">{b.file_name}</span> : null}</DataCell>
                    <DataCell label="Status">{b.status === "review" ? <Badge tone="amber">{IMPORT_STATUS[b.status]}</Badge> : IMPORT_STATUS[b.status] ?? b.status}</DataCell>
                    <DataCell label="Rows" align="right">{b.rows}</DataCell>
                    <DataCell label="With problems" align="right">{b.errors}</DataCell>
                    <DataCell label="Uploaded" className="whitespace-nowrap">{formatDateTime(b.created_at)}</DataCell>
                  </DataRow>
                ))}
          </DataTable>
        )}
      </Panel>

      {modules ? (
        <Panel className="mt-5">
          <StartingSetupCard companyId={c.id} state={modules} />
        </Panel>
      ) : null}

      {portal ? (
        <Panel className="mt-5">
          <PortalEntitlementCard companyId={c.id} state={portal} />
        </Panel>
      ) : null}

      {hired ? (
        <Panel className="mt-5">
          <HiredTrucksCard companyId={c.id} state={hired} />
        </Panel>
      ) : null}
      {preview ? (
        <Panel className="mt-5">
          <CompanyLifecycleControls company={{ id: c.id, name: c.name, classification: preview.classification, archived_at: preview.archived_at, archive_reason: preview.archive_reason, is_demo: c.is_demo }} preview={preview} />
        </Panel>
      ) : null}

      {usage.ok ? <Panel className="mt-5"><UsageTrends weeks={usage.data} /></Panel> : null}

      {timeline.ok ? (
        <div id="timeline" className="mt-5"><Panel><CompanyTimeline items={timelineItems} olderHref={olderHref} /></Panel></div>
      ) : (
        <Panel className="mt-5">
          <PanelHeader title="Platform actions on this company" description="From the append-only platform audit." />
          {c.audit.length === 0 ? (
            <p className="px-5 py-4 text-sm text-muted sm:px-6">Nothing recorded.</p>
          ) : (
            <ul className="divide-y divide-line">
              {c.audit.map((a, i) => (
                <li key={`${a.at}:${i}`} className="flex flex-wrap items-baseline justify-between gap-x-4 px-5 py-2 text-sm sm:px-6">
                  <span>{activityText({ source: "platform", action: a.action })}{a.summary ? `: ${a.summary}` : ""}</span>
                  <span className="text-xs text-muted">{formatDateTime(a.at)} · {a.actor}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}
    </>
  );
}
