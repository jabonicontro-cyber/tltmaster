import { describe, expect, it } from "vitest";
import { isPhoneAppMode, isPhoneRequest, parseViewChoice, viewSwitchHref } from "@/lib/app-mode";

// Phones get the focused app (MOB1, owner 2026-11-28, docs/COMPANION_APP.md §2c): from the user agent and the
// Sec-CH-UA-Mobile client hint, never the screen width. Tablets, iPads and computers keep the full website.
const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iphoneHomeScreen: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidFirefox: "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  ipadAsMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  androidTablet: "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  chromebook: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  desktopSiteOnAndroid: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

describe("phone detection", () => {
  it("recognises iPhones and Android phones, in the browser and from the home screen", () => {
    expect(isPhoneRequest(UA.iphone)).toBe(true);
    expect(isPhoneRequest(UA.iphoneHomeScreen)).toBe(true);
    expect(isPhoneRequest(UA.android, "?1")).toBe(true);
    expect(isPhoneRequest(UA.android)).toBe(true);
    expect(isPhoneRequest(UA.androidFirefox)).toBe(true);
  });
  it("keeps iPads (also as a Mac), Android tablets and computers on the full website", () => {
    expect(isPhoneRequest(UA.ipad)).toBe(false);
    expect(isPhoneRequest(UA.ipadAsMac)).toBe(false);
    expect(isPhoneRequest(UA.androidTablet, "?0")).toBe(false);
    expect(isPhoneRequest(UA.androidTablet)).toBe(false);
    expect(isPhoneRequest(UA.windows, "?0")).toBe(false);
    expect(isPhoneRequest(UA.chromebook)).toBe(false);
    expect(isPhoneRequest(UA.desktopSiteOnAndroid, "?0")).toBe(false);
    expect(isPhoneRequest("")).toBe(false);
    expect(isPhoneRequest(null)).toBe(false);
  });
  it("a computer's user agent wins over a phone hint (device emulation), Chromium's ?0 over a phone user agent", () => {
    expect(isPhoneRequest(UA.windows, "?1")).toBe(false);
    expect(isPhoneRequest(UA.android, "?0")).toBe(false);
  });
});

describe("the person's choice on this phone", () => {
  it("the phone view is the default; choosing the full website keeps it", () => {
    expect(isPhoneAppMode(UA.iphone, null, undefined)).toBe(true);
    expect(isPhoneAppMode(UA.iphone, null, "phone")).toBe(true);
    expect(isPhoneAppMode(UA.iphone, null, "full")).toBe(false);
    expect(isPhoneAppMode(UA.iphone, null, "something-else")).toBe(true);
    expect(isPhoneAppMode(UA.ipad, null, "phone")).toBe(false); // a cookie never makes a tablet a phone
  });
  it("only two choices; the switch keeps the page and its filters as one encoded address", () => {
    expect(parseViewChoice("full")).toBe("full");
    expect(parseViewChoice("phone")).toBe("phone");
    expect(parseViewChoice("desktop")).toBeNull();
    expect(viewSwitchHref("full", "/dispatch?date=2026-11-28")).toBe("/api/view-mode?to=full&next=%2Fdispatch%3Fdate%3D2026-11-28");
  });
});
