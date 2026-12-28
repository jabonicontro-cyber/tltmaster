import "server-only";
import { fromRow, LATE_MINUTES, type LateNote, type TripPart, type TripTimes } from "@/lib/dispatch/trip-times";
import { createClient } from "@/server/supabase/server";

// Learned trip times (CYC1, migration 20261120027800), read through the person's session: the database checks
// dispatch.view and the person's bases on every call. Before the migration is installed every reader returns its
// "not installed" value and the pages say so; nothing here ever fails a page.

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202", "PGRST200"]);


/** Learned times for these orders, by order id. Empty without dispatch.view or before the update. */
export async function tripEstimates(orderIds: string[]): Promise<Record<string, TripTimes>> {
  const ids = [...new Set(orderIds)].slice(0, 500);
  if (!ids.length) return {};
  const { data, error } = await (await createClient()).rpc("trip_estimates", { p_orders: ids });
  if (error) {
    if (!MISSING.has(error.code ?? "") && error.code !== "42501") console.error("Trip estimates failed", { code: error.code });
    return {};
  }
  const out: Record<string, TripTimes> = {};
  for (const r of (data ?? []) as Array<Parameters<typeof fromRow>[0] & { order_id: string }>) out[r.order_id] = fromRow(r);
  return out;
}

/** Every pit and job site with recorded trips (Reports → Trip times); null before the update. */
export async function tripTimesList(): Promise<Array<TripTimes & { lastTripAt: string | null }> | null> {
  const { data, error } = await (await createClient()).rpc("trip_times");
  if (error) {
    if (MISSING.has(error.code ?? "")) return null;
    throw new Error(`Could not load trip times: ${error.message}`);
  }
  return ((data ?? []) as Array<Parameters<typeof fromRow>[0] & { last_trip_at: string | null }>).map((r) => ({ ...fromRow(r), lastTripAt: r.last_trip_at }));
}

/** The company's running-late setting (minutes past the usual time); installed false before the update. */
export async function tripTimeSettings(): Promise<{ installed: boolean; lateMinutes: number }> {
  const { data, error } = await (await createClient()).from("trip_time_settings").select("late_minutes").maybeSingle();
  if (error) return { installed: !MISSING.has(error.code ?? ""), lateMinutes: LATE_MINUTES.default };
  return { installed: true, lateMinutes: (data as { late_minutes: number } | null)?.late_minutes ?? LATE_MINUTES.default };
}

/**
 * Run the running-late check for the company (dispatch.view; the database throttles it to every 2 minutes). Never
 * fails the page: errors are logged without details.
 */
export async function runLateCheck(): Promise<void> {
  const { error } = await (await createClient()).rpc("trip_late_check");
  if (error && !MISSING.has(error.code ?? "") && error.code !== "42501") console.error("Running-late check failed", { code: error.code });
}

/** The open running-late notes (not cleared), by load id; for these loads when given. */
export async function openLateNotes(loadIds?: string[]): Promise<Record<string, LateNote[]>> {
  if (loadIds && !loadIds.length) return {};
  let q = (await createClient()).from("trip_late_notes").select("load_id, part, title, usual_minutes, trips, raised_at").is("cleared_at", null).order("raised_at");
  if (loadIds) q = q.in("load_id", loadIds.slice(0, 500));
  const { data, error } = await q;
  if (error) return {};
  const out: Record<string, LateNote[]> = {};
  for (const r of (data ?? []) as Array<{ load_id: string; part: TripPart; title: string; usual_minutes: number; trips: number; raised_at: string }>) {
    (out[r.load_id] ??= []).push({ loadId: r.load_id, part: r.part, title: r.title, usualMinutes: r.usual_minutes, trips: r.trips, raisedAt: r.raised_at });
  }
  return out;
}
