"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import type { LocationPlan } from "@/lib/driver/location";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { loadLocationPlan } from "@/server/data/location";
import { createClient } from "@/server/supabase/server";

// Phone location for drivers (PHONE1, migration 20261120027500). Every call runs under the driver's own session and the
// database checks it again: consent, their own load today, the area, the order of events and the working window.

/** The driver's consent, today's loads and their areas (src/components/driver/phone-location.tsx reads it again). */
export async function locationPlan(): Promise<LocationPlan | null> {
  await assertPermission("driver.portal", { readOnlyOk: true });
  return loadLocationPlan();
}

export async function setLocationSharing(on: boolean): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("driver.portal");
    if (typeof on !== "boolean") return fail("Choose on or off.");
    const { error } = await (await createClient()).rpc("driver_location_set", { p_sharing: on });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/driver");
    return ok(undefined, on ? "Location is on while you are on a load." : "Location is off. Tap Arrived and Left yourself.");
  });
}

const auto = z.object({
  load: z.uuid(),
  stop: z.enum(["pickup", "site"]),
  event: z.enum(["arrive", "depart"]),
  at: z.iso.datetime({ offset: true }),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100),
});

/** Arrived / Left recorded from the phone's location: "recorded", or "kept" when it was already there (or declined). */
export async function markStopAuto(input: z.input<typeof auto>): Promise<ActionResult<"recorded" | "kept">> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const p = auto.safeParse(input);
    if (!p.success) return fail("Invalid location.");
    const { data, error } = await (await createClient()).rpc("load_stop_auto", {
      p_load: p.data.load, p_stop: p.data.stop, p_event: p.data.event, p_at: p.data.at, p_lat: p.data.lat, p_lng: p.data.lng, p_accuracy: p.data.accuracy,
    });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/driver");
    revalidatePath("/reports/wait-times");
    return ok(data === "kept" ? "kept" : "recorded");
  });
}

const undo = z.object({ load: z.uuid(), stop: z.enum(["pickup", "site"]), event: z.enum(["arrive", "depart"]) });

/** "Not right": the driver takes back an automatic Arrived or Left; the phone does not record it again by itself. */
export async function undoStopAuto(input: z.input<typeof undo>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const p = undo.safeParse(input);
    if (!p.success) return fail("Invalid stop.");
    const { error } = await (await createClient()).rpc("load_stop_auto_undo", { p_load: p.data.load, p_stop: p.data.stop, p_event: p.data.event });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/driver");
    revalidatePath("/reports/wait-times");
    return ok(undefined, `${p.data.event === "arrive" ? "Arrived" : "Left"} taken back. Tap it yourself when it happens.`);
  });
}

const points = z.object({
  load: z.uuid(),
  points: z.array(z.object({
    at: z.iso.datetime({ offset: true }),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracy: z.number().min(0).max(5000),
    speed: z.number().min(0).max(200).nullable(),
  })).min(1).max(60),
});

/** The phone's positions while on a load; returns how many were stored (none outside the working window or in a demo). */
export async function recordPositions(input: z.input<typeof points>): Promise<ActionResult<number>> {
  return guard(async () => {
    await assertPermission("driver.portal");
    const p = points.safeParse(input);
    if (!p.success) return fail("Invalid positions.");
    const { data, error } = await (await createClient()).rpc("driver_position_record", { p_load: p.data.load, p_points: p.data.points });
    if (error) return fail(dbErrorMessage(error));
    return ok(Number(data ?? 0));
  });
}
