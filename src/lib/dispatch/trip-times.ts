/**
 * Learned trip times (CYC1, migration 20261120027800; owner decisions 2026-12-28): pure helpers for the numbers the
 * database learns from recorded Arrived / Left times. Every figure is an estimate and is labelled with the number of
 * trips it comes from; under 5 trips nothing is shown (the database returns null). Suggestions only: nothing here
 * assigns, moves or blocks a load.
 */

import { plural } from "@/lib/plural";

/** The four parts of a round trip, in order. */
export const TRIP_PARTS = ["load", "drive_out", "unload", "drive_back"] as const;
export type TripPart = (typeof TRIP_PARTS)[number];

/** Plain words for each part (office staff, no codes). */
export const PART_LABEL: Record<TripPart, string> = { load: "Loading", drive_out: "Drive out", unload: "Unloading", drive_back: "Drive back" };

/** A part is used only from this many real trips (owner 2026-12-28). The database applies the same rule. */
export const MIN_TRIPS = 5;

/** The day a truck works when the order has no delivery hours (an assumption, said on screen). */
export const DEFAULT_DAY_MINUTES = 10 * 60;

/** An open running-late note on a load (trip_late_notes): quiet, never blocking. */
export interface LateNote {
  loadId: string;
  part: TripPart;
  title: string;
  usualMinutes: number;
  trips: number;
  raisedAt: string;
}

/** One pit and job site's learned times, as the database returns them (minutes null under 5 trips). */
export interface TripTimes {
  pitId: string | null;
  pitName: string | null;
  siteKey: string | null;
  siteName: string | null;
  trips: number;
  parts: Record<TripPart, { trips: number; minutes: number | null }>;
  roundTripMinutes: number | null;
  /** The fewest trips among the four parts the round trip adds up. */
  roundTripTrips: number | null;
}

type Row = {
  pit_id: string | null; pit_name: string | null; site_key: string | null; site_name: string | null; trips: number | null;
  load_trips: number | null; load_minutes: number | null; drive_out_trips: number | null; drive_out_minutes: number | null;
  unload_trips: number | null; unload_minutes: number | null; drive_back_trips: number | null; drive_back_minutes: number | null;
  round_trip_minutes: number | null; round_trip_trips: number | null;
};

const num = (v: unknown): number | null => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

/** A database row (trip_times / trip_estimates) as TripTimes. A part under MIN_TRIPS never carries minutes. */
export function fromRow(r: Row): TripTimes {
  const part = (trips: number | null, minutes: number | null) => {
    const n = num(trips) ?? 0;
    return { trips: n, minutes: n >= MIN_TRIPS ? num(minutes) : null };
  };
  const parts = {
    load: part(r.load_trips, r.load_minutes),
    drive_out: part(r.drive_out_trips, r.drive_out_minutes),
    unload: part(r.unload_trips, r.unload_minutes),
    drive_back: part(r.drive_back_trips, r.drive_back_minutes),
  };
  const all = TRIP_PARTS.every((p) => parts[p].minutes !== null);
  return {
    pitId: r.pit_id, pitName: r.pit_name, siteKey: r.site_key, siteName: r.site_name, trips: num(r.trips) ?? 0, parts,
    roundTripMinutes: all ? num(r.round_trip_minutes) : null,
    roundTripTrips: all ? num(r.round_trip_trips) : null,
  };
}

/** "35 min", "1 h", "1 h 40 min"; "–" when missing. */
export function durationLabel(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "–";
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  return m % 60 === 0 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** "Estimate from 12 trips". */
export function estimateLabel(trips: number): string {
  return `Estimate from ${plural(trips, "trip")}`;
}

/** "Not enough trips yet (3 of 5)" for a pair or part below the minimum. */
export function notEnoughLabel(trips: number): string {
  return `Not enough trips yet (${Math.min(trips, MIN_TRIPS)} of ${MIN_TRIPS})`;
}

/** Minutes between two "HH:MM[:SS]" times, or null when either is missing or the end is not after the start. */
function windowMinutes(start: string | null | undefined, end: string | null | undefined): number | null {
  const m = (t: string | null | undefined) => (t && /^\d{2}:\d{2}/.test(t) ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : null);
  const a = m(start);
  const b = m(end);
  return a === null || b === null || b <= a ? null : b - a;
}

/**
 * About how many loads one truck can do in a day on this job: whole round trips in the order's delivery hours, or in a
 * 10-hour day when the order has none (the sentence says which). Null without a learned round trip.
 */
export function loadsPerDay(roundTripMinutes: number | null, windowStart?: string | null, windowEnd?: string | null): { loads: number; dayMinutes: number; fromWindow: boolean } | null {
  if (!roundTripMinutes || roundTripMinutes <= 0) return null;
  const window = windowMinutes(windowStart, windowEnd);
  const dayMinutes = window ?? DEFAULT_DAY_MINUTES;
  return { loads: Math.max(1, Math.floor(dayMinutes / roundTripMinutes)), dayMinutes, fromWindow: window !== null };
}

/** "about 6 loads a day per truck (10-hour day)" / "about 4 loads per truck in the delivery hours". */
export function loadsPerDayLabel(p: { loads: number; dayMinutes: number; fromWindow: boolean }): string {
  return p.fromWindow
    ? `about ${plural(p.loads, "load")} per truck in the delivery hours`
    : `about ${plural(p.loads, "load")} a day per truck (${Math.round(p.dayMinutes / 60)}-hour day)`;
}

/**
 * The one line shown on the board, Plan the day and the order page:
 * "Typical round trip from Kessler Quarry: 1 h 40 min, about 6 loads a day per truck (10-hour day). Estimate from 12 trips."
 * Under 5 trips: "Trip times from Kessler Quarry: not enough trips yet (3 of 5)." Null when nothing is known about the
 * order's pit or job site.
 */
export function tripSentence(t: TripTimes | null | undefined, window?: { start?: string | null; end?: string | null }): string | null {
  if (!t || !t.pitName || !t.siteKey) return null;
  if (t.roundTripMinutes !== null && t.roundTripTrips !== null) {
    const perDay = loadsPerDay(t.roundTripMinutes, window?.start, window?.end);
    return `Typical round trip from ${t.pitName}: ${durationLabel(t.roundTripMinutes)}${perDay ? `, ${loadsPerDayLabel(perDay)}` : ""}. ${estimateLabel(t.roundTripTrips)}.`;
  }
  if (t.trips === 0) return null;
  if (t.trips < MIN_TRIPS) return `Trip times from ${t.pitName}: ${notEnoughLabel(t.trips)}.`;
  // Enough trips, but a part is short (often driving back: the last load of a day has none).
  const short = TRIP_PARTS.filter((p) => t.parts[p].minutes === null);
  return `Trip times from ${t.pitName}: ${short.map((p) => `${PART_LABEL[p].toLowerCase()} ${notEnoughLabel(t.parts[p].trips).toLowerCase()}`).join(", ")}.`;
}

/** "Loading 15 min · Drive out 30 min · Unloading 20 min · Drive back 25 min" (a part under 5 trips reads "not enough trips yet"). */
export function partsLine(t: TripTimes): string {
  return TRIP_PARTS.map((p) => `${PART_LABEL[p]} ${t.parts[p].minutes === null ? "not enough trips yet" : durationLabel(t.parts[p].minutes)}`).join(" · ");
}

/** The running-late setting's bounds (Settings → Dispatch rules; the database checks them too). */
export const LATE_MINUTES = { min: 10, max: 180, default: 30 } as const;

export function validLateMinutes(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isInteger(n) && n >= LATE_MINUTES.min && n <= LATE_MINUTES.max ? n : null;
}

/**
 * A load's expected time back at the pit ("HH:MM"), from its planned start ("HH:MM[:SS]") and the learned round trip:
 * the truck starts loading at the planned start. Null without either, or past midnight.
 */
export function expectedBackTime(startTime: string | null | undefined, roundTripMinutes: number | null): string | null {
  if (!startTime || !/^\d{2}:\d{2}/.test(startTime) || !roundTripMinutes) return null;
  const end = Number(startTime.slice(0, 2)) * 60 + Number(startTime.slice(3, 5)) + roundTripMinutes;
  if (end >= 24 * 60) return null;
  return `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`;
}
