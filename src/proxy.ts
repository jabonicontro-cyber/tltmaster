import { createServerClient } from "@supabase/ssr";
import { sessionCookieOptions } from "@/lib/session-cookie";
import { cookiePersistence, SHARED_DEVICE_COOKIE } from "@/lib/shared-device";
import { NextResponse, type NextRequest } from "next/server";
import { signSiteAccess, verifySiteAccess } from "@/lib/site-access-token";
import { isPublicSiteRequest } from "@/lib/site/paths";
import { isAppPath } from "@/lib/app-roots";
import { VIEW_COOKIE, isAppModePath, isAppUserAgent, isPhoneAppMode } from "@/lib/app-mode";
import { INVITE_TOKEN_PATTERN, inviteCookieName, inviteCookieOptions, inviteHandoffHtml, isInvitePage } from "@/lib/invite-cookie";
import { OFFLINE_GRACE_SECONDS, accessCookieName, isGateExempt, publicSiteEnabled, revalidateGrant, revalidateSeconds, siteGate } from "@/server/site-access";

// "/api/cron": scheduled jobs authenticate with CRON_SECRET, not a session. "/api/telematics/ingest": a GPS/ELD provider
// authenticates with the company's feed key (B101), never a session. "/api/stripe/webhook": Stripe authenticates with
// the webhook signature (PAY1, src/server/payments/signature.ts), never a session.
// The companion app's manifest, service worker and offline page hold no company data; browsers fetch the first two
// without cookies (docs/COMPANION_APP.md). Customer portals and tracking links have their own sign-in and checks (B66).
const PUBLIC_PATHS = ["/full-website", "/api/health", "/login", "/signup", "/forgot-password", "/auth/callback", "/auth/confirm", "/auth/qr", "/auth/error", "/early-access", "/api/cron", "/api/telematics/ingest", "/api/stripe/webhook", "/manifest.webmanifest", "/sw.js", "/offline", "/portal", "/track", "/unsubscribe", "/join-team", "/join-company",
  // After "Delete my account" (APP1): static text, the person is already signed out.
  "/account/deleted"];

/** A page being opened or navigated to (a document, or the router's page data), not a file, picture or action. */
const isPageRequest = (request: NextRequest) =>
  (request.method === "GET" || request.method === "HEAD") &&
  (request.headers.get("rsc") === "1" || request.headers.get("sec-fetch-dest") === "document" || (request.headers.get("accept") ?? "").includes("text/html"));

const isHttps = (request: NextRequest) =>
  request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";

/**
 * Runs before every route (pages, server actions, route handlers, files):
 *
 * 0. The public website (exact marketing pages, GET/HEAD only, and POST to the
 *    demo/contact endpoint; see src/lib/site/paths.ts) never needs sign-in, and
 *    skips the gate when PUBLIC_SITE=on (the owner's decision; off by default).
 * 1. Early-access gate (when enabled): a visitor who is not signed in needs a
 *    valid early-access grant — a signed HttpOnly cookie issued after a valid
 *    code, re-checked with the database every few minutes so revocation takes
 *    effect. Without it, pages redirect to /early-access and everything else
 *    gets 401. Signed-in users pass: accounts exist only by invitation or an
 *    approved early-access sign-up. Passing the gate grants no account,
 *    company, membership or permission.
 * 2. Refreshes the Supabase session cookie and sends anonymous visitors to sign in.
 * 3. In the Taviron store app (user agent marker, src/lib/app-mode.ts), pages the app does not show itself open the
 *    "This is on the full website" screen instead. It narrows the interface only; it never grants anything.
 *
 * Before both: an invitation link (/join-company?token=…, /join-team?token=…) is answered at once: the token goes into
 * an HttpOnly, SameSite=Strict cookie for that page only and the browser moves on to the clean address
 * (src/lib/invite-cookie.ts). Nothing is checked or granted here; the page checks the invitation with the database.
 *
 * Authorization is enforced again on the server for every page and action
 * (src/server/auth.ts) and by RLS in the database.
 */
export async function proxy(request: NextRequest) {
  const gate = siteGate();
  if (gate.enabled && !gate.secret) {
    // Fail closed: never serve the app with a gate that cannot verify anything.
    return new NextResponse("Early access is not configured on this server.", { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  const path = request.nextUrl.pathname;
  if (isInvitePage(path) && request.method === "GET" && request.nextUrl.searchParams.has("token")) {
    const token = request.nextUrl.searchParams.get("token") ?? "";
    const secure = isHttps(request);
    const handoff = new NextResponse(inviteHandoffHtml(path), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });
    const name = inviteCookieName(path, secure);
    if (INVITE_TOKEN_PATTERN.test(token)) handoff.cookies.set(name, token, inviteCookieOptions(path, secure));
    else handoff.cookies.set(name, "", { ...inviteCookieOptions(path, secure), maxAge: 0 });
    return handoff;
  }

  let response = NextResponse.next({ request });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) {
    return gate.enabled ? new NextResponse("Not configured.", { status: 503 }) : response;
  }

  const supabase = createServerClient(url, key, {
    cookieOptions: sessionCookieOptions(),
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        // A shared computer keeps the session only until the browser closes (src/lib/shared-device.ts).
        const shared = request.cookies.get(SHARED_DEVICE_COOKIE)?.value === "1";
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, cookiePersistence(options, shared)));
      },
    },
  });

  // Do not run code between createServerClient and getClaims().
  const { data } = await supabase.auth.getClaims();
  const signedIn = Boolean(data?.claims?.sub);

  // Marketing pages never need an account; past the gate only with PUBLIC_SITE=on.
  const sitePage = isPublicSiteRequest(path, request.method);
  const publicSite = sitePage && publicSiteEnabled();

  // 1. Early-access gate.
  if (gate.enabled && gate.secret && !signedIn && !publicSite && !isGateExempt(path)) {
    const secure = isHttps(request);
    const name = accessCookieName(secure);
    const now = Math.floor(Date.now() / 1000);
    let claims = verifySiteAccess(request.cookies.get(name)?.value, gate.secret, now);
    let refreshed: string | null = null;
    if (claims && now - claims.c >= revalidateSeconds()) {
      const check = await revalidateGrant(claims.g);
      if (check === null) {
        // Database unreachable: keep a recently confirmed grant for a while, then refuse.
        if (now - claims.c > OFFLINE_GRACE_SECONDS) claims = null;
      } else if (!check.valid) {
        claims = null;
      } else {
        const x = Math.min(claims.x, check.expiresAt ? Math.floor(new Date(check.expiresAt).getTime() / 1000) : claims.x);
        claims = { g: claims.g, x, c: now };
        refreshed = signSiteAccess(claims, gate.secret);
      }
    }
    if (!claims) {
      const wantsPage = (request.method === "GET" || request.method === "HEAD") && (request.headers.get("accept") ?? "").includes("text/html");
      const denied = wantsPage
        ? NextResponse.redirect(new URL(`/early-access${path === "/" ? "" : `?next=${encodeURIComponent(path + request.nextUrl.search)}`}`, request.url))
        : NextResponse.json({ error: "Early access required." }, { status: 401 });
      denied.headers.set("cache-control", "no-store");
      denied.cookies.delete(name);
      return denied;
    }
    if (refreshed) {
      response.cookies.set(name, refreshed, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: Math.max(claims.x - now, 0) });
    }
  }

  // 2. Sign-in.
  const isPublic = PUBLIC_PATHS.some((p) => path === p || path.startsWith(p + "/"));
  // An address that is neither an app page nor a public page renders "page not found" (UX12), not the login page.
  if (!signedIn && !isPublic && !sitePage && isAppPath(path)) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    loginUrl.search = path === "/" ? "" : `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    const redirect = NextResponse.redirect(loginUrl);
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    return redirect;
  }

  // 3. App mode (APP1, docs/COMPANION_APP.md §2a): the store app shows only its own pages. Its start address goes to each
  //    person's app home; any other page shows "This is on the full website" with a way to open it in the browser.
  //    This only narrows what is shown: the pages themselves still check permissions, and a spoofed marker only hides more.
  if (isAppUserAgent(request.headers.get("user-agent")) && isPageRequest(request)) {
    const screen = new URL("/full-website", request.url);
    screen.searchParams.set("path", path + request.nextUrl.search);
    const app = path === "/" ? NextResponse.redirect(new URL("/dashboard", request.url)) : !isAppModePath(path) ? NextResponse.rewrite(screen) : null;
    if (app) {
      response.cookies.getAll().forEach((c) => app.cookies.set(c));
      app.headers.set("cache-control", "no-store");
      return app;
    }
  }

  // 4. Phones (MOB1, docs/COMPANION_APP.md §2c): a signed-in person opening the site's start address on a phone gets their
  //    focused app home, unless they chose the full website on this phone. Every other address opens as asked (links in
  //    emails and notifications keep working); the shell shows it with the app's tabs and a "Full website" switch.
  if (path === "/" && signedIn && isPageRequest(request) && isPhoneAppMode(request.headers.get("user-agent"), request.headers.get("sec-ch-ua-mobile"), request.cookies.get(VIEW_COOKIE)?.value)) {
    const home = NextResponse.redirect(new URL("/dashboard", request.url));
    response.cookies.getAll().forEach((c) => home.cookies.set(c));
    home.headers.set("cache-control", "no-store");
    return home;
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
