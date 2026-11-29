// Repeat an order and standing jobs (RO1, owner decisions 2026-11-28; migration 20261120025100). Pure helpers for what
// the pages say and check. The database decides: public.repeat_order, public.save_standing_job and
// public.prepare_standing_jobs (private.standing_week and private.standing_job_days use the same rules as here).

import { addDays, isOperationalDate } from "@/lib/dates";
import { formatTime } from "@/lib/orders/schedule";

/** ISO weekdays: 1 = Monday .. 7 = Sunday. */
export const WEEKDAYS = [
  { value: 1, short: "Mon", long: "Monday" },
  { value: 2, short: "Tue", long: "Tuesday" },
  { value: 3, short: "Wed", long: "Wednesday" },
  { value: 4, short: "Thu", long: "Thursday" },
  { value: 5, short: "Fri", long: "Friday" },
  { value: 6, short: "Sat", long: "Saturday" },
  { value: 7, short: "Sun", long: "Sunday" },
] as const;

/** Owner decision (5): drafts appear on Thursday (company time) unless the company chose another day. */
export const DEFAULT_PREPARE_WEEKDAY = 4;

/** At most this many dates in one Repeat (the database refuses more). */
export const MAX_REPEAT_DATES = 14;

/** ISO weekday (1 = Monday) of a calendar date "YYYY-MM-DD". */
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

export const weekdayName = (n: number): string => WEEKDAYS.find((w) => w.value === n)?.long ?? "Thursday";

/**
 * The Monday of the week whose drafts are prepared now: the week after the latest prepare day up to `today` (company
 * time). With Thursday: Thursday 3 Dec to Wednesday 9 Dec prepare the week of Monday 7 Dec. Same as private.standing_week.
 */
export function standingWeekStart(today: string, prepareWeekday: number = DEFAULT_PREPARE_WEEKDAY): string {
  const last = addDays(today, -((isoWeekday(today) - prepareWeekday + 7) % 7));
  return addDays(last, 8 - isoWeekday(last));
}

/** The next prepare day on or after `today` (for "next week's drafts appear on Thursday, Dec 3"). */
export function nextPrepareDay(today: string, prepareWeekday: number = DEFAULT_PREPARE_WEEKDAY): string {
  return addDays(today, (prepareWeekday - isoWeekday(today) + 7) % 7);
}

export interface StandingPattern {
  name: string;
  weekdays: number[];
  job_type: "loads" | "truck_day";
  loads_per_day: number | null;
  /** "HH:MM" or "HH:MM:SS". */
  start_times: string[];
  start_date: string;
  end_date: string | null;
  paused: boolean;
  skipped_dates: string[];
}

/**
 * The days of the week starting `weekStart` a pattern still needs a draft for: its weekdays, within its first and last
 * day, not skipped, today or later, not prepared already (`prepared`), not a closed day at the copied order's base
 * (`closed`, CD1). Same as private.standing_job_days.
 */
export function standingJobDays(p: StandingPattern, weekStart: string, today: string, prepared: ReadonlySet<string> = new Set(), closed: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(weekStart, i);
    if (!p.weekdays.includes(isoWeekday(d))) continue;
    if (d < p.start_date || (p.end_date && d > p.end_date) || d < today) continue;
    if (p.skipped_dates.includes(d) || prepared.has(d) || closed.has(d)) continue;
    out.push(d);
  }
  return out;
}

/** "Mon, Wed, Fri", "Every weekday", "Every day". */
export function weekdaysLabel(days: readonly number[]): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  if (set.length === 7) return "Every day";
  if (set.join(",") === "1,2,3,4,5") return "Every weekday";
  return set.map((d) => WEEKDAYS.find((w) => w.value === d)?.short ?? "").filter(Boolean).join(", ");
}

/** "3 loads a day, first at 7:00 AM" / "2 trucks at 6:00 AM, 1 truck at 7:30 AM". */
export function planLabel(p: Pick<StandingPattern, "job_type" | "loads_per_day" | "start_times">): string {
  if (p.job_type === "loads") {
    const n = p.loads_per_day ?? 0;
    const first = p.start_times[0] ? `, first at ${formatTime(p.start_times[0])}` : "";
    return `${n} ${n === 1 ? "load" : "loads"} a day${first}`;
  }
  const groups = new Map<string, number>();
  for (const t of [...p.start_times].map((t) => t.slice(0, 5)).sort()) groups.set(t, (groups.get(t) ?? 0) + 1);
  return [...groups].map(([t, n]) => `${n} ${n === 1 ? "truck" : "trucks"} at ${formatTime(t)}`).join(", ");
}

/** "2 trucks at 6:00, 1 at 7:30" rows → one start time per truck, sorted ("06:00", "06:00", "07:30"). */
export function truckStarts(rows: Array<{ trucks: number; time: string }>): string[] {
  return rows.flatMap((r) => (Number.isInteger(r.trucks) && r.trucks > 0 && /^\d{2}:\d{2}$/.test(r.time) ? Array(r.trucks).fill(r.time) : [])).sort();
}

/** One start time per truck → "2 trucks at 6:00" rows, for editing. */
export function truckRows(starts: readonly string[]): Array<{ trucks: number; time: string }> {
  const groups = new Map<string, number>();
  for (const t of [...starts].map((s) => s.slice(0, 5)).sort()) groups.set(t, (groups.get(t) ?? 0) + 1);
  return [...groups].map(([time, trucks]) => ({ trucks, time }));
}

/** The dates of a Repeat, checked before they go to the server: full dates, today or later, at most 14, each once. */
export function repeatDatesProblem(dates: readonly string[], today: string): string | null {
  const filled = dates.map((d) => d.trim()).filter(Boolean);
  if (!filled.length) return "Choose a date for the new order.";
  if (filled.some((d) => !isOperationalDate(d))) return "Enter each date in full, with a 4-digit year.";
  if (filled.some((d) => d < today)) return "Choose today or a later date.";
  if (new Set(filled).size > MAX_REPEAT_DATES) return `Choose at most ${MAX_REPEAT_DATES} dates at once.`;
  return null;
}

/** The Command Center's "Standing jobs to confirm" row: drafts prepared from standing jobs, earliest day first. */
export function standingConfirmRow(drafts: Array<{ order_number: string; customer_name: string | null; standing_job_date: string }> | null): {
  kind: string; label: string; count: number; urgent: number; owner: string; example?: string; href: string;
} | null {
  if (!drafts?.length) return null;
  const first = [...drafts].sort((a, b) => (a.standing_job_date < b.standing_job_date ? -1 : a.standing_job_date > b.standing_job_date ? 1 : 0))[0];
  return {
    kind: "standing_jobs",
    label: "Standing jobs to confirm",
    count: drafts.length,
    urgent: 0,
    // Dispatchers and the office both confirm them (orders.create or orders.edit), so the row names no single role
    // (dispatcher walkthrough 2026-11-29).
    owner: "Dispatch or office: confirm next week's orders; each is then scheduled on its day with its loads",
    example: `${first.order_number}${first.customer_name ? `, ${first.customer_name}` : ""}`,
    href: "/orders/standing/confirm",
  };
}

const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const toHhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/**
 * The per-load quantity of the order a standing job copies: the planned quantity every planned load shares, in one unit.
 * Null when its loads differ, have none, or use different units (nothing is guessed). The same rule as
 * private.standing_line_quantity (20261120027100), which sets the draft's line quantities from it.
 */
export function perLoadQuantity(loads: ReadonlyArray<{ planned_quantity: number | string | null; unit_code: string | null }>): { quantity: string; unit: string } | null {
  if (!loads.length) return null;
  const first = loads[0];
  if (first.planned_quantity === null || first.planned_quantity === "" || !first.unit_code) return null;
  const q = Number(first.planned_quantity);
  if (!Number.isFinite(q) || q <= 0) return null;
  const same = loads.every((l) => l.unit_code === first.unit_code && l.planned_quantity !== null && l.planned_quantity !== "" && Number(l.planned_quantity) === q);
  return same ? { quantity: String(q), unit: first.unit_code } : null;
}

export type StandingDayPlan =
  | { kind: "loads"; loads: Array<{ start: string; end: string; quantity: string | null; unit: string | null }> }
  | { kind: "truck_day"; starts: string[]; end: string };

/**
 * The work a confirmed standing-job order gets on its day (dispatcher walkthrough 2026-11-29: confirmed drafts were left
 * with no loads). Loads a day: that many loads, each at the first-load time (or the order's delivery window, or 7:00 AM)
 * for one hour (the board's default for a new load), with the per-load quantity when it is known. Trucks for the day:
 * one truck per start time, until the order's window end or 5:00 PM (the "Add trucks" default), or an hour after the
 * last start when that is later. Dispatch adjusts the times and assigns trucks on the board, as for any order.
 */
export function standingDayPlan(
  p: Pick<StandingPattern, "job_type" | "loads_per_day" | "start_times">,
  order: { window_start: string | null; window_end: string | null },
  perLoad: { quantity: string; unit: string } | null,
): StandingDayPlan {
  if (p.job_type === "truck_day") {
    const starts = p.start_times.length ? p.start_times.map((t) => t.slice(0, 5)).sort() : ["06:30"];
    const last = toMinutes(starts[starts.length - 1]);
    const wanted = order.window_end ? order.window_end.slice(0, 5) : "17:00";
    const end = toMinutes(wanted) > last ? wanted : toHhmm(Math.min(last + 60, 23 * 60 + 59));
    return { kind: "truck_day", starts, end };
  }
  const start = p.start_times[0]?.slice(0, 5) || order.window_start?.slice(0, 5) || "07:00";
  const end = toHhmm(Math.min(toMinutes(start) + 60, 23 * 60 + 59));
  const n = Math.max(1, p.loads_per_day ?? 1);
  return { kind: "loads", loads: Array.from({ length: n }, () => ({ start, end, quantity: perLoad?.quantity ?? null, unit: perLoad?.unit ?? null })) };
}
