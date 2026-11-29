// Repeat an order and standing jobs (RO1): the pure rules the pages use. The database has the same rules
// (private.standing_week, private.standing_job_days; tests/db/repeat-orders.test.ts compares them).
import { describe, expect, it } from "vitest";
import { typedPriceLines } from "@/lib/orders/price-check";
import type { LineWarning } from "@/lib/costs/calc";
import { COULD_NOT_CHECK, PRICE_TO_CHECK, repeatCostCheck, repeatCostLineText } from "@/lib/orders/repeat-costs";
import {
  isoWeekday, nextPrepareDay, planLabel, repeatDatesProblem, standingConfirmRow, standingJobDays, standingWeekStart, truckRows, truckStarts, weekdaysLabel,
  type StandingPattern,
} from "@/lib/orders/standing-jobs";

describe("the week drafts are prepared for", () => {
  // 2026-12-03 is a Thursday.
  it("from Thursday (the default) to the next Wednesday, the following Monday's week", () => {
    expect(isoWeekday("2026-12-03")).toBe(4);
    for (const d of ["2026-12-03", "2026-12-04", "2026-12-06", "2026-12-07", "2026-12-09"]) expect(standingWeekStart(d), d).toBe("2026-12-07");
    expect(standingWeekStart("2026-12-02")).toBe("2026-11-30"); // Wednesday: the week prepared last Thursday
    expect(standingWeekStart("2026-12-10")).toBe("2026-12-14");
  });
  it("follows the company's chosen day", () => {
    expect(standingWeekStart("2026-11-30", 1)).toBe("2026-12-07"); // Monday prepares the week after
    expect(standingWeekStart("2026-12-06", 7)).toBe("2026-12-07"); // Sunday prepares the next day's week
    expect(standingWeekStart("2026-12-05", 7)).toBe("2026-11-30");
    expect(nextPrepareDay("2026-12-03")).toBe("2026-12-03");
    expect(nextPrepareDay("2026-12-04")).toBe("2026-12-10");
    expect(nextPrepareDay("2026-12-04", 1)).toBe("2026-12-07");
  });
});

describe("the days a pattern needs", () => {
  const p: StandingPattern = { name: "x", weekdays: [1, 3, 5], job_type: "loads", loads_per_day: 3, start_times: ["07:00"], start_date: "2026-12-01", end_date: null, paused: false, skipped_dates: [] };
  it("its weekdays within its first and last day, not skipped, not past, not prepared", () => {
    expect(standingJobDays(p, "2026-12-07", "2026-12-03")).toEqual(["2026-12-07", "2026-12-09", "2026-12-11"]);
    expect(standingJobDays({ ...p, skipped_dates: ["2026-12-09"] }, "2026-12-07", "2026-12-03")).toEqual(["2026-12-07", "2026-12-11"]);
    expect(standingJobDays({ ...p, end_date: "2026-12-09" }, "2026-12-07", "2026-12-03")).toEqual(["2026-12-07", "2026-12-09"]);
    expect(standingJobDays({ ...p, start_date: "2026-12-08" }, "2026-12-07", "2026-12-03")).toEqual(["2026-12-09", "2026-12-11"]);
    expect(standingJobDays(p, "2026-11-30", "2026-12-02")).toEqual(["2026-12-02", "2026-12-04"]); // never before today
    expect(standingJobDays(p, "2026-12-07", "2026-12-03", new Set(["2026-12-07"]))).toEqual(["2026-12-09", "2026-12-11"]);
  });
});

describe("plain words", () => {
  it("says the days and the plan", () => {
    expect(weekdaysLabel([5, 1, 3])).toBe("Mon, Wed, Fri");
    expect(weekdaysLabel([1, 2, 3, 4, 5])).toBe("Every weekday");
    expect(weekdaysLabel([1, 2, 3, 4, 5, 6, 7])).toBe("Every day");
    expect(planLabel({ job_type: "loads", loads_per_day: 3, start_times: ["07:00"] })).toBe("3 loads a day, first at 7:00 AM");
    expect(planLabel({ job_type: "loads", loads_per_day: 1, start_times: [] })).toBe("1 load a day");
    expect(planLabel({ job_type: "truck_day", loads_per_day: null, start_times: ["07:30:00", "06:00", "06:00:00"] })).toBe("2 trucks at 6:00 AM, 1 truck at 7:30 AM");
  });
  it("turns truck rows into one start per truck and back", () => {
    expect(truckStarts([{ trucks: 2, time: "06:00" }, { trucks: 1, time: "07:30" }, { trucks: 0, time: "08:00" }, { trucks: 1, time: "" }])).toEqual(["06:00", "06:00", "07:30"]);
    expect(truckRows(["07:30:00", "06:00", "06:00"])).toEqual([{ trucks: 2, time: "06:00" }, { trucks: 1, time: "07:30" }]);
  });
  it("checks the repeat dates before they are sent", () => {
    expect(repeatDatesProblem([""], "2026-12-03")).toBe("Choose a date for the new order.");
    expect(repeatDatesProblem(["2026-12-02"], "2026-12-03")).toBe("Choose today or a later date.");
    expect(repeatDatesProblem(["0026-12-02"], "2026-12-03")).toMatch(/4-digit year/);
    expect(repeatDatesProblem(Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 4).padStart(2, "0")}`), "2026-12-03")).toMatch(/at most 14/);
    expect(repeatDatesProblem(["2026-12-03", "2026-12-04", "2026-12-04"], "2026-12-03")).toBeNull();
  });
  it("the Command Center row: count, the earliest day's order, the confirm screen", () => {
    expect(standingConfirmRow([])).toBeNull();
    expect(standingConfirmRow(null)).toBeNull();
    expect(standingConfirmRow([
      { order_number: "ORD-2", customer_name: "B", standing_job_date: "2026-12-08" },
      { order_number: "ORD-1", customer_name: "A", standing_job_date: "2026-12-07" },
    ])).toEqual({ kind: "standing_jobs", label: "Standing jobs to confirm", count: 2, urgent: 0, owner: "Dispatch or office: confirm next week's orders; each is then scheduled on its day with its loads", example: "ORD-1, A", href: "/orders/standing/confirm" });
  });
  it("a copied rate that differs from the price list says what the list has now", () => {
    expect(typedPriceLines([
      { line_no: 1, description: "Gravel", calc_method: "per_unit", unit_code: "ton", unit_rate_cents: 1234, percent_bp: null, price_entered_by: "u", price_source: "override", catalog_rate_cents: 1000 },
      { line_no: 2, description: "Rush haul", calc_method: "per_unit", unit_code: "ton", unit_rate_cents: 650, percent_bp: null, price_entered_by: "u", price_source: "manual", catalog_rate_cents: null },
    ])).toEqual(["Line 1, Gravel: $12.34 per ton (price list now $10.00 per ton)", "Line 2, Rush haul: $6.50 per ton"]);
  });
});

// FIN1 cost check before confirming a repeated order or a standing job's draft (src/lib/orders/repeat-costs.ts).
describe("cost check of repeated orders (RO1 with FIN1)", () => {
  const lines = [{ key: "a", lineNo: 1, description: "Gravel" }, { key: "b", lineNo: 2, description: "Sand" }];
  it("says it could not check costs when the check could not be read, never no warnings", () => {
    expect(repeatCostCheck(null, lines, true)).toEqual({ state: "unchecked" });
    expect(repeatCostCheck(null, lines, false)).toEqual({ state: "unchecked" });
    expect(repeatCostLineText(undefined, true)).toBe(COULD_NOT_CHECK);
  });
  it("shows the cost wording with Costs and profit and only 'Price to be checked' without it", () => {
    const w = new Map<string, LineWarning>([["a", { kind: "cost_increase", text: "Cost went up $1.00/ton since this rate was set; margin now 5% (markup 20%)." }], ["b", { kind: "none" }]]);
    expect(repeatCostCheck(w, lines, true)).toEqual({ state: "checked", lines: [{ lineNo: 1, description: "Gravel", text: "Cost went up $1.00/ton since this rate was set; margin now 5% (markup 20%)." }] });
    expect(repeatCostCheck(w, lines, false)).toEqual({ state: "checked", lines: [{ lineNo: 1, description: "Gravel", text: PRICE_TO_CHECK }] });
    expect(repeatCostCheck(new Map<string, LineWarning>([["a", { kind: "check" }], ["b", { kind: "none" }]]), lines, false)).toEqual({ state: "checked", lines: [{ lineNo: 1, description: "Gravel", text: "Price to be checked" }] });
    expect(repeatCostCheck(new Map<string, LineWarning>([["a", { kind: "none" }]]), lines, true)).toEqual({ state: "checked", lines: [{ lineNo: 2, description: "Sand", text: COULD_NOT_CHECK }] });
  });
});
