import "server-only";
import { cache } from "react";
import { createClient } from "@/server/supabase/server";
import { DEFAULT_TIMEZONE, todayIn } from "@/lib/dates";
import type { CompanySettings } from "./types";

// Every column except the logo (a data URL of up to 400 KB): pages read the settings on every request, while the logo
// itself is served by /brand/logo, which the browser caches by version.
const SETTINGS_COLUMNS = [
  "company_id", "company_name", "address_line1", "address_line2", "city", "state", "postal_code", "phone", "email", "website",
  "timezone", "default_tax_rate_bp", "quote_validity_days", "quote_followup_days", "default_quote_terms", "quote_footer_note",
  "updated_at", "updated_by", "urgent_ack_minutes", "ticket_reference_required", "brand_color", "brand_sidebar_color",
  "yard_latitude", "yard_longitude", "site_review_days_standard", "site_review_days_safety", "cross_base_dispatch",
  "require_mfa", "truck_health_rules", "daily_summary_enabled", "daily_summary_hour", "industry", "hidden_areas",
  "ai_assistant_allowed", "ai_assistant_changed_at", "ai_assistant_changed_by", "modules_off",
].join(", ");

export const getSettings = cache(async (): Promise<CompanySettings> => {
  const supabase = await createClient();
  // Whether a logo exists, without sending it: the row comes back only when the logo is not empty (in parallel).
  const [first, logo] = await Promise.all([
    supabase.from("company_settings").select(SETTINGS_COLUMNS).maybeSingle(),
    supabase.from("company_settings").select("company_id").neq("brand_logo", "").maybeSingle(),
  ]);
  // A database without one of these columns yet (42703): the whole row, as before, so nothing breaks ahead of it.
  if (first.error?.code === "42703") {
    const { data, error } = await supabase.from("company_settings").select("*").maybeSingle();
    if (error || !data) throw new Error("Could not load company settings.");
    const { brand_logo, ...rest } = data as Omit<CompanySettings, "has_logo"> & { brand_logo?: string };
    return { ...rest, has_logo: Boolean(brand_logo) } as CompanySettings;
  }
  if (first.error || !first.data) throw new Error("Could not load company settings.");
  return { ...(first.data as unknown as Omit<CompanySettings, "has_logo">), has_logo: !logo.error && Boolean(logo.data) } as CompanySettings;
});

export async function businessToday(): Promise<{ today: string; timezone: string }> {
  const s = await getSettings();
  const timezone = s.timezone || DEFAULT_TIMEZONE;
  return { today: todayIn(timezone), timezone };
}
