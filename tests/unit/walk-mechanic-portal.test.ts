import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { narrowOperationsReport, canSeeReportMoney } from "@/lib/reports/narrow";
import { NAV_ITEMS, regroupFinance } from "@/components/layout/nav";
import { previewLanding } from "@/lib/platform/preview";
import { triageRules } from "@/lib/maintenance-triage";
import { bookingDayNote } from "@/lib/portal-booking";
import { formatDayAt } from "@/lib/portal";
import { portalGeneralHelp } from "@/lib/portal-help";
import { STATUS_ACTION_LABELS, WO_STATUSES } from "@/lib/maintenance";
import type { Permission } from "@/lib/permissions";

// Mechanic and customer-portal walkthrough fixes (2026-11-29).

const MECHANIC: Permission[] = ["comms.message", "employees.view", "field_reports.manage", "field_reports.view", "fleet.service", "fleet.view", "maintenance.manage", "maintenance.view"];
const DISPATCHER: Permission[] = ["comms.message", "customers.view", "dispatch.edit", "dispatch.view", "employees.view", "field_reports.view", "fleet.assign", "fleet.view", "maintenance.view", "materials.view", "orders.create", "orders.view", "quotes.view", "tickets.edit", "tickets.view"];
const report = () => ({
  value: { verified_value_cents: 123400 }, billing: { ready_ordered_total_cents: 5000 },
  deliveries: { tickets: 4 }, fleet: [{ unit_number: "101", loads: 2 }], profitability: { available: false },
});

describe("Reports: dollars only with billing.view or costs.view (owner 2026-11-28)", () => {
  it("a mechanic's view keeps utilization and loses every dollar section", () => {
    const r = narrowOperationsReport(report(), { permissions: MECHANIC });
    expect(r.value).toBeUndefined();
    expect(r.billing).toBeUndefined();
    expect(r.deliveries).toBeUndefined();
    expect(r.fleet).toEqual([{ unit_number: "101", loads: 2 }]);
  });
  it("a dispatcher keeps tickets and loads, without dollars", () => {
    const r = narrowOperationsReport(report(), { permissions: DISPATCHER });
    expect(r.value).toBeUndefined();
    expect(r.billing).toBeUndefined();
    expect(r.deliveries).toEqual({ tickets: 4 });
    expect(r.fleet).toBeDefined();
    expect(canSeeReportMoney({ permissions: DISPATCHER })).toBe(false);
  });
  it("billing.view or costs.view keeps the money; nothing is ever added", () => {
    expect(narrowOperationsReport(report(), { permissions: ["billing.view"] }).value).toBeDefined();
    expect(narrowOperationsReport(report(), { permissions: ["costs.view", "fleet.view"] }).billing).toBeDefined();
    expect(narrowOperationsReport({ fleet: [] }, { permissions: ["billing.view"] })).toEqual({ fleet: undefined });
    expect(narrowOperationsReport(report(), null).value).toBeUndefined();
  });
  it("the Reports page narrows every report it reads and gates its buttons", () => {
    const page = readFileSync("src/app/(app)/reports/page.tsx", "utf8");
    expect(page).toMatch(/narrowOperationsReport\(data as Report, access\)/);
    expect(page).toMatch(/can\(access, "orders\.view"\) \|\| can\(access, "billing\.view"\)\) && <ButtonLink href="\/reports\/customers"/);
    // Opened by address without the permission: the normal "not permitted" page, never a silent bounce.
    expect(readFileSync("src/app/(app)/reports/customers/page.tsx", "utf8")).toMatch(/requireAnyPagePermission\("orders\.view", "billing\.view"\)/);
    expect(readFileSync("src/app/(app)/reports/what-if/page.tsx", "utf8")).toMatch(/requirePagePermission\("billing\.view"\)/);
  });
});

describe("menu: no Finance heading over Reports alone without money", () => {
  const shown = (perms: Permission[]) => regroupFinance(NAV_ITEMS.filter((i) => (!i.permission || perms.includes(i.permission)) && (!i.anyOf || i.anyOf.some((p) => perms.includes(p)))), perms);
  it("a mechanic sees Reports under Operations", () => {
    const items = shown(MECHANIC);
    expect(items.some((i) => i.group === "Finance")).toBe(false);
    expect(items.find((i) => i.href === "/reports")?.group).toBe("Operations");
  });
  it("people who see money keep Finance", () => {
    expect(shown([...MECHANIC, "billing.view"]).find((i) => i.href === "/reports")?.group).toBe("Finance");
    expect(shown([...MECHANIC, "costs.view"]).find((i) => i.href === "/reports")?.group).toBe("Finance");
  });
});

describe("Change view lands where the new view can open the page", () => {
  it("Mechanic from My Day goes to My jobs, not to no-access", () => {
    expect(previewLanding("mechanic", "/driver")).toBe("/maintenance/my-jobs");
    expect(previewLanding("mechanic", "/dispatch?date=2026-11-29")).toBe("/maintenance/my-jobs");
    expect(previewLanding("mechanic", "/fleet/trucks/abc")).toBe("/fleet/trucks/abc");
  });
  it("drivers go to My Day; other views keep the page, except a driver-only page", () => {
    expect(previewLanding("driver", "/reports")).toBe("/driver");
    expect(previewLanding("office", "/driver")).toBe("/command-center");
    expect(previewLanding("multi", "/driver")).toBe("/driver");
    expect(previewLanding("dispatcher", "/maintenance/my-jobs")).toBe("/command-center");
    expect(previewLanding("dispatcher", "/orders")).toBe("/orders");
    expect(previewLanding(null, "/orders")).toBe("/orders");
  });
});

describe("Suggest what to check reads the driver's words", () => {
  const s = triageRules({ title: "Air pressure warning came on after loading", description: "Air pressure warning came on after loading. Pulled onto the shoulder with the hazards on.", openOnUnit: [] });
  it("a warning that came on is a symptom, and the start is a short phrase", () => {
    expect(s.symptoms.length).toBeGreaterThan(0);
    expect(s.onset).toBe("after loading");
    expect(s.questions.join(" ")).not.toMatch(/What exactly happens/);
  });
  it("the start never runs on from the title into the description", () => {
    const t = triageRules({ title: "Noise after the last load", description: "Grinding from the rear axle", openOnUnit: [] });
    expect(t.onset).toBe("after the last load");
  });
});

describe("plain words", () => {
  it("no triage jargon on buttons or the status", () => {
    expect(STATUS_ACTION_LABELS.triaged).toBe("Mark as reviewed");
    expect(WO_STATUSES.triaged).toBe("Reviewed");
  });
});

describe("customer portal", () => {
  it("a day is full only when its offered loads are taken", () => {
    expect(bookingDayNote({ day: "2026-12-01", open: true, offered: true })).toBe("");
    expect(bookingDayNote({ day: "2026-12-01", open: false, offered: true })).toBe("full");
    expect(bookingDayNote({ day: "2026-12-01", open: false, offered: false })).toBe("not available");
    expect(bookingDayNote({ day: "2026-12-01", open: false })).toBe("not available");
    expect(bookingDayNote({ day: "2026-12-25", open: false, closed: "Christmas Day", offered: true })).toBe("closed: Christmas Day");
  });
  it("a quote sent in the evening shows the company's own day, not UTC's", () => {
    expect(formatDayAt("2026-11-29T03:30:00Z", "America/Chicago")).toBe("Nov 28, 2026");
    expect(formatDayAt("2026-11-29T15:00:00Z", "America/Chicago")).toBe("Nov 29, 2026");
  });
  it("help answers “Where is my truck?” with the company's phone, and pay points at the invoice", () => {
    const help = portalGeneralHelp({ orders: true, invoices: true }, (t) => t, { phone: "(555) 010-2000", hours: "Mon–Fri 6–5" });
    const truck = help.find((a) => a.id === "where-truck")!;
    expect(truck.title).toBe("Where is my truck?");
    expect(truck.body).toMatch(/Trucks Today/);
    expect(truck.body).toMatch(/planned windows, not live arrival estimates/);
    expect(truck.body).toContain("(555) 010-2000");
    expect(help.find((a) => a.id === "pay")!.body).toMatch(/bottom of each invoice/);
    expect(portalGeneralHelp({ orders: false }).some((a) => a.id === "where-truck")).toBe(false);
  });
});
