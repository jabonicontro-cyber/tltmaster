import { describe, expect, it } from "vitest";
import { assignmentProblem, reportedUnsafe, truckState, type DayRestrictions } from "@/lib/dispatch/board";
import { vehicleAvailability } from "@/lib/fleet/availability";
import { notReadyText, safetyReportsOf, vehicleReadyOn } from "@/lib/fleet/readiness";
import { buildOutlook } from "@/lib/live/outlook";

// Dispatcher walkthrough 2026-11-29: a truck with an open "not safe to drive" breakdown report showed Free / Available
// everywhere except the assign window. Every page now uses the same rule as the assign window and assign_load
// (private.assignment_eligibility, *_safety_report_open): an unresolved breakdown or inspection report blocks the unit.
const ON = "2026-11-29";
const inService = { active: true, service_status: "in_service", expected_return_date: null };
const breakdown = { id: "R1", equipment: "truck" as const, truck_id: "T1", trailer_id: null, kind: "breakdown" };
const restrictions = (reports: DayRestrictions["reports"]): DayRestrictions => ({ shop: [], reports, documents: [], timeOff: [], shifts: [] });

describe("a truck reported not safe to drive", () => {
  it("picks only unresolved breakdown and inspection reports about that unit", () => {
    const reports = [breakdown, { ...breakdown, id: "R2", kind: "equipment_issue" }, { ...breakdown, id: "R3", truck_id: "T2" }, { ...breakdown, id: "R4", kind: "inspection_issue" }];
    expect(safetyReportsOf("truck", "T1", reports).map((r) => r.id)).toEqual(["R1", "R4"]);
    expect(safetyReportsOf("trailer", "T1", reports)).toEqual([]);
  });

  it("is not ready by the shared readiness rule, on every day until resolved", () => {
    expect(vehicleReadyOn(inService, [], ON, ON, [breakdown])).toMatchObject({ ready: false, reason: "safety_report" });
    expect(vehicleReadyOn(inService, [], "2026-12-05", ON, [{ kind: "inspection_issue" }])).toMatchObject({ ready: false, reason: "safety_report" });
    // An equipment issue is a check-first warning, not a blocker.
    expect(vehicleReadyOn(inService, [], ON, ON, [{ kind: "equipment_issue" }]).ready).toBe(true);
    expect(notReadyText("truck", { reason: "safety_report", workOrder: null })).toMatch(/not safe to drive/);
  });

  it("shows Reported unsafe on the truck page instead of Available", () => {
    const a = vehicleAvailability({ active: true, service_status: "in_service", out_of_service_reason: "", expected_return_date: null }, [], ON, ON, [{ id: "R1", kind: "breakdown" }]);
    expect(a).toMatchObject({ state: "reported_unsafe", label: "Reported unsafe", ready: false, reportId: "R1" });
  });

  it("is flagged on the board's truck list and agrees with the assign window", () => {
    const r = restrictions([breakdown]);
    expect(reportedUnsafe("truck", "T1", r)).toMatchObject({ id: "R1" });
    expect(reportedUnsafe("truck", "T2", r)).toBeNull();
    const truck = { id: "T1", active: true, service_status: "in_service" as const, truck_type: "tandem_axle_dump" as const, weight_capacity: 20, volume_capacity: null, capacity_verified_at: "2026-01-01" };
    const iv = { starts_at: `${ON}T13:00:00Z`, ends_at: `${ON}T14:00:00Z` };
    expect(truckState(truck, iv, [], ON, null, { restrictions: r })).toEqual({ state: "unavailable", reasons: ["truck_safety_report_open"] });
  });

  it("warns on loads already assigned to it", () => {
    const units = { trucks: new Map([["T1", { id: "T1", unit_number: "209", active: true, service_status: "in_service" }]]), trailers: new Map() };
    const p = assignmentProblem({ truck_id: "T1", trailer_id: null }, units, ON, ON, restrictions([breakdown]));
    expect(p).toMatchObject({ kind: "truck", unit: "209", reason: "safety_report", label: "Truck reported not safe to drive, reassign" });
    expect(p!.detail).toMatch(/^Truck 209 has an open breakdown or inspection report.*Reassign this load to a truck that can run\.$/);
    expect(assignmentProblem({ truck_id: "T1", trailer_id: null }, units, ON, ON, restrictions([]))).toBeNull();
  });

  it("counts as a truck that cannot run in the day's figures (Command Center, phone Today)", () => {
    const [day] = buildOutlook({
      days: [ON], today: ON, now: new Date(`${ON}T06:00:00Z`),
      loads: [{ id: "L1", load_date: ON, truck_id: "T1", ends_at: `${ON}T20:00:00Z`, revenue_cents: null }],
      trucks: [{ id: "T1", service_status: "in_service", expected_return_date: null }, { id: "T2", service_status: "in_service", expected_return_date: null }],
      shop: [], drivers: [], timeOff: [], reports: [breakdown],
    });
    expect(day).toMatchObject({ trucksReady: 1, trucksDown: 1, conflicts: 1 });
    expect(day.coverage.L1).toBe("cannot_run");
    expect(day.downReasons.safety_report).toBe(1);
  });
});
