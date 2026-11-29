// Owner walkthrough fixes (2026-11-29): the pure wording behind them.
import { describe, expect, it } from "vitest";
import { costPlaceLabel } from "@/lib/costs/calc";
import { typedPriceLines } from "@/lib/orders/price-check";
import { plural } from "@/lib/plural";
import { TIERS, tierFor } from "@/lib/site/pricing";
import { TIME_OFF_CATEGORIES } from "@/lib/time-off";
import { timeOffWhat } from "@/lib/time-off-waiting";
import { formatUnitQuantity } from "@/lib/units";
import { fuelNoteText } from "@/components/settings/costs-settings";

describe("owner walkthrough fixes", () => {
  it("a calculated price names which pit's cost it used", () => {
    expect(costPlaceLabel({ costBasis: "pit", costPlace: "North Pit" })).toBe("at North Pit");
    expect(costPlaceLabel({ costBasis: "only_pit", costPlace: "North Pit" })).toBe("at North Pit, the only pit with a cost");
    expect(costPlaceLabel({ costBasis: "all_pits", costPlace: null })).toBe("for every pickup location");
    expect(costPlaceLabel({ costBasis: "missing", costPlace: null })).toBe("");
  });

  it("a kept rate shows today's price-list rate, or says the list has none", () => {
    const lines = [
      { line_no: 1, description: "Linehaul", calc_method: "per_unit", unit_code: "load", unit_rate_cents: 64000, percent_bp: null, price_entered_by: "u", price_source: "manual", catalog_rate_cents: null },
      { line_no: 2, description: "Gravel", calc_method: "per_unit", unit_code: "ton", unit_rate_cents: 1234, percent_bp: null, price_entered_by: "u", price_source: "override", catalog_rate_cents: 1000 },
    ];
    expect(typedPriceLines(lines, true)).toEqual([
      "Line 1, Linehaul: kept $640.00 per load; no rate for it on today's price list",
      "Line 2, Gravel: kept $12.34 per ton; today's price list: $10.00 per ton",
    ]);
  });

  it("a waiting time-off card says the type and the length", () => {
    expect(timeOffWhat({ category: "vacation", start_date: "2026-12-07", end_date: "2026-12-09" }, TIME_OFF_CATEGORIES)).toBe("Vacation · 3 days");
    expect(timeOffWhat({ category: "sick", start_date: "2026-12-07", end_date: "2026-12-07", full_day: true }, TIME_OFF_CATEGORIES)).toBe("Sick · 1 day");
    expect(timeOffWhat({ category: "personal", start_date: "2026-12-07", end_date: "2026-12-07", full_day: false, hours: "2.50" }, TIME_OFF_CATEGORIES)).toBe("Personal · part of a day, 2.5 h");
    expect(timeOffWhat({ category: "unknown_kind", start_date: "2026-12-07", end_date: "2026-12-07" }, TIME_OFF_CATEGORIES)).toBe("Time off · 1 day");
  });

  it("counts read right: 1 load, 2 loads, 50 loads", () => {
    expect(plural(1, "load")).toBe("1 load");
    expect(plural(2, "load")).toBe("2 loads");
    expect(formatUnitQuantity(50, "load")).toBe("50 loads");
    expect(formatUnitQuantity(1, "load")).toBe("1 load");
  });

  it("the demo's sample plan fits its size", () => {
    expect(tierFor(10, 1)?.key).toBe("starter");
    expect(tierFor(12, 1)?.key).toBe("essential");
    expect(tierFor(10, 2)?.key).toBe("growth");
    expect(TIERS.length).toBeGreaterThan(0);
  });

  it("the sample fuel price notes read in plain words", () => {
    expect(fuelNoteText("Sample: back to receipts and yard tank (fictional)")).toBe("sample entry (fictional)");
    expect(fuelNoteText("Supplier letter")).toBe("Supplier letter");
  });
});
