import { describe, expect, it } from "vitest";
import {
  dayLine, implausibleQuantity, nextLoad, nextLoadLine, nextStep, pickInspectionTruck, preTripBanner, preTripProgress, reportEquipmentLabel,
  restrictedTrucks, stopButtonLabel, ticketRef, todaysTrucks, type LoadProgress,
} from "@/lib/driver/my-day";
import { hoursBetween, hoursShort, scheduleSummary, scheduledHours, usesText } from "@/lib/time-off";

// First-day walkthrough of the driver's phone (2026-11-09): what comes next, trucks not to drive, which pre-trips are
// still due, the "Is that right?" quantity question, and the time-off preview.

const TODAY = "2030-04-02";
const load = (date: string, start: string, truck: string | null, tickets = 0) => ({ load: { date, start_time: start }, truck, tickets: Array.from({ length: tickets }, () => ({})) });

describe("the next load", () => {
  const day = [load(TODAY, "09:00:00", "101"), load(TODAY, "07:30:00", "103"), load("2030-04-01", "06:00:00", "103"), load("2030-04-03", "05:00:00", "103")];

  it("is today's earliest load without a ticket", () => {
    expect(nextLoad(day, TODAY)?.load.start_time).toBe("07:30:00");
    expect(nextLoad([load(TODAY, "07:30:00", "103", 1), load(TODAY, "09:00:00", "101")], TODAY)?.truck).toBe("101");
    expect(nextLoad([load(TODAY, "07:30:00", "103", 1)], TODAY)).toBeNull();
    expect(nextLoad([load("2030-04-03", "05:00:00", "103")], TODAY)).toBeNull();
  });

  // Owner 2026-11-28: "Next: 7:30 AM" showed in the evening. A load is done once it has a ticket, the job site was
  // left, or its window is over without the driver on it.
  it("skips loads that are done, and says so when the whole day is done, with tomorrow's first load", () => {
    type L = ReturnType<typeof load> & { load: { end_time?: string }; id: string };
    const timed = (id: string, date: string, start: string, end: string, truck: string, tickets = 0): L => ({ ...load(date, start, truck, tickets), load: { date, start_time: start, end_time: end }, id });
    const morning = timed("a", TODAY, "07:30:00", "08:30:00", "103");
    const noon = timed("b", TODAY, "12:00:00", "13:00:00", "101");
    const evening = timed("c", TODAY, "18:00:00", "19:30:00", "101");
    const tomorrow = timed("d", "2030-04-03", "07:00:00", "08:00:00", "103");
    const all = [morning, noon, evening, tomorrow];
    const place = () => ({ pickup: "North Pit" });
    // At 2 PM: the morning's and noon's windows are over, so the evening load is next.
    expect(nextLoad(all, TODAY, { nowTime: "14:00:00" })?.id).toBe("c");
    // Still on the noon load (arrived, not left the site): it stays next.
    expect(nextLoad(all, TODAY, { nowTime: "14:00:00", started: (a) => a.id === "b" })?.id).toBe("b");
    // Delivered (left the site) without a ticket: it stays next, for its ticket (driver walkthrough 2026-11-29).
    expect(nextLoad(all, TODAY, { nowTime: "20:30:00", delivered: (a) => a.id === "c" })?.id).toBe("c");
    // With its ticket it is done.
    const eveningDone = { ...evening, tickets: [{}] };
    expect(nextLoad([morning, noon, eveningDone], TODAY, { nowTime: "18:30:00" })).toBeNull();
    // At 8 PM nothing is left to do, but three loads never started and have no ticket: never "All loads done".
    expect(dayLine(all, TODAY, { nowTime: "20:00:00" }, place)).toMatchObject({ text: "No more loads planned today · 3 loads without a ticket · Tomorrow: 7:00 AM · Pick up at North Pit · Truck 103", allDone: false, withoutTicket: 3, load: null, step: null });
    expect(dayLine([morning], TODAY, { nowTime: "20:00:00" }, place)?.text).toBe("No more loads planned today · 1 load without a ticket");
    expect(dayLine([morning], TODAY, { nowTime: "20:00:00" }, place, "BOL")?.text).toBe("No more loads planned today · 1 load without a BOL");
    // Every load has its ticket: all done, with tomorrow's first load.
    const ticketed = [morning, noon, evening].map((l) => ({ ...l, tickets: [{}] }));
    expect(dayLine([...ticketed, tomorrow], TODAY, { nowTime: "20:00:00" }, place)).toMatchObject({ text: "All loads done for today · Tomorrow: 7:00 AM · Pick up at North Pit · Truck 103", allDone: true, withoutTicket: 0, load: null });
    expect(dayLine([{ ...morning, tickets: [{}] }], TODAY, { nowTime: "20:00:00" }, place)?.text).toBe("All loads done for today");
    expect(dayLine(all, TODAY, { nowTime: "07:00:00" }, place)?.text).toBe("Next: 7:30 AM · Pick up at North Pit · Truck 103");
    // No loads today: no line (the figures say so).
    expect(dayLine([tomorrow], TODAY, { nowTime: "07:00:00" }, place)).toBeNull();
    // An overnight window (ends after midnight) is not over in the evening.
    expect(nextLoad([timed("n", TODAY, "22:00:00", "02:00:00", "101")], TODAY, { nowTime: "23:00:00" })?.id).toBe("n");
  });

  // Driver walkthrough 2026-11-29: after leaving the pickup and then the site, "Next" still said "Pick up at …".
  it("follows the driver's progress: pick up, then deliver to the site, then enter the ticket", () => {
    type L = ReturnType<typeof load> & { load: { end_time?: string }; id: string };
    const one: L = { ...load(TODAY, "10:25:00", "101"), load: { date: TODAY, start_time: "10:25:00", end_time: "11:50:00" }, id: "x" };
    const later: L = { ...load(TODAY, "13:00:00", "103"), load: { date: TODAY, start_time: "13:00:00", end_time: "14:00:00" }, id: "y" };
    const place = (a: L) => ({ pickup: "North Pit", site: a.id === "x" ? "4th St water main" : "Cedar Ridge" });
    const at = (p: LoadProgress<L>) => dayLine([one, later], TODAY, { nowTime: "10:40:00", ...p }, place);
    expect(nextStep(one)).toBe("pickup");
    expect(at({})).toMatchObject({ text: "Next: 10:25 AM · Pick up at North Pit · Truck 101", step: "pickup" });
    expect(at({ started: (a) => a.id === "x" })?.text).toBe("Next: 10:25 AM · Pick up at North Pit · Truck 101");
    const leftPit = { started: (a: L) => a.id === "x", leftPickup: (a: L) => a.id === "x" };
    expect(at(leftPit)).toMatchObject({ text: "Next: 10:25 AM · Deliver to 4th St water main · Truck 101", step: "deliver" });
    const leftSite = { ...leftPit, delivered: (a: L) => a.id === "x" };
    expect(at(leftSite)).toMatchObject({ text: "Next: 10:25 AM · Enter the ticket · Truck 101", step: "ticket", load: one });
    // Long after its window: the delivered load still waits for its ticket before the next load.
    expect(dayLine([one, later], TODAY, { nowTime: "12:30:00", ...leftSite }, place)?.load?.id).toBe("x");
    expect(dayLine([one, later], TODAY, { nowTime: "10:40:00", ...leftSite }, place, "BOL")?.text).toBe("Next: 10:25 AM · Enter the BOL · Truck 101");
    // Its ticket is in: the next load, from its pickup.
    expect(dayLine([{ ...one, tickets: [{}] }, later], TODAY, { nowTime: "10:40:00", ...leftSite }, place)?.text).toBe("Next: 1:00 PM · Pick up at North Pit · Truck 103");
  });

  it("reads as one plain line, with the pickup when known", () => {
    expect(nextLoadLine(load(TODAY, "07:30:00", "103"), { pickup: "River Gravel Pit", site: "4th St" })).toBe("Next: 7:30 AM · Pick up at River Gravel Pit · Truck 103");
    expect(nextLoadLine(load(TODAY, "13:00:00", null), { site: "4th St" })).toBe("Next: 1:00 PM · Deliver to 4th St");
    expect(nextLoadLine(load(TODAY, "07:30:00", "103"), { pickup: "River Gravel Pit", site: "4th St" }, "Next", "deliver")).toBe("Next: 7:30 AM · Deliver to 4th St · Truck 103");
    expect(nextLoadLine(load(TODAY, "07:30:00", "103"), { pickup: "River Gravel Pit", site: "4th St" }, "Next", "ticket")).toBe("Next: 7:30 AM · Enter the ticket · Truck 103");
  });

  it("lists today's trucks in load order, once each", () => {
    expect(todaysTrucks([...day, load(TODAY, "10:00:00", "103")], TODAY)).toEqual(["103", "101"]);
  });
});

describe("trucks not to drive", () => {
  const trucks = [{ id: "t1", unit: "101" }, { id: "t3", unit: "103" }];

  it("a safety defect on today's latest inspection of the truck", () => {
    const out = restrictedTrucks({ trucks, inspections: [{ truck_id: "t3", safety_defect: true, created_at: "2030-04-02T12:00:00Z" }, { truck_id: "t1", safety_defect: false, created_at: "2030-04-02T12:00:00Z" }] });
    expect([...out]).toEqual(["103"]);
    // A later inspection without a safety defect decides.
    expect(restrictedTrucks({ trucks, inspections: [{ truck_id: "t3", safety_defect: true, created_at: "2030-04-02T06:00:00Z" }, { truck_id: "t3", safety_defect: false, created_at: "2030-04-02T18:00:00Z" }] }).size).toBe(0);
  });

  it("open safety-critical shop work on the truck, never a trailer, a canceled or finished job", () => {
    const n = { unit_number: "101", safety_critical: true, notice: "scheduled", status: "scheduled" };
    expect([...restrictedTrucks({ trucks, inspections: [], notices: [n] })]).toEqual(["101"]);
    expect(restrictedTrucks({ trucks, inspections: [], notices: [{ ...n, equipment: "trailer" }] }).size).toBe(0);
    expect(restrictedTrucks({ trucks, inspections: [], notices: [{ ...n, notice: "canceled" }] }).size).toBe(0);
    expect(restrictedTrucks({ trucks, inspections: [], notices: [{ ...n, status: "completed" }] }).size).toBe(0);
    expect(restrictedTrucks({ trucks, inspections: [], notices: [{ ...n, safety_critical: false }] }).size).toBe(0);
  });

  it("an inspection of a truck the driver does not have is ignored", () => {
    expect(restrictedTrucks({ trucks, inspections: [{ truck_id: "other", safety_defect: true, created_at: "2030-04-02T12:00:00Z" }] }).size).toBe(0);
  });
});

describe("pre-trip inspections still to do", () => {
  const rows = [{ unit: "101", pre_trip: false }, { unit: "103", pre_trip: true }, { unit: "120", pre_trip: false }];

  it("names the trucks done and still to inspect, among today's trucks", () => {
    const p = preTripProgress(rows, ["103", "101"]);
    expect(p).toEqual({ done: ["103"], left: ["101"] });
    expect(preTripBanner(p)).toBe("Truck 103 done · Truck 101 still to inspect");
  });

  it("drops once every truck needed today is done", () => {
    expect(preTripBanner(preTripProgress(rows, ["103"]))).toBeNull();
  });

  it("without loads today, every truck counts; before any is done it says to do it first", () => {
    expect(preTripBanner(preTripProgress([{ unit: "101", pre_trip: false }], []))).toBe("Pre-trip inspection: do this before you drive (Truck 101)");
  });

  it("the form starts on the next load's truck, then moves on to the next truck still due", () => {
    const trucks = [{ id: "t1", pending: ["pre_trip", "post_trip"] }, { id: "t3", pending: ["pre_trip", "post_trip"] }, { id: "t9", pending: ["pre_trip"] }];
    expect(pickInspectionTruck(trucks, "t3", ["t3", "t1"])).toBe("t3");
    const after = [{ id: "t1", pending: ["pre_trip", "post_trip"] }, { id: "t3", pending: ["post_trip"] }, { id: "t9", pending: ["pre_trip"] }];
    expect(pickInspectionTruck(after, "t3", ["t3", "t1"])).toBe("t1");
    // Today's trucks done: back to the next load's truck (its post-trip), not a truck not needed today.
    expect(pickInspectionTruck([{ id: "t3", pending: ["post_trip"] }, { id: "t9", pending: ["pre_trip"] }], "t3", ["t3"])).toBe("t3");
    expect(pickInspectionTruck(trucks)).toBe("t1");
    expect(pickInspectionTruck([])).toBe("");
  });
});

describe("a ticket quantity far above the plan", () => {
  it("asks in plain words when it is more than 3 times the planned quantity", () => {
    expect(implausibleQuantity("152", "ton", { quantity: "15", unit: "ton" })).toBe("152 ton is about 10× the planned 15 ton. Is that right?");
    expect(implausibleQuantity("45", "ton", { quantity: 15, unit: "ton" })).toBeNull();
    expect(implausibleQuantity("46", "cu_yd", { quantity: 15, unit: "cu_yd" })).toBe("46 cu yd is about 3× the planned 15 cu yd. Is that right?");
  });

  it("stays quiet without a plan, with another unit, or with an entry that is not a number", () => {
    expect(implausibleQuantity("152", "ton", { quantity: null, unit: "ton" })).toBeNull();
    expect(implausibleQuantity("152", "load", { quantity: 15, unit: "ton" })).toBeNull();
    expect(implausibleQuantity("abc", "ton", { quantity: 15, unit: "ton" })).toBeNull();
    expect(implausibleQuantity("152", "ton", { quantity: 0, unit: "ton" })).toBeNull();
  });

  it("also asks when it is much less than planned, but only for the load's first ticket (walkthrough 2026-11-30)", () => {
    expect(implausibleQuantity("2.24", "ton", { quantity: "22", unit: "ton" })).toBe("This is much less than the 22 ton planned. Is that right?");
    expect(implausibleQuantity("11", "ton", { quantity: 22, unit: "ton" })).toBeNull(); // half is not "much less"
    expect(implausibleQuantity("2.24", "ton", { quantity: 22, unit: "ton" }, { low: false })).toBeNull(); // trips, or a second ticket
    expect(implausibleQuantity("2.24", "load", { quantity: 22, unit: "ton" })).toBeNull(); // another unit: never compared
  });
});

describe("labels", () => {
  it("Arrived and Leaving say where", () => {
    expect(stopButtonLabel("pickup", "arrive")).toBe("Arrived at pickup");
    expect(stopButtonLabel("pickup", "depart")).toBe("Leaving pickup");
    expect(stopButtonLabel("site", "arrive")).toBe("Arrived at site");
    expect(stopButtonLabel("site", "depart")).toBe("Leaving site");
    expect(stopButtonLabel("stop:00000000-0000-4000-8000-000000000001", "depart")).toBe("Leaving this stop");
  });

  it("a report names the truck or trailer", () => {
    expect(reportEquipmentLabel("103", { truck: "103", trailer: "T7" })).toBe("Truck 103");
    expect(reportEquipmentLabel("T7", { truck: "103", trailer: "T7" })).toBe("Trailer T7");
    expect(reportEquipmentLabel("103", null)).toBe("Unit 103");
  });

  it("only a plain ticket number is carried into the report", () => {
    expect(ticketRef("T-1042")).toBe("T-1042");
    expect(ticketRef(" T-1042 ")).toBe("T-1042");
    expect(ticketRef("<script>")).toBeNull();
    expect(ticketRef("")).toBeNull();
    expect(ticketRef(undefined)).toBeNull();
  });
});

describe("time-off preview", () => {
  const week = { mon_hours: 8, tue_hours: 8, wed_hours: 8, thu_hours: 8, fri_hours: 8, sat_hours: 0, sun_hours: 0 };

  it("adds the scheduled hours of the days (2030-04-01 is a Monday)", () => {
    expect(scheduledHours(week, "2030-04-01", "")).toBe(8);
    expect(scheduledHours(week, "2030-04-01", "2030-04-07")).toBe(40);
    expect(scheduledHours(week, "2030-04-06", "2030-04-06")).toBe(0);
    expect(scheduledHours(week, "2030-04-02", "2030-04-01")).toBeNull();
  });

  it("states where the hours come from", () => {
    expect(scheduleSummary(week)).toBe("8 h on Mon, Tue, Wed, Thu, Fri");
    expect(scheduleSummary({ ...week, sat_hours: "4.00" })).toBe("Mon 8 h, Tue 8 h, Wed 8 h, Thu 8 h, Fri 8 h, Sat 4 h");
    expect(scheduleSummary({ ...week, mon_hours: 0, tue_hours: 0, wed_hours: 0, thu_hours: 0, fri_hours: 0 })).toBeNull();
  });

  it("shows whole or one-decimal hours; a balance never rounds up", () => {
    expect(hoursShort(8)).toBe("8 h");
    expect(hoursShort(52.32)).toBe("52.3 h");
    expect(hoursShort(52.36, true)).toBe("52.3 h");
    expect(usesText(8, 52.32, "Paid time off")).toBe("Uses 8 h of your 52.3 h Paid time off.");
    expect(usesText(60, 52.32, "Paid time off")).toBe("Uses 60 h, but only 52.3 h of your Paid time off are available.");
    expect(usesText(null, 52.32, "Paid time off")).toBeNull();
    expect(hoursBetween("08:00", "12:30")).toBe(4.5);
    expect(hoursBetween("12:00", "08:00")).toBeNull();
  });
});
