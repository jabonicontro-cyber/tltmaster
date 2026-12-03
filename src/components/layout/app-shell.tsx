import { Suspense, type ReactNode } from "react";
import Link from "next/link";
import { CompanyIdentity } from "./company-identity";
import { DesktopSidebar } from "./desktop-sidebar";
import { ListViewRecorder } from "@/components/nav/nav-memory";
import { UnsavedChangesGuard } from "@/components/nav/unsaved-guard";
import { MobileNav } from "./mobile-nav";
import { cn } from "@/lib/cn";
import { APP_CONTAINER } from "@/lib/layout";
import { DriverTabBar } from "@/components/companion/driver-tab-bar";
import { ServiceWorkerRegistration } from "@/components/companion/service-worker";
import { NativePush } from "@/components/companion/native-push";
import { pushAllowed } from "@/lib/push";
import { pushPlatforms } from "@/server/push";
import { appHome, isDispatcherDriver, isDriverOnly, isMechanicOnly } from "@/lib/companion";
import { appKind, appModeHome } from "@/lib/app-mode";
import { UserMenu } from "./user-menu";
import { ViewSwitchLink } from "@/components/app-mode/view-switch";
import type { Presence } from "@/lib/communications";
import { DemoWelcome } from "./demo-welcome";
import { QuickSearch } from "./quick-search";
import { ROLE_LABELS, type Access } from "@/lib/permissions";
import type { MyCompany } from "@/server/data/companies";
import { brandingStyle } from "@/lib/branding";
import { HelpPanel } from "@/components/help/help-panel";
import { FeedbackButton } from "@/components/feedback/feedback-button";
import { Search, Sparkles } from "lucide-react";
import { capability, mayUse } from "@/lib/ai/capabilities";
import { GuidePlayer } from "@/components/help/guide-player";
import { helpPanelData } from "@/server/help";

/** Room under the page for the docked tab bar (86 px plus the home indicator), so the last item scrolls fully above it. */
const TAB_BAR_ROOM = "pb-[calc(6.5rem+env(safe-area-inset-bottom))]";

export interface ShellBranding {
  color: string;
  sidebarColor: string;
  logoUrl: string; // "" when the company has no logo
  /** Menu labels that follow what the company hauls (src/lib/industry.ts), by path. */
  navLabels?: Record<string, string>;
  /** Workflow modules the company switched off (src/lib/modules.ts): their menu items are hidden. */
  modulesOff?: string[];
}

/**
 * The company workspace. The company's identity and colors come first (logo or
 * name top-left, its accent and navigation colors via CSS variables); Taviron
 * is a quiet "Powered by Taviron" line. Urgency colors are fixed ("critical")
 * and never follow a company's colors.
 */
export function AppShell({ access, companies = [], platformAdmin = false, roleTitle, presentation = false, welcome = false, sidebarPinned = false, sidebarAuto = false, me = null, branding, hideMyDay = false, appMode = false, employee = false, viewSwitch = null, children }: { access: Access; companies?: MyCompany[]; platformAdmin?: boolean; /** Shown instead of the company role (the Taviron platform team). */ roleTitle?: string; presentation?: boolean; /** Demo company: show the one-time welcome. */ welcome?: boolean; sidebarPinned?: boolean; /** No choice made: the sidebar follows the window width. */ sidebarAuto?: boolean; /** Display name and picture (photo, else the illustrated avatar) of the signed-in person. */ me?: { name: string; photo: string; fallbackPhoto?: string; presence?: Presence | null } | null; branding?: ShellBranding; /** Hide My Day: the login is not a driver but has other work (owners, office). */ hideMyDay?: boolean; /** The Taviron store app (APP1, src/lib/app-mode.ts): its tabs, no website menu. Narrows what is shown only. */ appMode?: boolean; /** The person has an employee record (can ask for time off). */ employee?: boolean; /** Phones (MOB1): "full" offers the full website from the phone view, "phone" the phone view from the full website. */ viewSwitch?: "full" | "phone" | null; children: ReactNode }) {
  const style = branding ? brandingStyle({ logo: "", color: branding.color, sidebarColor: branding.sidebarColor }) : {};
  const logoUrl = branding?.logoUrl ?? "";
  // Navigation only (pages still check real permissions): no My Day entry for people who do not drive.
  const navPermissions = hideMyDay ? access.permissions.filter((p) => p !== "driver.portal") : access.permissions;
  // Companion app (docs/COMPANION_APP.md): a driver-only login gets bottom tabs on a phone.
  const driverOnly = isDriverOnly(navPermissions);
  const mechanicOnly = !driverOnly && isMechanicOnly(navPermissions);
  // A dispatcher who also drives keeps the full menu and gets phone tabs for My Day and Dispatch (UX8).
  const dispatcherDriver = !driverOnly && !mechanicOnly && isDispatcherDriver(navPermissions);
  // In the app, someone who drives and also has office or dispatch work goes home through /dashboard, which opens My Day
  // when they have a load today and Today otherwise (owner decision 12).
  const homeHref = appMode ? (appKind(navPermissions) === "drives-and-today" ? "/dashboard" : appModeHome(navPermissions)) : appHome(navPermissions);
  return (
    <div className={cn("app-root min-h-dvh", !appMode && "lg:pl-[5.25rem] lg:data-[sidebar=pinned]:pl-[16.75rem]")} data-sidebar={sidebarPinned ? "pinned" : "rail"} data-app-mode={appMode ? "" : undefined} style={style}>
      <Suspense fallback={null}><ListViewRecorder /></Suspense>
      <UnsavedChangesGuard />
      <ServiceWorkerRegistration />
      {/* Store app only (APP1): taps on notifications open their screen; the phone token is refreshed when allowed. */}
      <NativePush allowed={pushAllowed(access)} platforms={pushPlatforms()} />
      {!appMode && <DesktopSidebar permissions={navPermissions} companyName={access.companyName} logoUrl={logoUrl} initiallyPinned={sidebarPinned} auto={sidebarAuto} labels={branding?.navLabels} modulesOff={branding?.modulesOff} homeHref={homeHref} />}

      {access.isDemo ? <DemoWelcome initiallyOpen={welcome} companyName={access.companyName} /> : null}
      <header className={cn("app-header no-print sticky top-0 z-20 bg-surface/80 backdrop-blur-md", appMode && "pt-[env(safe-area-inset-top)]")}>
        <div className={cn(APP_CONTAINER, "flex h-14 items-center justify-between gap-3")}>
          <div className="flex min-w-0 items-center gap-1">
            {!appMode && <MobileNav permissions={navPermissions} companyName={access.companyName} logoUrl={logoUrl} labels={branding?.navLabels} modulesOff={branding?.modulesOff} />}
            {/* Shrinks with the header on narrow phones instead of running under the icons on the right. */}
            {/* Home is each person's own start page (walkthrough P13): My Day for a driver, My jobs for a mechanic. The
                link is named after the company, so it is not read out as ", home" when the logo is an image (P16). */}
            <Link href={homeHref} aria-label={`${access.companyName || "Your company"}, home`} className={cn("block min-w-0 max-w-40 pointer-coarse:py-1.5", !appMode && "lg:hidden")}>
              <CompanyIdentity name={access.companyName} logoUrl={logoUrl} tone="dark" className="max-w-full" />
            </Link>
        </div>
        <div className="flex shrink-0 items-center gap-0 sm:gap-1">
        {/* Search as you type on wider screens (the most used way in); an icon to the Search page on phones. */}
        {!appMode && <QuickSearch />}
        {!appMode && (
        <Link href="/search" className="inline-flex size-10 items-center justify-center rounded-full text-muted hover:bg-card hover:text-ink focus-visible:outline-2 focus-visible:outline-strong md:hidden" aria-label="Search records">
          <Search className="size-5" aria-hidden />
        </Link>
        )}
        {/* Ask Taviron (docs/AI.md §12); not for driver-only logins, whose phone view stays free of distractions. */}
        {!driverOnly && !appMode && mayUse(capability("ops_assistant"), navPermissions) && (
          <Link href="/assistant" className="inline-flex size-10 items-center justify-center rounded-full text-muted transition-colors hover:bg-card hover:text-ink focus-visible:outline-2 focus-visible:outline-strong" aria-label="Ask Taviron">
            <Sparkles className="size-5" aria-hidden />
          </Link>
        )}
        {/* Something's wrong / Suggest (FB1): a header button from tablets up; the profile menu opens it on phones. */}
        <FeedbackButton />
        {viewSwitch === "full" && <Suspense fallback={null}><ViewSwitchLink to="full" /></Suspense>}
        <HelpPanel {...helpPanelData(access.permissions, branding?.modulesOff)} />
        <UserMenu
          name={me?.name || access.fullName}
          email={access.email}
          photo={me?.photo ?? ""}
          fallbackPhoto={me?.fallbackPhoto ?? ""}
          presence={me?.presence}
          roleLabel={`${roleTitle ?? (access.role ? ROLE_LABELS[access.role] : "No role")}${access.companyName ? ` · ${access.companyName}` : ""}`}
          companies={companies.map((c) => ({ id: c.company_id, name: c.name, current: c.current, role: ROLE_LABELS[c.role as keyof typeof ROLE_LABELS] ?? c.role }))}
          canCreateCompany={access.role === "owner"}
          canManageSettings={access.permissions.includes("settings.manage")}
          demo={access.isDemo ? { presentation, preview: access.preview ?? null } : null}
          platformAdmin={platformAdmin}
          phoneView={viewSwitch === "phone"}
        />
        </div>
        </div>
      </header>
      <GuidePlayer />

      <main id="main" tabIndex={-1} className={cn(APP_CONTAINER, "outline-none py-6", appMode ? TAB_BAR_ROOM : (driverOnly || mechanicOnly || dispatcherDriver) && `${TAB_BAR_ROOM} md:pb-6`)}>
        {children}
      </main>
      {/* The store app: one tab bar on every screen size (phones and tablets alike), and none of the website's menus. */}
      {appMode ? <DriverTabBar permissions={navPermissions} kind="app" employee={employee} modulesOff={branding?.modulesOff} /> : (
        <>
          {driverOnly && <DriverTabBar permissions={navPermissions} modulesOff={branding?.modulesOff} />}
          {mechanicOnly && <DriverTabBar permissions={navPermissions} kind="mechanic" modulesOff={branding?.modulesOff} />}
          {dispatcherDriver && <DriverTabBar permissions={navPermissions} kind="dispatcher-driver" modulesOff={branding?.modulesOff} />}
        </>
      )}
    </div>
  );
}
