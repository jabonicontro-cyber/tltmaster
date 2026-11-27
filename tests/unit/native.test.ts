import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

// The store app helper (src/lib/native.ts, docs/COMPANION_APP.md §2). Capacitor is mocked: no native code runs here.
const takePhotoMock = vi.fn();
let cameraModuleLoaded = false;
vi.mock("@capacitor/camera", () => {
  cameraModuleLoaded = true;
  return { Camera: { takePhoto: (...args: unknown[]) => takePhotoMock(...args) } };
});

import { CAMERA_DENIED, CAMERA_FAILED, CAMERA_MISSING, isNativeApp, takePhoto } from "@/lib/native";

const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
const realFetch = g.fetch;

function inApp(native = true) {
  g.window = { Capacitor: { isNativePlatform: () => native } };
}

beforeEach(() => {
  takePhotoMock.mockReset();
  cameraModuleLoaded = false;
});
afterEach(() => {
  delete g.window;
  g.fetch = realFetch;
});

describe("isNativeApp", () => {
  it("is false on the server (no window)", () => {
    expect(isNativeApp()).toBe(false);
  });
  it("is false in a browser without the shell", () => {
    g.window = {};
    expect(isNativeApp()).toBe(false);
  });
  it("is false when the shell reports the web platform", () => {
    inApp(false);
    expect(isNativeApp()).toBe(false);
  });
  it("is true inside the store app", () => {
    inApp();
    expect(isNativeApp()).toBe(true);
  });
  it("is false when the shell object misbehaves", () => {
    g.window = { Capacitor: { isNativePlatform: () => { throw new Error("broken"); } } };
    expect(isNativeApp()).toBe(false);
  });
});

describe("takePhoto", () => {
  it("outside the app: unavailable, and the camera module is never loaded", async () => {
    g.window = {};
    expect(await takePhoto()).toEqual({ status: "unavailable" });
    expect(cameraModuleLoaded).toBe(false);
    expect(takePhotoMock).not.toHaveBeenCalled();
  });

  it("returns the photo as a File for the existing checks and upload; never saves to the phone's photos", async () => {
    inApp();
    takePhotoMock.mockResolvedValue({ type: 0, saved: false, webPath: "https://www.mytaviron.com/_capacitor_file_/photo.jpg" });
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" })));
    g.fetch = fetchMock as unknown as typeof fetch;
    const r = await takePhoto();
    expect(r.status).toBe("photo");
    if (r.status !== "photo") return;
    expect(r.file).toBeInstanceOf(File);
    expect(r.file.type).toBe("image/jpeg");
    expect(r.file.size).toBe(3);
    expect(r.file.name).toMatch(/^photo-\d+\.jpg$/);
    expect(fetchMock).toHaveBeenCalledWith("https://www.mytaviron.com/_capacitor_file_/photo.jpg");
    expect(takePhotoMock).toHaveBeenCalledWith(expect.objectContaining({ saveToGallery: false, editable: "no" }));
  });

  it("names the file after its real type and treats an untyped photo as JPEG", async () => {
    inApp();
    takePhotoMock.mockResolvedValue({ webPath: "capacitor://localhost/_capacitor_file_/a.png" });
    g.fetch = vi.fn().mockResolvedValue(new Response(new Blob([new Uint8Array([1])], { type: "image/png" }))) as unknown as typeof fetch;
    const png = await takePhoto();
    expect(png.status === "photo" && png.file.name.endsWith(".png") && png.file.type === "image/png").toBe(true);

    g.fetch = vi.fn().mockResolvedValue(new Response(new Blob([new Uint8Array([1])]))) as unknown as typeof fetch;
    const untyped = await takePhoto();
    expect(untyped.status === "photo" && untyped.file.type === "image/jpeg").toBe(true);
  });

  it("closing the camera is not an error", async () => {
    inApp();
    takePhotoMock.mockRejectedValue(Object.assign(new Error("Couldn't take photo because the process was canceled."), { code: "OS-PLUG-CAMR-0006" }));
    expect(await takePhoto()).toEqual({ status: "cancelled" });
    takePhotoMock.mockRejectedValue(new Error("User cancelled photos app"));
    expect(await takePhoto()).toEqual({ status: "cancelled" });
  });

  it("explains a refused camera, a missing camera and any other failure in plain words", async () => {
    inApp();
    takePhotoMock.mockRejectedValue({ code: "OS-PLUG-CAMR-0003", message: "Couldn't access camera." });
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_DENIED });
    takePhotoMock.mockRejectedValue({ code: "OS-PLUG-CAMR-0007", message: "No camera available." });
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_MISSING });
    takePhotoMock.mockRejectedValue(new Error("something else"));
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_FAILED });
    takePhotoMock.mockRejectedValue(undefined);
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_FAILED });
    for (const m of [CAMERA_DENIED, CAMERA_MISSING, CAMERA_FAILED]) expect(m).not.toMatch(/OS-PLUG|Capacitor|plugin/i);
  });

  it("fails plainly when the photo cannot be read back", async () => {
    inApp();
    takePhotoMock.mockResolvedValue({ webPath: undefined });
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_FAILED });
    takePhotoMock.mockResolvedValue({ webPath: "https://www.mytaviron.com/_capacitor_file_/gone.jpg" });
    g.fetch = vi.fn().mockResolvedValue(new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_FAILED });
    g.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) as unknown as typeof fetch;
    expect(await takePhoto()).toEqual({ status: "failed", message: CAMERA_FAILED });
  });
});

describe("Capacitor stays out of the web code paths", () => {
  it("src/lib/native.ts loads @capacitor/* only through a dynamic import", () => {
    const src = readFileSync(new URL("../../src/lib/native.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/^\s*import\s[^;]*from\s+["']@capacitor\//m);
    expect(src).toMatch(/await import\("@capacitor\/camera"\)/);
  });
});
