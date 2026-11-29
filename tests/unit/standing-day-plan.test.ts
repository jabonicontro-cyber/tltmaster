// Confirming a standing-job order schedules it on its day with its loads (dispatcher walkthrough 2026-11-29): the pure
// plan of loads or trucks the server saves through save_order_load / truck_day_plan, and the per-load quantity rule
// shared with private.standing_line_quantity (20261120027100).
import { describe, expect, it } from "vitest";
import { perLoadQuantity, standingDayPlan } from "@/lib/orders/standing-jobs";

const noWindow = { window_start: null, window_end: null };

describe("the per-load quantity of the copied order", () => {
  it("is known only when every planned load carries the same quantity in one unit", () => {
    expect(perLoadQuantity([{ planned_quantity: "20.000", unit_code: "ton" }, { planned_quantity: 20, unit_code: "ton" }])).toEqual({ quantity: "20", unit: "ton" });
    expect(perLoadQuantity([{ planned_quantity: "20", unit_code: "ton" }, { planned_quantity: "18", unit_code: "ton" }])).toBeNull();
    expect(perLoadQuantity([{ planned_quantity: "20", unit_code: "ton" }, { planned_quantity: "20", unit_code: "cu_yd" }])).toBeNull();
    expect(perLoadQuantity([{ planned_quantity: "20", unit_code: "ton" }, { planned_quantity: null, unit_code: null }])).toBeNull();
    expect(perLoadQuantity([])).toBeNull();
  });
});

describe("the day plan of a confirmed standing-job order", () => {
  it("makes the loads a day at the first-load time, one hour each, with the per-load quantity", () => {
    expect(standingDayPlan({ job_type: "loads", loads_per_day: 3, start_times: ["06:30"] }, noWindow, { quantity: "20", unit: "ton" })).toEqual({
      kind: "loads", loads: Array(3).fill({ start: "06:30", end: "07:30", quantity: "20", unit: "ton" }),
    });
  });
  it("uses the order's window, else 7:00 AM, when the job has no first-load time; never guesses a quantity", () => {
    expect(standingDayPlan({ job_type: "loads", loads_per_day: 1, start_times: [] }, { window_start: "08:15:00", window_end: "12:00:00" }, null))
      .toEqual({ kind: "loads", loads: [{ start: "08:15", end: "09:15", quantity: null, unit: null }] });
    expect(standingDayPlan({ job_type: "loads", loads_per_day: 2, start_times: [] }, noWindow, null).kind === "loads" && standingDayPlan({ job_type: "loads", loads_per_day: 2, start_times: [] }, noWindow, null))
      .toMatchObject({ loads: [{ start: "07:00", end: "08:00" }, { start: "07:00", end: "08:00" }] });
  });
  it("plans one truck per start time until the window end or 5:00 PM", () => {
    expect(standingDayPlan({ job_type: "truck_day", loads_per_day: null, start_times: ["07:30", "06:00", "06:00"] }, noWindow, null)).toEqual({ kind: "truck_day", starts: ["06:00", "06:00", "07:30"], end: "17:00" });
    expect(standingDayPlan({ job_type: "truck_day", loads_per_day: null, start_times: ["06:00"] }, { window_start: "06:00", window_end: "15:30:00" }, null)).toEqual({ kind: "truck_day", starts: ["06:00"], end: "15:30" });
    // A window that ends before the last start: an hour after it.
    expect(standingDayPlan({ job_type: "truck_day", loads_per_day: null, start_times: ["18:00"] }, noWindow, null)).toEqual({ kind: "truck_day", starts: ["18:00"], end: "19:00" });
  });
});
