// Lock-screen notifications inside the Taviron store app (APP1). The native shell (Capacitor) provides the plugin; in a
// browser or the home-screen web app none of this runs: every function answers "unavailable" and does nothing. The
// Capacitor modules are loaded only when used (dynamic import), so the web bundle never needs them.
//
// Never an automatic prompt: the phone asks for permission only after the person taps "Turn on notifications".
// The token is kept on this phone (it is this phone's own address for notifications) so sign-out can turn it off.
// An iPhone gives Apple's device token (sent directly through APNs), an Android phone a Firebase token.
//
// Android safety (shell, 2026-11-27): `register()` crashes an Android build that has no Firebase file. So it is never
// called on its own: only after the tap, only when the server can send to that phone type (the owner adds the server
// key and the build's google-services.json together, COMPANION_APP §7a), and on later starts only on a phone where it
// already worked once (a token is saved).

import { safePushPath } from "@/lib/push";

export type NativePushState = "unavailable" | "granted" | "prompt" | "denied";
export type Platform = "ios" | "android";
type Register = (token: string, platform: Platform) => Promise<{ ok: boolean; error?: string }>;

const TOKEN_KEY = "taviron.push.token";

type Plugin = typeof import("@capacitor/push-notifications").PushNotifications;

async function native(): Promise<{ plugin: Plugin; platform: Platform } | null> {
  if (typeof window === "undefined") return null;
  try {
    const { Capacitor } = await import("@capacitor/core");
    if (!Capacitor.isNativePlatform()) return null;
    const platform = Capacitor.getPlatform();
    if (platform !== "ios" && platform !== "android") return null;
    if (!Capacitor.isPluginAvailable("PushNotifications")) return null;
    const { PushNotifications } = await import("@capacitor/push-notifications");
    return { plugin: PushNotifications, platform };
  } catch {
    return null;
  }
}

function storedToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
function storeToken(token: string | null) {
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private storage off: sign-out then cannot name this phone; the server still stops when the token dies.
  }
}

/** "ios" or "android" inside the store app; null in a browser or the home-screen web app. */
export async function nativePlatform(): Promise<Platform | null> {
  return (await native())?.platform ?? null;
}

/**
 * Whether this is the native app, and whether the person has allowed notifications on this phone. `platforms` are the
 * phone types the server can send to now; any other phone answers "unavailable", so nothing is offered or registered.
 */
export async function nativePushState(platforms: readonly Platform[]): Promise<NativePushState> {
  const n = await native();
  if (!n || !platforms.includes(n.platform)) return "unavailable";
  try {
    const { receive } = await n.plugin.checkPermissions();
    if (receive === "granted") return "granted";
    if (receive === "denied") return "denied";
    return "prompt";
  } catch {
    return "unavailable";
  }
}

/** Ask the phone for this phone's token and hand it to the server; resolves once the server answered. */
async function registerToken(n: { plugin: Plugin; platform: Platform }, register: Register): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: { ok: boolean; error?: string }) => { if (!settled) { settled = true; resolve(r); } };
    const handles: Array<Promise<{ remove: () => Promise<void> }>> = [];
    const cleanup = () => { for (const h of handles) void h.then((x) => x.remove()).catch(() => undefined); };
    handles.push(n.plugin.addListener("registration", (t) => {
      cleanup();
      storeToken(t.value);
      register(t.value, n.platform).then(done, () => done({ ok: false, error: "Could not reach Taviron. Try again when you have signal." }));
    }));
    handles.push(n.plugin.addListener("registrationError", () => {
      cleanup();
      done({ ok: false, error: "This phone could not set up notifications. Try again later." });
    }));
    n.plugin.register().catch(() => { cleanup(); done({ ok: false, error: "This phone could not set up notifications. Try again later." }); });
    setTimeout(() => { cleanup(); done({ ok: false, error: "This phone did not answer. Try again later." }); }, 20_000);
  });
}

/** After the person tapped "Turn on notifications": the phone's own question, then registration. */
export async function turnOnNativePush(register: Register, platforms: readonly Platform[]): Promise<{ ok: boolean; state: NativePushState; error?: string }> {
  const n = await native();
  if (!n || !platforms.includes(n.platform)) return { ok: false, state: "unavailable" };
  let receive: string;
  try {
    receive = (await n.plugin.requestPermissions()).receive;
  } catch {
    return { ok: false, state: "prompt", error: "This phone could not ask for notifications. Try again later." };
  }
  if (receive !== "granted") return { ok: false, state: receive === "denied" ? "denied" : "prompt" };
  const r = await registerToken(n, register);
  return { ...r, state: "granted" };
}

/**
 * On each start of the app, when notifications are already allowed: refresh this phone's token for whoever is signed in
 * (tokens change from time to time). Never asks for permission.
 */
export async function refreshNativePush(register: Register, platforms: readonly Platform[]): Promise<void> {
  const n = await native();
  if (!n || !platforms.includes(n.platform)) return;
  // Android: only where registering already worked on this phone (a build without Firebase would crash).
  if (n.platform === "android" && !storedToken()) return;
  try {
    if ((await n.plugin.checkPermissions()).receive !== "granted") return;
  } catch {
    return;
  }
  await registerToken(n, register);
}

/** A tap on a notification opens its screen: only a same-site path from the allowlist, never anything else. */
export async function listenForNativePushTaps(open: (path: string) => void): Promise<() => void> {
  const n = await native();
  if (!n) return () => undefined;
  const handle = await n.plugin.addListener("pushNotificationActionPerformed", (action) => {
    const data = (action?.notification?.data ?? {}) as Record<string, unknown>;
    const path = safePushPath(data.path);
    if (path) open(path);
  });
  return () => { void handle.remove(); };
}

/**
 * While the app is open a notification does not pop up over the screen with a sound; the app shows a quiet banner of
 * its own instead (the same fixed words as the lock screen).
 */
export async function listenForNativePushInApp(show: (title: string, path: string | null) => void): Promise<() => void> {
  const n = await native();
  if (!n) return () => undefined;
  const handle = await n.plugin.addListener("pushNotificationReceived", (note) => {
    const title = typeof note?.title === "string" && note.title.length <= 80 ? note.title : "New update in Taviron";
    show(title, safePushPath((note?.data ?? {}).path));
  });
  return () => { void handle.remove(); };
}

/** Sign-out: tell Taviron to stop sending to this phone, then forget the token on the phone. */
export async function stopNativePush(unregister: (token: string) => Promise<unknown>): Promise<void> {
  const token = typeof window === "undefined" ? null : storedToken();
  if (!token) return;
  try {
    await unregister(token);
  } catch {
    // Signed out anyway; the token stays registered until it is replaced or dies.
  }
  storeToken(null);
  const n = await native();
  await n?.plugin.unregister().catch(() => undefined);
}
