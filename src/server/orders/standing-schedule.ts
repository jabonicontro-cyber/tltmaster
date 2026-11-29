import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { formatDate } from "@/lib/dates";
import { isClosedDayError } from "@/lib/closed-days";
import { perLoadQuantity, standingDayPlan } from "@/lib/orders/standing-jobs";
import { can, type Access } from "@/lib/permissions";
import { rolesPhrase } from "@/lib/permission-words";
import { closedDayFailure, withClosedDayKeep } from "@/server/closed-days";
import { deliveryLocationMessage, orderHasDeliveryLocation } from "@/server/orders/delivery-location";
import { rolesWith } from "@/server/permission-holders";
import { dbErrorMessage } from "@/server/errors";

/**
 * What happened after a standing-job order was confirmed (dispatcher walkthrough 2026-11-29; the standing-job decision
 * promised drafts ready for dispatch): `done` = scheduled on its day with its loads (or trucks); otherwise `left` says
 * exactly what is still to do and `closedDay` carries the closed-day prompt (as on the board and the order page).
 */
export interface StandingScheduleResult {
  orderId: string;
  done: boolean;
  /** One sentence for the toast or the row. */
  message: string;
  /** What is still to do, when not done. */
  left?: string;
  /** The day is closed: the message, and whether this person may keep it with a reason. */
  closedDay?: { message: string; canKeep: boolean };
}

type OrderRow = {
  id: string; order_number: string; status: string; edit_seq: number; window_start: string | null; window_end: string | null;
  scheduled_start: string | null; scheduling_notes: string | null; standing_job_date: string | null;
  standing_jobs: { job_type: "loads" | "truck_day"; loads_per_day: number | null; start_times: string[]; source_order_id: string } | Array<{ job_type: "loads" | "truck_day"; loads_per_day: number | null; start_times: string[]; source_order_id: string }> | null;
};

/**
 * Schedule a confirmed standing-job order on its day and plan its work from the pattern, through the normal paths:
 * update_order_schedule and set_order_status (orders.schedule), then save_order_load for each load or truck_day_plan /
 * truck_day_slots for trucks (dispatch.edit). Every database check applies (closed days, delivery location, base).
 * Idempotent: an order already scheduled is not scheduled again, and nothing is added when the day already has loads.
 * Null when the order is not a standing-job order (or cannot be read).
 */
export async function scheduleStandingOrder(supabase: SupabaseClient, access: Access, orderId: string, closedDayReason?: string): Promise<StandingScheduleResult | null> {
  const read = await supabase.from("orders")
    .select("id, order_number, status, edit_seq, window_start, window_end, scheduled_start, scheduling_notes, standing_job_date, standing_jobs!orders_standing_job_fk(job_type, loads_per_day, start_times, source_order_id)")
    .eq("id", orderId).maybeSingle();
  if (read.error || !read.data) return null;
  const o = read.data as unknown as OrderRow;
  const job = Array.isArray(o.standing_jobs) ? o.standing_jobs[0] ?? null : o.standing_jobs;
  if (!job || !o.standing_job_date) return null;
  const day = o.standing_job_date;
  const when = formatDate(day);
  const left = (message: string, l: string, closedDay?: StandingScheduleResult["closedDay"]): StandingScheduleResult => ({ orderId, done: false, message, left: l, ...(closedDay ? { closedDay } : {}) });

  // 1. Scheduled on its day (Confirmed -> Scheduled), unless that is already done.
  if (o.status === "confirmed") {
    if (!can(access, "orders.schedule")) {
      const who = rolesPhrase(await rolesWith("orders.schedule").catch(() => null));
      return left(`${o.order_number} confirmed. Not scheduled yet: your role cannot schedule orders.`, `Schedule it for ${when} (people with ${who}: the board's Needs scheduling list).`);
    }
    const where = await orderHasDeliveryLocation(supabase, orderId);
    if (where && !where.has) return left(`${o.order_number} confirmed. Not scheduled yet.`, deliveryLocationMessage(o.order_number).replace(" Nothing was saved.", ""));
    const saved = await withClosedDayKeep(supabase, orderId, closedDayReason, () => supabase.rpc("update_order_schedule", {
      p_order_id: orderId, p_expected_edit_seq: o.edit_seq,
      p_payload: { scheduled_start: day, scheduled_end: null, window_start: o.window_start, window_end: o.window_end, scheduling_notes: o.scheduling_notes ?? "" },
    }));
    if (saved.error && isClosedDayError(saved.error)) {
      const f = await closedDayFailure(saved.error, access);
      const message = f.ok ? "" : f.error;
      return left(`${o.order_number} confirmed. Not scheduled yet: ${when} is a closed day.`, message, { message, canKeep: can(access, "dispatch.closed_days") });
    }
    if (saved.error) return left(`${o.order_number} confirmed. Not scheduled yet.`, `Schedule it for ${when} on the order: ${dbErrorMessage(saved.error)}`);
    const seq = (saved.data as { edit_seq: number }).edit_seq;
    const st = await supabase.rpc("set_order_status", { p_order_id: orderId, p_status: "scheduled", p_note: "Scheduled on its standing-job day when confirmed", p_expected_edit_seq: seq });
    if (st.error) return left(`${o.order_number} confirmed, dated ${when}, but not marked Scheduled.`, `Mark it scheduled on the order: ${dbErrorMessage(st.error)}`);
  } else if (o.status !== "scheduled" && o.status !== "dispatched") {
    return null;
  }

  // 2. Its loads (or trucks) on that day, unless the day already has some.
  const existing = await supabase.from("order_loads").select("id", { count: "exact", head: true }).eq("order_id", orderId).eq("load_date", day).eq("status", "planned");
  if (!existing.error && (existing.count ?? 0) > 0) return { orderId, done: true, message: `${o.order_number} scheduled for ${when}. Its loads are on the board.` };
  const what = job.job_type === "truck_day" ? "trucks" : "loads";
  if (!can(access, "dispatch.edit")) {
    const who = rolesPhrase(await rolesWith("dispatch.edit").catch(() => null));
    return left(`${o.order_number} confirmed and scheduled for ${when}.`, `Its ${what} are not added yet: your role cannot plan loads. People with ${who} add them on the board for ${when}.`);
  }
  const source = job.job_type === "loads"
    ? await supabase.from("order_loads").select("planned_quantity, unit_code").eq("order_id", job.source_order_id).eq("status", "planned")
    : { data: [], error: null };
  const plan = standingDayPlan(job, o, source.error ? null : perLoadQuantity((source.data ?? []) as Array<{ planned_quantity: number | string | null; unit_code: string | null }>));
  const boardLink = `the board for ${when}`;
  if (plan.kind === "truck_day") {
    const varied = new Set(plan.starts).size > 1;
    const r = await withClosedDayKeep(supabase, orderId, closedDayReason, () => (varied
      ? supabase.rpc("truck_day_slots", { p_order: orderId, p_date: day, p_starts: plan.starts, p_end: plan.end, p_note: "" })
      : supabase.rpc("truck_day_plan", { p_order: orderId, p_date: day, p_trucks: plan.starts.length, p_start: plan.starts[0], p_end: plan.end, p_note: "" })));
    if (r.error) return left(`${o.order_number} confirmed and scheduled for ${when}.`, `Its trucks were not added: ${dbErrorMessage(r.error)} Add them on ${boardLink}.`);
    const n = plan.starts.length;
    return { orderId, done: true, message: `${o.order_number} confirmed and scheduled for ${when} with ${n} ${n === 1 ? "truck" : "trucks"}. Assign each on the board.` };
  }
  let made = 0;
  for (const l of plan.loads) {
    const r = await withClosedDayKeep(supabase, orderId, closedDayReason, () => supabase.rpc("save_order_load", {
      p_payload: { load_id: null, order_id: orderId, load_date: day, start_time: l.start, end_time: l.end, planned_quantity: l.quantity, unit_code: l.unit, notes: "" },
    }));
    if (r.error) {
      return left(`${o.order_number} confirmed and scheduled for ${when}, with ${made} of ${plan.loads.length} loads.`, `The other loads were not added: ${dbErrorMessage(r.error)} Add them on ${boardLink}.`);
    }
    made++;
  }
  return { orderId, done: true, message: `${o.order_number} confirmed and scheduled for ${when} with ${made} ${made === 1 ? "load" : "loads"}. Assign trucks on the board.` };
}
