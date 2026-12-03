import { AccessibilitySync } from "@/components/accessibility/accessibility-sync";
import { navLabels } from "@/lib/industry";
import { modulesOff } from "@/lib/modules";
import { getMyAccessibility } from "@/server/data/accessibility";
import { isMechanicOnly } from "@/lib/companion";
import type { ReactNode } from "react";
import type { Viewport } from "next";
import { cookies } from "next/headers";
import { after } from "next/server";
import { DEMO_WELCOME_COOKIE, PRESENTATION_COOKIE, welcomeToken, welcomedInCookie } from "@/lib/platform/preview";
import { AppShell, type ShellBranding } from "@/components/layout/app-shell";
import { SIDEBAR_COOKIE, SIDEBAR_WIDE_COOKIE } from "@/components/layout/sidebar-cookie";
import { requireAccess } from "@/server/auth";
import { myCompanies } from "@/server/data/companies";
import { getSettings } from "@/server/data/settings";
import { getDemoPersona, getMyProfile, staffRoleTitle } from "@/server/data/profile";
import { personPhoto } from "@/lib/people/avatars";
import { effectivePresence } from "@/lib/communications";
import { can } from "@/lib/permissions";
import { platformStaffLevel } from "@/server/platform";
import { SupportBanner } from "@/components/layout/support-banner";
import { BillingBanner } from "@/components/layout/billing-banner";
import { getBillingNotice } from "@/server/payments/notice";
import { createClient } from "@/server/supabase/server";
import { autoRefreshDemo } from "@/server/demo/auto-refresh";
import { appModeSource, isPhoneOnFullWebsite } from "@/server/app-mode";

/**
 * Edge to edge on every phone (mobile polish 2026-11-29): the store app draws under the status bar and the home
 * indicator, and a phone browser under the home indicator and, in landscape, beside the notch. Without viewport-fit=cover
 * every env(safe-area-inset-*) is 0, so the floating tab bar, sticky Send buttons and the selected-loads bar sat on the
 * home indicator; the shell and those bars pad themselves back out (globals.css .app-root, driver-tab-bar.tsx).
 * The browser bar follows the app's page colour (light and dark surface), not the website's navy.
 */
export const viewport: Viewport = {
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3f4f7" },
    { media: "(prefers-color-scheme: dark)", color: "#0e0f11" },
  ],
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const access = await requireAccess();
  // Own employee avatar (fallback when there is no profile photo) and whether this login drives.
  const supabase = await createClient();
  // Everything the shell shows, read together after the access check (one round trip, not two in a row).
  const [companies, staffLevel, profile, persona, branding, accessibility, appSource, billingNotice, ownEmployee, ownDriver, ownPresence, commSettings, welcomed, invitations] = await Promise.all([
    myCompanies(),
    platformStaffLevel(),
    getMyProfile(),
    getDemoPersona(Boolean(access.isDemo), access.userId),
    // The company's own branding (row-level security); the default look when it cannot be read.
    getSettings().then(
      (s): ShellBranding => ({ color: s.brand_color, sidebarColor: s.brand_sidebar_color, logoUrl: s.has_logo ? `/brand/logo?c=${access.companyId}&v=${encodeURIComponent(s.updated_at)}` : "", navLabels: navLabels(s.industry), modulesOff: modulesOff(s.modules_off) }),
      (): ShellBranding => ({ color: "", sidebarColor: "", logoUrl: "" }),
    ),
    getMyAccessibility(),
    // The Taviron store app (APP1): its own tabs and no website menu. It only narrows what is shown.
    appModeSource(),
    // Taviron billing (PAY1): a failed payment for the owner; read-only for everyone (20261120025710).
    getBillingNotice(),
    supabase.from("employees").select("avatar_key").eq("user_id", access.userId).maybeSingle(),
    supabase.from("drivers").select("id").eq("user_id", access.userId).eq("active", true).maybeSingle(),
    // Own presence for the dot on the profile picture (Communications; absent until it is installed).
    supabase.from("user_presence").select("manual_status, last_active_at").eq("company_id", access.companyId).eq("user_id", access.userId).maybeSingle(),
    supabase.from("comm_settings").select("away_after_minutes").eq("company_id", access.companyId).maybeSingle(),
    // Demo welcome already seen in this demo company (own row only, row-level security).
    access.isDemo ? supabase.from("user_preferences").select("key").eq("key", "demo_welcome").maybeSingle() : Promise.resolve({ data: null }),
    // Companies inviting this sign-in (M1, 20261120009100; none before it is installed).
    access.support ? Promise.resolve({ data: [] }) : supabase.rpc("my_membership_invitations").then((r) => ({ data: r.error ? [] : r.data ?? [] })),
  ]);
  // The Taviron team (either staff level) is always shown as itself.
  const platformAdmin = staffLevel !== null;
  // Demos refresh their sample data themselves, after the page is sent (once per deployment and per day; the database
  // decides and only for the demo's owner). Never in a real company.
  if (access.isDemo) after(() => autoRefreshDemo(supabase).catch(() => undefined));
  const presence = can(access, "comms.message") && !ownPresence.error
    ? effectivePresence(ownPresence.data as { manual_status: string | null; last_active_at: string | null } | null,
        (commSettings.data as { away_after_minutes?: number } | null)?.away_after_minutes ?? 15)
    : undefined;
  const ownAvatarKey = (ownEmployee.data as { avatar_key?: string } | null)?.avatar_key ?? "";
  const hideMyDay = !ownDriver.data && !ownDriver.error && access.permissions.some((p) => p !== "driver.portal" && /^(dispatch|tickets|billing|fleet|orders|quotes)\.view$/.test(p));
  // Presentation mode only ever applies inside a demo company.
  const jar = await cookies();
  const presentation = access.isDemo && jar.get(PRESENTATION_COOKIE)?.value === "1";
  // The person's own choice wins. Without one, the shop (mechanic-only logins, often on a tablet where the icon rail has
  // no hover labels) gets the labelled menu (UX14); everyone else follows the window: open on wide screens, the icon
  // rail on laptops (owner 2026-12-03). The wide hint only avoids a flash on a full page load.
  const sidebarChoice = jar.get(SIDEBAR_COOKIE)?.value;
  const sidebarAuto = !sidebarChoice && !isMechanicOnly(access.permissions);
  const sidebarPinned = sidebarChoice ? sidebarChoice === "pinned" : sidebarAuto ? jar.get(SIDEBAR_WIDE_COOKIE)?.value === "wide" : true;
  // The demo welcome shows until this person dismisses it in this demo company (never in presentation mode).
  const welcome = Boolean(access.isDemo && !presentation && access.companyId && !welcomed.data &&
    !welcomedInCookie(jar.get(DEMO_WELCOME_COOKIE)?.value, welcomeToken(access.companyId, access.userId)));
  // The header picture follows the same order as every other page (personPhoto): the person's own profile photo,
  // else the illustrated avatar on their employee record, else initials. In a demo the persona supplies the name only.
  // The Taviron platform team is always shown as themselves — own photo (else initials) and own name, with the role
  // "Taviron Administrator" — in every company and demo, never as a demo persona. Display only: permissions are unchanged.
  const shownPersona = platformAdmin ? null : persona;
  const picture = platformAdmin ? personPhoto(access.userId, profile?.photoUpdatedAt, "") : personPhoto(access.userId, profile?.photoUpdatedAt, persona?.avatarKey || ownAvatarKey);
  const me = shownPersona || profile ? { name: shownPersona?.name || profile?.displayName || profile?.fullName || access.fullName || "", photo: picture.src, fallbackPhoto: picture.fallbackSrc, presence } : null;
  const appMode = appSource !== null;
  // Phones (MOB1): the switch to the full website from the phone view, and back from the full website on a phone.
  const viewSwitch = appSource === "phone" ? "full" : appSource === null && (await isPhoneOnFullWebsite()) ? "phone" : null;
  return <AppShell viewSwitch={viewSwitch} access={access} companies={companies} platformAdmin={platformAdmin} roleTitle={platformAdmin ? staffRoleTitle(staffLevel) : undefined} presentation={presentation} welcome={welcome} sidebarPinned={sidebarPinned} sidebarAuto={sidebarAuto} me={me} branding={branding} hideMyDay={!persona && hideMyDay} appMode={appMode} employee={Boolean(ownEmployee.data)}><AccessibilitySync settings={accessibility} /><SupportBanner access={access} invitations={(invitations.data as Array<{ company_name: string }>).map((i) => i.company_name)} /><BillingBanner notice={billingNotice} />{children}</AppShell>;
}
