import type { ReactNode } from "react";
import { DriverLocation } from "@/components/driver/phone-location";
import { getAccess } from "@/server/auth";
import { loadLocationPlan } from "@/server/data/location";

// Every driver page (My Day, the ticket and report forms) shares the phone-location state (PHONE1): the "Location on"
// line, automatic Arrived / Left, the driving screen and no pop-ups while moving. The plan is the driver's own (null for
// anyone else, or before migration 20261120027500): then nothing changes. Each page still checks its own permission.
export default async function DriverLayout({ children }: { children: ReactNode }) {
  const [access, plan] = await Promise.all([getAccess(), loadLocationPlan()]);
  return <DriverLocation initial={plan} userId={access?.userId ?? null}>{children}</DriverLocation>;
}
