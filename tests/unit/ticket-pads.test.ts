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
