// Closed days for dispatch (CD1, owner decisions 2026-11-28). The database decides (migration 20261120026200: the
// scheduling triggers, keep_closed_day, the Command Center kind closed_day_work); these pure helpers only show the same
// rules where people choose dates, so a refusal is never a surprise. Pure, so it is unit tested without a database.

import { formatDate } from "@/lib/dates";

export interface ClosedDay {
  id: string;
  /** "YYYY-MM-DD", the company's calendar day. */
  day: string;
  name: string;
  /** null = company-wide; otherwise the one dispatch base it applies to. */
  base_id: string | null;
  /** The base's name, when limited to one. */
  base_name?: string | null;
  holiday_key?: string | null;
  is_sample?: boolean;
}

/** A suggested holiday for Settings (public.closed_day_suggestions). */
export interface ClosedDaySuggestion {
  key: string;
  name: string;
  day: string;
  /** The federal weekday off when a fixed-date holiday falls on a weekend (Saturday: the Friday before; Sunday: the Monday after). */
  observed: string | null;
  /** The name of a company-wide closure already on the day, or null. */
  closed: string | null;
  observed_closed: string | null;
}

const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });
const MONTH_DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** "Thu Nov 26", as the database writes it (to_char 'FMDy Mon FMDD'). */
export function shortDay(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  return `${WEEKDAY.format(d)} ${MONTH_DAY.format(d)}`;
}

/** "Closed: Thanksgiving (Thu Nov 26)." The same words as the database's refusal (private.closed_day_message). */
export function closedDayMessage(name: string, day: string): string {
  return `Closed: ${name} (${shortDay(day)}).`;
}

/**
 * The closure that applies to `day` for work at `baseId`: a company-wide one first, else one limited to that base.
 * `baseId` undefined means "any base" (a page without a base, such as Settings): then a base closure counts too.
 */
export function closureOn(days: readonly ClosedDay[], day: string, baseId?: string | null): ClosedDay | null {
  const onDay = days.filter((c) => c.day === day);
  return onDay.find((c) => c.base_id === null)
    ?? onDay.find((c) => (baseId === undefined ? true : c.base_id !== null && c.base_id === baseId))
    ?? null;
}

/** Date → what to show under a date field ("Thanksgiving", or "Thanksgiving at North yard") for one base. */
export function closedDayLabels(days: readonly ClosedDay[], baseId?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of [...new Set(days.map((c) => c.day))]) {
    const c = closureOn(days, d, baseId);
    if (c) out[d] = c.base_id && c.base_name ? `${c.name} at ${c.base_name}` : c.name;
  }
  return out;
}

/** Why Smart Dispatch and Plan the day propose nothing for a load on a closed day (SmartLoad.hold). */
export function closedDayHold(name: string, day: string): string {
  return `${closedDayMessage(name, day)} Move the load to an open day, or keep the day with a reason on the board before assigning a crew.`;
}

/** "Thu Nov 26, 2026" for lists. */
export function closedDayDate(day: string): string {
  return `${WEEKDAY.format(new Date(`${day}T12:00:00Z`))} ${formatDate(day)}`;
}

/** A database refusal for a closed day (hint closed_day), as PostgREST returns it. */
export function isClosedDayError(error: { hint?: string | null } | null | undefined): boolean {
  return error?.hint === "closed_day";
}

/** The suggestions a person can still tick: not already closed (company-wide) on that day. */
export function openSuggestions(list: readonly ClosedDaySuggestion[]): ClosedDaySuggestion[] {
  return list.filter((s) => !s.closed);
}

/** The work a new closed day affects, in one plain line per order ("O-2026-0012 (Lakeshore Paving): loads 1 and 2"). */
export function affectedLine(a: { order_number: string; customer_name?: string | null; load_numbers: number[]; order_dates: boolean }): string {
  const loads = a.load_numbers;
  const what = [
    loads.length === 1 ? `load ${loads[0]}` : loads.length > 1 ? `loads ${loads.slice(0, -1).join(", ")} and ${loads[loads.length - 1]}` : "",
    a.order_dates ? "its scheduled date" : "",
  ].filter(Boolean).join(" and ");
  return `${a.order_number}${a.customer_name ? ` (${a.customer_name})` : ""}${what ? `: ${what}` : ""}`;
}

/**
 * Smart Dispatch and Plan the day never propose a closed day (CD1): each load on a closed day of its order's base, not
 * kept for that order, gets the hold that leaves it to the dispatcher. The hold comes first: a closed day outranks the
 * other reasons. Returns how many loads were held.
 */
export function holdClosedDayLoads<L extends { order_id: string; load_date: string; hold?: string | null }>(
  loads: L[],
  closures: readonly ClosedDay[],
  baseOf: ReadonlyMap<string, string | null>,
  kept: ReadonlySet<string>,
): number {
  let n = 0;
  for (const l of loads) {
    if (kept.has(`${l.order_id}|${l.load_date}`)) continue;
    const c = closureOn(closures, l.load_date, baseOf.get(l.order_id) ?? null);
    if (!c) continue;
    l.hold = closedDayHold(c.name, l.load_date);
    n++;
  }
  return n;
}

/** The six main holidays, ticked by default in Settings (owner decision 2026-11-28); the others start unticked. */
export const DEFAULT_TICKED_HOLIDAYS = ["new_years_day", "memorial_day", "independence_day", "labor_day", "thanksgiving", "christmas_day"] as const;

/**
 * The default ticks for a year's suggestions: the six main holidays still to come and not closed yet. When one falls on
 * a weekend, its observed weekday is ticked instead of the weekend date (owner walkthrough 2026-11-29); the key of an
 * observed day is "<holiday>:observed".
 */
export function defaultTicked(list: readonly ClosedDaySuggestion[], today: string): Set<string> {
  const out = new Set<string>();
  for (const s of list) {
    if (!(DEFAULT_TICKED_HOLIDAYS as readonly string[]).includes(s.key)) continue;
    if (s.observed) {
      if (!s.observed_closed && s.observed >= today) out.add(`${s.key}:observed`);
    } else if (!s.closed && s.day >= today) {
      out.add(s.key);
    }
  }
  return out;
}

/** A suggestion as Settings lists it: `also` names another holiday on its observed day, listed once (not twice). */
export type HolidayRow = ClosedDaySuggestion & { also: string | null };

/**
 * The year's suggestions for Settings: the ones still to come (the day or its observed weekday today or later) and,
 * apart, the ones already past (folded away). A day listed twice, such as Christmas Eve on the Friday that is also
 * Christmas Day's observed day, is listed once: the observed day of the holiday, naming the other.
 */
export function holidayRows(list: readonly ClosedDaySuggestion[], today: string): { upcoming: HolidayRow[]; past: ClosedDaySuggestion[] } {
  const observedOf = new Map<string, string>();
  for (const s of list) if (s.observed && !observedOf.has(s.observed)) observedOf.set(s.observed, s.key);
  const seen = new Set<string>();
  const also = new Map<string, string>();
  const rows: ClosedDaySuggestion[] = [];
  for (const s of list) {
    const owner = observedOf.get(s.day);
    if (owner && owner !== s.key) { also.set(owner, s.name); continue; }
    if (seen.has(`${s.key}|${s.day}`)) continue;
    seen.add(`${s.key}|${s.day}`);
    rows.push(s);
  }
  const upcoming: HolidayRow[] = [];
  const past: ClosedDaySuggestion[] = [];
  for (const s of rows) {
    if (s.day >= today || (s.observed !== null && s.observed >= today)) upcoming.push({ ...s, also: also.get(s.key) ?? null });
    else past.push(s);
  }
  return { upcoming, past };
}
