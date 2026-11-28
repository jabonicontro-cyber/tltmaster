import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { PrepareStandingJobs } from "@/components/orders/prepare-standing-jobs";
import { StandingConfirm, type ConfirmRow } from "@/components/orders/standing-confirm";
import { addDays, formatDate } from "@/lib/dates";
import { DEFAULT_PREPARE_WEEKDAY, nextPrepareDay, planLabel, weekdayName } from "@/lib/orders/standing-jobs";
import { rolesPhrase } from "@/lib/permission-words";
import { can, canCreateOrders } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { rolesWith } from "@/server/permission-holders";
import { businessToday, getSettings } from "@/server/data/settings";
import { listStandingJobs, standingDraftsToConfirm } from "@/server/data/standing-jobs";
import { repeatCostChecks } from "@/server/data/repeat-costs";

export const metadata = { title: "Standing jobs to confirm" };

/**
 * "Standing jobs to confirm" (RO1): the drafts prepared for next week, by day. Nothing reaches dispatch or a driver
 * until each is confirmed here or on the order (the normal confirm, with its checks).
 */
export default async function StandingConfirmPage() {
  const access = await requirePagePermission("orders.view");
  const [drafts, { jobs, installed }, { today }, settings] = await Promise.all([standingDraftsToConfirm(), listStandingJobs(), businessToday(), getSettings().catch(() => null)]);
  const day = settings?.standing_jobs_weekday ?? DEFAULT_PREPARE_WEEKDAY;
  const edit = can(access, "orders.edit");
  // FIN1 cost check of each draft's copied lines (rate date: the source order's quote date, else its order date).
  const costChecks = drafts?.length ? await repeatCostChecks(access, drafts.map((d) => d.id), today) : new Map();
  const rows: ConfirmRow[] = (drafts ?? []).map((d) => ({
    id: d.id, orderNumber: d.order_number, editSeq: d.edit_seq, date: d.standing_job_date, customer: d.customer_name ?? "", jobName: d.job_name ?? "",
    plan: d.plan ? planLabel(d.plan) : "", site: d.site, priceCheck: d.price_check, poMissing: d.po_required,
    canConfirm: edit || (can(access, "orders.create") && d.created_by === access.userId),
    costCheck: costChecks.get(d.id) ?? { state: "unchecked" },
  }));
  const decider = rows.some((r) => !r.canConfirm) ? `Someone in ${rolesPhrase(await rolesWith("orders.edit"))} confirms this one.` : "";
  const problems = jobs.filter((j) => j.last_problem && !j.paused);

  return (
    <>
      {canCreateOrders(access) && installed && <PrepareStandingJobs />}
      <PageHeader
        title="Standing jobs to confirm"
        crumbs={[{ label: "Orders", href: "/orders" }, { label: "Standing jobs", href: "/orders/standing" }, { label: "To confirm" }]}
        description="Next week's orders from your standing jobs, prepared as drafts. Check each one, then confirm it, or skip a day that is not needed. Dispatch sees an order only after it is confirmed."
      />
      {problems.length > 0 && (
        <div className="mb-4 space-y-2">
          {problems.map((j) => (
            <Notice key={j.id} tone="warning" title={`${j.name}: not prepared`}>
              {j.last_problem} <Link href={`/orders/standing/${j.id}`} className="font-semibold underline">Open the standing job</Link>
            </Notice>
          ))}
        </div>
      )}
      {!installed ? (
        <Notice tone="warning" title="Not available yet">Standing jobs need a database update that is not installed yet.</Notice>
      ) : drafts === null ? (
        <Notice tone="warning" title="Could not be loaded">The orders to confirm could not be loaded. This does not mean there are none; try again in a moment.</Notice>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<CheckCircle2 className="size-6" />}
            title="Nothing to confirm"
            description={jobs.length
              ? `Every prepared order is confirmed or skipped. The next week's drafts appear on ${weekdayName(day)}, ${formatDate(nextPrepareDay(addDays(today, 1), day))}.`
              : "No standing jobs yet. Open an order you deliver every week and choose “Make this a standing job”."}
            action={<Link href="/orders/standing" className="font-semibold text-brand-fg underline-offset-2 hover:underline">See the standing jobs</Link>}
          />
        </Card>
      ) : (
        <StandingConfirm rows={rows} decider={decider} />
      )}
    </>
  );
}
