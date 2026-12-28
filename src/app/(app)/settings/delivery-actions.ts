"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Settings → Delivery towns and miles (DLV1, migration 20261120027700). Each action checks the permission here and the
// database checks it again (pricing.edit for towns and their miles, settings.manage for one way / round trip,
// materials.edit to set up the delivery charge). Every change is in the history.

const NOT_INSTALLED = new Set(["42P01", "PGRST202", "PGRST205", "42883"]);
const notInstalled = "Delivery per mile needs a database update that is not installed yet.";

function revalidateDelivery() {
  revalidatePath("/settings");
  revalidatePath("/materials");
  revalidatePath("/billing", "layout");
  revalidatePath("/orders", "layout");
}

const miles = z.union([z.literal(""), z.coerce.number().gt(0, "Enter miles above 0.").max(1000, "Enter at most 1,000 miles.")]);
const coord = (min: number, max: number) => z.union([z.literal(""), z.coerce.number().min(min).max(max)]);

export async function setUpDelivery(): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("materials.edit");
    const { error } = await (await createClient()).rpc("delivery_setup");
    if (error) return fail(NOT_INSTALLED.has(error.code ?? "") ? notInstalled : dbErrorMessage(error));
    revalidateDelivery();
    return ok(undefined, "Delivery per mile is set up. Now add the rate per mile to your standard price list.");
  });
}

export async function saveDeliveryTrip(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const trip = String(formData.get("trip") ?? "");
    if (trip !== "one_way" && trip !== "round_trip") return fail("Choose one way or round trip.");
    const { error } = await (await createClient()).rpc("delivery_save_settings", { p_trip: trip });
    if (error) return fail(NOT_INSTALLED.has(error.code ?? "") ? notInstalled : dbErrorMessage(error));
    revalidateDelivery();
    return ok(undefined, trip === "round_trip" ? "Saved. Delivery now charges the miles there and back." : "Saved. Delivery now charges the miles one way.");
  });
}

const townInput = z.object({
  id: z.union([z.literal(""), z.uuid()]),
  name: z.string().trim().min(1, "Enter the town's name.").max(80, "Keep the name under 80 characters."),
  state: z.string().trim().max(40),
  latitude: coord(-90, 90),
  longitude: coord(-180, 180),
  active: z.enum(["on", "off"]).default("on"),
});

/** Add or change a town, and its one-way miles from each base (fields miles_<base id>). */
export async function saveDeliveryTown(formData: FormData): Promise<ActionResult<{ id: string }>> {
  return guard(async () => {
    await assertPermission("pricing.edit");
    const parsed = townInput.safeParse({
      id: String(formData.get("id") ?? ""), name: formData.get("name") ?? "", state: formData.get("state") ?? "",
      latitude: String(formData.get("latitude") ?? "").trim(), longitude: String(formData.get("longitude") ?? "").trim(),
      active: formData.get("active") === "off" ? "off" : "on",
    });
    if (!parsed.success) return validationFailure(parsed.error);
    const t = parsed.data;
    if ((t.latitude === "") !== (t.longitude === "")) return fail("Enter both the latitude and the longitude, or leave both empty.", { latitude: "Enter both, or neither." });
    const perBase: Array<{ base: string; miles: number | null }> = [];
    for (const [key, value] of formData.entries()) {
      if (!key.startsWith("miles_")) continue;
      const base = key.slice(6);
      if (!z.uuid().safeParse(base).success) continue;
      const m = miles.safeParse(String(value).trim());
      if (!m.success) return fail("Enter miles above 0 and up to 1,000, or leave the box empty.", { [key]: "Above 0 and up to 1,000." });
      perBase.push({ base, miles: m.data === "" ? null : m.data });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("delivery_town_save", {
      p_id: t.id || null, p_name: t.name, p_state: t.state,
      p_latitude: t.latitude === "" ? null : t.latitude, p_longitude: t.longitude === "" ? null : t.longitude, p_active: t.active === "on",
    });
    if (error) {
      if (NOT_INSTALLED.has(error.code ?? "")) return fail(notInstalled);
      if (error.code === "23505") return fail("A town with this name and state is already on the list.", { name: "Already on the list." });
      return fail(dbErrorMessage(error));
    }
    const id = String(data);
    for (const p of perBase) {
      const r = await supabase.rpc("delivery_town_set_miles", { p_town: id, p_base: p.base, p_miles: p.miles });
      if (r.error) return fail(`The town was saved, but its miles were not: ${dbErrorMessage(r.error)}`);
    }
    revalidateDelivery();
    return ok({ id }, t.id ? `${t.name} saved.` : `${t.name} added.`);
  });
}

const siteTownInput = z.object({ siteId: z.uuid("Choose a job site."), townId: z.union([z.literal(""), z.uuid()]) });

/** Which town a customer's job site is in (its delivery miles then come from the town list). */
export async function setSiteDeliveryTown(input: z.input<typeof siteTownInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("pricing.edit");
    const parsed = siteTownInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const { error } = await (await createClient()).rpc("site_set_delivery_town", { p_site: parsed.data.siteId, p_town: parsed.data.townId || null });
    if (error) return fail(NOT_INSTALLED.has(error.code ?? "") ? notInstalled : dbErrorMessage(error));
    revalidateDelivery();
    return ok(undefined, parsed.data.townId ? "Town saved for the job site." : "Town removed from the job site.");
  });
}
