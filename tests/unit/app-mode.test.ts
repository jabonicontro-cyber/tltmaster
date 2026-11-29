import { describe, expect, it } from "vitest";
import { APP_MARKER, appKind, appModeHome, appTabs, hasLoadOn, isAppModePath, isAppUserAgent } from "@/lib/app-mode";
import { buildOutlook } from "@/lib/live/outlook";

// The Taviron store app (APP1, docs/COMPANION_APP.md §2a): the native shell adds "TavironApp/1" to the user agent.
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

// Default role permissions (public.role_permissions seed), as the database gives them.
const OWNER = ["accounting.view", "billing.manage", "billing.view", "comms.message", "dispatch.edit", "dispatch.view", "driver.portal", "field_reports.manage", "field_reports.view", "fleet.view", "maintenance.view", "orders.view", "quotes.view", "tickets.view", "time_off.approve", "time_off.view"];
const OFFICE = ["billing.manage", "billing.view", "comms.message", "dispatch.view", "field_reports.view", "fleet.view", "maintenance.view", "orders.view", "quotes.view", "tickets.view", "time_off.view"];
const DISPATCHER = ["comms.message", "dispatch.edit", "dispatch.view", "field_reports.manage", "field_reports.view", "fleet.view", "maintenance.view", "orders.view", "quotes.view", "tickets.view", "time_off.view"];
const DRIVER = ["comms.message", "driver.portal"];
const MECHANIC = ["comms.message", "employees.view", "field_reports.manage", "field_reports.view", "fleet.service", "fleet.view", "maintenance.manage", "maintenance.view"];
const ACCOUNTANT = ["accounting.view", "billing.view"];
const labels = (perms: string[], employee = true) => appTabs(perms, { employee }).map((t) => t.label);

describe("app mode detection", () => {
  it("recognises the shell's marker as its own token, on iPhone and Android", () => {
    expect(isAppUserAgent(`${IPHONE} ${APP_MARKER}`)).toBe(true);
    expect(isAppUserAgent(`${ANDROID} TavironApp/1.2.3`)).toBe(true);
    expect(isAppUserAgent(`${APP_MARKER}`)).toBe(true);
  });

  it("leaves the normal website and the home-screen install alone", () => {
    expect(isAppUserAgent(IPHONE)).toBe(false);
    expect(isAppUserAgent(ANDROID)).toBe(false);
    expect(isAppUserAgent("")).toBe(false);
    expect(isAppUserAgent(null)).toBe(false);
    expect(isAppUserAgent(undefined)).toBe(false);
    // Not a part of another word or another version.
    expect(isAppUserAgent(`${IPHONE} NotTavironApp/1`)).toBe(false);
    expect(isAppUserAgent(`${IPHONE} TavironApp/10`)).toBe(false);
    expect(isAppUserAgent(`${IPHONE} TavironApp/2`)).toBe(false);
    expect(isAppUserAgent(`${IPHONE} tavironapp/1`)).toBe(false);
  });
});

describe("who gets which app (from permissions, never role names)", () => {
  it("drivers get My Day with their phone tabs", () => {
    expect(appKind(DRIVER)).toBe("driver");
    expect(appModeHome(DRIVER)).toBe("/driver");
    expect(labels(DRIVER)).toEqual(["My Day", "Messages", "Time off", "Profile"]);
  });

  it("mechanics get My jobs with their phone tabs", () => {
    expect(appKind(MECHANIC)).toBe("mechanic");
    expect(appModeHome(MECHANIC)).toBe("/maintenance/my-jobs");
    expect(labels(MECHANIC)).toEqual(["My jobs", "All jobs", "Reports", "Messages", "Time off", "Profile"]);
  });

  it("owners, office staff, dispatchers and an accountant get Today", () => {
    // The owner's driver.portal is left out of the navigation when they have no driver record (as in the menu).
    const owner = OWNER.filter((p) => p !== "driver.portal");
    for (const p of [owner, OFFICE, DISPATCHER, ACCOUNTANT]) {
      expect(appKind(p)).toBe("today");
      expect(appModeHome(p)).toBe("/today");
    }
    expect(labels(owner)).toEqual(["Today", "Messages", "Time off", "Profile"]);
    expect(labels(OFFICE)).toEqual(["Today", "Messages", "Time off", "Profile"]);
    // Time off only for people who can ask for it (an employee record); Messages only with comms.message.
    expect(labels(ACCOUNTANT, false)).toEqual(["Today", "Profile"]);
    expect(labels(OFFICE, false)).toEqual(["Today", "Messages", "Profile"]);
  });

  it("a dispatcher who also drives gets My Day and Today", () => {
    const multi = [...DISPATCHER, "driver.portal"];
    expect(appKind(multi)).toBe("drives-and-today");
    // Owner decision 12: My Day when they have a load today, otherwise Today.
    expect(appModeHome(multi)).toBe("/today");
    expect(appModeHome(multi, { loadToday: false })).toBe("/today");
    expect(appModeHome(multi, { loadToday: true })).toBe("/driver");
    expect(labels(multi)).toEqual(["My Day", "Today", "Messages", "Profile"]);
    // A load today means nothing for the others: office people stay on Today, drivers on My Day.
    expect(appModeHome(OFFICE, { loadToday: true })).toBe("/today");
    expect(appModeHome(DRIVER, { loadToday: false })).toBe("/driver");
    expect(appModeHome(MECHANIC, { loadToday: true })).toBe("/maintenance/my-jobs");
    // An owner who is also a driver (a driver record) the same.
    expect(appKind(OWNER)).toBe("drives-and-today");
  });

  it("a load today is a load on the business day itself, not yesterday's open load or tomorrow's", () => {
    const day = (date: string) => ({ load: { date } });
    expect(hasLoadOn([day("2026-12-01"), day("2026-12-02")], "2026-12-02")).toBe(true);
    expect(hasLoadOn([day("2026-12-01"), day("2026-12-03")], "2026-12-02")).toBe(false);
    expect(hasLoadOn([], "2026-12-02")).toBe(false);
  });

  it("a login with neither still has a home and no dead end", () => {
    expect(appModeHome(["comms.message"])).toBe("/today");
    expect(labels(["comms.message"], false)).toEqual(["Today", "Messages", "Profile"]);
  });

  it("the Today tab stays lit on its lists", () => {
    const today = appTabs(OFFICE, { employee: true })[0];
    expect([today.match("/today"), today.match("/today/loads"), today.match("/todays")]).toEqual([true, true, false]);
  });
});

describe("pages the app shows itself", () => {
  it("allows the app homes, their pages, sign-in and the files they open", () => {
    for (const p of [
      "/today", "/today/loads", "/driver", "/driver/assignments/abc/ticket", "/maintenance/my-jobs", "/maintenance/work-orders/abc",
      "/communications", "/communications/c/abc", "/time-off", "/time-off/abc", "/profile", "/login", "/mfa", "/auth/callback",
      "/early-access", "/offline", "/full-website", "/dashboard", "/command-center", "/forgot-password", "/update-password",
      "/brand/logo", "/site-photos/abc", "/order-documents/abc", "/tickets/photos/abc", "/tickets/abc/scans", "/field-reports/photos/abc",
      "/maintenance/photos/abc", "/api/health",
    ]) expect(isAppModePath(p), p).toBe(true);
  });

  it("opens Delete my account and the page after it inside the app (Apple requires it in the app)", () => {
    for (const p of ["/account/delete", "/account/deleted", "/account"]) expect(isAppModePath(p), p).toBe(true);
    // Only that prefix: a look-alike page is still the full website.
    for (const p of ["/accounts", "/accounting", "/account-settings"]) expect(isAppModePath(p), p).toBe(false);
  });

  it("sends everything else to the full website", () => {
    for (const p of [
      "/dispatch", "/orders", "/orders/abc", "/billing", "/billing/invoices", "/settings", "/fleet", "/fleet/drivers", "/maintenance",
      "/maintenance/parts", "/field-reports", "/tickets", "/tickets/abc", "/quotes", "/customers", "/reports", "/search", "/assistant",
      "/admin", "/pricing", "/drivers", "/todays", "/communication", "/signup",
    ]) expect(isAppModePath(p), p).toBe(false);
  });
});

describe("today's loads and their coverage", () => {
  it("puts each load in exactly one place, matching the figure's counts", () => {
    const [d] = buildOutlook({
      days: ["2026-11-27"],
      today: "2026-11-27",
      now: new Date("2026-11-27T15:00:00Z"),
      loads: [
        { id: "open", load_date: "2026-11-27", truck_id: null, ends_at: "2026-11-27T20:00:00Z", revenue_cents: null },
        { id: "ok", load_date: "2026-11-27", truck_id: "t1", ends_at: "2026-11-27T20:00:00Z", revenue_cents: null },
        { id: "down", load_date: "2026-11-27", truck_id: "t2", ends_at: "2026-11-27T20:00:00Z", revenue_cents: null },
        { id: "done", load_date: "2026-11-27", truck_id: "t1", ends_at: "2026-11-27T12:00:00Z", revenue_cents: null },
      ],
      trucks: [{ id: "t1", service_status: "in_service", expected_return_date: null }, { id: "t2", service_status: "out_of_service", expected_return_date: null }],
      shop: [],
      drivers: [],
      timeOff: [],
    });
    expect(d.coverage).toEqual({ open: "needs_truck", ok: "covered", down: "cannot_run", done: "ended" });
    expect(Object.values(d.coverage).filter((c) => c === "needs_truck").length).toBe(d.unassigned);
    expect(Object.values(d.coverage).filter((c) => c === "cannot_run").length).toBe(d.conflicts);
  });
});
