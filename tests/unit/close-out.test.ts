import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLOSE_OUT_KINDS, closeOutRow, fixAction, groupItems, itemDetail, itemTitle, nextStep, noteProblem, notClosedLine,
  type CloseOutGlance, type CloseOutItem,
} from "@/lib/close-out";
import { summaryLines, type DailySummary } from "@/lib/summary/daily";

// End-of-day close-out (EOD1, owner decisions 2026-11-28): the words, fix buttons, next step and the Command Center row.
const SQL = readFileSync(new URL("../../supabase/migrations/20261120026600_close_out.sql", import.meta.url), "utf8");

const item = (over: Partial<CloseOutItem>): CloseOutItem => ({
  key: "no_ticket:l1", kind: "no_ticket", since: null, order_id: "o1", order_number: "ORD-1001", customer_name: "Prairie View (sample)",
  load_id: "l1", load_number: 2, load_date: "2026-11-28", ticket_id: null, ticket_number: null, report_id: null, unit_number: "T-12",
  details: {}, carried_from: null, carried: null, ...over,
});
const all = { ticketsEdit: true, dispatch: true, reports: true };

describe("close-out checklist words", () => {
  it("uses the same five kinds as the database, in the owner's order", () => {
    expect(CLOSE_OUT_KINDS).toEqual(["no_ticket", "ticket_review", "not_released", "breakdown", "no_truck"]);
    for (const k of CLOSE_OUT_KINDS) expect(SQL).toContain(`'${k}:' ||`);
    expect(SQL).toContain("check (kind in ('no_ticket', 'ticket_review', 'not_released', 'breakdown', 'no_truck'))");
  });

  it("names the record in plain words", () => {
    expect(itemTitle(item({}))).toBe("ORD-1001, load 2: planned to have ended, no ticket yet");
    expect(itemTitle(item({ details: { left_site: true } }))).toBe("ORD-1001, load 2: delivered, no ticket yet");
    expect(itemDetail(item({ details: { left_site: true } }))).toBe("Prairie View (sample). Truck T-12. The driver tapped Left at the site.");
    expect(itemTitle(item({ kind: "ticket_review", ticket_number: "T-2026-00012" }))).toBe("Ticket T-2026-00012 (ORD-1001, load 2) is waiting for review");
    expect(itemTitle(item({ kind: "not_released" }))).toBe("Truck T-12 on ORD-1001 has not been released");
    expect(itemDetail(item({ kind: "not_released", details: { start_time: "06:30", driver_name: "Sam Ortiz" } }))).toBe("Prairie View (sample). Driver Sam Ortiz. Started 6:30 AM. Release it so its hours are counted.");
    expect(itemTitle(item({ kind: "breakdown", details: { equipment: "trailer" } }))).toBe("Trailer T-12 broke down");
    expect(itemDetail(item({ kind: "breakdown", details: { description: "Air leak", driver_name: "Sam", status: "acknowledged" } }))).toBe("“Sam: Air leak” Acknowledged, not resolved yet.");
    expect(itemTitle(item({ kind: "no_truck", details: { load_numbers: [3, 4] } }))).toBe("ORD-1001 tomorrow: 2 loads with no truck");
    expect(itemDetail(item({ kind: "no_truck", customer_name: null, details: { load_numbers: [3], first_start: "07:00" } }))).toBe("Load 3. The first starts at 7:00 AM.");
  });

  it("links each line to the screen that fixes it, only where the person can act", () => {
    expect(fixAction(item({}), all)).toEqual({ label: "Enter the ticket", href: "/tickets/new?load=l1" });
    expect(fixAction(item({}), { ...all, ticketsEdit: false })).toEqual({ label: "Open the load", href: "/dispatch?date=2026-11-28&load=l1" });
    expect(fixAction(item({}), { ticketsEdit: false, dispatch: false, reports: false })).toBeNull();
    expect(fixAction(item({ kind: "ticket_review", ticket_id: "t1" }), all)).toEqual({ label: "Review the ticket", href: "/tickets/t1?queue=review" });
    expect(fixAction(item({ kind: "not_released" }), all)?.label).toBe("Release the truck");
    expect(fixAction(item({ kind: "breakdown", report_id: "r1" }), all)).toEqual({ label: "Open the report", href: "/field-reports/r1" });
    expect(fixAction(item({ kind: "breakdown", report_id: "r1" }), { ...all, reports: false })).toBeNull();
    expect(fixAction(item({ kind: "no_truck", load_date: "2026-11-29" }), all)).toEqual({ label: "Assign a truck", href: "/dispatch?date=2026-11-29&load=l1" });
  });

  it("shows the next step and puts carried-over items first", () => {
    const open = item({});
    const carried = item({ key: "breakdown:r1", kind: "breakdown", carried_from: { day: "2026-11-27", note: "Shop Monday", by: "Ana" } });
    expect(nextStep({ open: 2, closed: null, items: [open, carried] }, true)).toBe("Fix or carry over the 2 open items, then close today.");
    expect(nextStep({ open: 0, closed: null, items: [open] }, true)).toBe("Everything left is carried over. Close today to finish.");
    expect(nextStep({ open: 0, closed: null, items: [] }, false)).toBe("Nothing is open. Close the day to finish.");
    expect(nextStep({ open: 1, closed: { by: "Ana", at: "", carried: 0 }, items: [open] }, true)).toBe("1 item came in after the day was closed. Fix it here, or tomorrow.");
    const g = groupItems([open, carried]);
    expect(g.carried.map((i) => i.key)).toEqual(["breakdown:r1"]);
    expect(g.sections.map((s) => [s.kind, s.items.length])).toEqual([["no_ticket", 1], ["ticket_review", 0], ["not_released", 0], ["breakdown", 0], ["no_truck", 0]]);
  });

  it("needs a short note to carry over", () => {
    expect(noteProblem("  ")).toMatch(/Add a short note/);
    expect(noteProblem("ok")).toMatch(/Add a short note/);
    expect(noteProblem("Driver brings it at 7")).toBeNull();
    expect(noteProblem("x".repeat(301))).toMatch(/300 characters/);
  });
});

describe("Command Center row and summary", () => {
  const glance = (over: Partial<CloseOutGlance>): CloseOutGlance => ({ today: "2026-11-28", now_local: "17:30", remind_at: "19:00", show_from: "17:00", bases: [{ id: "b1", name: "Main base", closed: false, open: 3 }], ...over });

  it("shows Close today from the set hour while a base is not closed", () => {
    expect(closeOutRow(null)).toBeNull();
    expect(closeOutRow(glance({ now_local: "16:59" }))).toBeNull();
    expect(closeOutRow(glance({}))).toEqual(expect.objectContaining({ kind: "close_out", label: "Close today", count: 3, urgent: 0, href: "/close-out", example: "3 items to fix or carry over", owner: "Dispatch or ticket review: close by 7:00 PM" }));
    expect(closeOutRow(glance({ now_local: "19:05" }))?.owner).toBe("Dispatch or ticket review: due by 7:00 PM, not closed yet");
    expect(closeOutRow(glance({ bases: [{ id: "b1", name: "Main base", closed: true, open: 0 }] }))).toBeNull();
    expect(closeOutRow(glance({ bases: [{ id: "b1", name: "Main base", closed: false, open: 0 }] }))?.example).toBe("nothing open, ready to close");
    const two = closeOutRow(glance({ bases: [{ id: "b1", name: "Main base", closed: true, open: 0 }, { id: "b2", name: "North yard", closed: false, open: 1 }] }));
    expect(two).toEqual(expect.objectContaining({ count: 1, example: "North yard: 1 item to fix or carry over", href: "/close-out?base=b2" }));
  });

  it("the end-of-day summary says the day was not closed", () => {
    expect(notClosedLine(null)).toBeNull();
    expect(notClosedLine({ bases: 0, not_closed: 0 })).toBeNull();
    expect(notClosedLine({ bases: 1, not_closed: 0 })).toBeNull();
    expect(notClosedLine({ bases: 1, not_closed: 1 })).toBe("The day has not been closed");
    expect(notClosedLine({ bases: 3, not_closed: 2 })).toBe("2 of 3 bases have not closed the day");
    const base: DailySummary = { day: "2026-11-28", loads: 4, delivered: 3, without_truck: 0, missing_tickets: 1, to_review: 0, trucks_down: 0, open_reports: 0, tomorrow_loads: 2, tomorrow_without_truck: 0 };
    expect(summaryLines({ ...base, close_out: { bases: 1, not_closed: 1 } }).at(-1)).toBe("The day has not been closed");
    expect(summaryLines(base).some((l) => /closed/.test(l))).toBe(false);
  });
});
