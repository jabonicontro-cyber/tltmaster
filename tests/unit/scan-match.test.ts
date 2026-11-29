import { describe, expect, it } from "vitest";
import { lineFor, matchScan, materialMatches, queuedTaps, scanEnabled, scanSummary, unitFor } from "@/lib/driver/scan-match";
import type { SnapshotLoad } from "@/lib/offline/store";

// SCAN1 "Scan ticket": Taviron (never the AI) picks the load a scanned ticket belongs to, with fixed, explained rules.

const TODAY = "2026-11-28";
const TZ = "America/Chicago";

function load(n: number, over: Partial<SnapshotLoad> = {}): SnapshotLoad {
  return {
    assignmentId: `a${n}`, loadId: `l${n}`, loadNumber: n, date: TODAY, start: "08:00:00", end: "10:00:00",
    orderNumber: "ORD-1042", customer: "Sample Builders", project: "North pad", site: "100 Test Rd", instructions: "",
    truck: "103", trailer: null, canSubmitTicket: true, tickets: [], ticketRefs: [],
    lines: [{ id: `line${n}`, description: "3/4 Clean Rock", unit_code: "ton" }],
    stops: [{ stop: "pickup", arrivedAt: null, departedAt: null }, { stop: "site", arrivedAt: null, departedAt: null }],
    ...over,
  };
}
const at = (hhmm: string) => `${TODAY}T${hhmm}:00-06:00`; // Chicago in late November
const tapped = (pickupIn: string | null, pickupOut: string | null, siteIn: string | null, siteOut: string | null): SnapshotLoad["stops"] => [
  { stop: "pickup", arrivedAt: pickupIn && at(pickupIn), departedAt: pickupOut && at(pickupOut) },
  { stop: "site", arrivedAt: siteIn && at(siteIn), departedAt: siteOut && at(siteOut) },
];
const run = (loads: SnapshotLoad[], extra: Partial<Parameters<typeof matchScan>[0]> = {}) => matchScan({ loads, today: TODAY, timeZone: TZ, nowClock: "11:00", ...extra });

describe("the load in progress", () => {
  it("is picked over a load just left and a planned one, and the reason names the stop and the time", () => {
    const m = run([
      load(1, { stops: tapped("07:00", "07:30", "08:10", "08:40") }),
      load(2, { stops: tapped("10:05", null, null, null) }),
      load(3, { start: "11:00:00", end: "12:00:00" }),
    ]);
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.step).toBe("in_progress");
    expect(m.pick?.why[0]).toBe("You are on this load: you arrived at the pickup at 10:05 AM and have not left yet.");
    expect(m.others.map((o) => o.load.loadNumber)).toEqual([1, 3]);
    expect(m.close).toBe(false);
  });

  // Driver walkthrough 2026-11-29: a load whose ticket is in but whose site was never tapped Left was picked as "you are
  // on this load". A load with a ticket is finished.
  it("a load that already has its ticket is finished, even with its last stop never left", () => {
    const m = run([
      load(1, { stops: tapped("10:05", null, null, null), tickets: ["T-1"], ticketRefs: [{ id: "t1", number: "T-1", paper: null }] }),
      load(2, { start: "10:30:00", end: "11:30:00" }),
    ]);
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.step).toBe("planned");
    expect(m.others[0].step).toBe("has_ticket");
    expect(m.others[0].why[0]).toBe("This load already has ticket T-1.");
    // The only load today, with its ticket: offered, but as a load that already has one (never "in progress").
    const only = run([load(1, { stops: tapped("10:05", null, null, null), tickets: ["T-1"], ticketRefs: [{ id: "t1", number: "T-1", paper: null }] })]);
    expect(only.pick?.step).toBe("has_ticket");
    expect(only.pick?.warnings[0]).toContain("already has ticket T-1");
  });

  it("counts a tap still waiting on the phone (no signal)", () => {
    const m = run([load(1), load(2)], { queued: queuedTaps([{ kind: "stop", status: "waiting", payload: { load: "l2", stop: "pickup", event: "arrive", at: at("10:30") } }]) });
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.step).toBe("in_progress");
  });
});

describe("the load just left", () => {
  it("is picked when nothing is in progress and it has no ticket yet; the reason says when it was left", () => {
    const m = run([
      load(1, { stops: tapped("07:00", "07:30", "08:10", "08:40"), tickets: ["T-1"], ticketRefs: [{ id: "t1", number: "T-1", paper: "39999" }] }),
      load(2, { stops: tapped("09:00", "09:20", "09:55", "10:20") }),
    ]);
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.step).toBe("just_left");
    expect(m.pick?.why[0]).toBe("You left the job site at 10:20 AM and this load has no ticket yet.");
    expect(m.others[0].step).toBe("has_ticket");
    expect(m.others[0].warnings[0]).toContain("already has ticket T-1");
  });

  it("the most recently left one comes first when several were left", () => {
    const m = run([load(1, { stops: tapped("07:00", "07:30", "08:10", "08:40") }), load(2, { stops: tapped("09:00", "09:20", "09:55", "10:20") })]);
    expect(m.pick?.load.loadNumber).toBe(2);
  });

  it("a truck-day job is not passed over for its earlier trips' tickets", () => {
    const m = run([load(1, { perTrip: true, tickets: ["T-1"], ticketRefs: [{ id: "t1", number: "T-1", paper: null }], stops: tapped("09:00", "09:20", "09:55", "10:20") }), load(2)]);
    expect(m.pick?.load.loadNumber).toBe(1);
    expect(m.pick?.warnings).toEqual([]);
  });
});

describe("several loads and no taps", () => {
  it("picks the load planned now, then the closest to now", () => {
    const m = run([load(1, { start: "07:00:00", end: "08:00:00" }), load(2, { start: "10:30:00", end: "11:30:00" }), load(3, { start: "13:00:00", end: "14:00:00" })]);
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.why[0]).toContain("which is now");
    expect(m.others.map((o) => o.load.loadNumber)).toEqual([3, 1]);
    expect(m.close).toBe(false);
  });

  it("flags a pick decided by time alone when two loads are planned for now", () => {
    const m = run([load(1, { start: "10:30:00", end: "11:30:00" }), load(2, { start: "11:00:00", end: "12:00:00" })]);
    expect(m.pick?.load.loadNumber).toBe(1);
    expect(m.close).toBe(true);
  });

  it("the truck on the ticket breaks a tie, and a different truck is a warning", () => {
    const m = run([load(1, { truck: "103" }), load(2, { truck: "T-27" })], { facts: { truck: "T27" } });
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.why).toContain("The truck on the ticket (T27) is this load's truck.");
    expect(m.others[0].warnings).toContain("The ticket shows truck T27; this load is on truck 103.");
  });

  it("the material on the ticket breaks a tie and chooses the order line", () => {
    const m = run([
      load(1, { lines: [{ id: "x", description: "Fill Dirt", unit_code: "load" }] }),
      load(2, { lines: [{ id: "y1", description: "Class 5 Base", unit_code: "ton" }, { id: "y2", description: "3/4 Clean Rock", unit_code: "ton" }] }),
    ], { facts: { material: "3/4 CLEAN ROCK" } });
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.lineId).toBe("y2");
  });
});

describe("a ticket number match", () => {
  it("a known number for the load (a stop reference, TKP1 pad numbers later) beats where the driver is", () => {
    const m = run([
      load(1, { stops: tapped("10:00", null, null, null) }),
      load(2, { refs: [{ number: "SC-40123", label: "the reference of stop 1 (North pit)" }] }),
    ], { facts: { ticketNumber: "sc 40123" } });
    expect(m.pick?.load.loadNumber).toBe(2);
    expect(m.pick?.step).toBe("number");
    expect(m.pick?.why[0]).toBe("The ticket number sc 40123 matches the reference of stop 1 (North pit) on this load.");
  });

  it("a paper number already sent on a load picks that load and warns it may be a second copy", () => {
    const m = run([load(1, { tickets: ["T-9"], ticketRefs: [{ id: "t9", number: "T-9", paper: "40123" }] }), load(2, { stops: tapped("10:00", null, null, null) })], { facts: { ticketNumber: "40123" } });
    expect(m.pick?.load.loadNumber).toBe(1);
    expect(m.pick?.step).toBe("duplicate");
    expect(m.pick?.warnings[0]).toContain("second copy of ticket T-9");
  });
});

describe("no load", () => {
  it("says what to do when no load today takes a ticket", () => {
    const m = run([load(1, { date: "2026-11-27" }), load(2, { canSubmitTicket: false })]);
    expect(m.pick).toBeNull();
    expect(m.none).toContain("no load today that takes a ticket");
    expect(scanEnabled([{ load: { date: "2026-11-27" }, can_submit_ticket: true }], TODAY)).toBe(false);
    expect(scanEnabled([{ load: { date: TODAY }, can_submit_ticket: true }], TODAY)).toBe(true);
  });
});

describe("filling in", () => {
  it("one line is chosen; several need the material", () => {
    expect(lineFor(load(1), null)).toBe("line1");
    expect(lineFor(load(2, { lines: [{ id: "a", description: "Sand", unit_code: "ton" }, { id: "b", description: "Rock", unit_code: "ton" }] }), null)).toBeNull();
    expect(materialMatches("Washed Sand", "Sand, washed")).toBe(true);
    expect(materialMatches(null, "Sand")).toBe(false);
  });

  it("a printed unit is used only when Taviron recognises it; otherwise the order unit", () => {
    const units = [{ code: "ton" }, { code: "cu_yd" }];
    expect(unitFor("TN", { unit_code: "cu_yd" }, units)).toBe("ton");
    expect(unitFor("bags", { unit_code: "cu_yd" }, units)).toBe("cu_yd");
  });

  it("the summary line reads like the owner's example and leaves out what is empty", () => {
    expect(scanSummary({ loadNumber: 3, customer: "Sample Builders", quantity: "22.4", unitLabel: "t", ticketNumber: "40123" })).toBe("Load 3 for Sample Builders · 22.4 t · ticket 40123");
    expect(scanSummary({ loadNumber: 3, customer: null, quantity: "", unitLabel: null, ticketNumber: "" })).toBe("Load 3");
  });
});
