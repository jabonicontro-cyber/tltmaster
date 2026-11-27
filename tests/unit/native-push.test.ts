// The store app's notification registration (src/lib/native-push.ts) with stand-ins for the Capacitor modules: nothing
// happens on the web, the phone asks only on request, an Android build never calls register() on its own, a tap opens
// only an allowlisted path, and sign-out turns the phone off.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ native: true, platform: "android" as string, receive: "prompt" as string }));
type Listener = (v: unknown) => void;
const plugin = vi.hoisted(() => {
  const listeners = new Map<string, Listener[]>();
  return {
    listeners,
    checkPermissions: vi.fn(async () => ({ receive: env.receive })),
    requestPermissions: vi.fn(async () => ({ receive: "granted" })),
    register: vi.fn(async () => { for (const l of listeners.get("registration") ?? []) l({ value: env.platform === "ios" ? "ab12".repeat(16) : `f${"a".repeat(40)}:APA91b${"b".repeat(40)}` }); }),
    unregister: vi.fn(async () => undefined),
    addListener: vi.fn(async (name: string, fn: Listener) => {
      listeners.set(name, [...(listeners.get(name) ?? []), fn]);
      return { remove: async () => { listeners.set(name, (listeners.get(name) ?? []).filter((x) => x !== fn)); } };
    }),
  };
});
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => env.native, getPlatform: () => (env.native ? env.platform : "web"), isPluginAvailable: () => env.native },
}));
vi.mock("@capacitor/push-notifications", () => ({ PushNotifications: plugin }));

import { listenForNativePushTaps, nativePushState, refreshNativePush, stopNativePush, turnOnNativePush } from "@/lib/native-push";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  plugin.listeners.clear();
  vi.clearAllMocks();
  Object.assign(env, { native: true, platform: "android", receive: "prompt" });
  vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
});
afterEach(() => vi.unstubAllGlobals());

describe("native push registration", () => {
  it("does nothing in a browser or the home-screen web app", async () => {
    env.native = false;
    const register = vi.fn();
    expect(await nativePushState(["ios", "android"])).toBe("unavailable");
    expect(await turnOnNativePush(register, ["ios", "android"])).toEqual({ ok: false, state: "unavailable" });
    await refreshNativePush(register, ["ios", "android"]);
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    expect(plugin.register).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("offers nothing for a phone type the server cannot send to yet", async () => {
    expect(await nativePushState([])).toBe("unavailable");
    expect(await nativePushState(["ios"])).toBe("unavailable"); // an Android phone, only Apple's key set
    expect(await nativePushState(["android"])).toBe("prompt");
    expect(plugin.requestPermissions).not.toHaveBeenCalled(); // checking never asks
  });

  it("asks and registers only after the tap, and hands the token to the server", async () => {
    const register = vi.fn(async () => ({ ok: true }));
    const r = await turnOnNativePush(register, ["android"]);
    expect(r).toEqual({ ok: true, state: "granted" });
    expect(plugin.requestPermissions).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(expect.stringMatching(/^f/), "android");
  });

  it("Android: on later starts register() runs only where it already worked (a build without Firebase would crash)", async () => {
    env.receive = "granted";
    const register = vi.fn(async () => ({ ok: true }));
    await refreshNativePush(register, ["android"]);
    expect(plugin.register).not.toHaveBeenCalled();
    store.set("taviron.push.token", "earlier-token");
    await refreshNativePush(register, ["android"]);
    expect(plugin.register).toHaveBeenCalledTimes(1);
  });

  it("iPhone: refreshes Apple's token when allowed, never asking", async () => {
    Object.assign(env, { platform: "ios", receive: "granted" });
    const register = vi.fn(async () => ({ ok: true }));
    await refreshNativePush(register, ["ios"]);
    expect(register).toHaveBeenCalledWith("ab12".repeat(16), "ios");
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
  });

  it("a tap opens only an allowlisted same-site path", async () => {
    const open = vi.fn();
    await listenForNativePushTaps(open);
    const tap = (path: unknown) => { for (const l of plugin.listeners.get("pushNotificationActionPerformed") ?? []) l({ notification: { data: { path } } }); };
    tap("/driver");
    tap("https://evil.example/driver");
    tap("//evil.example");
    tap("/admin");
    expect(open.mock.calls).toEqual([["/driver"]]);
  });

  it("sign-out tells the server to stop and forgets the token on the phone", async () => {
    store.set("taviron.push.token", "this-phone");
    const unregister = vi.fn(async () => undefined);
    await stopNativePush(unregister);
    expect(unregister).toHaveBeenCalledWith("this-phone");
    expect(store.has("taviron.push.token")).toBe(false);
    expect(plugin.unregister).toHaveBeenCalledTimes(1);
    await stopNativePush(unregister); // nothing saved: nothing to do
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});
