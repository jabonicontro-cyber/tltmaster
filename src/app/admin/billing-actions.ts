"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { isOperationalDate } from "@/lib/dates";
import { dbErrorMessage } from "@/server/errors";
import { applyFounding, serviceContext, startDueSubscriptions, syncSubscription } from "@/server/payments/billing";
import { BillingError, stripeOrNull } from "@/server/payments/stripe";
import { assertPlatformAdmin, requirePlatformAdmin } from "@/server/platform";
import { confirmPassword } from "@/server/reauth";
import { createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// Taviron billing in the platform console (PAY1). Admin level only: checked here and again in every database function
// (Support staff see the status word only, on the company access desk). Every change is in the platform audit log.

const uuid = z.uuid();
const go = (path: string, key: "saved" | "error", value: string): never =>
  redirect(`${path}${path.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value.slice(0, 300))}#billing`);

function companyPath(formData: FormData): { id: string; path: string } {
  const id = uuid.safeParse(formData.get("company"));
  if (!id.success) redirect("/admin/companies");
  return { id: id.data, path: `/admin/companies/${id.data}` };
}

export async function markAgreementSigned(formData: FormData) {
  const { id, path } = companyPath(formData);
  await assertPlatformAdmin();
  const day = String(formData.get("signed_on") ?? "");
  if (!isOperationalDate(day)) go(path, "error", "Enter the day the agreement was signed.");
  const { error } = await (await createClient()).rpc("platform_billing_mark_signed", { p_company: id, p_signed_on: day });
  if (error) go(path, "error", dbErrorMessage(error));
  revalidatePath(path);
  go(path, "saved", "billing_signed");
}

/** Billing a company or not is a money decision: the Admin enters their password again (the database checks it too). */
export async function setNeverBill(formData: FormData) {
  const { id, path } = companyPath(formData);
  const me = await requirePlatformAdmin();
  const never = formData.get("never") === "on";
  if (!(await confirmPassword(me.email, String(formData.get("password") ?? "")))) go(path, "error", "That password is not correct. Nothing was changed.");
  const { error } = await (await createClient()).rpc("platform_billing_set_never_bill", { p_company: id, p_never: never, p_reason: String(formData.get("reason") ?? "") });
  if (error) go(path, "error", dbErrorMessage(error));
  revalidatePath(path);
  go(path, "saved", never ? "billing_never" : "billing_billable");
}

/** A founding discount: the Admin enters their password again (the database checks the fresh sign-in too). */
export async function setFoundingDiscount(formData: FormData) {
  const { id, path } = companyPath(formData);
  const me = await requirePlatformAdmin();
  const text = String(formData.get("percent") ?? "").trim();
  const pct = text === "" ? null : Number(text);
  if (pct !== null && (!Number.isFinite(pct) || pct <= 0 || pct > 100)) go(path, "error", "Enter a discount between 0.01 and 100 percent, or leave it empty to remove it.");
  if (formData.get("confirm") !== "on") go(path, "error", "Tick the box to confirm the founding price.");
  if (!(await confirmPassword(me.email, String(formData.get("password") ?? "")))) go(path, "error", "That password is not correct. Nothing was changed.");
  const { error } = await (await createClient()).rpc("platform_billing_set_founding", { p_company: id, p_percent: pct });
  if (error) go(path, "error", dbErrorMessage(error));
  const stripe = stripeOrNull();
  let note = "billing_founding";
  if (stripe) {
    try {
      await applyFounding(createAdminClient(), stripe, id);
    } catch (e) {
      revalidatePath(path);
      go(path, "error", `The discount is saved in Taviron but Stripe was not updated: ${e instanceof BillingError ? e.message : "try Sync with Stripe."}`);
    }
  } else note = "billing_founding_later";
  revalidatePath(path);
  go(path, "saved", note);
}

/** Read the subscription back from Stripe and start any plan whose go-live came before day 30. */
export async function syncWithStripe(formData: FormData) {
  const { id, path } = companyPath(formData);
  await assertPlatformAdmin();
  // The Admin may read this company's billing (the database checks the Admin level again).
  const check = await (await createClient()).rpc("platform_billing", { p_company: id });
  if (check.error) go(path, "error", dbErrorMessage(check.error));
  const stripe = stripeOrNull();
  if (!stripe) go(path, "error", "Billing is not set up yet (no Stripe key).");
  const admin = createAdminClient();
  try {
    const live = stripe!.config.mode === "live";
    const ctx = await serviceContext(admin, id, live);
    if (ctx.stripe_subscription_id) await syncSubscription(admin, id, await stripe!.getSubscription(ctx.stripe_subscription_id), live);
    // A founding discount saved while Stripe was not set up, or when a Stripe call failed, is sent now.
    if (ctx.founding_percent_off !== null && !ctx.exempt) await applyFounding(admin, stripe!, id);
    await startDueSubscriptions(admin, stripe!);
  } catch (e) {
    go(path, "error", e instanceof BillingError ? e.message : "Stripe could not be read.");
  }
  revalidatePath(path);
  go(path, "saved", "billing_synced");
}
