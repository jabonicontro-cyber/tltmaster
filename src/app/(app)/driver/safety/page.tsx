import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Notice } from "@/components/ui/states";
import { IncidentReportForm } from "@/components/safety/report-form";
import { formatDateTime } from "@/lib/dates";
import { clockNow, INCIDENT_KINDS, INCIDENT_STATUSES, STATUS_TONE } from "@/lib/safety";
import { requirePagePermission } from "@/server/auth";
import { myReports, reportOptions } from "@/server/data/safety";
import { businessToday } from "@/server/data/settings";
import { loadDriverHome } from "@/server/data/driver";
import { todayInOrder } from "@/lib/driver/my-day";

export const metadata = { title: "Report a safety incident" };

/**
 * A driver reports an accident, injury, damage, spill or near miss from the phone (B103). The report is the driver's
 * own (the database sets the driver); the driver then sees its status, never the office's investigation.
 */
export default async function DriverSafetyPage({ searchParams }: { searchParams: Promise<{ sent?: string }> }) {
  await requirePagePermission("driver.portal");
  const sp = await searchParams;
  const [{ today, timezone }, mine, options, home] = await Promise.all([businessToday(), myReports(), reportOptions().catch(() => ({ trucks: [], drivers: [] })), loadDriverHome()]);
  // The driver's truck today, chosen to start with (driver walkthrough 2026-11-29): the first of today's loads without
  // a ticket, else today's first load. Nothing is chosen without a load today.
  const todays = home.ok ? todayInOrder(home.data.assignments, home.data.today) : [];
  const todaysTruck = (todays.find((a) => a.tickets.length === 0 && a.truck) ?? todays.find((a) => a.truck))?.truck ?? null;
  const defaultTruckId = options.trucks.find((t) => t.label === todaysTruck)?.value ?? "";
  // After sending, the form closes and says what was sent (it no longer opens a blank form again).
  const sent = sp.sent ? (mine ?? []).find((r) => r.id === sp.sent) ?? null : null;
  return (
    <div className="mx-auto max-w-xl space-y-5">
      <div>
        <Link href="/driver" className="-ml-2 inline-flex min-h-11 items-center rounded-lg px-2 text-base font-semibold text-brand-fg hover:underline">← My Day</Link>
        <h1 className="mt-1 text-[1.75rem] leading-tight font-semibold tracking-[-0.03em]">Report a safety incident</h1>
        <p className="text-sm text-muted">Only when you are parked and safe. If anyone is hurt, call 911 first.</p>
      </div>
      {mine === null ? (
        <Notice title="Not available yet">Safety reports need a database update that has not been installed yet. Call the office to report it.</Notice>
      ) : (
        <>
          {sp.sent ? (
            <div role="status" className="space-y-3 rounded-panel bg-green-50 px-4 py-4 text-green-900 ring-1 ring-green-200" data-testid="safety-sent">
              <p className="flex gap-2 text-lg font-bold"><CheckCircle2 className="mt-0.5 size-6 shrink-0" aria-hidden />{sent ? `Report ${sent.number} sent` : "Report sent"}</p>
              <p className="text-base">{sent ? `${INCIDENT_KINDS[sent.kind]}, ${formatDateTime(sent.occurred_at, timezone)}. ` : ""}The office will follow up. You see its status below.</p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Link href="/driver" className={buttonClasses("primary", "md", "min-h-12 justify-center text-base")}>Back to My Day</Link>
                <Link href="/driver/safety" className={buttonClasses("secondary", "md", "min-h-12 justify-center text-base")}>Report another incident</Link>
              </div>
            </div>
          ) : (
            <Card>
              <CardBody>
                <IncidentReportForm today={today} now={clockNow(timezone)} trucks={options.trucks} drivers={[]} chooseDriver={false} done="/driver/safety?sent={id}" phone defaultTruckId={defaultTruckId} />
              </CardBody>
            </Card>
          )}
          {mine.length > 0 && (
            <Card>
              <CardHeader title="My reports" description="The office investigates each report; you see its status here." />
              <ul className="divide-y divide-line" aria-label="My safety reports">
                {mine.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2 px-5 py-3 sm:px-6">
                    <span className="font-semibold tabular">{r.number}</span>
                    <span>{INCIDENT_KINDS[r.kind]}</span>
                    <Badge tone={STATUS_TONE[r.status]}>{INCIDENT_STATUSES[r.status]}</Badge>
                    <span className="w-full text-sm text-muted">{formatDateTime(r.occurred_at, timezone)}{r.photos ? ` · ${r.photos} photo${r.photos === 1 ? "" : "s"}` : ""}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
