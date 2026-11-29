/**
 * Time windows for the signed-in driver's sample day (src/server/demo/samples.ts signedInDriverDay), in minutes since
 * midnight in the company's time zone. Pure, so the shape of the day can be checked at every minute of the day
 * (tests/unit/demo-driver-day.test.ts). `busy` holds the driver's loads today as [start, end] minutes; a window never
 * overlaps one. Each list is tried in order until a crew can take one.
 */
export type Window = [number, number];

/** The driver's day ends at 23:59. */
export const DRIVER_DAY_END = 1439;

const round5 = (m: number) => Math.round(m / 5) * 5;
const freeOf = (busy: Window[]) => (a: number, b: number) => a >= 0 && b <= DRIVER_DAY_END && a < b && busy.every(([x, y]) => b <= x || a >= y);

/**
 * A load under way now (left the pickup, on the way to the site), from 00:20 to 23:50: started at least 5 minutes ago,
 * running at least 20 more minutes, or until the driver's next load or 23:59 when that comes sooner. The longest window first, then
 * shorter ones around now (later in the day the other samples have most trailers out, and a shorter run is often the one
 * a crew can still take).
 */
export function underWayWindows(nowMin: number, busy: Window[]): Window[] {
  if (nowMin < 20 || nowMin > 1430) return [];
  const free = freeOf(busy);
  const prevEnd = Math.max(0, ...busy.filter(([, y]) => y <= nowMin).map(([, y]) => y));
  const later = busy.filter(([x]) => x > nowMin).map(([x]) => x);
  const a = Math.max(round5(nowMin - 40), Math.ceil((prevEnd + 5) / 5) * 5);
  // Up to the driver's next load (5 minutes before it, or right up to it when it starts within a quarter of an hour).
  const next = later.length ? Math.min(...later) : null;
  const bound = next === null ? DRIVER_DAY_END : Math.floor((next - 5) / 5) * 5 >= nowMin + 10 ? Math.floor((next - 5) / 5) * 5 : next;
  const b = Math.min(a + 120, bound, DRIVER_DAY_END);
  // Running at least 20 more minutes, or until the driver's next load or the end of the day when that comes sooner.
  const need = Math.min(nowMin + 20, bound, DRIVER_DAY_END);
  if (need < nowMin + 3) return [];
  const out: Window[] = [];
  const candidates: Window[] = [[a, b], [Math.max(a, round5(nowMin - 25)), Math.min(b, round5(nowMin + 45))], [Math.max(a, round5(nowMin - 15)), Math.min(b, need + 5)], [Math.max(a, nowMin - 10), need]];
  for (const [from, to] of candidates) {
    if (from <= nowMin - 5 && to >= need && free(from, to) && !out.some(([x, y]) => x === from && y === to)) out.push([from, to]);
  }
  return out;
}

/** The next load today: an hour, starting at least two hours from now (one Refresh interval), up to four choices. */
export function nextWindows(nowMin: number, busy: Window[]): Window[] {
  const free = freeOf(busy);
  const out: Window[] = [];
  for (let a = round5(nowMin + 130); a + 60 <= DRIVER_DAY_END && out.length < 4; a += 30) if (free(a, a + 60)) out.push([a, a + 60]);
  return out;
}

/** Tomorrow morning's first load, when none fits today. */
export const TOMORROW_WINDOWS: Window[] = [[7 * 60, 8 * 60], [9 * 60, 10 * 60], [13 * 60, 14 * 60]];

/** Delivered earlier today (75 minutes, ended at least 10 minutes ago), from 02:00; up to six choices, latest first. */
export function deliveredWindows(nowMin: number, busy: Window[]): Window[] {
  if (nowMin < 120) return [];
  const free = freeOf(busy);
  const out: Window[] = [];
  for (let b = round5(nowMin - 15); b - 75 >= 0 && out.length < 6; b -= 30) if (b <= nowMin - 10 && free(b - 75, b)) out.push([b - 75, b]);
  return out;
}
