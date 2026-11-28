"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage } from "@/server/errors";
import { env } from "@/server/env";
import { applyUpgrade, checkoutUrl, hostedUrl, portalUrl } from "@/server/payments/billing";
import { BillingError, stripeOrNull } from "@/server/payments/stripe";
import { createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// The owner's Taviron plan and billing (PAY1, Settings → Your Taviron plan). Owners only: checked here (the owner-only
// permission taviron_billing.manage; never a Taviron support visit, a demo or a demo role preview) and again in every
// database function. Card and bank details are only typed on Stripe's own pages; these actions send the owner there.

const PAGE = "/settings?tab=plan";
const back = (key: "saved" | "error", value: string): never => redirect(`${PAGE}&${key}=${encodeURIComponent(value.slice(0, 300))}`);

async function owner() {
  let access;
  try {
    access = await assertPermission("taviron_billing.manage");
  } catch (e) {
    return back("error", e instanceof Error ? e.message : "Only the company's owner can do this.");
  }
  if (access.support) back("error", "Only the company's owner can change the Taviron plan and billing. A Taviron support visit cannot.");
  if (access.isDemo) back("error", "This is a demo company: nothing is charged and no payment is set up.");
  if (access.preview) back("error", "You are previewing a role. Turn the preview off to manage billing.");
  return access;
}

export async function acceptAgreement(formData: FormData) {
  await owner();
  if (formData.get("confirm") !== "on") back("error", "Tick the box to accept the service agreement.");
  const { error } = await (await createClient()).rpc("taviron_billing_accept_agreement", { p_plan_key: String(formData.get("plan_key") ?? "") });
  if (error) back("error", dbErrorMessage(error));
  revalidatePath("/settings");
  back("saved", "agreement");
}

/** Open Stripe to pay the onboarding fee (and save the card or bank account for the plan), or to save one. */
export async function startPayment() {
  await owner();
  const stripe = stripeOrNull();
  if (!stripe) back("error", "Billing is not set up yet. Nothing was charged.");
  const begin = await (await createClient()).rpc("taviron_billing_begin", { p_kind: "checkout" });
  if (begin.error) back("error", dbErrorMessage(begin.error));
  let url = "";
  try {
    url = await checkoutUrl(createAdminClient(), stripe!, (begin.data as { company_id: string }).company_id, env().APP_BASE_URL);
  } catch (e) {
    back("error", e instanceof BillingError ? e.message : "Stripe could not be opened. Nothing was charged.");
  }
  redirect(url);
}

/** Stripe's Customer Portal: change the card or bank account, see and download bills. */
export async function manageBilling() {
  await owner();
  const stripe = stripeOrNull();
  if (!stripe) back("error", "Billing is not set up yet.");
  const begin = await (await createClient()).rpc("taviron_billing_begin", { p_kind: "portal" });
  if (begin.error) back("error", dbErrorMessage(begin.error));
  let url = "";
  try {
    url = await portalUrl(createAdminClient(), stripe!, (begin.data as { company_id: string }).company_id, env().APP_BASE_URL);
  } catch (e) {
    back("error", e instanceof BillingError ? e.message : "Stripe could not be opened.");
  }
  redirect(url);
}

/** The unpaid bill on Stripe's hosted invoice page (card or bank account). */
export async function payBill() {
  await owner();
  const stripe = stripeOrNull();
  if (!stripe) back("error", "Billing is not set up yet.");
  const supabase = await createClient();
  const begin = await supabase.rpc("taviron_billing_begin", { p_kind: "pay_invoice" });
  if (begin.error) back("error", dbErrorMessage(begin.error));
  const { data, error } = await supabase.rpc("taviron_billing");
  if (error || !data) back("error", "The bill could not be found. Use Manage billing instead.");
  let url = "";
  try {
    url = hostedUrl(stripe!, String((data as { open_invoice_url?: string | null }).open_invoice_url ?? ""));
  } catch (e) {
    back("error", e instanceof BillingError ? e.message : "The bill could not be opened.");
  }
  redirect(url);
}

/** Decision 3: the owner says yes to the next plan. Nothing changes or is charged without this. */
export async function confirmUpgrade(formData: FormData) {
  await owner();
  if (formData.get("confirm") !== "on") back("error", "Tick the box to confirm the new plan.");
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("taviron_billing_confirm_upgrade", { p_plan_key: String(formData.get("plan_key") ?? "") });
  if (error) back("error", dbErrorMessage(error));
  const stripe = stripeOrNull();
  const companyId = (data as { company_id: string }).company_id;
  const result = stripe ? await applyUpgrade(createAdminClient(), stripe, companyId) : "not_needed";
  revalidatePath("/settings");
  back("saved", result === "failed" ? "upgrade_pending" : "upgrade");
}
