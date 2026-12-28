"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { formatCents } from "@/lib/money";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Delivery per mile on one order (DLV1, migration 20261120027700): miles typed for the order and adding the delivery
// charge for the delivered loads. billing.manage, checked here and again by the database, which records both.

function revalidateOrder(orderId: string) {
  revalidatePath("/billing", "layout");
  revalidatePath(`/orders/${orderId}`);
}

const milesInput = z.object({
  orderId: z.uuid("Invalid order."),
  miles: z.union([z.literal(""), z.coerce.number().gt(0, "Enter miles above 0.").max(1000, "Enter at most 1,000 miles.")]),
  note: z.string().trim().max(200, "Keep the note under 200 characters.").default(""),
});

export async function setOrderDeliveryMiles(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("billing.manage");
    const parsed = milesInput.safeParse({ orderId: formData.get("order_id"), miles: String(formData.get("miles") ?? "").trim(), note: formData.get("note") ?? "" });
    if (!parsed.success) return validationFailure(parsed.error);
    const { orderId, miles, note } = parsed.data;
    const { error } = await (await createClient()).rpc("order_set_delivery_miles", { p_order: orderId, p_miles: miles === "" ? null : miles, p_note: note });
    if (error) return fail(dbErrorMessage(error));
    revalidateOrder(orderId);
    return ok(undefined, miles === "" ? "Typed miles removed. The town list or road miles are used again." : `Saved: ${miles} miles one way for this order.`);
  });
}

const applyInput = z.object({ orderId: z.uuid("Invalid order."), expectedCents: z.number().int().min(0) });

export async function addDeliveryCharge(input: z.input<typeof applyInput>): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("billing.manage");
    const parsed = applyInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const { error } = await (await createClient()).rpc("delivery_apply", { p_order: parsed.data.orderId, p_expected_cents: parsed.data.expectedCents });
    if (error) return fail(dbErrorMessage(error));
    revalidateOrder(parsed.data.orderId);
    return ok(undefined, `Delivery added to the order: ${formatCents(parsed.data.expectedCents)}.`);
  });
}
