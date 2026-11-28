"use server";

import { revalidatePath } from "next/cache";
import { MAX_LOGO_BYTES, brandingProblems, sniffImage } from "@/lib/branding";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { parseMoneyToCents } from "@/lib/money";
import { companySettingsSchema, inviteSchema, sequenceSchema, userAccessSchema } from "@/lib/schemas/settings";
import { uuid } from "@/lib/schemas/common";
import { INDUSTRIES, INDUSTRY_LABELS, type Industry } from "@/lib/industry";
import { MODULE_KEYS, dependencyProblem, modulesOff, moduleInfo, type ModuleKey } from "@/lib/modules";
import { PERMISSIONS, ROLES, canManageCosts, type AppRole } from "@/lib/permissions";
import { assertPermission, PermissionError } from "@/server/auth";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";
import { inviteMember } from "@/server/people/invite";
import { asSupportRequest } from "@/server/support/request";

export async function saveCompanySettings(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    const parsed = companySettingsSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { data, error } = await supabase.from("company_settings").update({ ...parsed.data, updated_by: access.userId }).eq("company_id", access.companyId!).select("company_id");
    if (error) return fail(dbErrorMessage(error));
    if (!data?.length) return fail("Settings could not be saved.");
    revalidatePath("/", "layout");
    return ok(undefined, "Company settings saved. Quotes already sent keep the details they were sent with.");
  });
}

export async function saveSequence(key: string, formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    if (!["customer", "quote", "order", "ticket", "billing", "work_order"].includes(key)) return fail("Unknown sequence.");
    const parsed = sequenceSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return validationFailure(parsed.error);
    const supabase = await createClient();
    const { error } = await supabase.from("document_sequences").update(parsed.data).eq("key", key);
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    return ok(undefined, "Numbering saved. Existing records keep their numbers; a number already used is skipped, never issued twice.");
  });
}

export async function updateUserAccess(userId: string, formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("users.manage");
    if (!uuid.safeParse(userId).success) return fail("Invalid user.");
    const parsed = userAccessSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return validationFailure(parsed.error);
    const req = await asSupportRequest("people.access", [userId, formData]);
    if (req) return req;
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_user_access", {
      p_user_id: userId,
      p_role: parsed.data.role,
      p_active: parsed.data.active,
      p_full_name: parsed.data.full_name,
    });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    return ok(undefined, "User updated.");
  });
}

export async function inviteUser(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("users.manage");
    const parsed = inviteSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return validationFailure(parsed.error);
    const r = await inviteMember(access, parsed.data);
    revalidatePath("/settings");
    revalidatePath("/employees", "layout");
    return r.ok ? ok(undefined, r.message) : r;
  });
}

export async function setRolePermission(role: string, permission: string, granted: boolean): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("users.manage");
    if (!(ROLES as readonly string[]).includes(role) || !(PERMISSIONS as readonly string[]).includes(permission)) return fail("Invalid permission.");
    if ((role as AppRole) === "owner") return fail("Owner permissions cannot be changed.");
    const req = await asSupportRequest("people.permission", [role, permission, granted]);
    if (req) return req;
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_role_permission", { p_role: role, p_permission: permission, p_granted: granted });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    return ok(undefined, granted ? "Permission granted." : "Permission removed.");
  });
}

export async function removeSampleData(): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("remove_sample_data");
    if (error) return fail(dbErrorMessage(error));
    const r = data as { quotes: number; direct_orders: number; customers: number; materials: number; charge_items: number; price_lists: number; deactivated_in_use: number };
    revalidatePath("/", "layout");
    return ok(
      undefined,
      `Removed ${r.quotes} quotes (with their orders), ${r.direct_orders} direct orders, ${r.customers} customers, ${r.materials} materials, ${r.charge_items} charges and ${r.price_lists} price lists.` +
        (r.deactivated_in_use ? ` ${r.deactivated_in_use} sample records used by real quotes were deactivated instead.` : ""),
    );
  });
}

/**
 * Company branding: logo and colors for this company only (company_settings,
 * row-level security). The logo's type is checked from its bytes (PNG, JPEG
 * or WebP), at most 250 KB; colors must keep white text readable.
 */
export async function saveBranding(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    const color = String(formData.get("brand_color") ?? "").trim();
    const sidebarColor = String(formData.get("brand_sidebar_color") ?? "").trim();
    const problems = brandingProblems({ color, sidebarColor });
    if (Object.keys(problems).length) return fail("Check the colors.", problems);
    const update: Record<string, string> = { brand_color: color, brand_sidebar_color: sidebarColor };
    const file = formData.get("brand_logo");
    if (formData.get("remove_logo") === "on") update.brand_logo = "";
    else if (file instanceof File && file.size > 0) {
      if (file.size > MAX_LOGO_BYTES) return fail("The logo is too large.", { brand_logo: "Use an image of at most 250 KB." });
      const bytes = new Uint8Array(await file.arrayBuffer());
      const kind = sniffImage(bytes);
      if (!kind) return fail("The logo must be a PNG, JPEG or WebP image.", { brand_logo: "Use a PNG, JPEG or WebP image." });
      update.brand_logo = `data:image/${kind};base64,${Buffer.from(bytes).toString("base64")}`;
    }
    const supabase = await createClient();
    const { data, error } = await supabase.from("company_settings").update({ ...update, updated_by: access.userId }).eq("company_id", access.companyId!).select("company_id");
    if (error) return fail(dbErrorMessage(error));
    if (!data?.length) return fail("Branding could not be saved.");
    revalidatePath("/", "layout");
    return ok(undefined, "Branding saved. Everyone in your company sees it on their next page.");
  });
}

const DOCUMENT_RULE_KINDS = ["registration", "insurance", "inspection", "permit"] as const;

/** Set the dispatch rule per vehicle document kind (settings.manage; checked again by the database). */
export async function saveDocumentRules(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    const supabase = await createClient();
    for (const kind of DOCUMENT_RULE_KINDS) {
      const action = formData.get(kind);
      if (action !== "block" && action !== "warn") return fail("Choose block or warn for every document.");
      const { error } = await supabase.rpc("set_document_rule", { p_kind: kind, p_action: action });
      if (error) return fail(dbErrorMessage(error));
    }
    revalidatePath("/settings");
    revalidatePath("/dispatch", "layout");
    return ok(undefined, "Document rules saved. Dispatch checks use them from now on.");
  });
}

/** Truck health rules (B93; settings.manage, checked again by RLS and the column's check). Safety facts stay mandatory. */
export async function saveTruckHealthRules(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    const n = (k: string) => {
      const v = String(formData.get(k) ?? "").trim();
      return /^\d{1,2}$/.test(v) ? Number(v) : null;
    };
    const rules = { at_risk_repairs: n("at_risk_repairs"), watch_repairs: n("watch_repairs"), watch_open: n("watch_open"), service_overdue: String(formData.get("service_overdue") ?? "") };
    if (rules.at_risk_repairs === null || rules.watch_repairs === null || rules.watch_open === null) return fail("Enter whole numbers from 0 to 99 (0 turns a rule off).");
    if (!["watch", "at_risk", "off"].includes(rules.service_overdue)) return fail("Choose what overdue service does.");
    const supabase = await createClient();
    const { error } = await supabase.from("company_settings").update({ truck_health_rules: rules }).eq("company_id", access.companyId!);
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    revalidatePath("/maintenance", "layout");
    revalidatePath("/fleet", "layout");
    return ok(undefined, "Truck health rules saved.");
  });
}

/** Replace the time-off approval chain (settings.manage; checked again by the database). */
export async function saveApprovalChain(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("settings.manage");
    let steps: Array<{ role: string; label: string }>;
    try {
      steps = JSON.parse(String(formData.get("steps") ?? "[]"));
    } catch {
      return fail("Invalid approval steps.");
    }
    if (!Array.isArray(steps) || steps.length > 5) return fail("An approval chain has at most five steps.");
    for (const s of steps) {
      if (!(ROLES as readonly string[]).includes(String(s?.role))) return fail("Choose who decides each step.");
      if (typeof s.label !== "string" || !s.label.trim() || s.label.length > 60) return fail("Give each step a short name (up to 60 characters).");
    }
    const supabase = await createClient();
    const { error } = await supabase.rpc("time_off_set_chain", { p: steps.map((s) => ({ role: s.role, label: s.label.trim() })) });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    revalidatePath("/time-off", "layout");
    return ok(undefined, steps.length ? "Approval chain saved. Pending requests start again at step 1." : "Approval chain removed: one approval decides.");
  });
}

/** End-of-day owner summary (B97; settings.manage, checked again by RLS): on or off, and the earliest hour. */
export async function saveDailySummary(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    const enabled = formData.get("enabled") === "on";
    const hour = Number(formData.get("hour"));
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return fail("Choose an hour.");
    const supabase = await createClient();
    const { error } = await supabase.from("company_settings").update({ daily_summary_enabled: enabled, daily_summary_hour: hour }).eq("company_id", access.companyId!);
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/settings");
    return ok(undefined, enabled ? "End-of-day summary is on. Owners receive it once a day." : "End-of-day summary is off.");
  });
}

/**
 * Standing jobs (RO1, owner decision 2026-11-28): the weekday from which next week's drafts are prepared (company time;
 * Thursday unless changed). settings.manage, checked again by row-level security; recorded by the settings audit.
 */
export async function saveStandingJobsWeekday(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    const day = Number(formData.get("weekday"));
    if (!Number.isInteger(day) || day < 1 || day > 7) return fail("Choose a day of the week.");
    const supabase = await createClient();
    const { data, error } = await supabase.from("company_settings").update({ standing_jobs_weekday: day, updated_by: access.userId }).eq("company_id", access.companyId!).select("company_id");
    if (error) return fail(error.code === "42703" || error.code === "PGRST204" ? "Standing jobs need a database update that is not installed yet." : dbErrorMessage(error));
    if (!data?.length) return fail("You do not have permission to change settings.");
    revalidatePath("/settings");
    revalidatePath("/orders/standing");
    const name = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][day];
    return ok(undefined, `Next week's standing job drafts are now prepared on ${name}.`);
  });
}


/** The company's own cost rates for profit per load (B104; costs.manage since FIN1, checked again by the database). Empty = not set. */
export async function saveCostRates(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    // Costs and profit (FIN1, 20261120025200): costs.manage with costs.view, never during a support visit.
    const access = await assertPermission("costs.manage");
    if (!canManageCosts(access)) throw new PermissionError("costs.manage");
    const cents = (k: string): number | null | "bad" => {
      const v = String(formData.get(k) ?? "").trim();
      if (!v) return null;
      const c = parseMoneyToCents(v);
      return c === null || c < 0 ? "bad" : c;
    };
    const truck = cents("truck_hour"), driver = cents("driver_hour"), perLoad = cents("per_load");
    if (truck === "bad" || driver === "bad" || perLoad === "bad") return fail("Enter amounts in dollars, like 65 or 65.50, or leave them empty.");
    const mile = formData.has("empty_mile") ? cents("empty_mile") : undefined;
    if (mile === "bad") return fail("Enter amounts in dollars, like 65 or 65.50, or leave them empty.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_cost_rates", { p_truck_hour: truck, p_driver_hour: driver, p_per_load: perLoad });
    if (error) return fail(dbErrorMessage(error));
    // Cost per empty mile (B113): only when the form showed the field (the database update is installed).
    if (mile !== undefined) {
      const m = await supabase.rpc("set_empty_mile_cost", { p_cents: mile });
      if (m.error) return fail(dbErrorMessage(m.error));
    }
    revalidatePath("/settings");
    revalidatePath("/reports");
    return ok(undefined, "Cost rates saved.");
  });
}

/** What the company hauls (MK1; settings.manage, checked again by RLS). Changes words people see, not the rules. */
export async function saveIndustry(formData: FormData): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    const industry = String(formData.get("industry") ?? "");
    if (!(INDUSTRIES as readonly string[]).includes(industry)) return fail("Choose what your company hauls.");
    const supabase = await createClient();
    const { data, error } = await supabase.from("company_settings").update({ industry }).eq("company_id", access.companyId!).select("company_id");
    if (error) return fail(error.code === "42703" || error.code === "PGRST204" ? "This setting needs a database update that has not been installed yet." : dbErrorMessage(error));
    if (!data?.length) return fail("Settings could not be saved.");
    revalidatePath("/", "layout");
    return ok(undefined, `Saved: ${INDUSTRY_LABELS[industry as Industry]}.`);
  });
}

/**
 * Ask Taviron for the company (master plan §11a; 20261120022000): settings.manage here and in the database, never during
 * a Taviron support visit. Turning it on only allows it: every AI switch, limit and evaluation still applies, and each
 * person reads the first-use notice before their first question. Audited by the company_settings audit trigger.
 */
export async function setAiAssistantAllowed(allowed: boolean): Promise<ActionResult> {
  return guard(async () => {
    const access = await assertPermission("settings.manage");
    if (typeof allowed !== "boolean") return fail("Choose on or off.");
    if (access.support) return fail("Only an owner of the company can choose whether Ask Taviron is used, not a Taviron support visit.");
    const supabase = await createClient();
    const { error } = await supabase.rpc("set_ai_assistant_allowed", { p_allowed: allowed });
    if (error) return fail(error.code === "PGRST202" || error.code === "42883" ? "This setting needs a database update that has not been installed yet." : dbErrorMessage(error));
    revalidatePath("/settings");
    revalidatePath("/assistant");
    revalidatePath("/setup");
    return ok(undefined, allowed ? "Ask Taviron is allowed for your company. Each person sees a short notice before their first question." : "Ask Taviron is turned off for your company. Nothing is sent to the AI provider.");
  });
}

/**
 * What you use (MOD1, docs/MODULES.md; settings.manage here and in the database): the workflow modules switched off.
 * Hidden only: nothing is deleted and no permission changes. The database keeps the dependencies and records the change.
 */
export async function saveModules(off: string[]): Promise<ActionResult<{ off: ModuleKey[] }>> {
  return guard(async () => {
    await assertPermission("settings.manage");
    if (!Array.isArray(off) || off.some((k) => typeof k !== "string" || !(MODULE_KEYS as readonly string[]).includes(k))) return fail("Choose from the list.");
    const list = modulesOff(off);
    const problem = dependencyProblem(list);
    if (problem) return fail(problem);
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("set_company_modules", { p_off: list });
    if (error) return fail(error.code === "PGRST202" || error.code === "42883" ? "This setting needs a database update that has not been installed yet." : dbErrorMessage(error));
    const saved = modulesOff((data as { modules_off?: unknown } | null)?.modules_off);
    revalidatePath("/", "layout");
    return ok({ off: saved }, saved.length ? `Saved. Switched off: ${saved.map((k) => moduleInfo(k).label).join(", ")}.` : "Saved. Everything is switched on.");
  });
}
