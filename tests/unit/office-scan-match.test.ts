import { describe, expect, it } from "vitest";
import { duplicateWarnings, matchOfficeScan, officeScanSummary, truckKey, type ExistingTicket, type OfficeScanLoad } from "@/lib/tickets/office-scan-match";

// SCAN2 "Scan ticket" for owners and the office: Taviron (never the AI) matches a scanned paper ticket to one of the
// company's loads, with its reasons, or asks the person to choose. Fictional records only.

const TODAY = "2026-11-30";
let n = 0;
function load(over: Partial<OfficeScanLoad> = {}): OfficeScanLoad {
  n++;
  return {
    loadId: `l${n}`, loadNumber: n, date: TODAY, start: "08:00:00", end: "10:00:00", orderId: "o1", orderNumber: "ORD-1042", customer: "Sample Builders", project: "North pad",
    baseId: null, truck: `10${n}`, driver: `Driver ${n}`, lines: [{ id: `line${n}`, description: "3/4 Clean Rock", unit_code: "ton" }], planned: { quantity: 22, unit: "ton" },
    pickupId: "pit-a", pickup: "Sample Quarry", tickets: [], perTrip: false, refs: [],
    ...over,
  };
}
const match = (loads: OfficeScanLoad[], facts = {}, extra: { bases?: string[] | null; existing?: ExistingTicket[] } = {}) =>
  matchOfficeScan({ loads, today: TODAY, bases: extra.bases ?? null, facts, existing: extra.existing });

describe("company-wide matching", () => {
  it("a stop reference equal to the ticket number picks that load, with the reason", () => {
    const a = load({ truck: "104" });
    const b = load({ truck: "105", refs: [{ number: "PO-40123", label: "the reference of stop 1 (Sample Quarry)" }] });
    const m = match([a, b], { paper: "po 40123" });
    expect(m.kind).toBe("pick");
    expect(m.pick?.load.loadId).toBe(b.loadId);
    expect(m.pick?.why[0]).toContain("The ticket number po 40123 is the reference of stop 1 (Sample Quarry)");
  });

  it("a pad number on a load's stop reference is matched too (pad numbers are digits)", () => {
    const a = load({ refs: [{ number: "1001", label: "the reference of stop 2 (North pad)" }] });
    const b = load();
    expect(match([a, b], { pad: "1001" }).pick?.load.loadId).toBe(a.loadId);
  });

  it("the truck on the ticket picks its load across every driver and truck", () => {
    const loads = [load({ truck: "103" }), load({ truck: "104" }), load({ truck: "T-27" })];
    const m = match(loads, { truck: "Truck 104", paper: "40123" });
    expect(m.kind).toBe("pick");
    expect(m.pick?.load.truck).toBe("104");
    expect(m.pick?.why.join(" ")).toContain("Truck 104 on the ticket is this load's truck (Driver");
    expect(match(loads, { truck: "t27" }).pick?.load.truck).toBe("T-27");
    expect(truckKey("Truck 104")).toBe("104");
    expect(truckKey("#104")).toBe("104");
  });

  it("truck plus time: the same truck twice today, the typed delivery time decides", () => {
    const early = load({ truck: "104", start: "07:00:00", end: "08:00:00" });
    const late = load({ truck: "104", start: "13:00:00", end: "14:00:00" });
    const m = match([early, late, load({ truck: "105" })], { truck: "104", time: "13:40" });
    expect(m.kind).toBe("pick");
    expect(m.pick?.load.loadId).toBe(late.loadId);
    expect(m.pick?.why.join(" ")).toContain("Delivered at 1:40 PM, within this load's planned 1:00 PM to 2:00 PM");
  });

  it("the same truck twice and no time: never a silent guess, a short ranked list", () => {
    const a = load({ truck: "104", start: "07:00:00" });
    const b = load({ truck: "104", start: "13:00:00" });
    const m = match([a, b, load({ truck: "105" })], { truck: "104" });
    expect(m.kind).toBe("choose");
    expect(m.pick).toBeNull();
    expect(m.candidates.slice(0, 2).map((c) => c.load.loadId).sort()).toEqual([a.loadId, b.loadId].sort());
    expect(m.message).toContain("More than one load could be this ticket");
    // The short list shows the two that fit first; the other truck's load is one tap away.
    expect(m.shortList).toBe(2);
  });

  it("nothing on the ticket identifies the load: the person chooses, and is told what helps", () => {
    const m = match([load(), load()], { paper: "", material: "3/4 Clean Rock" });
    expect(m.kind).toBe("choose");
    expect(m.message).toContain("Type the truck number");
  });

  it("the only load waiting, with nothing against it, is picked and says so; a contradiction asks instead", () => {
    const only = match([load()], {});
    expect(only.kind).toBe("pick");
    expect(only.pick?.why.at(-1)).toBe("It is the only load today still waiting for its ticket.");
    const other = match([load({ truck: "104" })], { truck: "999" });
    expect(other.kind).toBe("choose");
    expect(other.candidates[0].warnings[0]).toBe("The ticket shows truck 999; this load is on truck 104.");
  });

  it("date and pickup: the day the ticket shows, and the pit's own file", () => {
    const yesterday = load({ date: "2026-11-29", truck: "104" });
    const today = load({ truck: "104" });
    const m = match([yesterday, today], { truck: "104", date: "2026-11-29" });
    expect(m.pick?.load.loadId).toBe(yesterday.loadId);
    expect(m.pick?.why.join(" ")).toContain("The ticket is dated Nov 29, 2026, this load's day.");
    // A day that is neither today nor the ticket's day is not searched.
    expect(match([load({ date: "2026-11-27" })], {}).kind).toBe("none");
    const atA = load({ truck: "104", pickupId: "pit-a" });
    const atB = load({ truck: "104", pickupId: "pit-b", pickup: "Other Pit" });
    const p = match([atA, atB], { truck: "104", pit: { locationId: "pit-b", name: "Other Pit" } });
    expect(p.kind).toBe("pick");
    expect(p.pick?.load.loadId).toBe(atB.loadId);
  });

  it("material picks the order line and counts as evidence; another material is a warning", () => {
    const two = load({ truck: "104", lines: [{ id: "x", description: "Fill Dirt", unit_code: "load" }, { id: "y", description: "3/4 Clean Rock", unit_code: "ton" }] });
    const m = match([two, load({ truck: "105" })], { truck: "104", material: "3/4 clean rock" });
    expect(m.pick?.lineId).toBe("y");
    const wrong = match([load({ truck: "104" }), load({ truck: "105" })], { truck: "104", material: "Sand" });
    expect(wrong.candidates[0].warnings[0]).toContain("The ticket shows Sand; this order carries 3/4 Clean Rock.");
  });

  it("loads that already have a ticket are left out; a truck-day job stays in (one ticket per trip)", () => {
    const done = load({ truck: "104", tickets: [{ id: "t1", number: "T-001" }] });
    const open = load({ truck: "105" });
    const m = match([done, open], { truck: "104" });
    expect(m.candidates.map((c) => c.load.loadId)).toEqual([open.loadId]);
    expect(m.kind).toBe("choose");
    const trips = load({ truck: "104", perTrip: true, tickets: [{ id: "t2", number: "T-002" }] });
    expect(match([trips, open], { truck: "104" }).pick?.load.loadId).toBe(trips.loadId);
  });

  it("a number already on a live ticket is a possible second copy: warned, whatever load is picked", () => {
    const existing: ExistingTicket[] = [
      { id: "t1", number: "T-000123", paper: "SC 40123", pad: null, where: "ORD-1042 load 1 for Sample Builders" },
      { id: "t2", number: "T-000124", paper: null, pad: "1001", where: "ORD-1042 load 2 for Sample Builders" },
    ];
    const m = match([load({ truck: "104" }), load({ truck: "105" })], { paper: "sc-40123", truck: "104" }, { existing });
    expect(m.kind).toBe("pick");
    expect(m.duplicates).toHaveLength(1);
    expect(m.duplicates[0].message).toBe("Paper ticket sc-40123 is already on ticket T-000123 (ORD-1042 load 1 for Sample Builders). This may be a second copy of the same ticket.");
    expect(duplicateWarnings({ pad: "1001" }, existing)[0].message).toContain("Pad ticket 1001 is already on ticket T-000124");
    expect(duplicateWarnings({ paper: "T-000123" }, existing)[0].message).toContain("Taviron's own ticket T-000123");
    expect(duplicateWarnings({ paper: "40124" }, existing)).toHaveLength(0);
  });

  it("dispatch bases: a base-limited person's loads only (records without a base stay visible)", () => {
    const north = load({ baseId: "north", truck: "104" });
    const south = load({ baseId: "south", truck: "104" });
    const none = load({ baseId: null, truck: "200" });
    const m = match([north, south, none], { truck: "104" }, { bases: ["north"] });
    expect(m.candidates.map((c) => c.load.loadId).sort()).toEqual([north.loadId, none.loadId].sort());
    expect(m.pick?.load.loadId).toBe(north.loadId);
    // Unrestricted: both trucks 104 fit, so the person chooses.
    expect(match([north, south, none], { truck: "104" }).kind).toBe("choose");
  });

  it("nothing waiting: says what to do", () => {
    const m = match([], { date: "2026-11-28" });
    expect(m.kind).toBe("none");
    expect(m.message).toBe("No load today or on Nov 28, 2026 is waiting for a ticket. Check the date on the ticket, or enter it from the load on the Tickets page.");
  });

  it("the summary line", () => {
    expect(officeScanSummary({ truck: "104", loadNumber: 3, customer: "Sample Builders", quantity: "22.4", unitLabel: "t", ticketNumber: "40123" })).toBe("Truck 104 · Load 3 for Sample Builders · 22.4 t · ticket 40123");
    expect(officeScanSummary({ truck: null, loadNumber: 3, customer: null, quantity: "", ticketNumber: "" })).toBe("Load 3");
  });
});
