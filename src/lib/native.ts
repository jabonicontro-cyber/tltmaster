import { useSyncExternalStore } from "react";

/**
 * The Taviron store app (docs/COMPANION_APP.md §2, master plan APP1) is a native shell around this same website.
 * Inside it, the shell provides `window.Capacitor`; everywhere else (browsers, the home-screen install, the server)
 * this module does nothing and loads nothing from Capacitor.
 *
 * Detection only chooses which button opens the camera. It grants nothing: the early access code, sign-in, permissions
 * and every server check are the same in the app as in a browser, so a page that pretends to be the app gains nothing.
 */

type CapacitorGlobal = { isNativePlatform?: () => boolean };

/** True only inside the iOS or Android store app. Always false on the server. */
export function isNativeApp(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const cap = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
    return cap?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}

const noSubscribe = () => () => {};

/** isNativeApp() for components: false while rendering on the server and hydrating, then the real answer. */
export function useNativeApp(): boolean {
  return useSyncExternalStore(noSubscribe, isNativeApp, () => false);
}

export type NativePhoto =
  /** A photo from the phone's camera, ready for the same checks and upload as a chosen file. */
  | { status: "photo"; file: File }
  /** The person closed the camera without taking a photo: do nothing. */
  | { status: "cancelled" }
  /** Not the store app (or the camera part is missing): use the page's file input instead. */
  | { status: "unavailable" }
  /** The camera could not be used; `message` says why and what to do, in plain words. */
  | { status: "failed"; message: string };

export const CAMERA_DENIED = "Taviron is not allowed to use the camera. Allow it in the phone's Settings, or choose a photo instead.";
export const CAMERA_MISSING = "This phone has no camera Taviron can use. Choose a photo instead.";
export const CAMERA_FAILED = "The camera could not take the photo. Try again, or choose a photo instead.";

// Error codes of @capacitor/camera (its README, "Errors").
const CANCELLED = new Set(["OS-PLUG-CAMR-0006", "OS-PLUG-CAMR-0013", "OS-PLUG-CAMR-0020"]);
const DENIED = new Set(["OS-PLUG-CAMR-0003", "OS-PLUG-CAMR-0005"]);
const MISSING = new Set(["OS-PLUG-CAMR-0007"]);

const EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic" };

/**
 * Take one photo with the phone's own camera (store app only). The photo is handed back as a File, so callers keep
 * their existing format and 4 MB checks and their existing upload path; nothing is sent or saved to the phone's photos
 * here. Outside the store app it returns "unavailable" without loading anything.
 */
export async function takePhoto(): Promise<NativePhoto> {
  if (!isNativeApp()) return { status: "unavailable" };
  let camera: typeof import("@capacitor/camera");
  try {
    camera = await import("@capacitor/camera");
  } catch {
    return { status: "unavailable" };
  }
  try {
    const result = await camera.Camera.takePhoto({ quality: 85, correctOrientation: true, saveToGallery: false, editable: "no" });
    if (!result.webPath) return { status: "failed", message: CAMERA_FAILED };
    // The shell serves the photo it just took at webPath (on the page's own address on Android, from the app on iOS).
    const res = await fetch(result.webPath);
    if (!res.ok) return { status: "failed", message: CAMERA_FAILED };
    const blob = await res.blob();
    const type = blob.type.startsWith("image/") ? blob.type : "image/jpeg";
    const file = new File([blob], `photo-${Date.now()}.${EXTENSIONS[type] ?? "jpg"}`, { type });
    return { status: "photo", file };
  } catch (e) {
    const err = (e ?? {}) as { code?: unknown; message?: unknown };
    const code = typeof err.code === "string" ? err.code : "";
    const message = typeof err.message === "string" ? err.message : "";
    if (CANCELLED.has(code) || /cancel/i.test(message)) return { status: "cancelled" };
    if (DENIED.has(code)) return { status: "failed", message: CAMERA_DENIED };
    if (MISSING.has(code)) return { status: "failed", message: CAMERA_MISSING };
    return { status: "failed", message: CAMERA_FAILED };
  }
}
