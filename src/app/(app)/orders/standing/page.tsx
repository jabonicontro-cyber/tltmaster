import Link from "next/link";
import { CalendarClock, CheckCircle2, Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { PrepareStandingJobs } from "@/components/orders/prepare-standing-jobs";
import { addDays, formatDate } from "@/lib/dates";
import { DEFAULT_PREPARE_WEEKDAY, nextPrepareDay, planLabel, standingWeekStart, weekdayName, weekdaysLabel } from "@/lib/orders/standing-jobs";
import { can, canCreateOrders } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { businessToday, getSettings } from "@/server/data/settings";
import { listStandingJobs, standingDraftsToConfirm } from "@/server/data/standing-jobs";

export const metadata = { title: "Standing jobs" };

/** Standing jobs (RO1): the weekly patterns, what each prepares, and the drafts waiting to be confirmed. */
export default async function StandingJobsPage() {
  const access = await requirePagePermission("orders.view");
  const canCreate = canCreateOrders(access);
  const [{ installed, jobs }, drafts, { today }, settings] = await Promise.all([listStandingJobs(), standingDraftsToConfirm(), businessToday(), getSettings().catch(() => null)]);
  const day = settings?.standing_jobs_weekday ?? DEFAULT_PREPARE_WEEKDAY;
  const week = standingWeekStart(today, day);
  const next = nextPrepareDay(addDays(today, 1), day);
  const waiting = drafts?.length ?? 0;

  return (
    <>
      {canCreate && installed && <PrepareStandingJobs />}
      <PageHeader
        title="Standing jobs"
        crumbs={[{ label: "Orders", href: "/orders" }, { label: "Standing jobs" }]}
        description={`Orders that come back every week. Each ${weekdayName(day)}, Taviron prepares the next week's orders as drafts; a person confirms them before dispatch plans them.`}
        actions={
          <>
            {waiting > 0 && <ButtonLink href="/orders/standing/confirm" icon={<CheckCircle2 className="size-4" />}>Confirm {waiting} {waiting === 1 ? "order" : "orders"}</ButtonLink>}
            {canCreate && installed && <ButtonLink href="/orders/standing/new" variant={waiting > 0 ? "secondary" : "primary"} icon={<Plus className="size-4" />}>New standing job</ButtonLink>}
          </>
        }
      />
      {!installed ? (
        <Notice tone="warning" title="Not available yet">Standing jobs need a database update that is not installed yet. Repeating an order works once it is installed too.</Notice>
      ) : (
        <>
          <p className="mb-4 text-sm text-muted">
            Drafts are prepared for the week of {formatDate(week)}. The following week&apos;s appear on {weekdayName(day)}, {formatDate(next)}.
            {can(access, "settings.manage") && <> <Link href="/settings#standing-jobs" className="font-semibold text-brand-fg underline-offset-2 hover:underline">Change the day</Link></>}
          </p>
          <Card>
            {jobs.length === 0 ? (
              <EmptyState
                icon={<CalendarClock className="size-6" />}
                title="No standing jobs yet"
                description={canCreate ? "Open an order you deliver every week and choose “Make this a standing job”, or start one here from any order." : "Someone who can create orders sets them up from an order."}
                action={canCreate ? <ButtonLink href="/orders/standing/new">New standing job</ButtonLink> : undefined}
              />
            ) : (
              <TableWrap>
                <Table>
                  <thead>
                    <tr>
                      <Th>Standing job</Th>
                      <Th>Customer</Th>
                      <Th>Days</Th>
                      <Th className="hidden md:table-cell">How it runs</Th>
                      <Th className="hidden lg:table-cell">Runs</Th>
                      <Th>Status</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map((j) => (
                      <Tr key={j.id}>
                        <Td>
                          {canCreate ? <Link href={`/orders/standing/${j.id}`} className="font-semibold text-ink hover:underline">{j.name}</Link> : <span className="font-semibold">{j.name}</span>}
                          <span className="block text-xs text-muted">Copies {j.source_order_number ?? "an order"}</span>
                          {j.last_problem && <span className="mt-1 block text-xs font-semibold text-amber-800">{j.last_problem}</span>}
                        </Td>
                        <Td>{j.customer_name}{j.site && <span className="block text-xs text-muted">{j.site}</span>}</Td>
                        <Td>{weekdaysLabel(j.weekdays)}</Td>
                        <Td className="hidden md:table-cell">{planLabel(j)}</Td>
                        <Td className="hidden lg:table-cell">{formatDate(j.start_date)}{j.end_date ? ` to ${formatDate(j.end_date)}` : " onward"}{j.skipped_dates.length ? <span className="block text-xs text-muted">{j.skipped_dates.length} {j.skipped_dates.length === 1 ? "day" : "days"} skipped</span> : null}</Td>
                        <Td>{j.paused ? <Badge tone="gray">Paused</Badge> : j.end_date && j.end_date < today ? <Badge tone="gray">Ended</Badge> : <Badge tone="green">Running</Badge>}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </TableWrap>
            )}
          </Card>
        </>
      )}
    </>
  );
}
