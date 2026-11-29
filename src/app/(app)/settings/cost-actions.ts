"use server";

import { revalidatePath } from "next/cache";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { parseFuelPriceToMills, parseMpg } from "@/lib/costs/calc";
import { isOperationalDate, OPERATIONAL_DATE_MESSAGE } from "@/lib/dates";
import { parseMoneyToCents, parsePercentToBp } from "@/lib/money";
import { canManageCosts } from "@/lib/permissions";
import { uuid } from "@/lib/schemas/common";
import { assertPermission, PermissionError } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Material costs, markups and fuel (FIN1, owner decisions 2026-11-28). costs.manage together with costs.view, never during
// a Taviron support visit; the database checks the same again (private.require_costs_manage) and records every change.

async function assertCostsManager() {
  const access = await assertPermission("costs.manage");
  if (!canManageCosts(access)) throw new PermissionError("costs.manage");
  return access;
}

const field = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const optionalId = (v: string): string | null | "bad" => (v === "" ? null : uuid.safeParse(v).success ? v : "bad");

function done(message: string): ActionResult {
  revalidatePath("/settings");
  revalidatePath("/reports/profit");
  return ok(undefined, message);
}

export async function saveMaterialCost(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertCostsManager();
    const material = optionalId(field(formData, "material_id"));
    const location = optionalId(field(formData, "location_id"));
    const unit = field(formData, "unit_code");
    const cost = parseMoneyToCents(field(formData, "cost"));
    const from = field(formData, "effective_from");
    const errors: Record<string, string> = {};
    if (!material || material === "bad") errors.material_id = "Choose a material.";
    if (location === "bad") errors.location_id = "Choose a pickup location, or every location.";
    if (!unit) errors.unit_code = "Choose a unit.";
    if (cost === null || cost < 0) errors.cost = "Enter what it costs you per unit, like 8.50.";
    if (!isOperationalDate(from)) errors.effective_from = OPERATIONAL_DATE_MESSAGE;
    if (Object.keys(errors).length) return fail("Please correct the highlighted fields.", errors);
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_material_cost", {
      p_material: material, p_location: location, p_unit: unit, p_cost_cents: cost, p_effective_from: from, p_note: field(formData, "note").slice(0, 300),
    });
    if (error) return fail(dbErrorMessage(error));
    return done("Material cost saved. Loads delivered from that date use it; earlier loads keep the cost in effect then.");
  });
}

export async function removeMaterialCost(id: string, reason: string): Promise<ActionResult> {
  return guard(async () => {
    await assertCostsManager();
    if (!uuid.safeParse(id).success) return fail("That cost could not be found.");
    if (reason.trim().length < 3) return fail("Say why the cost is removed.", { reason: "Say why, in a few words." });
    const supabase = await createClient();
    const { error } = await supabase.rpc("remove_material_cost", { p_id: id, p_reason: reason.trim().slice(0, 300) });
    if (error) return fail(dbErrorMessage(error));
    return done("Cost removed. It stays in the history with your reason.");
  });
}

export async function saveMarkup(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertCostsManager();
    const material = optionalId(field(formData, "material_id"));
    const customer = optionalId(field(formData, "customer_id"));
    if (material === "bad" || customer === "bad") return fail("Choose a material or customer from the list.");
    const raw = field(formData, "markup");
    const bp = raw === "" ? null : parsePercentToBp(raw);
    if (raw !== "" && (bp === null || bp < 0 || bp > 100000)) return fail("Please correct the highlighted fields.", { markup: "Enter a markup like 25 or 12.5 (percent), or leave it empty to remove it." });
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_markup", { p_material: material, p_customer: customer, p_markup_bp: bp });
    if (error) return fail(dbErrorMessage(error));
    return done(bp === null ? "Markup removed. The next level (material, then company default) applies." : "Markup saved. New quotes calculate prices with it; nothing already priced changes.");
  });
}

export async function saveFuelPrice(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertCostsManager();
    const raw = field(formData, "price");
    const mills = raw === "" ? null : parseFuelPriceToMills(raw);
    const from = field(formData, "effective_from");
    const errors: Record<string, string> = {};
    if (raw !== "" && mills === null) errors.price = "Enter a price per gallon like 3.459, or leave it empty to use your receipts.";
    if (!isOperationalDate(from)) errors.effective_from = OPERATIONAL_DATE_MESSAGE;
    if (Object.keys(errors).length) return fail("Please correct the highlighted fields.", errors);
    const supabase = await createClient();
    // Fuel type (FUEL3, 20261120026500): sent only for gasoline, so a diesel price also saves before that update.
    const gasoline = field(formData, "fuel_type") === "gasoline";
    const { error } = await supabase.rpc("set_fuel_price", { p_price_mills: mills, p_effective_from: from, p_note: field(formData, "note").slice(0, 300), ...(gasoline ? { p_fuel_type: "gasoline" } : {}) });
    if (error) return fail(dbErrorMessage(error));
    const kind = gasoline ? "gasoline" : "diesel";
    return done(mills === null ? `From that date the ${kind} price comes from your receipts and yard fills again.` : `${gasoline ? "Gasoline" : "Diesel"} price saved.`);
  });
}

export async function saveTruckMpg(truckId: string, value: string): Promise<ActionResult> {
  return guard(async () => {
    await assertCostsManager();
    if (!uuid.safeParse(truckId).success) return fail("That truck could not be found.");
    const v = value.trim();
    const mpg = v === "" ? null : parseMpg(v);
    if (v !== "" && mpg === null) return fail("Enter miles per gallon like 6.5, or leave it empty to use receipts.", { mpg: "Like 6.5" });
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_truck_mpg", { p_truck: truckId, p_mpg: mpg });
    if (error) return fail(dbErrorMessage(error));
    return done(mpg === null ? "Miles per gallon will come from this truck's receipts and odometer." : "Miles per gallon saved.");
  });
}
