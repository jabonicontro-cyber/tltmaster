import { notFound } from "next/navigation";
import { Card, CardBody } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { Badge } from "@/components/ui/badge";
import { StandingJobForm } from "@/components/orders/standing-job-form";
import { PrepareStandingJobs } from "@/components/orders/prepare-standing-jobs";
import { formatDateTime } from "@/lib/dates";
import { DEFAULT_PREPARE_WEEKDAY } from "@/lib/orders/standing-jobs";
import { requireAnyPagePermission } from "@/server/auth";
import { businessToday, getSettings } from "@/server/data/settings";
import { getStandingJob, standingOrderOptions } from "@/server/data/standing-jobs";

export const metadata = { title: "Standing job" };

/** Change a standing job: days, loads or trucks, dates, days to skip, pause. Drafts already prepared stay as they are. */
export default async function StandingJobPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAnyPagePermission("orders.create", "orders.edit");
  const { id } = await params;
  const [job, options, { today, timezone }, settings] = await Promise.all([getStandingJob(id), standingOrderOptions(), businessToday(), getSettings().catch(() => null)]);
  if (!job) notFound();
  // The copied order stays selectable even when it is older than the recent list.
  const orders = options.some((o) => o.id === job.source_order_id) ? options : [{ id: job.source_order_id, label: [job.source_order_number, job.customer_name].filter(Boolean).join(" · ") }, ...options];

  return (
    <>
      <PrepareStandingJobs />
      <PageHeader
        title={job.name}
        crumbs={[{ label: "Orders", href: "/orders" }, { label: "Standing jobs", href: "/orders/standing" }, { label: job.name }]}
        badges={job.paused ? <Badge tone="gray">Paused</Badge> : <Badge tone="green">Running</Badge>}
        description={job.last_prepared_at ? `Last prepared ${formatDateTime(job.last_prepared_at, timezone)}. Changes apply to days not prepared yet; drafts already made stay as they are.` : "Changes apply to days not prepared yet."}
      />
      {job.last_problem && <div className="mb-4"><Notice tone="warning" title="Not prepared">{job.last_problem}</Notice></div>}
      <Card>
        <CardBody>
          <StandingJobForm
            initial={{ id: job.id, editSeq: job.edit_seq, name: job.name, sourceOrderId: job.source_order_id, weekdays: job.weekdays, jobType: job.job_type, loadsPerDay: job.loads_per_day,
              startTimes: job.start_times, startDate: job.start_date, endDate: job.end_date ?? "", paused: job.paused, skippedDates: job.skipped_dates }}
            orders={orders}
            prepareDay={settings?.standing_jobs_weekday ?? DEFAULT_PREPARE_WEEKDAY}
            today={today}
          />
        </CardBody>
      </Card>
    </>
  );
}
