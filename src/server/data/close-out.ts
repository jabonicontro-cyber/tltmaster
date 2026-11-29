import "server-only";
import type { CloseOutGlance, CloseOutState } from "@/lib/close-out";
import { createClient } from "@/server/supabase/server";
import { notInstalled } from "./bases";

// End-of-day close-out (EOD1, migration 20261120026600). Every reader handles a database without the update: the page
// says it needs a database update, and the Command Center shows no row.

const missing = (e: { code?: string } | null) => notInstalled(e) || e?.code === "42883";

export type CloseOutLoad =
  | { state: "ok"; data: CloseOutState }
  | { state: "not_installed" }
  | { state: "refused"; message: string };

/** One base's day (the caller's default base when none is given). */
export async function loadCloseOut(day: string | null, baseId: string | null): Promise<CloseOutLoad> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("close_out_state", { p_day: day, p_base: baseId });
  if (error) {
    if (missing(error)) return { state: "not_installed" };
    if (error.code === "42501" || error.code === "P0002" || error.code === "22023") return { state: "refused", message: error.message };
    throw new Error(`The close-out could not be read: ${error.message}`);
  }
  return { state: "ok", data: data as CloseOutState };
}

/** Today's state per base for the Command Center row; null without the permission or before the update. Never throws. */
export async function loadCloseOutGlance(): Promise<CloseOutGlance | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("close_out_glance");
  if (error) return null;
  return (data as CloseOutGlance | null) ?? null;
}

/**
 * The owners' reminder when the set time has passed and a base with work is not closed (once per company and day; the
 * database decides). Run on page open because the hosting plan's scheduled jobs run only once a day. Never throws.
 */
export async function runCloseOutReminder(): Promise<void> {
  const supabase = await createClient();
  await supabase.rpc("close_out_remind_check").then(() => undefined, () => undefined);
}

/** The company's close-out times ("19:00", "17:00" by default), or null before the update. */
export async function loadCloseOutTimes(): Promise<{ remindAt: string; showFrom: string } | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("close_out_settings").select("remind_at, show_from").maybeSingle();
  if (error) return null;
  const row = data as { remind_at: string; show_from: string } | null;
  return { remindAt: (row?.remind_at ?? "19:00").slice(0, 5), showFrom: (row?.show_from ?? "17:00").slice(0, 5) };
}
