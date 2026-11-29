import { describe, expect, it } from "vitest";
import { deliveredWindows, DRIVER_DAY_END, nextWindows, TOMORROW_WINDOWS, underWayWindows, type Window } from "@/lib/demo/driver-day";

// The signed-in driver's sample day (MOB1, samples.ts signedInDriverDay) at every minute of the day: one load under way
// (00:20 to 23:50), one still to come (today, or tomorrow morning), one delivered earlier (from 02:00). The DB test
// (tests/db/demo-samples.test.ts) checks the same at the hour it runs; this checks the windows at all of them.
const overlaps = ([a, b]: Window, busy: Window[]) => busy.some(([x, y]) => a < y && x < b);

describe("signed-in driver day windows", () => {
  it("has a load under way from 00:20 to 23:50 that started 5 minutes ago and runs 20 more (9 at 23:50), inside the day", () => {
    for (let m = 0; m <= DRIVER_DAY_END; m++) {
      const w = underWayWindows(m, []);
      if (m < 20 || m > 1430) {
        expect(w, `minute ${m}`).toEqual([]);
        continue;
      }
      expect(w.length, `minute ${m}`).toBeGreaterThan(0);
      for (const [a, b] of w) {
        expect(a, `minute ${m}`).toBeLessThanOrEqual(m - 5);
        expect(a).toBeGreaterThanOrEqual(0);
        expect(b, `minute ${m}`).toBeGreaterThanOrEqual(Math.min(m + 20, DRIVER_DAY_END));
        expect(b).toBeLessThanOrEqual(DRIVER_DAY_END);
      }
      // More than one window to try when the longest one finds no crew.
      if (m >= 40 && m <= 1410) expect(w.length, `minute ${m}`).toBeGreaterThan(1);
    }
  });

  it("never overlaps the driver's own loads, and offers none when a load blocks now", () => {
    const busy: Window[] = [[600, 660], [700, 760]];
    for (let m = 20; m <= 1430; m++) for (const w of underWayWindows(m, busy)) expect(overlaps(w, busy), `minute ${m}`).toBe(false);
    expect(underWayWindows(630, busy)).toEqual([]);
  });

  it("runs up to the driver's next load when it starts soon (a 5 PM load booked for them, 4:45 PM)", () => {
    for (let gap = 3; gap <= 60; gap++) {
      const m = 1005;
      const busy: Window[] = [[m + gap, m + gap + 180]];
      const w = underWayWindows(m, busy);
      expect(w.length, `next load in ${gap} min`).toBeGreaterThan(0);
      for (const win of w) {
        expect(overlaps(win, busy)).toBe(false);
        // Still under way when the run ends: 20 more minutes, at least 10 when the next load allows, else up to it.
        expect(win[1], `next load in ${gap} min`).toBeGreaterThanOrEqual(Math.min(m + 20, gap >= 15 ? m + 10 : m + gap));
      }
    }
  });

  it("has a load still to come today until about 21:30, else tomorrow morning", () => {
    for (let m = 0; m <= DRIVER_DAY_END; m++) {
      const w = nextWindows(m, []);
      for (const [a, b] of w) {
        expect(a, `minute ${m}`).toBeGreaterThan(m + 120);
        expect(b).toBeLessThanOrEqual(DRIVER_DAY_END);
      }
      if (m <= 1240) expect(w.length, `minute ${m}`).toBeGreaterThan(0);
    }
    expect(TOMORROW_WINDOWS.length).toBeGreaterThan(0);
  });

  it("has a delivered load from 02:00 that ended at least 10 minutes ago, after the load under way", () => {
    for (let m = 0; m <= DRIVER_DAY_END; m++) {
      const under = underWayWindows(m, [])[0];
      const busy: Window[] = under ? [under] : [];
      const w = deliveredWindows(m, busy);
      if (m < 120) {
        expect(w, `minute ${m}`).toEqual([]);
        continue;
      }
      expect(w.length, `minute ${m}`).toBeGreaterThan(0);
      for (const [a, b] of w) {
        expect(a).toBeGreaterThanOrEqual(0);
        expect(b, `minute ${m}`).toBeLessThanOrEqual(m - 10);
        expect(overlaps([a, b], busy), `minute ${m}`).toBe(false);
      }
    }
  });
});
