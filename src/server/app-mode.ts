import "server-only";
import { cookies, headers } from "next/headers";
import { VIEW_COOKIE, appKind, appModeHome, hasLoadOn, isAppUserAgent, isPhoneAppMode, isPhoneRequest } from "@/lib/app-mode";
import { loadDriverHome } from "@/server/data/driver";

/**
 * Where the focused app comes from: "store" (the Taviron store app's user agent marker, APP1), "phone" (a phone's browser
 * or home-screen install, MOB1, unless the person chose the full website on this phone), or null (the full website).
 * Read from the request on the server; it only narrows what is shown and never grants anything.
 */
export async function appModeSource(): Promise<"store" | "phone" | null> {
  const h = await headers();
  const ua = h.get("user-agent");
  if (isAppUserAgent(ua)) return "store";
  return isPhoneAppMode(ua, h.get("sec-ch-ua-mobile"), (await cookies()).get(VIEW_COOKIE)?.value) ? "phone" : null;
}

/** Whether this request shows the focused app (the store app, or a phone that has not chosen the full website). */
export async function isAppMode(): Promise<boolean> {
  return (await appModeSource()) !== null;
}

/** A phone showing the full website by the person's choice: the shell offers the way back to the phone view. */
export async function isPhoneOnFullWebsite(): Promise<boolean> {
  const h = await headers();
  const ua = h.get("user-agent");
  return !isAppUserAgent(ua) && isPhoneRequest(ua, h.get("sec-ch-ua-mobile")) && !(await isAppMode());
}

/**
 * Where this person lands in the app (owner decision 12): a person who drives and also has office or dispatch work opens
 * on My Day when their own My Day has a load today (business day, company time zone: the same loader and rows as My
 * Day, under the person's own access), otherwise on Today. Everyone else as `appModeHome`. If My Day cannot be read
 * (no driver record, no signal), Today.
 */
export async function appModeLanding(permissions: readonly string[]): Promise<string> {
  if (appKind(permissions) !== "drives-and-today") return appModeHome(permissions);
  const home = await loadDriverHome().catch(() => null);
  const loadToday = Boolean(home?.ok && hasLoadOn(home.data.assignments, home.data.today));
  return appModeHome(permissions, { loadToday });
}
