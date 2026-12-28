import Link from "next/link";
import { Card, CardHeader } from "@/components/ui/card";
import { plural } from "@/lib/plural";
import { tripSentence, type TripTimes } from "@/lib/dispatch/trip-times";

export interface DayJob {
  orderId: string;
  orderNumber: string;
  customerName: string | null;
  site: string;
  loads: number;
  windowStart: string | null;
  windowEnd: string | null;
}

/**
 * Plan the day (CYC1): for each job of the day, how long a round trip from its pit usually takes and about how many
 * loads one truck can do, from recorded trips. An estimate for planning only: Taviron proposes, the dispatcher decides,
 * and nothing here assigns a load. Jobs whose pit and site have no trips yet are listed as such, never with a guess.
 */
export function TripTimesForDay({ jobs, trips }: { jobs: DayJob[]; trips: Record<string, TripTimes> }) {
  if (!jobs.length) return null;
  // Jobs with a learned round trip first, then those still collecting trips.
  const known = jobs.filter((j) => tripSentence(trips[j.orderId], { start: j.windowStart, end: j.windowEnd }))
    .sort((a, b) => Number(trips[b.orderId]?.roundTripMinutes != null) - Number(trips[a.orderId]?.roundTripMinutes != null));
  const unknown = jobs.length - known.length;
  return (
    <Card className="mb-5">
      <CardHeader
        title="Trip times for this day's jobs"
        description="From the Arrived and Left times drivers record. Estimates to plan with: nothing here assigns a load."
      />
      {known.length === 0 ? (
        <p className="border-t border-line px-5 py-3 text-sm text-muted sm:px-6">
          No learned trip times for these jobs yet. A pit and job site get a typical time after 5 recorded trips.
        </p>
      ) : (
        <ul className="divide-y divide-line border-t border-line" aria-label="Trip times for this day's jobs">
          {known.map((j) => (
            <li key={j.orderId} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-2.5 text-sm sm:px-6" data-testid="plan-trip-estimate">
              <Link href={`/orders/${j.orderId}`} className="font-semibold tabular hover:underline">{j.orderNumber}</Link>
              <span className="text-muted">{[j.customerName, j.site].filter(Boolean).join(" · ")} · {plural(j.loads, "open load")}</span>
              <span className="basis-full text-ink">{tripSentence(trips[j.orderId], { start: j.windowStart, end: j.windowEnd })}</span>
            </li>
          ))}
        </ul>
      )}
      {known.length > 0 && unknown > 0 && (
        <p className="border-t border-line px-5 py-2 text-xs text-muted sm:px-6">{plural(unknown, "other job")} without enough recorded trips yet.</p>
      )}
    </Card>
  );
}
