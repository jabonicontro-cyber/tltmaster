import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatDate, todayIn } from "@/lib/dates";
import { businessToday } from "@/server/data/settings";
import { durationLabel, estimateLabel, loadsPerDay, loadsPerDayLabel, MIN_TRIPS, notEnoughLabel, PART_LABEL, TRIP_PARTS } from "@/lib/dispatch/trip-times";
import { plural } from "@/lib/plural";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { tripTimeSettings, tripTimesList } from "@/server/data/trip-times";
import { getSay } from "@/server/industry";

export const metadata = { title: "Trip times" };

/**
 * Trip times (CYC1, migration 20261120027800): per pit and job site, how long each part of a round trip usually takes,
 * learned from the Arrived and Left times drivers record. Estimates for planning; under 5 trips nothing is shown.
 */
export default async function TripTimesPage() {
  const say = await getSay();
  const access = await requirePagePermission("dispatch.view");
  const [list, settings, { timezone }] = await Promise.all([tripTimesList(), tripTimeSettings(), businessToday()]);
  const header = (
    <PageHeader
      title="Trip times"
      description={say(`How long a round trip usually takes from each pit to each job site, from the Arrived and Left times drivers record on My Day over the last 90 days. A time shows once a pit and site have ${MIN_TRIPS} recorded trips. Estimates to plan with: nothing here assigns or changes a load.`)}
      actions={<span className="flex flex-wrap gap-2"><ButtonLink href="/reports/wait-times" variant="secondary">Wait times</ButtonLink><ButtonLink href="/reports" variant="secondary">Reports</ButtonLink></span>}
    />
  );
  if (!list || !settings.installed) return <>{header}<Notice title="Not available yet">Trip times need a database update that has not been installed yet.</Notice></>;
  const ready = list.filter((t) => t.roundTripMinutes !== null).length;

  return (
    <>
      {header}
      <p className="mb-5 text-sm text-muted">
        {plural(ready, "pit and job site", "pits and job sites")} with a typical round trip. Dispatch gets a quiet note when a truck is {settings.lateMinutes} minutes past its usual time.{" "}
        {can(access, "settings.manage") ? <Link className="font-semibold text-brand-fg underline" href="/settings?tab=dispatch">Change in Dispatch rules</Link> : "Set in Settings → Dispatch rules."}
      </p>
      {list.length === 0 ? (
        <Card>
          <EmptyState
            title="No trips recorded yet"
            description={say("Trip times come from the Arrived and Left times at the pickup and the job site. When drivers tap them on My Day (or the phone records them), each pit and job site gets a typical time after 5 trips.")}
          />
        </Card>
      ) : (
        <Card>
          <CardHeader title="By pit and job site" description="Typical time (the middle value of recent trips) for each part. Trips over 6 hours or with a time missing are left out." />
          <TableWrap>
            <Table aria-label="Trip times by pit and job site">
              <thead>
                <Tr>
                  <Th>From pit</Th>
                  <Th>To job site</Th>
                  {TRIP_PARTS.map((p) => <Th key={p} className="text-right">{PART_LABEL[p]}</Th>)}
                  <Th className="text-right">Round trip</Th>
                  <Th className="text-right">Trips</Th>
                </Tr>
              </thead>
              <tbody>
                {list.map((t) => {
                  const perDay = loadsPerDay(t.roundTripMinutes);
                  return (
                    <Tr key={`${t.pitId}-${t.siteKey}`} data-testid="trip-times-row" data-ready={t.roundTripMinutes !== null ? "yes" : "no"}>
                      <Td className="font-medium">{t.pitName ?? "Pit not recorded"}</Td>
                      <Td>{t.siteName ?? "Job site not recorded"}</Td>
                      {TRIP_PARTS.map((p) => (
                        <Td key={p} className="text-right tabular">
                          {t.parts[p].minutes === null ? <span className="text-muted" title={notEnoughLabel(t.parts[p].trips)}>–</span> : durationLabel(t.parts[p].minutes)}
                        </Td>
                      ))}
                      <Td className="text-right">
                        {t.roundTripMinutes !== null && t.roundTripTrips !== null ? (
                          <>
                            <span className="font-semibold tabular">{durationLabel(t.roundTripMinutes)}</span>
                            {perDay && <span className="block text-xs text-muted">{loadsPerDayLabel(perDay)}</span>}
                            <span className="block text-xs text-muted">{estimateLabel(t.roundTripTrips)}</span>
                          </>
                        ) : (
                          <Badge tone="gray">{t.trips < MIN_TRIPS ? notEnoughLabel(t.trips) : `${TRIP_PARTS.filter((p) => t.parts[p].minutes === null).map((p) => PART_LABEL[p]).join(", ")}: ${notEnoughLabel(Math.min(...TRIP_PARTS.map((p) => t.parts[p].trips))).toLowerCase()}`}</Badge>
                        )}
                      </Td>
                      <Td className="text-right tabular">
                        {t.trips}
                        {t.lastTripAt && <span className="block text-xs text-muted">last {formatDate(todayIn(timezone, new Date(t.lastTripAt)))}</span>}
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          </TableWrap>
          <p className="border-t border-line px-5 py-3 text-xs text-muted sm:px-6">
            A dash means fewer than {MIN_TRIPS} trips for that part. Loads a day assume a 10-hour day; on the board and in Plan the day they use the order&apos;s delivery hours when it has them.
          </p>
        </Card>
      )}
    </>
  );
}
