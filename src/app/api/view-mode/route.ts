// Phone view or full website (MOB1, owner 2026-11-28, docs/COMPANION_APP.md §2c): remembers the person's choice on this
// phone (a cookie, like the store app's own setting) and opens the page they asked for. It changes only what is shown
// first: every page still checks the person's permissions on the server and in the database. Only an address on this
// site is followed; anything else opens the start page.
import { NextResponse, type NextRequest } from "next/server";
import { VIEW_COOKIE, parseViewChoice } from "@/lib/app-mode";
import { relativeLocation, safeNextPath } from "@/lib/safe-redirect";

export const dynamic = "force-dynamic";

const ONE_YEAR = 60 * 60 * 24 * 365;

export function GET(request: NextRequest) {
  const choice = parseViewChoice(request.nextUrl.searchParams.get("to"));
  const next = request.nextUrl.searchParams.get("next");
  const target = safeNextPath(next && next.length <= 2000 ? next : null, "/dashboard");
  // A relative Location (path only), so the browser stays on the host it is on: behind a proxy or on another address
  // for this site, request.url can name a different host, and following it would lose the session (driver
  // walkthrough 2026-11-29).
  const response = new NextResponse(null, { status: 303, headers: { location: relativeLocation(target) } });
  response.headers.set("cache-control", "no-store");
  if (choice) {
    const secure = request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
    response.cookies.set(VIEW_COOKIE, choice, { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: ONE_YEAR });
  }
  return response;
}
