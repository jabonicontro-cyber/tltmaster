// Learned trip times (CYC1): labels say "estimate" and the number of trips, nothing shows under 5 trips, loads a day
// come from the order's delivery hours or a stated 10-hour day, and the running-late setting is 10 to 180 minutes.
import { describe, expect, it } from "vitest";
import { durationLabel, estimateLabel, expectedBackTime, fromRow, loadsPerDay, loadsPerDayLabel, notEnoughLabel, partsLine, tripSentence, validLateMinutes } from "@/lib/dispatch/trip-times";

const row = (over: Partial<Parameters<typeof fromRow>[0]> = {}): Parameters<typeof fromRow>[0] => ({
  pit_id: "p", pit_name: "Kessler Quarry", site_key: "s", site_name: "Cedar Ridge", trips: 12,
  load_trips: 12, load_minutes: 15, drive_out_trips: 12, drive_out_minutes: 30, unload_trips: 11, unload_minutes: 20,
  drive_back_trips: 9, drive_back_minutes: 35, round_trip_minutes: 100, round_trip_trips: 9, ...over,
});

describe("trip times", () => {
  it("formats durations and labels every figure as an estimate with its trips", () => {
    expect(durationLabel(35)).toBe("35 min");
    expect(durationLabel(60)).toBe("1 h");
    expect(durationLabel(100)).toBe("1 h 40 min");
    expect(durationLabel(null)).toBe("–");
    expect(estimateLabel(12)).toBe("Estimate from 12 trips");
    expect(estimateLabel(1)).toBe("Estimate from 1 trip");
    expect(notEnoughLabel(3)).toBe("Not enough trips yet (3 of 5)");
  });

  it("never shows a part under 5 trips, and no round trip unless all four parts are known", () => {
    const t = fromRow(row({ drive_back_trips: 4, drive_back_minutes: 33, round_trip_minutes: 98 }));
    expect(t.parts.drive_back.minutes).toBeNull(); // even if a figure came back
    expect(t.roundTripMinutes).toBeNull();
    expect(tripSentence(t)).toBe("Trip times from Kessler Quarry: drive back not enough trips yet (4 of 5).");
    expect(tripSentence(fromRow(row({ trips: 3, load_trips: 3, drive_out_trips: 3, unload_trips: 2, drive_back_trips: 1 })))).toBe("Trip times from Kessler Quarry: Not enough trips yet (3 of 5).");
    expect(partsLine(t)).toBe("Loading 15 min · Drive out 30 min · Unloading 20 min · Drive back not enough trips yet");
    expect(tripSentence(fromRow(row({ trips: 0, load_trips: 0, drive_out_trips: 0, unload_trips: 0, drive_back_trips: 0 })))).toBeNull();
    expect(tripSentence(fromRow(row({ pit_name: null })))).toBeNull(); // no pit: nothing is said
    expect(tripSentence(null)).toBeNull();
  });

  it("says the round trip and about how many loads a truck can do", () => {
    const t = fromRow(row());
    expect(tripSentence(t)).toBe("Typical round trip from Kessler Quarry: 1 h 40 min, about 6 loads a day per truck (10-hour day). Estimate from 9 trips.");
    expect(tripSentence(t, { start: "07:00:00", end: "12:00:00" })).toBe("Typical round trip from Kessler Quarry: 1 h 40 min, about 3 loads per truck in the delivery hours. Estimate from 9 trips.");
    expect(loadsPerDay(100)).toEqual({ loads: 6, dayMinutes: 600, fromWindow: false });
    expect(loadsPerDay(700)).toEqual({ loads: 1, dayMinutes: 600, fromWindow: false });
    expect(loadsPerDay(null)).toBeNull();
    expect(loadsPerDay(100, "12:00", "08:00")).toEqual({ loads: 6, dayMinutes: 600, fromWindow: false }); // a window that ends first is ignored
    expect(loadsPerDayLabel({ loads: 1, dayMinutes: 600, fromWindow: false })).toBe("about 1 load a day per truck (10-hour day)");
  });

  it("expects a load back at the pit after one round trip", () => {
    expect(expectedBackTime("07:30:00", 100)).toBe("09:10");
    expect(expectedBackTime("23:00", 100)).toBeNull();
    expect(expectedBackTime(null, 100)).toBeNull();
    expect(expectedBackTime("07:30", null)).toBeNull();
  });

  it("accepts a running-late setting of 10 to 180 whole minutes", () => {
    expect(validLateMinutes("30")).toBe(30);
    expect(validLateMinutes(10)).toBe(10);
    expect(validLateMinutes("180")).toBe(180);
    for (const bad of ["9", "181", "", "2.5", "abc", null, undefined]) expect(validLateMinutes(bad)).toBeNull();
  });
});
