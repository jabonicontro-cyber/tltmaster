import "server-only";
import { addDays } from "@/lib/dates";
import { allRows } from "@/server/data/all-rows";
import { createClient } from "@/server/supabase/server";
import { DISPATCHABLE } from "./smart-dispatch";

// Shift schedules (migration 20261120003300), read through the person's session: the company's schedules for people who
// plan or see staff, one's own for everyone else (RLS and public.schedule_range). Before the migration the loader says so.

export interface ScheduleDay {
  date: string;
  status: "shift" | "off" | "none";
  start: string | null; // "06:00"
  end: string | null;
  overnight: boolean;
  breakMinutes: number;
  source: "pattern" | "change" | null;
  reason: string;
}
export interface SchedulePerson { employeeId: string; name: string; department: string | null; /** Set when the person drives. */ driverId: string | null; days: ScheduleDay[] }

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202"]);

export async function getScheduleWeek(from: string, days = 7): Promise<{ installed: boolean; people: SchedulePerson[] }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("schedule_range", { p_from: from, p_days: days });
  if (error) {
    if (MISSING.has(error.code ?? "")) return { installed: false, people: [] };
    throw new Error(error.message);
  }
  return { installed: true, people: toPeople(data) };
}

type RangeRow = { employee_id: string; full_name: string; department: string | null; work_date: string; status: ScheduleDay["status"]; start_time: string | null; end_time: string | null; overnight: boolean; break_minutes: number; source: ScheduleDay["source"]; reason: string; driver_id: string | null };

function toPeople(data: unknown): SchedulePerson[] {
  const rows = (data ?? []) as RangeRow[];
  const people = new Map<string, SchedulePerson>();
  for (const r of rows) {
    const p = people.get(r.employee_id) ?? { employeeId: r.employee_id, name: r.full_name, department: r.department, driverId: r.driver_id ?? null, days: [] };
    p.days.push({ date: r.work_date, status: r.status, start: r.start_time?.slice(0, 5) ?? null, end: r.end_time?.slice(0, 5) ?? null, overnight: r.overnight, breakMinutes: r.break_minutes, source: r.source, reason: r.reason ?? "" });
    people.set(r.employee_id, p);
  }
  return [...people.values()];
}

/**
 * The signed-in person's own days (My Day "your shift"): their employee record is the one linked to their login.
 * Null before the schedules update is installed or when the login has no employee record.
 */
export async function getMyShifts(userId: string, from: string, days = 2): Promise<ScheduleDay[] | null> {
  const supabase = await createClient();
  const me = await supabase.from("employees").select("id").eq("user_id", userId).maybeSingle();
  const id = me.data?.id;
  if (me.error || !id) return null;
  // Only the caller's own days (20261120026800, public.my_schedule_range): the company-wide range worked out every
  // person's days first (about 13 s on My Day with 720 people). Before that update, the company-wide range as before.
  const own = await supabase.rpc("my_schedule_range", { p_from: from, p_days: days });
  if (!own.error) return toPeople(own.data).find((p) => p.employeeId === id)?.days ?? null;
  if (!MISSING.has(own.error.code ?? "")) return null;
  const week = await getScheduleWeek(from, days).catch(() => null);
  if (!week?.installed) return null;
  return week.people.find((p) => p.employeeId === id)?.days ?? null;
}

/** Planned loads per day in a range (for the staffing forecast); null when they could not be read. */
export async function plannedLoadsByDay(from: string, to: string): Promise<Record<string, number> | null> {
  const supabase = await createClient();
  const { data, error } = await allRows(() => supabase.from("order_loads").select("load_date, orders!inner(status)").eq("status", "planned")
    .gte("load_date", from).lte("load_date", to).in("orders.status", DISPATCHABLE).order("id"));
  if (error) return null;
  const out: Record<string, number> = {};
  for (const r of (data ?? []) as Array<{ load_date: string }>) out[r.load_date] = (out[r.load_date] ?? 0) + 1;
  return out;
}

/** The Monday of the week containing a date. */
export function weekStart(date: string): string {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return addDays(date, -((day + 6) % 7));
}

export interface CurrentPattern { kind: "weekly" | "rotation"; cycleDays: number; anchor: string; from: string; to: string | null; note: string; days: Array<{ day: number; start: string; end: string; breakMinutes: number }> }

/** Everyone's pattern in effect on a date, by employee, for the pattern editor. */
export async function listPatterns(on: string): Promise<Record<string, CurrentPattern>> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("shift_patterns").select("employee_id, kind, cycle_days, anchor_date, effective_from, effective_to, note, shift_pattern_days(day_index, start_time, end_time, break_minutes)")
    .lte("effective_from", on).or(`effective_to.is.null,effective_to.gte.${on}`);
  if (error) return {};
  const out: Record<string, CurrentPattern> = {};
  for (const p of (data ?? []) as unknown as Array<{ employee_id: string; kind: "weekly" | "rotation"; cycle_days: number; anchor_date: string; effective_from: string; effective_to: string | null; note: string; shift_pattern_days: Array<{ day_index: number; start_time: string; end_time: string; break_minutes: number }> }>) {
    out[p.employee_id] = {
      kind: p.kind, cycleDays: p.cycle_days, anchor: p.anchor_date, from: p.effective_from, to: p.effective_to, note: p.note,
      days: p.shift_pattern_days.map((d) => ({ day: d.day_index, start: d.start_time.slice(0, 5), end: d.end_time.slice(0, 5), breakMinutes: d.break_minutes })).sort((a, b) => a.day - b.day),
    };
  }
  return out;
}
