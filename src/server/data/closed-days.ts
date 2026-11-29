import "server-only";
import { cache } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ClosedDay, ClosedDaySuggestion } from "@/lib/closed-days";
import { createClient } from "@/server/supabase/server";
import { notInstalled } from "./bases";

// Closed days (CD1, migration 20261120026200). Every reader handles a database without the update: no closed days,
// and the Settings section says it needs a database update.

type Row = { id: string; day: string; name: string; base_id: string | null; holiday_key: string | null; is_sample: boolean; dispatch_bases: { name: string } | null };

/** The company's closed days from `from` to `to` (inclusive), or null when the database update is not installed. */
export const listClosedDays = cache(async (from: string, to: string): Promise<ClosedDay[] | null> => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("closed_days")
    .select("id, day, name, base_id, holiday_key, is_sample, dispatch_bases(name)")
    .is("removed_at", null)
    .gte("day", from)
    .lte("day", to)
    .order("day")
    .limit(500);
  if (error) {
    if (notInstalled(error)) return null;
    throw new Error(`Closed days could not be read: ${error.message}`);
  }
  return ((data ?? []) as unknown as Row[]).map((r) => ({ id: r.id, day: r.day, name: r.name, base_id: r.base_id, base_name: r.dispatch_bases?.name ?? null, holiday_key: r.holiday_key, is_sample: r.is_sample }));
});

/** Closed days for date pickers and the board: never throws (an unreadable list shows no closures; the database still refuses). */
export async function closedDaysOrEmpty(from: string, to: string): Promise<ClosedDay[]> {
  return (await listClosedDays(from, to).catch(() => null)) ?? [];
}

/** "orderId|day" for every order that keeps its work on a closed day in the range (read with dispatch.view or orders.view). */
export async function closedDayKeeps(supabase: SupabaseClient, orderIds: string[], from: string, to: string): Promise<Set<string>> {
  if (!orderIds.length) return new Set();
  const { data, error } = await supabase.from("closed_day_keeps").select("order_id, day").in("order_id", orderIds).gte("day", from).lte("day", to);
  if (error) return new Set();
  return new Set(((data ?? []) as Array<{ order_id: string; day: string }>).map((k) => `${k.order_id}|${k.day}`));
}

/** The year's suggested holidays (public.closed_day_suggestions), or null when the update is not installed. */
export async function closedDaySuggestions(year: number): Promise<ClosedDaySuggestion[] | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("closed_day_suggestions", { p_year: year });
  if (error) {
    if (notInstalled(error) || error.code === "42883") return null;
    throw new Error(`Holiday suggestions could not be read: ${error.message}`);
  }
  return (data ?? []) as ClosedDaySuggestion[];
}
