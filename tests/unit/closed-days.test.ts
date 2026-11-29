// Closed days (CD1, owner decisions 2026-11-28): the app's mirror of the database rules (migration 20261120026200).
import { describe, expect, it } from "vitest";
import { affectedLine, closedDayHold, defaultTicked, holidayRows, closedDayLabels, closedDayMessage, closureOn, holdClosedDayLoads, isClosedDayError, openSuggestions, shortDay, type ClosedDay } from "@/lib/closed-days";
import { closedDayWorkText, exceptionAction, exceptionTitle, KIND_LABELS, type ExceptionItem } from "@/lib/command-center/rules";
import { KIND_MODULE, kindShown } from "@/lib/command-center/modules";
import { standingJobDays } from "@/lib/orders/standing-jobs";
import { PERMISSIONS } from "@/lib/permissions";
import { permissionWords } from "@/lib/permission-words";

const NORTH = "11111111-1111-4111-8111-111111111111";
const SOUTH = "22222222-2222-4222-8222-222222222222";
const days: ClosedDay[] = [
  { id: "a", day: "2026-11-26", name: "Thanksgiving", base_id: null },
  { id: "b", day: "2026-12-07", name: "Yard inventory", base_id: NORTH, base_name: "North yard" },
  { id: "c", day: "2026-12-24", name: "Christmas Eve", base_id: SOUTH, base_name: "South yard" },
  { id: "d", day: "2026-12-24", name: "Holiday party", base_id: null },
];

describe("closed days: which closure applies", () => {
  it("company-wide closures apply to every base; a base closure only to that base", () => {
    expect(closureOn(days, "2026-11-26", NORTH)?.name).toBe("Thanksgiving");
    expect(closureOn(days, "2026-11-26", null)?.name).toBe("Thanksgiving");
    expect(closureOn(days, "2026-12-07", NORTH)?.name).toBe("Yard inventory");
    expect(closureOn(days, "2026-12-07", SOUTH)).toBeNull();
    expect(closureOn(days, "2026-12-07", null)).toBeNull();
    // Without a base (Settings, any base), a base closure still counts.
    expect(closureOn(days, "2026-12-07")?.name).toBe("Yard inventory");
    // Company-wide first, as the database (private.closed_day_name).
    expect(closureOn(days, "2026-12-24", SOUTH)?.name).toBe("Holiday party");
    expect(closureOn(days, "2026-11-27", NORTH)).toBeNull();
  });

  it("labels the date fields per base", () => {
    expect(closedDayLabels(days, NORTH)).toEqual({ "2026-11-26": "Thanksgiving", "2026-12-07": "Yard inventory at North yard", "2026-12-24": "Holiday party" });
    expect(closedDayLabels(days, SOUTH)).toEqual({ "2026-11-26": "Thanksgiving", "2026-12-24": "Holiday party" });
    expect(closedDayLabels(days)["2026-12-07"]).toBe("Yard inventory at North yard");
    expect(closedDayLabels([])).toEqual({});
  });

  it("says it in the database's words", () => {
    expect(shortDay("2026-11-26")).toBe("Thu Nov 26");
    expect(closedDayMessage("Thanksgiving", "2026-11-26")).toBe("Closed: Thanksgiving (Thu Nov 26).");
    expect(isClosedDayError({ hint: "closed_day" })).toBe(true);
    expect(isClosedDayError({ hint: "credit_hold" })).toBe(false);
    expect(isClosedDayError(null)).toBe(false);
  });
});

describe("closed days: Smart Dispatch and Plan the day never propose one", () => {
  it("holds loads on a closed day of their order's base unless the order keeps the day", () => {
    type L = { id: string; order_id: string; load_date: string; hold?: string | null };
    const loads: L[] = [
      { id: "1", order_id: "o-main", load_date: "2026-11-26" },
      { id: "2", order_id: "o-north", load_date: "2026-12-07" },
      { id: "3", order_id: "o-south", load_date: "2026-12-07" },
      { id: "4", order_id: "o-kept", load_date: "2026-11-26" },
      { id: "5", order_id: "o-main", load_date: "2026-11-27", hold: "Customer on credit hold." },
    ];
    const baseOf = new Map([["o-main", null], ["o-north", NORTH], ["o-south", SOUTH], ["o-kept", NORTH]]);
    const held = holdClosedDayLoads(loads, days, baseOf, new Set(["o-kept|2026-11-26"]));
    expect(held).toBe(2);
    expect(loads.map((l) => [l.id, l.hold ?? null])).toEqual([
      ["1", closedDayHold("Thanksgiving", "2026-11-26")],
      ["2", closedDayHold("Yard inventory", "2026-12-07")],
      ["3", null],
      ["4", null],
      ["5", "Customer on credit hold."],
    ]);
    expect(loads[0].hold).toMatch(/^Closed: Thanksgiving \(Thu Nov 26\)\. Move the load to an open day, or keep the day/);
  });
});

describe("closed days: standing jobs skip them", () => {
  it("leaves a closed day out of the week, like private.standing_job_days", () => {
    const p = { name: "Weekdays", weekdays: [1, 2, 3, 4, 5], start_date: "2026-11-01", end_date: null, skipped_dates: [], job_type: "loads" as const, loads_per_day: 1, start_times: ["07:00"], paused: false };
    expect(standingJobDays(p, "2026-11-23", "2026-11-20", new Set(), new Set(["2026-11-26", "2026-11-27"]))).toEqual(["2026-11-23", "2026-11-24", "2026-11-25"]);
    expect(standingJobDays(p, "2026-11-23", "2026-11-20")).toHaveLength(5);
  });
});

describe("closed days: Command Center and Settings words", () => {
  const item = (details: Record<string, unknown>): ExceptionItem => ({
    exception_key: "closed_day_work:o:2026-11-26", kind: "closed_day_work", priority: 2, since: null, order_id: "o", order_number: "O-2026-0012",
    customer_name: "Lakeshore Paving Co.", load_id: null, load_number: null, load_date: "2026-11-26", ticket_id: null, ticket_number: null,
    equipment_kind: null, equipment_id: null, unit_number: null, assignment_id: null, reasons: ["scheduled_on_closed_day"], details,
    assigned_to: null, assignee_name: null, assigned_at: null, assignment_note: null,
  });

  it("names the item, the work on the day, and the next step; nothing is moved automatically", () => {
    expect(KIND_LABELS.closed_day_work).toBe("Scheduled on a closed day");
    const e = item({ closure: "Thanksgiving", load_numbers: [1, 2], order_dates: true });
    expect(exceptionTitle(e)).toBe("O-2026-0012 (Lakeshore Paving Co.) is scheduled on Thanksgiving");
    expect(closedDayWorkText(e)).toBe("Closed: Thanksgiving, Nov 26, 2026. Loads 1 and 2 and the order's date are still on that day: closing a day never moves work by itself. Move them to an open day, or keep them with a reason.");
    expect(closedDayWorkText(item({ closure: "Thanksgiving", load_numbers: [3], order_dates: false }))).toBe("Closed: Thanksgiving, Nov 26, 2026. Load 3 is still on that day: closing a day never moves work by itself. Move it to an open day, or keep it with a reason.");
    expect(closedDayWorkText(item({ closure: "Thanksgiving", load_numbers: [], order_dates: true }))).toBe("Closed: Thanksgiving, Nov 26, 2026. The order's date is still on that day: closing a day never moves work by itself. Move it to an open day, or keep it with a reason.");
    expect(exceptionAction(e, { ticketsEdit: false, dispatch: true })).toEqual({ label: "Move to another day", href: `/orders/${e.order_id}?move=1` });
    expect(exceptionAction(e, { ticketsEdit: false, dispatch: false })).toEqual({ label: "Open the day on the board", href: "/dispatch?date=2026-11-26" });
    expect(KIND_MODULE.closed_day_work).toBe("dispatch");
    expect(kindShown("closed_day_work", ["dispatch"])).toBe(false);
  });

  it("lists affected work in one plain line per order and offers only the holidays not closed yet", () => {
    expect(affectedLine({ order_number: "O-2026-0012", customer_name: "Lakeshore Paving Co.", load_numbers: [1, 2, 3], order_dates: true })).toBe("O-2026-0012 (Lakeshore Paving Co.): loads 1, 2 and 3 and its scheduled date");
    expect(affectedLine({ order_number: "O-2026-0013", load_numbers: [], order_dates: true })).toBe("O-2026-0013: its scheduled date");
    const s = [
      { key: "thanksgiving", name: "Thanksgiving", day: "2026-11-26", observed: null, closed: "Thanksgiving", observed_closed: null },
      { key: "christmas_day", name: "Christmas Day", day: "2026-12-25", observed: null, closed: null, observed_closed: null },
    ];
    expect(openSuggestions(s).map((x) => x.key)).toEqual(["christmas_day"]);
  });

  it("ticks the six main holidays by default (owner 2026-11-28), only those still to come and not closed", () => {
    const keys = ["new_years_day", "mlk_day", "memorial_day", "juneteenth", "independence_day", "labor_day", "thanksgiving", "day_after_thanksgiving", "christmas_eve", "christmas_day"];
    const days = ["2027-01-01", "2027-01-18", "2027-05-31", "2027-06-19", "2027-07-04", "2027-09-06", "2027-11-25", "2027-11-26", "2027-12-24", "2027-12-25"];
    const list = keys.map((key, i) => ({ key, name: key, day: days[i], observed: null, closed: key === "labor_day" ? "Labor Day" : null, observed_closed: null }));
    expect([...defaultTicked(list, "2027-01-02")].sort()).toEqual(["christmas_day", "independence_day", "memorial_day", "thanksgiving"]);
    expect([...defaultTicked(list, "2026-12-01")]).toContain("new_years_day");
  });

  it("ticks the observed weekday, not the weekend date, lists past holidays apart and a shared day once (owner walkthrough 2026-11-29)", () => {
    const list = [
      { key: "new_years_day", name: "New Year's Day", day: "2027-01-01", observed: null, closed: null, observed_closed: null },
      { key: "independence_day", name: "Independence Day", day: "2027-07-04", observed: "2027-07-05", closed: null, observed_closed: null },
      { key: "christmas_eve", name: "Christmas Eve", day: "2027-12-24", observed: null, closed: null, observed_closed: null },
      { key: "christmas_day", name: "Christmas Day", day: "2027-12-25", observed: "2027-12-24", closed: null, observed_closed: null },
    ];
    expect([...defaultTicked(list, "2027-03-01")].sort()).toEqual(["christmas_day:observed", "independence_day:observed"]);
    const rows = holidayRows(list, "2027-03-01");
    expect(rows.past.map((r) => r.key)).toEqual(["new_years_day"]);
    expect(rows.upcoming.map((r) => [r.key, r.also])).toEqual([["independence_day", null], ["christmas_day", "Christmas Eve"]]);
    // Fri Dec 24 is listed once.
    expect(rows.upcoming.flatMap((r) => [r.day, r.observed]).filter((d) => d === "2027-12-24")).toHaveLength(1);
    // A holiday whose observed day is still ahead stays upcoming.
    expect(holidayRows(list, "2027-07-05").upcoming.map((r) => r.key)).toContain("independence_day");
  });

  it("has the permission with plain words", () => {
    expect(PERMISSIONS).toContain("dispatch.closed_days");
    expect(permissionWords("dispatch.closed_days")).toBe("scheduling work on closed days");
  });
});
