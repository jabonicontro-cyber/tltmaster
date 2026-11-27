import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The Taviron store app (master plan §12 APP1, docs/COMPANION_APP.md §2 and §7a): a thin native shell that opens the
 * same Taviron website, with the same sign-in, early access code, permissions and company isolation. Nothing about a
 * company is bundled in the app; the bundled page (mobile/www) is only the "could not open" screen.
 *
 * TAVIRON_APP_URL (build time only, optional): open another Taviron deployment instead of the live site, for a test
 * build (for example a Preview URL). https only. It never changes what the app may do: the site still asks for the
 * early access code and sign-in like any browser.
 */
const DEFAULT_URL = "https://www.mytaviron.com";
/** Taviron's own hosts: the app may move between them; any other link opens in the phone's browser. */
export const TAVIRON_HOSTS = ["www.mytaviron.com", "mytaviron.com"];
/**
 * Added to the web view's user agent so the site can recognise the store app and show its focused screens (APP1
 * decisions 6 to 8). It only narrows what the site shows; it never grants anything or skips the early access code,
 * since any browser can send the same text.
 */
export const APP_USER_AGENT = "TavironApp/1 (com.mytaviron.app)";

function appOrigin(raw: string | undefined): URL {
  const value = (raw ?? "").trim() || DEFAULT_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`TAVIRON_APP_URL is not a web address: ${value}`);
  }
  if (url.protocol !== "https:") throw new Error("TAVIRON_APP_URL must start with https://");
  if (url.username || url.password) throw new Error("TAVIRON_APP_URL must not contain a user name or password");
  return url;
}

const origin = appOrigin(process.env.TAVIRON_APP_URL);
const hosts = Array.from(new Set([origin.host, ...TAVIRON_HOSTS]));

const config: CapacitorConfig = {
  appId: "com.mytaviron.app",
  appName: "Taviron",
  webDir: "mobile/www",
  appendUserAgent: APP_USER_AGENT,
  server: {
    // Origin only (no trailing slash): iOS uses it as the allowed origin for photos the camera hands to the page.
    // The app opens the site root (owner 2026-11-27, APP1 decision 7): the site sends each person to their app home
    // after the early access code and sign-in (My Day, My jobs or Today).
    url: origin.origin,
    // Shown by the shell when a page cannot be opened (no signal, or the page failed to load).
    errorPath: "index.html",
    // Taviron's own hosts stay in the app; every other link opens in the phone's browser (Capacitor's default for
    // hosts not listed here). A link the page opens in a new window (target="_blank" or window.open after a tap)
    // always opens in the phone's browser, Taviron's own pages included: iOS through Capacitor, Android through
    // MainActivity.java. That is how the site's "Open the full website" link leaves the app.
    allowNavigation: hosts,
    cleartext: false,
  },
  android: {
    // Plain web content only; no mixed http content on the https site.
    allowMixedContent: false,
    // Test builds can be inspected from a computer with Chrome; release builds cannot.
    webContentsDebuggingEnabled: process.env.TAVIRON_APP_DEBUG === "1",
  },
  ios: {
    // The site does not draw under the notch (no viewport-fit=cover): let iOS keep content inside the safe area.
    contentInset: "automatic",
    // WKAppBoundDomains in ios/App/App/Info.plist lists Taviron's hosts: WKWebView runs the site's service worker
    // (offline page, saved day) only for app-bound domains. A test build for another host adds it to that list in
    // the build workflow (.github/workflows/mobile.yml).
    limitsNavigationsToAppBoundDomains: true,
    webContentsDebuggingEnabled: process.env.TAVIRON_APP_DEBUG === "1",
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      launchAutoHide: true,
      backgroundColor: "#10233a",
      showSpinner: false,
    },
    // A notification that arrives while the app is open shows no system banner or sound; the page shows its own quiet
    // banner instead (src/lib/native-push.ts).
    PushNotifications: {
      presentationOptions: [],
    },
  },
};

export default config;
