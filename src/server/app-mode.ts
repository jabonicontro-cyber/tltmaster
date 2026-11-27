import "server-only";
import { headers } from "next/headers";
import { appKind, appModeHome, hasLoadOn, isAppUserAgent } from "@/lib/app-mode";
import { loadDriverHome } from "@/server/data/driver";

/**
 * Whether this request comes from the Taviron store app (src/lib/app-mode.ts). Read from the request's user agent on the
 * server; it only narrows what is shown and never grants anything.
 */
export async function isAppMode(): Promise<boolean> {
  return isAppUserAgent((await headers()).get("user-agent"));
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
