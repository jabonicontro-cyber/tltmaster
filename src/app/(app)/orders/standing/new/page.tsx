import { Card, CardBody } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { StandingJobForm } from "@/components/orders/standing-job-form";
import { DEFAULT_PREPARE_WEEKDAY, isoWeekday } from "@/lib/orders/standing-jobs";
import { uuid } from "@/lib/schemas/common";
import { requireAnyPagePermission } from "@/server/auth";
import { businessToday, getSettings } from "@/server/data/settings";
import { listStandingJobs, standingOrderOptions } from "@/server/data/standing-jobs";
import { createClient } from "@/server/supabase/server";

export const metadata = { title: "New standing job" };

/** A new standing job, from an order ("Make this a standing job") or from any recent order. */
export default async function NewStandingJobPage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  await requireAnyPagePermission("orders.create", "orders.edit");
  const { from } = await searchParams;
  const [{ installed }, options, { today }, settings] = await Promise.all([listStandingJobs(), standingOrderOptions(), businessToday(), getSettings().catch(() => null)]);
  let fixed: { id: string; label: string } | null = null;
  let name = "";
  let weekdays: number[] = [];
  let jobType: "loads" | "truck_day" = "loads";
  if (from && uuid.safeParse(from).success) {
    const supabase = await createClient();
    const { data } = await supabase.from("order_list").select("id, order_number, customer_name, project_name, site_label, site_line1, material_summary, requested_date, scheduled_start").eq("id", from).maybeSingle();
    const o = data as { id: string; order_number: string; customer_name: string | null; project_name: string | null; site_label: string | null; site_line1: string | null; material_summary: string | null; requested_date: string | null; scheduled_start: string | null } | null;
    if (o) {
      fixed = { id: o.id, label: [o.order_number, o.customer_name, o.project_name || o.site_label || o.site_line1, o.material_summary].filter(Boolean).join(" · ") };
      // The job's own name when it has one ("Feed and seed to Sugarbush"), else the customer and site (first-day walk:
      // "customer, project" repeated the customer when the project already named it).
      name = (o.project_name || [o.customer_name, o.site_label].filter(Boolean).join(", ") || "Weekly order").slice(0, 120);
      const day = o.scheduled_start ?? o.requested_date;
      if (day) weekdays = [isoWeekday(day)];
      const jt = (await supabase.from("orders").select("job_type").eq("id", o.id).maybeSingle()).data as { job_type?: string } | null;
      if (jt?.job_type === "truck_day") jobType = "truck_day";
    }
  }

  return (
    <>
      <PageHeader
        title="New standing job"
        crumbs={[{ label: "Orders", href: "/orders" }, { label: "Standing jobs", href: "/orders/standing" }, { label: "New" }]}
        description="Set it once: which order to copy, the days it runs and how many loads or trucks. Each week the next week's orders are prepared as drafts for you to confirm."
      />
      {!installed ? (
        <Notice tone="warning" title="Not available yet">Standing jobs need a database update that is not installed yet.</Notice>
      ) : (
        <Card>
          <CardBody>
            <StandingJobForm
              initial={{ name, sourceOrderId: fixed?.id ?? "", weekdays, jobType, loadsPerDay: null, startTimes: [], startDate: today, endDate: "", paused: false, skippedDates: [] }}
              orders={options}
              fixedOrder={fixed}
              prepareDay={settings?.standing_jobs_weekday ?? DEFAULT_PREPARE_WEEKDAY}
              today={today}
            />
          </CardBody>
        </Card>
      )}
    </>
  );
}
