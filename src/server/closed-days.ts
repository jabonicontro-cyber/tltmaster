import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fail } from "@/lib/action-result";
import { isClosedDayError } from "@/lib/closed-days";
import { can, type Access } from "@/lib/permissions";
import { rolesPhrase } from "@/lib/permission-words";
import { dbErrorMessage } from "@/server/errors";
import { rolesWith } from "@/server/permission-holders";

// Closed days (CD1): the override path shared by the dispatch board, the scheduling queue and the order page. The
// database refuses work on a closed day (hint closed_day, the day in `details`); a person with "Schedule on closed
// days" gives a reason, which keeps that order's work on that day (public.keep_closed_day, recorded in the order's
// history), and the same action is tried again. Nothing is kept without a reason, and only for the day refused.

type DbError = { message: string; code?: string; hint?: string | null; details?: string | null };
type Result<T> = { data: T | null; error: DbError | null };

/**
 * Run a scheduling call; when it is refused for a closed day and `reason` is given, keep that day for the order and run
 * it again (an order's start and end and a load can each hit a closed day: at most three keeps).
 */
export async function withClosedDayKeep<T>(supabase: SupabaseClient, orderId: string, reason: string | undefined, run: () => PromiseLike<Result<T>>): Promise<Result<T>> {
  let r = await run();
  for (let i = 0; i < 3 && r.error && isClosedDayError(r.error) && reason && reason.trim().length >= 3; i++) {
    const day = (r.error.details ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) break;
    const kept = await supabase.rpc("keep_closed_day", { p_order_id: orderId, p_day: day, p_reason: reason.trim() });
    if (kept.error) return { data: null, error: kept.error as DbError };
    r = await run();
  }
  return r;
}

/**
 * The refusal shown where the person is looking: the plain message, and either a reason field (they may keep the day)
 * or who can. fieldErrors.closedDay carries the message; closedDayKeep is "yes" when a reason may be given.
 */
export async function closedDayFailure(error: DbError, access: Pick<Access, "permissions">) {
  const message = dbErrorMessage(error);
  if (can(access, "dispatch.closed_days")) return fail(message, { closedDay: message, closedDayKeep: "yes" });
  const who = rolesPhrase(await rolesWith("dispatch.closed_days").catch(() => null));
  const ask = ` People with ${who} can still schedule it, with a reason.`;
  return fail(`${message}${ask}`, { closedDay: `${message}${ask}` });
}
