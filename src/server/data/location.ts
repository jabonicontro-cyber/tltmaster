import "server-only";
import type { LocationPlan } from "@/lib/driver/location";
import { createClient } from "@/server/supabase/server";

/**
 * The signed-in driver's location plan (PHONE1, migration 20261120027500): consent, today's own loads with the pit and
 * job-site areas and their Arrived / Left times. Null for anyone who is not a linked driver, and before the migration
 * is installed (then the phone simply does not use its location; the buttons work as before).
 */
export async function loadLocationPlan(): Promise<LocationPlan | null> {
  try {
    const { data, error } = await (await createClient()).rpc("driver_location_plan");
    if (error || !data || typeof data !== "object") return null;
    return data as LocationPlan;
  } catch {
    return null;
  }
}
