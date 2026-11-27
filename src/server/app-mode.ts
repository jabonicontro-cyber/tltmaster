import "server-only";
import { headers } from "next/headers";
import { isAppUserAgent } from "@/lib/app-mode";

/**
 * Whether this request comes from the Taviron store app (src/lib/app-mode.ts). Read from the request's user agent on the
 * server; it only narrows what is shown and never grants anything.
 */
export async function isAppMode(): Promise<boolean> {
  return isAppUserAgent((await headers()).get("user-agent"));
}
