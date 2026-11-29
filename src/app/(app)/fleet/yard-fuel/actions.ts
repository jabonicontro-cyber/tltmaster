"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { isOperationalDate } from "@/lib/dates";
import { parseGallons } from "@/lib/fuel/yard";
import { parseMoneyToCents } from "@/lib/money";
import { parseFuelPriceToMills } from "@/lib/costs/calc";
import { assertAnyPermission, assertPermission } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Yard fuel tanks (FUEL3, 20261120026500). Every action goes through the person's own session and a database function
// that checks the permission again: tanks, office fills and corrections fleet.edit; deliveries, the threshold and Fuel to
// check decisions Costs and profit (costs.manage, never during a support visit); a driver's fill only for a truck they
// may fuel that day. Nothing here trusts a company id or a role from the browser.

const uuid = z.uuid();
const NOT_YET = "Yard fuel tanks need a database update that has not been installed yet.";
const missing = (e: { code?: string } | null) => e?.code === "42883" || e?.code === "PGRST202";
const message = (e: { code?: string; message: string }) => (missing(e) ? NOT_YET : dbErrorMessage(e));
const time = z.string().trim().regex(/^$|^([01]?\d|2[0-3]):[0-5]\d$/, "Enter the time as hours and minutes, for example 14:30.").default("");

const revalidate = () => {
  revalidatePath("/fleet/yard-fuel");
  revalidatePath("/driver");
  revalidatePath("/command-center");
};

const tankInput = z.object({
  id: uuid.optional(),
  name: z.string().trim().min(1, "Give the tank a name, for example Diesel tank.").max(80),
  fuelType: z.enum(["diesel", "gasoline"], { message: "Choose diesel or gasoline." }),
  capacity: z.string().trim(),
  locationId: z.string().default(""),
  active: z.boolean().default(true),
});

export async function saveTank(input: z.input<typeof tankInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("fleet.edit");
    const p = tankInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the form.");
    const capacity = parseGallons(p.data.capacity);
    if (capacity === null) return fail("Enter the tank's capacity in gallons, for example 4000.");
    if (p.data.locationId && !uuid.safeParse(p.data.locationId).success) return fail("Choose one of your locations.");
    const { error } = await (await createClient()).rpc("yard_fuel_tank_save", { p: {
      id: p.data.id ?? null, name: p.data.name, fuel_type: p.data.fuelType, capacity_gallons: capacity,
      location_id: p.data.locationId || null, active: p.data.active,
    } });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, p.data.id ? "Tank saved." : "Tank added.");
  });
}

const deliveryInput = z.object({
  id: uuid.optional(),
  tankId: uuid,
  day: z.string().refine(isOperationalDate, "Enter the delivery date."),
  time,
  gallons: z.string().trim(),
  /** "per_gallon": the price per gallon; "total": the invoice total. */
  priceKind: z.enum(["per_gallon", "total"]),
  price: z.string().trim(),
  supplier: z.string().trim().max(120).default(""),
  invoiceRef: z.string().trim().max(80).default(""),
  reason: z.string().trim().max(300).default(""),
});

export async function recordDelivery(input: z.input<typeof deliveryInput>): Promise<ActionResult<{ id: string }>> {
  return guard(async () => {
    await assertAnyPermission("costs.manage");
    const p = deliveryInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the form.");
    const v = p.data;
    const gallons = parseGallons(v.gallons);
    if (gallons === null) return fail("Enter the gallons delivered, for example 3000 or 2875.5.");
    let priceMills: number | null = null;
    let totalCents: number | null = null;
    if (v.priceKind === "per_gallon") {
      priceMills = parseFuelPriceToMills(v.price);
      if (priceMills === null || priceMills < 1) return fail("Enter the price per gallon, for example 3.459.");
    } else {
      totalCents = parseMoneyToCents(v.price);
      if (totalCents === null || totalCents <= 0) return fail("Enter the invoice total in dollars, for example 9,875.40.");
    }
    const { data, error } = await (await createClient()).rpc("yard_fuel_delivery_record", { p: {
      id: v.id ?? null, tank_id: v.tankId, delivered_on: v.day, time: v.time, gallons, price_mills: priceMills, total_cents: totalCents,
      supplier: v.supplier, invoice_ref: v.invoiceRef, reason: v.reason,
    } });
    if (error) return fail(message(error));
    revalidate();
    return ok({ id: String(data) }, v.id ? "Delivery corrected." : "Delivery recorded.");
  }) as Promise<ActionResult<{ id: string }>>;
}

export async function voidDelivery(id: string, reason: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("costs.manage");
    if (!uuid.safeParse(id).success) return fail("Delivery not found.");
    const { error } = await (await createClient()).rpc("yard_fuel_delivery_void", { p_id: id, p_reason: reason.slice(0, 300) });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, "Delivery voided.");
  });
}

const fillInput = z.object({
  tankId: uuid,
  truckId: uuid,
  gallons: z.string().trim(),
  odometer: z.string().trim().transform((v) => v.replace(/[,\s]/g, "")).pipe(z.string().regex(/^\d{0,7}$/, "Enter the odometer in whole miles.")).default(""),
  /** When the fill was made (ISO); the phone keeps the moment it was tapped. */
  filledAt: z.string().trim().default(""),
  /** The office: the day and an optional time, read in the company's time zone by the database. */
  day: z.string().trim().refine((v) => v === "" || isOperationalDate(v), "Enter the day of the fill.").default(""),
  time,
  driverId: z.string().default(""),
  /** My Day (also replays from the phone's queue): the database applies the driver's rules either way. */
  myDay: z.boolean().default(false),
  submissionKey: uuid.optional(),
});

/** A fill from a yard tank: a driver on My Day (also from the offline queue) or the office. */
export async function recordYardFill(input: z.input<typeof fillInput>): Promise<ActionResult<{ fillId: string; created: boolean }>> {
  return guard(async () => {
    await assertAnyPermission("driver.portal", "fleet.edit");
    const p = fillInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the form.");
    const v = p.data;
    const gallons = parseGallons(v.gallons, 1000);
    if (gallons === null) return fail("Enter the gallons from the pump display, for example 84.6.");
    if (v.filledAt && Number.isNaN(Date.parse(v.filledAt))) return fail("Choose when the fill was made.");
    if (v.driverId && !uuid.safeParse(v.driverId).success) return fail("Choose one of your drivers.");
    const { data, error } = await (await createClient()).rpc("yard_fuel_fill_record", { p: {
      tank_id: v.tankId, truck_id: v.truckId, gallons, odometer: v.odometer || null, filled_at: v.filledAt || null, filled_on: v.day || null, time: v.time,
      driver_id: v.driverId || null, my_day: v.myDay, submission_key: v.submissionKey ?? null,
    } });
    if (error) return fail(message(error));
    revalidate();
    const d = data as { fill_id: string; created: boolean };
    return ok({ fillId: d.fill_id, created: d.created }, d.created ? "Fill recorded." : "Already recorded.");
  }) as Promise<ActionResult<{ fillId: string; created: boolean }>>;
}

const correctInput = z.object({
  id: uuid,
  tankId: uuid,
  truckId: uuid,
  gallons: z.string().trim(),
  odometer: z.string().trim().transform((v) => v.replace(/[,\s]/g, "")).pipe(z.string().regex(/^\d{0,7}$/, "Enter the odometer in whole miles.")).default(""),
  reason: z.string().trim().min(3, "Say why the fill is corrected.").max(300),
});

export async function correctYardFill(input: z.input<typeof correctInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("fleet.edit");
    const p = correctInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the form.");
    const gallons = parseGallons(p.data.gallons, 1000);
    if (gallons === null) return fail("Enter the gallons from the pump display, for example 84.6.");
    const { error } = await (await createClient()).rpc("yard_fuel_fill_correct", { p_id: p.data.id, p: {
      tank_id: p.data.tankId, truck_id: p.data.truckId, gallons, odometer: p.data.odometer || null, reason: p.data.reason,
    } });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, "Fill corrected.");
  });
}

export async function voidYardFill(id: string, reason: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("fleet.edit");
    if (!uuid.safeParse(id).success) return fail("Fill not found.");
    const { error } = await (await createClient()).rpc("yard_fuel_fill_void", { p_id: id, p_reason: reason.slice(0, 300) });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, "Fill voided.");
  });
}

const readingInput = z.object({
  tankId: uuid,
  day: z.string().refine(isOperationalDate, "Enter the day of the reading."),
  time,
  kind: z.enum(["gallons", "percent"]),
  value: z.string().trim(),
  note: z.string().trim().max(300).default(""),
});

export async function recordReading(input: z.input<typeof readingInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertAnyPermission("fleet.edit", "costs.manage");
    const p = readingInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the form.");
    const v = p.data;
    const n = v.value.replace(/[,\s%]/g, "");
    if (!/^\d{1,6}(\.\d)?$/.test(n)) return fail(v.kind === "percent" ? "Enter a percent from 0 to 100, for example 62.5." : "Enter the gallons in the tank, for example 2140.");
    const { error } = await (await createClient()).rpc("yard_fuel_reading_record", { p: {
      tank_id: v.tankId, read_on: v.day, time: v.time, gallons: v.kind === "gallons" ? n : null, percent: v.kind === "percent" ? n : null, note: v.note,
    } });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, "Reading saved. The check below compares it with the deliveries and fills since the last one.");
  });
}

export async function voidReading(id: string, reason: string): Promise<ActionResult> {
  return guard(async () => {
    await assertAnyPermission("fleet.edit", "costs.manage");
    if (!uuid.safeParse(id).success) return fail("Reading not found.");
    const { error } = await (await createClient()).rpc("yard_fuel_reading_void", { p_id: id, p_reason: reason.slice(0, 300) });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, "Reading voided.");
  });
}

/** A truck's fuel (FUEL3 Q1): its fuel price uses receipts and yard fills of that fuel only. fleet.edit. */
export async function setTruckFuelType(truckId: string, fuelType: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("fleet.edit");
    if (!uuid.safeParse(truckId).success) return fail("That truck could not be found.");
    if (fuelType !== "diesel" && fuelType !== "gasoline") return fail("Choose diesel or gasoline.");
    const { data, error } = await (await createClient()).from("trucks").update({ fuel_type: fuelType }).eq("id", truckId).select("id");
    if (error) return fail(error.code === "42703" || error.code === "PGRST204" ? NOT_YET : dbErrorMessage(error));
    if (!data?.length) return fail("That truck could not be found.");
    revalidate();
    revalidatePath("/settings");
    return ok(undefined, `Saved: runs on ${fuelType}.`);
  });
}

export async function setGapThreshold(value: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("costs.manage");
    const v = value.trim();
    const gallons = v ? parseGallons(v) : null;
    if (v && gallons === null) return fail("Enter the gallons, for example 50, or leave it empty to only show the gap.");
    const { error } = await (await createClient()).rpc("yard_fuel_set_gap_threshold", { p_gallons: gallons });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, gallons === null ? "No threshold: gaps are shown, nothing goes to Fuel to check." : `Gaps over ${gallons} gal now go to Fuel to check.`);
  });
}

export async function reviewCheck(readingId: string, status: "ok" | "follow_up", note: string): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("costs.manage");
    if (!uuid.safeParse(readingId).success) return fail("Reading not found.");
    if (status !== "ok" && status !== "follow_up") return fail("Mark it OK or Needs follow-up.");
    const { error } = await (await createClient()).rpc("yard_fuel_review", { p_reading: readingId, p_status: status, p_note: note.slice(0, 500) });
    if (error) return fail(message(error));
    revalidate();
    return ok(undefined, status === "ok" ? "Marked OK." : "Marked as needing follow-up. It stays on Fuel to check until it is marked OK.");
  });
}
