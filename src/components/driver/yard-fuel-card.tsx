import { Card, CardHeader } from "@/components/ui/card";
import { outboxTime } from "@/lib/offline/store";
import { myDayTanks, myFillsOn } from "@/server/data/yard-fuel";
import { YardFuelFill } from "./yard-fuel-fill";

/**
 * My Day's "Filled from yard tank" (FUEL3), kept in its own component so the My Day page only places it. Reads the
 * company's active tanks and the driver's own fills of the day with the driver's session (no prices); shows nothing
 * when the company has no yard tank, the driver has no truck to fuel today, or before the database update.
 */
export async function YardFuelCard({ day, userId, timeZone, trucks, preferredUnit }: {
  day: string;
  userId: string;
  timeZone: string;
  /** The trucks this driver may fuel today (fuel_my_trucks). */
  trucks: Array<{ id: string; unit: string }>;
  /** The unit number of the truck on the driver's current (next) load, the form's default and "Your truck today". */
  preferredUnit?: string | null;
}) {
  if (!trucks.length) return null;
  const [tanks, fills] = await Promise.all([myDayTanks(), myFillsOn(day)]);
  if (!tanks.length) return null;
  const tankName = new Map(tanks.map((t) => [t.id, t.name]));
  const unit = new Map(trucks.map((t) => [t.id, t.unit]));
  const preferred = trucks.find((t) => t.unit === preferredUnit)?.id ?? null;
  return (
    <Card>
      {/* Which button for which fuel (driver walkthrough 2026-11-29): the company tank here, a station receipt below. */}
      <CardHeader title="Yard fuel tank" description={<>Use <strong>Filled from yard tank</strong> for the company&apos;s tank and <strong>Record fuel</strong> for a station receipt.</>} />
      <div className="px-5 pb-5 sm:px-6">
        <YardFuelFill
          tanks={tanks}
          trucks={trucks.map((t) => ({ id: t.id, unit: t.unit }))}
          preferredTruckId={preferred}
          queue={{ userId }}
          today={fills.map((f) => ({ id: f.id, tankName: tankName.get(f.tankId) ?? "a yard tank", truckUnit: unit.get(f.truckId) ?? "", gallons: f.gallons, time: outboxTime(f.filledAt, timeZone) }))}
        />
      </div>
    </Card>
  );
}
