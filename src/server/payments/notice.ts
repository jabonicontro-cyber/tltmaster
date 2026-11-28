import "server-only";
import { cache } from "react";
import { createClient } from "@/server/supabase/server";

// The current company's Taviron billing notice (public.company_billing_notice, 20261120025710), once per request: the
// banner and the server's read-only check. Before that database update is installed: nothing to say, nothing blocked.

export interface BillingNotice {
  readOnly: boolean;
  drives: boolean;
  owner: boolean;
  paymentFailed: boolean;
  graceEndsAt: string | null;
  onboardingFailed: boolean;
}

export const getBillingNotice = cache(async (): Promise<BillingNotice | null> => {
  const { data, error } = await (await createClient()).rpc("company_billing_notice");
  if (error || !data) return null;
  const d = data as { read_only?: boolean; drives?: boolean; owner?: boolean; payment_failed?: boolean; grace_ends_at?: string | null; onboarding_failed?: boolean };
  return {
    readOnly: d.read_only === true,
    drives: d.drives === true,
    owner: d.owner === true,
    paymentFailed: d.payment_failed === true,
    graceEndsAt: d.grace_ends_at ?? null,
    onboardingFailed: d.onboarding_failed === true,
  };
});
