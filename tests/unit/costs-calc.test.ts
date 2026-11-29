// FIN1 pure calculators (src/lib/costs/calc.ts): the calculated price to the cent, margins, fuel, the editor warnings,
// profit groupings; plus the Command Center row, the data download's cost sheets, and that no AI tool touches costs.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  calcPriceCents, fuelCostCents, fuelPriceLabel, groupProfit, lineWarning, marginBp, milesLabel, missingLabel, noPriceReason,
  parseFuelPriceToMills, parseMpg, percentLabel, profitTotals, sortLoadsByMargin, toProfitLoad, weekStart, type ProfitLoad,
} from "@/lib/costs/calc";
import { costIncreaseRow, COST_INCREASE_HREF } from "@/lib/costs/command-center";
import { EXPORT_SHEETS, readme, sheetsFor } from "@/lib/data-export";
import { canManageCosts, canSeeCosts, isMoneyPermission, MONEY_PERMISSIONS, PERMISSIONS } from "@/lib/permissions";
import { applyPreview } from "@/lib/platform/preview";
import { PERMISSION_WORDS } from "@/lib/permission-words";

describe("calculated price (cost + markup, to the cent)", () => {
  it("rounds halves up and is exact for large figures", () => {
    expect(calcPriceCents(1234, 2500)).toBe(1543); // 1542.5
    expect(calcPriceCents(1000, 1250)).toBe(1125);
    expect(calcPriceCents(1, 5000)).toBe(2); // 1.5
    expect(calcPriceCents(3, 1666)).toBe(3); // 3.4998
    expect(calcPriceCents(333, 5000)).toBe(500); // 499.5
    expect(calcPriceCents(999999, 1)).toBe(1000099); // 1000098.9999
    expect(calcPriceCents(10_000_000, 100_000)).toBe(110_000_000);
    expect(calcPriceCents(0, 2500)).toBe(0);
    expect(calcPriceCents(1999, 0)).toBe(1999);
  });
  it("assumes nothing: no cost or no markup is no price", () => {
    expect(calcPriceCents(null, 2500)).toBeNull();
    expect(calcPriceCents(1000, null)).toBeNull();
    expect(calcPriceCents(-1, 2500)).toBeNull();
    expect(calcPriceCents(10.5, 2500)).toBeNull();
  });
  it("margins and percentages", () => {
    expect(marginBp(1300, 1200)).toBe(769);
    expect(marginBp(1150, 1200)).toBe(-435);
    expect(marginBp(0, 100)).toBeNull();
    expect(percentLabel(2500)).toBe("25%");
    expect(percentLabel(769)).toBe("7.7%");
    expect(percentLabel(-435)).toBe("-4.4%");
    expect(percentLabel(null)).toBe("–");
  });
});

describe("fuel", () => {
  it("miles × price ÷ miles per gallon, to the cent; not known without every figure", () => {
    expect(fuelCostCents(100, 3890, 6.5)).toBe(5985);
    expect(fuelCostCents(138.2, 4000, 6.91)).toBe(8000);
    expect(fuelCostCents(10, 3459, 0)).toBeNull();
    expect(fuelCostCents(null, 3459, 6)).toBeNull();
    expect(fuelCostCents(10, null, 6)).toBeNull();
    expect(fuelPriceLabel(3459)).toBe("$3.459");
  });
  it("reads typed prices and miles per gallon", () => {
    expect(parseFuelPriceToMills("3.459")).toBe(3459);
    expect(parseFuelPriceToMills("$3.46")).toBe(3460);
    expect(parseFuelPriceToMills("4")).toBe(4000);
    expect(parseFuelPriceToMills("3.4599")).toBeNull();
    expect(parseFuelPriceToMills("0")).toBeNull();
    expect(parseMpg("6.5")).toBe(6.5);
    expect(parseMpg("0")).toBeNull();
    expect(parseMpg("6.555")).toBeNull();
    expect(parseMpg("101")).toBeNull();
  });
});

describe("editor warnings", () => {
  const detail = { costCents: 1200, costBasis: "all_pits", markupBp: 2500, markupScope: "company", costThenCents: 1000 };
  it("with Costs and profit: cost increase, below cost, below markup, none", () => {
    const up = lineWarning({ rateCents: 1300, unit: "ton", detail });
    expect(up).toEqual({ kind: "cost_increase", text: "Cost went up $2.00/ton since this rate was set; margin now 7.7% (markup 25%)." });
    expect(lineWarning({ rateCents: 1150, unit: "ton", detail: { ...detail, costThenCents: null } })).toMatchObject({ kind: "below_cost" });
    expect(lineWarning({ rateCents: 1300, unit: "ton", detail: { ...detail, costThenCents: null } })).toMatchObject({ kind: "below_markup", text: expect.stringContaining("cost + markup is $15.00/ton") });
    expect(lineWarning({ rateCents: 1500, unit: "ton", detail })).toEqual({ kind: "none" });
    expect(lineWarning({ rateCents: 1300, unit: "ton", detail: { ...detail, costCents: null } })).toEqual({ kind: "none" });
  });
  it("without it: only 'price to be checked', never a figure", () => {
    const w = lineWarning({ rateCents: 1300, unit: "ton", detail: null, priceCents: 1500 });
    expect(w).toEqual({ kind: "check" });
    expect(JSON.stringify(w)).not.toMatch(/\d/);
    expect(lineWarning({ rateCents: 1500, unit: "ton", detail: null, priceCents: 1500 })).toEqual({ kind: "none" });
    expect(lineWarning({ rateCents: 1300, unit: "ton", detail: null, priceCents: null })).toEqual({ kind: "none" });
  });
  it("explains why no price was calculated", () => {
    expect(noPriceReason({ costBasis: "choose_pit", costCents: null, markupBp: 2500 })).toMatch(/choose where it is picked up/);
    expect(noPriceReason({ costBasis: "missing", costCents: null, markupBp: 2500 })).toMatch(/No cost entered/);
    expect(noPriceReason({ costBasis: "all_pits", costCents: 900, markupBp: null })).toMatch(/No markup set/);
  });
});

const load = (o: Partial<ProfitLoad>): ProfitLoad => ({
  key: Math.random().toString(36), deliveredOn: "2026-11-24", orderId: "o", orderNumber: "ORD-1", customerName: "A", truckId: "t101", truckUnit: "101", hired: false,
  driverName: "D", materials: "Stone", loadCount: 1, timeLoads: 1, milesLoads: 1, tickets: 1, revenueCents: 10000, materialCostCents: 4000, hours: 1, timeCostCents: 3000, fixedCents: 500, miles: 20,
  milesSource: "straight", milesNote: "back_to_yard", fuelPriceMills: 4000, fuelPriceSource: "entered", mpg: 6, mpgSource: "typed", fuelCents: 1333,
  profitCents: 1167, marginBp: 1167, complete: true, missing: [], ...o,
});

describe("profit per load", () => {
  it("totals complete loads only and groups lowest margin first", () => {
    const loads = [
      load({ customerName: "A", revenueCents: 10000, profitCents: 1000, marginBp: 1000 }),
      load({ customerName: "B", revenueCents: 10000, profitCents: -500, marginBp: -500, deliveredOn: "2026-11-17" }),
      load({ customerName: "A", revenueCents: 20000, profitCents: 6000, marginBp: 3000 }),
      load({ customerName: "C", complete: false, profitCents: null, marginBp: null, materialCostCents: null, missing: ["material_cost"] }),
    ];
    expect(profitTotals(loads)).toEqual({ loads: 4, complete: 3, revenueCents: 40000, costCents: 33500, profitCents: 6500, marginBp: 1625 });
    const byCustomer = groupProfit(loads, "customer");
    expect(byCustomer.map((g) => [g.label, g.loads, g.incomplete, g.marginBp])).toEqual([["B", 1, 0, -500], ["A", 2, 0, 2333], ["C", 0, 1, null]]);
    const byWeek = groupProfit(loads, "week");
    expect(byWeek.map((g) => g.label)).toEqual(["Week of 2026-11-16", "Week of 2026-11-23"]);
    const sorted = sortLoadsByMargin(loads);
    expect(sorted.map((l) => l.customerName)).toEqual(["B", "A", "A", "C"]);
  });
  it("counts a ticket written in loads as that many loads (a 12-load ticket is 12 loads, not one)", () => {
    const loads = [
      load({ customerName: "A", loadCount: 12, revenueCents: 768000, profitCents: 300000, marginBp: 3906 }),
      load({ customerName: "A", revenueCents: 58000, profitCents: 25000, marginBp: 4310 }),
      load({ customerName: "B", loadCount: 3, complete: false, profitCents: null, marginBp: null, missing: ["miles"] }),
    ];
    expect(profitTotals(loads)).toMatchObject({ loads: 16, complete: 13 });
    expect(groupProfit(loads, "customer").map((g) => [g.label, g.loads, g.incomplete])).toEqual([["A", 13, 0], ["B", 0, 3]]);
    expect(toProfitLoad({ key: "k", delivered_on: "2026-11-24", load_count: "12", missing: [] }).loadCount).toBe(12);
    expect(toProfitLoad({ key: "k", delivered_on: "2026-11-24", missing: [] }).loadCount).toBe(1);
  });
  it("labels miles and missing figures in plain words", () => {
    expect(milesLabel({ milesSource: "gps", milesNote: "gps" })).toBe("GPS miles");
    expect(milesLabel({ milesSource: "straight", milesNote: "to_next_pickup" })).toMatch(/estimated, straight-line/);
    expect(milesLabel({ milesSource: null, milesNote: "no_pickup_location" })).toBe("pickup location not set on the order");
    expect(missingLabel("material_cost")).toBe("material cost not entered");
    expect(missingLabel("mpg")).toBe("miles per gallon not known");
    expect(missingLabel("whatever")).not.toMatch(/whatever/);
  });
  it("weeks start on Monday", () => {
    expect(weekStart("2026-11-28")).toBe("2026-11-23"); // Saturday
    expect(weekStart("2026-11-23")).toBe("2026-11-23");
    expect(weekStart("2026-11-22")).toBe("2026-11-16"); // Sunday
  });
});

describe("Command Center item", () => {
  it("is a row only when an order is below the markup after a cost increase", () => {
    expect(costIncreaseRow(null)).toBeNull();
    expect(costIncreaseRow({ orders: 0, items: [] })).toBeNull();
    expect(costIncreaseRow({ orders: 2, items: [{ order_number: "ORD-1001", customer_name: "Lakeview" }] })).toMatchObject({
      label: "Open orders below your markup after a cost increase", count: 2, urgent: 0, example: "ORD-1001, Lakeview", href: COST_INCREASE_HREF,
    });
  });
});

describe("Costs and profit permission in the app", () => {
  it("is a known, money permission with plain words", () => {
    expect(PERMISSIONS).toEqual(expect.arrayContaining(["costs.view", "costs.manage"]));
    expect(MONEY_PERMISSIONS).toEqual(expect.arrayContaining(["costs.view", "costs.manage"]));
    expect(isMoneyPermission("costs.view")).toBe(true);
    expect(PERMISSION_WORDS["costs.view"]).toBe("seeing costs, markups and profit");
  });
  it("needs both to manage, never during a support visit; a role preview only narrows", () => {
    const owner = { userId: "u", companyId: "c", companyName: "Demo", email: "", fullName: "", role: "owner" as const, active: true, permissions: ["costs.view", "costs.manage", "quotes.edit"] as never[], isDemo: true };
    expect(canSeeCosts(owner)).toBe(true);
    expect(canManageCosts(owner)).toBe(true);
    expect(canManageCosts({ ...owner, support: { endsAt: "2026-12-01" } })).toBe(false);
    expect(canManageCosts({ ...owner, permissions: ["costs.manage"] as never[] })).toBe(false);
    const asDispatcher = applyPreview(owner, "dispatcher", [{ role: "owner", permission: "costs.view" }, { role: "dispatcher", permission: "quotes.view" }]);
    expect(canSeeCosts(asDispatcher)).toBe(false);
    const asOwner = applyPreview(owner, "owner", [{ role: "owner", permission: "costs.view" }]);
    expect(canSeeCosts(asOwner)).toBe(true);
  });
  it("a role preview without it never lists cost entries in the audit log or the Command Center activity (security review L2)", () => {
    for (const f of ["src/app/(app)/settings/page.tsx", "src/server/data/command-center.ts"]) {
      const text = readFileSync(join(process.cwd(), f), "utf8");
      expect(text, f).toMatch(/canSeeCosts\(access\)/);
      expect(text, f).toContain(`.not("action", "like", "costs.*").not("action", "like", "cost_rates.*")`);
    }
  });
  it("no AI tool reads or changes costs, markups, fuel figures or profit", () => {
    const dir = join(process.cwd(), "src/server/ai");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text, f).not.toMatch(/costs\.(view|manage)|material_costs|markup_entries|fuel_price_entries|truck_mpg_entries|profit_loads|report_profit|cost_warnings|material_prices|orders_below_markup|fuel_cost_status|company_cost_rates|server\/data\/costs/);
    }
  });
});

describe("data download", () => {
  it("writes the cost sheets only when the database counted them (Costs and profit)", () => {
    const costSheets = EXPORT_SHEETS.filter((s) => s.costs).map((s) => s.table);
    expect(costSheets).toEqual(["material_costs", "markup_entries", "fuel_price_entries", "truck_mpg_entries", "yard_fuel_delivery_prices"]);
    expect(sheetsFor({ customers: 1 }).some((s) => s.costs)).toBe(false);
    expect(sheetsFor({ customers: 1, material_costs: 3, markup_entries: 1, fuel_price_entries: 0, truck_mpg_entries: 0 }).filter((s) => s.costs)).toHaveLength(4);
    expect(sheetsFor({ customers: 1, yard_fuel_delivery_prices: 2 }).filter((s) => s.costs).map((s) => s.table)).toEqual(["yard_fuel_delivery_prices"]);
    expect(readme("Demo", "2026-11-28", { customers: 1 })).toMatch(/material-costs\.csv\s+Material costs \(history\) \(not included: only with Costs and profit\)/);
  });
});
