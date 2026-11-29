// FUEL3 yard fuel tanks: the calculations the screens explain (the database's rules, migration 20261120026500, mirrored
// in src/lib/fuel/yard.ts) and the plain-words reason a tank gap is shown with.
import { describe, expect, it } from "vitest";
import {
  centsPerGallonToMills, deliveryTotalCents, fuelPriceShortLabel, fuelPriceSourceText, fuelToCheckRow, gapOverThreshold, gapReason, mpgSourceText,
  parseGallons, percentToGallons, tankCheckDueRow, tankGap, tankLedger,
} from "@/lib/fuel/yard";
import { EXPORT_SHEETS, sheetsFor } from "@/lib/data-export";

describe("tank average cost (moving weighted average)", () => {
  it("charges each fill at the average at that moment; a fill before the first delivery has no known cost", () => {
    const { charges, avgCentsPerGallon } = tankLedger([
      { kind: "fill", at: "2026-11-01T08:00", gallons: 40, id: "early" },
      { kind: "delivery", at: "2026-11-03T07:00", gallons: 1000, totalCents: 300000 },
      { kind: "fill", at: "2026-11-04T08:00", gallons: 100, id: "a" },
      { kind: "delivery", at: "2026-11-08T07:00", gallons: 1000, totalCents: 360000 },
      { kind: "fill", at: "2026-11-09T08:00", gallons: 50, id: "b" },
    ]);
    expect(charges.get("early")).toBeNull();
    expect(charges.get("a")).toBe(30000);
    // 900 gal at $3.00 + 1,000 gal for $3,600 = $6,300 / 1,900 gal = 331.579 cents; 50 gal = $165.79 (as the database).
    expect(charges.get("b")).toBe(16579);
    expect(centsPerGallonToMills(avgCentsPerGallon)).toBe(3316);
  });

  it("a delivery and a fill at the same moment: the delivery first; the tank never goes below empty", () => {
    const { charges } = tankLedger([
      { kind: "fill", at: "2026-11-03T07:00", gallons: 1500, id: "big" },
      { kind: "delivery", at: "2026-11-03T07:00", gallons: 1000, totalCents: 320000 },
      { kind: "delivery", at: "2026-11-05T07:00", gallons: 500, totalCents: 200000 },
      { kind: "fill", at: "2026-11-06T07:00", gallons: 10, id: "after" },
    ]);
    expect(charges.get("big")).toBe(480000);
    // The big fill emptied the known fuel (not below 0): the next delivery's price is the average.
    expect(charges.get("after")).toBe(4000);
  });

  it("deliveries entered per gallon give the total to the cent", () => {
    expect(deliveryTotalCents(2875.5, 3459)).toBe(994635);
    expect(deliveryTotalCents(1000, 3000)).toBe(300000);
    expect(centsPerGallonToMills(null)).toBeNull();
  });
});

describe("typed gallons and readings", () => {
  it("reads gallons as typed on a phone, one decimal at most, within limits", () => {
    expect(parseGallons("84.6")).toBe(84.6);
    expect(parseGallons("1,082.4")).toBe(1082.4);
    expect(parseGallons("84.65")).toBeNull();
    expect(parseGallons("0")).toBeNull();
    expect(parseGallons("-3")).toBeNull();
    expect(parseGallons("1200", 1000)).toBeNull();
    expect(parseGallons("abc")).toBeNull();
  });

  it("converts a percent reading with the tank's capacity", () => {
    expect(percentToGallons(4000, 50)).toBe(2000);
    expect(percentToGallons(550, 33.3)).toBe(183.2);
  });
});

describe("weekly tank check", () => {
  it("expected = previous + delivered - pumped; gap = read - expected; the first reading has none", () => {
    expect(tankGap(null, 0, 0, 1000)).toEqual({ expected: null, gap: null });
    expect(tankGap(1000, 2000, 500, 2000)).toEqual({ expected: 2500, gap: -500 });
    expect(tankGap(1000, 0, 120.4, 880)).toEqual({ expected: 879.6, gap: 0.4 });
  });

  it("flags only over a threshold the company set, in either direction", () => {
    expect(gapOverThreshold(-500, null)).toBe(false);
    expect(gapOverThreshold(-500, 100)).toBe(true);
    expect(gapOverThreshold(150, 100)).toBe(true);
    expect(gapOverThreshold(-100, 100)).toBe(false);
    expect(gapOverThreshold(null, 10)).toBe(false);
  });

  it("explains a gap in plain words and never names or blames a person", () => {
    const short = gapReason({ gallons: 2000, prevGallons: 1000, delivered: 2000, pumped: 500, expected: 2500, gap: -500 }, "Nov 21, 2026");
    expect(short).toMatch(/1,000 gal at the reading on Nov 21, 2026, plus 2,000 gal delivered, minus 500 gal pumped: 2,500 gal expected\. The tank read 2,000 gal\./);
    expect(short).toMatch(/500 gal less than the records/);
    const over = gapReason({ gallons: 2600, prevGallons: 1000, delivered: 2000, pumped: 500, expected: 2500, gap: 100 }, "Nov 21, 2026");
    expect(over).toMatch(/100 gal more than the records/);
    for (const text of [short, over]) expect(text).not.toMatch(/driver|stole|theft|fault/i);
    expect(gapReason({ gallons: 600, prevGallons: null, delivered: 0, pumped: 0, expected: null, gap: null }, "")).toMatch(/First reading/);
    expect(gapReason({ gallons: 2500, prevGallons: 1000, delivered: 2000, pumped: 500, expected: 2500, gap: 0 }, "Nov 21")).toMatch(/Matches the records/);
  });

  it("names the usual causes only for a gap over the threshold (owner default Q9)", () => {
    const row = { gallons: 1960, prevGallons: 2000, delivered: 0, pumped: 0, expected: 2000, gap: -40 };
    expect(gapReason(row, "Nov 21", false)).toBe("2,000 gal at the reading on Nov 21, plus 0 gal delivered, minus 0 gal pumped: 2,000 gal expected. The tank read 1,960 gal. 40 gal less than the records.");
    expect(gapReason(row, "Nov 21", true)).toMatch(/Things to check/);
  });

  it("reminds quietly about tanks not read for 7 days (owner default Q10)", () => {
    expect(tankCheckDueRow(null)).toBeNull();
    expect(tankCheckDueRow(0)).toBeNull();
    expect(tankCheckDueRow(1)).toMatchObject({ kind: "tank_check_due", label: "Yard tanks to read this week", count: 1, urgent: 0, href: "/fleet/yard-fuel#tank-check" });
  });

  it("puts a Command Center row only when something waits", () => {
    expect(fuelToCheckRow(null)).toBeNull();
    expect(fuelToCheckRow(0)).toBeNull();
    expect(fuelToCheckRow(2)).toMatchObject({ kind: "fuel_to_check", label: "Fuel to check", count: 2, urgent: 0, href: "/fleet/yard-fuel#fuel-to-check" });
  });
});

describe("fuel price and miles per gallon sources", () => {
  it("names where the figure comes from", () => {
    expect(fuelPriceSourceText("yard", 3)).toMatch(/yard-tank fills over the last 14 days, at each tank's average cost \(3 purchases/);
    expect(fuelPriceSourceText("receipts_yard", 1)).toMatch(/receipts and yard-tank fills .*1 purchase,/);
    expect(fuelPriceSourceText("unknown", 0)).toBe("Not known");
    expect(fuelPriceShortLabel("receipts_yard")).toBe("receipts and yard tank");
    expect(fuelPriceShortLabel(null)).toBeNull();
    expect(mpgSourceText("yard", 900, 150)).toBe("Yard-tank fills: 900 miles on 150 gallons");
  });
});

describe("data download", () => {
  it("writes the yard sheets only once the database counts them; the delivery dollars only with Costs and profit", () => {
    const yard = EXPORT_SHEETS.filter((s) => s.table.startsWith("yard_fuel")).map((s) => s.table);
    expect(yard).toEqual(["yard_fuel_tanks", "yard_fuel_deliveries", "yard_fuel_fills", "yard_fuel_readings", "yard_fuel_delivery_prices"]);
    expect(sheetsFor({ customers: 1 }).some((s) => s.table.startsWith("yard_fuel"))).toBe(false);
    expect(sheetsFor({ customers: 1, yard_fuel_tanks: 1, yard_fuel_fills: 0 }).filter((s) => s.table.startsWith("yard_fuel")).map((s) => s.table)).toEqual(["yard_fuel_tanks", "yard_fuel_fills"]);
  });
});
