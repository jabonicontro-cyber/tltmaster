import type { Permission } from "@/lib/permissions";
import { driverTabs, isDriverOnly, isMechanicOnly, mechanicTabs, type DriverTab } from "@/lib/companion";

/**
 * App mode (master plan §12 APP1, owner 2026-11-27, decisions 6–8): the Taviron store app (com.mytaviron.app) is a thin
 * native shell around this same web app. The shell adds `TavironApp/1` to the browser's user agent; with it the server
 * shows the focused phone app (drivers My Day, mechanics My jobs, everyone else Today) and sends anything else to the
 * full website. App mode only ever narrows what is shown: it grants nothing, every page and action still checks the
 * person's permissions on the server and in the database, and a spoofed marker only gives a narrower screen. Without the
 * marker, phones get the same focused app too (MOB1 below, docs/COMPANION_APP.md §2c); tablets and computers keep the
 * full website. docs/COMPANION_APP.md §2a.
 */

/** The marker the native shell appends to the user agent (Capacitor `appendUserAgent`). */
export const APP_MARKER = "TavironApp/1";

/** "TavironApp/1" (optionally "TavironApp/1.4.2") as its own token in the user agent; never a part of another word. */
const MARKER = /(?:^|[\s;(])TavironApp\/1(?:\.\d+)*(?=$|[\s;)])/;

/** Whether a request comes from the store app. Only narrows the interface (see above). */
export function isAppUserAgent(userAgent: string | null | undefined): boolean {
  return Boolean(userAgent) && MARKER.test(userAgent!);
}

/**
 * Phones get the focused app too (MOB1, owner 2026-11-28): on an iPhone or Android phone, in the browser or added to the
 * home screen, Taviron opens the same per-role app as the store app (drivers My Day, mechanics My jobs, everyone else
 * Today), with "Full website" one tap away. Tablets, iPads and computers keep the full website. Like the store app it
 * only narrows what is shown first; it grants nothing.
 *
 * The person's choice, remembered on this phone: "full" (the full website) or "phone" (the focused app, the default).
 */
export const VIEW_COOKIE = "taviron-view";
export type ViewChoice = "full" | "phone";
export const parseViewChoice = (value: string | null | undefined): ViewChoice | null => (value === "full" || value === "phone" ? value : null);

/**
 * Whether a request comes from a phone, from its user agent and the `Sec-CH-UA-Mobile` client hint, never from the screen
 * width. iPads (including iPadOS's desktop-class "Macintosh" user agent), Android tablets (no "Mobile" in the user agent,
 * `?0` from Chromium) and computers are not phones. A computer's user agent wins over a `?1` hint (a desktop browser's
 * device emulation), and Chromium's own `?0` wins over a phone user agent ("Request desktop site").
 */
export function isPhoneRequest(userAgent: string | null | undefined, chMobile?: string | null): boolean {
  const ua = userAgent ?? "";
  if (!ua) return false;
  if (/iPad|Tablet|PlayBook|Kindle|Silk\//i.test(ua)) return false;
  const phoneOs = /iPhone|iPod|Android/.test(ua);
  if (!phoneOs && /Macintosh|Windows NT|X11|CrOS/.test(ua)) return false;
  const hint = chMobile?.trim();
  if (hint === "?0") return false;
  if (hint === "?1") return true;
  return /iPhone|iPod/.test(ua) || (/Android/.test(ua) && /Mobile/.test(ua)) || /Windows Phone|IEMobile/.test(ua);
}

/** Phone app mode: a phone whose person has not chosen the full website. */
export function isPhoneAppMode(userAgent: string | null | undefined, chMobile: string | null | undefined, choice: string | null | undefined): boolean {
  return isPhoneRequest(userAgent, chMobile) && parseViewChoice(choice) !== "full";
}

/** The switch between the two views: sets the choice on this phone and opens `next` (a path on this site). */
export function viewSwitchHref(to: ViewChoice, next: string): string {
  return `/api/view-mode?to=${to}&next=${encodeURIComponent(next)}`;
}

/**
 * Pages the app shows itself. Everything else opens the "This is on the full website" screen. A prefix matches the
 * page and its sub-pages ("/driver" covers "/driver/assignments/…", never "/drivers").
 */
const APP_PAGES = [
  // The app homes and their pages.
  "/today",
  "/driver",
  "/maintenance/my-jobs",
  "/maintenance/work-orders",
  "/communications",
  "/time-off",
  "/profile",
  // The person's own Something's wrong / Suggest reports and their status (FB1).
  "/help/my-reports",
  // Delete my account (Apple requires it inside the app) and the page shown afterwards.
  "/account",
  // Landing addresses: they send each person to their app home.
  "/dashboard",
  "/command-center",
  // Signing in and out, two-step verification, invitations, early access, offline, and this app's own screens.
  "/login",
  "/forgot-password",
  "/update-password",
  "/welcome",
  "/auth",
  "/mfa",
  "/invitations",
  "/join-team",
  "/join-company",
  "/no-access",
  "/early-access",
  "/offline",
  "/full-website",
  // Files and pictures the app's pages show or open (photos, documents, the company logo); not pages of their own.
  "/api",
  "/brand",
  "/site-photos",
  "/order-documents",
  "/people/photo",
  "/field-reports/photos",
  "/maintenance/photos",
  "/tickets/photos",
  // Scan ticket on Today (SCAN2): the AI reading of the photo, not a page.
  "/tickets/scan",
  "/tickets/mistake-photos",
  "/manifest.webmanifest",
  "/sw.js",
] as const;

const within = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** Whether the app shows this page itself (true) or sends it to the full website. */
export function isAppModePath(path: string): boolean {
  if (APP_PAGES.some((p) => within(path, p))) return true;
  // A delivery ticket's scanned paper ticket (/tickets/<id>/scans) is a file, opened from My Day.
  return /^\/tickets\/[^/]+\/scans$/.test(path);
}

/** What the app shows a person: their phone home and its tabs. */
export type AppKind = "driver" | "mechanic" | "drives-and-today" | "today";

/**
 * Who gets which app (decisions 6 and 8), from permissions, never from role names: a driver-only login gets My Day, a
 * shop-only login My jobs, a login that drives and has office or dispatch work (a dispatcher who also drives) My Day and
 * Today, and everyone else Today. `permissions` are the navigation permissions (driver.portal is left out for people
 * who have no driver record, as in the menu).
 */
export function appKind(permissions: readonly string[]): AppKind {
  if (isDriverOnly(permissions)) return "driver";
  if (isMechanicOnly(permissions)) return "mechanic";
  if (permissions.includes("driver.portal")) return "drives-and-today";
  return "today";
}

/**
 * Where a person lands in the app: My Day, My jobs, or Today. Someone who drives and also has office or dispatch work
 * lands on My Day when they have a load today, otherwise on Today (owner decision 12); `loadToday` says which (the
 * server reads it from the person's own My Day, `appModeLanding` in src/server/app-mode.ts). Without it: Today.
 */
export function appModeHome(permissions: readonly string[], opts: { loadToday?: boolean } = {}): string {
  const kind = appKind(permissions);
  if (kind === "driver") return "/driver";
  if (kind === "mechanic") return "/maintenance/my-jobs";
  return kind === "drives-and-today" && opts.loadToday ? "/driver" : "/today";
}

/** Whether My Day lists a load on the business day `today` (My Day also lists yesterday's open loads and tomorrow's). */
export function hasLoadOn(assignments: ReadonlyArray<{ load: { date: string } }>, today: string): boolean {
  return assignments.some((a) => a.load?.date === today);
}

const TODAY_TAB: DriverTab = { href: "/today", label: "Today", match: (p) => within(p.split("?")[0], "/today") };
const MY_DAY_TAB: DriverTab = { href: "/driver", label: "My Day", match: (p) => p === "/driver" || p.startsWith("/driver/") };
const MESSAGES_TAB: DriverTab = { href: "/communications", label: "Messages", match: (p) => p.startsWith("/communications") };
const TIME_OFF_TAB: DriverTab = { href: "/time-off", label: "Time off", match: (p) => p.startsWith("/time-off") };
const PROFILE_TAB: DriverTab = { href: "/profile", label: "Profile", match: (p) => p.startsWith("/profile") };

/**
 * The app's tabs. Drivers and mechanics keep their phone tabs. Today people: Today, Messages (comms.message), Time off
 * when they can ask for it (they have an employee record), Profile. People who also drive: My Day, Today, Messages,
 * Profile (decision 8; the time-off page still opens in the app). Each page still checks its own permission on the
 * server.
 */
export function appTabs(permissions: readonly string[], opts: { employee: boolean }): DriverTab[] {
  const kind = appKind(permissions);
  if (kind === "driver") return driverTabs(permissions);
  if (kind === "mechanic") return mechanicTabs(permissions);
  const messages = permissions.includes("comms.message" satisfies Permission) ? [MESSAGES_TAB] : [];
  if (kind === "drives-and-today") return [MY_DAY_TAB, TODAY_TAB, ...messages, PROFILE_TAB];
  return [TODAY_TAB, ...messages, ...(opts.employee ? [TIME_OFF_TAB] : []), PROFILE_TAB];
}
