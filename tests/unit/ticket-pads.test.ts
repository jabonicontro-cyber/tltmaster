// Printable delivery tickets (TKP1): the pure rules behind blank pads and the printed copy, and their agreement with
// the database (migration 20261120026100).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COPY_FOOTER, PAD_DEFAULT_FIRST, PAD_FIELDS, PAD_FOOTER, PAD_MAX_COUNT, PAD_MAX_START, PAD_PRESETS, PAD_UNITS,
  copyFooterRight, pageCount, padNumbers, padPages, parsePadCount, parsePadStart, rangeLabel, timeOfDay,
} from "@/lib/tickets/pads";
import { initials } from "@/components/tickets/printed-ticket";
import { crossCheck, padCandidate, readingSuggestion, type RecordedTicket, type TicketReading } from "@/lib/ai/ticket-reading";
import { padNumberError } from "@/lib/tickets/pads";
import { REVIEW_REASON_HELP, REVIEW_REASON_LABELS } from "@/lib/tickets/rules";
import { knowsReason } from "@/lib/command-center/rules";

const ROOT = join(__dirname, "..", "..");
const SQL = readFileSync(join(ROOT, "supabase/migrations/20261120026100_printable_tickets.sql"), "utf8");

describe("blank pad numbers", () => {
  it("print two per page, in order, the last page possibly holding one", () => {
    expect(padNumbers(1001, 1005)).toEqual([1001, 1002, 1003, 1004, 1005]);
    expect(padPages(1001, 1005)).toEqual([[1001, 1002], [1003, 1004], [1005]]);
    expect(padPages(7, 7)).toEqual([[7]]);
    expect(pageCount(200)).toBe(100);
    expect(pageCount(1)).toBe(1);
    expect(padNumbers(1001, 1001 + PAD_MAX_COUNT)).toEqual([]); // more than one print can hold
    expect(padNumbers(5, 4)).toEqual([]);
  });

  it("read a typed count from 1 to the limit and nothing else", () => {
    expect(parsePadCount("20")).toEqual({ ok: true, count: 20 });
    expect(parsePadCount(" 200 ")).toEqual({ ok: true, count: 200 });
    for (const bad of ["0", "201", "-3", "2.5", "", "ten", null, "99999"]) expect(parsePadCount(bad).ok).toBe(false);
    for (const n of PAD_PRESETS) expect(parsePadCount(String(n)).ok).toBe(true);
  });

  it("read a starting number with or without separators", () => {
    expect(parsePadStart("48,201")).toEqual({ ok: true, first: 48201 });
    expect(parsePadStart("1")).toEqual({ ok: true, first: 1 });
    expect(parsePadStart(String(PAD_MAX_START + 1)).ok).toBe(false);
    for (const bad of ["0", "A100", "", "12.5"]) expect(parsePadStart(bad).ok).toBe(false);
  });

  it("label a range in plain words", () => {
    expect(rangeLabel(1001, 1100)).toBe("1001 to 1100");
    expect(rangeLabel(1001, 1001)).toBe("1001");
  });

  it("agree with the database's defaults and limits", () => {
    expect(SQL).toMatch(new RegExp(`next_number\\s+bigint not null default ${PAD_DEFAULT_FIRST}`));
    expect(SQL).toContain(`p_count > ${PAD_MAX_COUNT}`);
    expect(SQL).toContain(`last_number - first_number < ${PAD_MAX_COUNT}`);
    expect(SQL).toContain(`p_first > ${PAD_MAX_START}`);
    // Printing is ticket entry; the starting number is a company setting.
    expect(SQL).toMatch(/ticket_pad_reserve[\s\S]*?require_permission\('tickets\.edit'\)/);
    expect(SQL).toMatch(/ticket_pad_set_start[\s\S]*?require_permission\('settings\.manage'\)/);
  });
});

describe("the printed layout (owner-approved mockup)", () => {
  it("has the labelled lines, the unit boxes and the footer the AI ticket reader expects", () => {
    expect(PAD_FIELDS.map((f) => f.label)).toEqual(["Date", "Truck", "Driver", "Customer", "Job site", "Material", "Quantity", "Time in", "Time out"]);
    expect(PAD_UNITS).toEqual(["tons", "yd³", "loads"]);
    expect(PAD_FOOTER).toBe("Photograph this ticket in the Taviron app");
  });

  it("marks a demo company's copy SAMPLE and says where it was printed", () => {
    expect(copyFooterRight(false, "Nov 29, 2026")).toBe(`${COPY_FOOTER} · Nov 29, 2026`);
    expect(copyFooterRight(true, "Nov 29, 2026")).toBe("Printed from Taviron · Nov 29, 2026 · SAMPLE");
  });

  it("prints times in the company's time zone and leaves missing ones empty", () => {
    expect(timeOfDay("2026-11-30T15:42:00Z", "America/Chicago")).toBe("9:42 AM");
    expect(timeOfDay(null, "America/Chicago")).toBe("");
    expect(timeOfDay("not a time", "America/Chicago")).toBe("");
  });

  it("shows initials when the company has no logo", () => {
    expect(initials("Sample Hauling Co.")).toBe("SH");
    expect(initials("Prairie")).toBe("PR");
    expect(initials("")).toBe("T");
  });
});

describe("the pad ticket number (owner decision 2026-11-28: separate fields)", () => {
  const READ: TicketReading = { readable: true, ticket_number: "1042", date: "2026-11-27", material: "Gravel #53", quantity: 22, unit: "tons", gross_weight: null, tare_weight: null, net_weight: null, weight_unit: null, truck: "T-12" };
  const RECORDED: RecordedTicket = { externalReference: "SC-55123", deliveredDate: "2026-11-27", loadDate: "2026-11-27", lineDescription: "Gravel #53", quantity: 22, unitCode: "ton", unitLabel: "Tons", truckUnit: "T-12", otherTicketsWithNumber: [] };
  const numberCheck = (r: TicketReading, t: RecordedTicket) => crossCheck(r, t).find((c) => c.key === "ticket_number")!;

  it("accepts digits only, or nothing", () => {
    expect(padNumberError("")).toBeNull();
    expect(padNumberError(" 1042 ")).toBeNull();
    for (const bad of ["A12", "0", "12.5", "1234567890"]) expect(padNumberError(bad)).not.toBeNull();
    // Printed numbers have no zeros in front: refused with a message that says so (never saved as 1001).
    expect(padNumberError("01001")).toMatch(/no zeros in front/);
  });

  it("is what the reader read when Taviron finds the number in a printed range; otherwise the scale number is", () => {
    expect(padCandidate(" 1 042 ")).toBe(1042);
    expect(padCandidate("No. 1042")).toBeNull();
    expect(padCandidate("SC-204518")).toBeNull();
    // One of our pads, pad number entered: compared with it, not with the scale number.
    expect(numberCheck(READ, { ...RECORDED, readIsPad: true, padNumber: "1042" })).toMatchObject({ label: "Pad ticket #", recorded: "1042", verdict: "matches" });
    // Not entered yet: a difference, so the reviewer is offered the correction with the number filled in.
    expect(numberCheck(READ, { ...RECORDED, readIsPad: true, padNumber: null }).verdict).toBe("differs");
    expect(readingSuggestion(READ, { readIsPad: true })).toEqual({ pad: "1042" });
    // Not a printed range: the usual paper / scale comparison, unchanged.
    expect(numberCheck(READ, RECORDED)).toMatchObject({ label: "Paper ticket #", recorded: "SC-55123", verdict: "differs" });
    expect(readingSuggestion({ ...READ, ticket_number: "SC-55123" }, { readIsPad: false })).toEqual({ scale: "SC-55123" });
    expect(readingSuggestion({ ...READ, ticket_number: null }, { readIsPad: true })).toEqual({});
  });

  it("has plain-word review reasons the Command Center knows", () => {
    for (const code of ["pad_number_not_printed", "duplicate_pad_number"]) {
      expect(REVIEW_REASON_LABELS[code]).toBeTruthy();
      expect(REVIEW_REASON_HELP[code]?.next).toBeTruthy();
      expect(knowsReason(code)).toBe(true);
      expect(SQL).toContain(`'${code}'`);
    }
  });
});
