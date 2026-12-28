import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

// Demo assignments go through the same public.assign_load as dispatch. When a sample driver is scheduled off for a
// sample load (20261120003300), the demo uses the same off-shift path a dispatcher would, with a reason that says it
// is a demo sample, so the shift check is never bypassed and the assignment shows as made outside the shift.

export const DEMO_OFF_SHIFT_REASON = "Demo: extra shift for this sample load (fictional)";

// A sample load for the demo's customer on credit hold goes ahead the way a dispatcher's would: with a reason, which the
// database records (financial review L2, 20261120016300). Ignored for a customer not on hold.
export const DEMO_CREDIT_REASON = "Demo: sample load for a customer on credit hold (fictional)";

type Args = { p_load_id: string; p_truck_id: string | null | undefined; p_trailer_id: string | null | undefined; p_driver_id: string | null | undefined; p_note?: string; p_replace_assignment_id?: string | null };

export async function demoAssign(db: SupabaseClient, args: Args): Promise<{ data: unknown; error: { message: string; code?: string; hint?: string } | null }> {
  const first = await withCreditReason(db, "assign_load", args);
  if (first.error?.hint !== "off_shift") return first;
  return withCreditReason(db, "assign_load_off_shift", { ...args, p_note: args.p_note ?? "", p_replace_assignment_id: args.p_replace_assignment_id ?? null, p_reason: DEMO_OFF_SHIFT_REASON });
}

/** Confirms a sample hired-truck offer (B83) with the demo's credit-hold reason, as demoAssign. */
export async function demoConfirmOffer(db: SupabaseClient, offerId: unknown): Promise<{ data: unknown; error: { message: string; code?: string; hint?: string } | null }> {
  return withCreditReason(db, "hauler_offer_confirm", { p_offer: offerId });
}

/** With the credit-hold reason; before 20261120016300 (no such argument, PGRST202) without it, as before. */
async function withCreditReason(db: SupabaseClient, fn: "assign_load" | "assign_load_off_shift" | "hauler_offer_confirm", args: Record<string, unknown>) {
  const key = fn === "hauler_offer_confirm" ? "p_reason" : "p_credit_reason";
  const r = await db.rpc(fn, { ...args, [key]: DEMO_CREDIT_REASON });
  return r.error?.code === "PGRST202" ? db.rpc(fn, args) : r;
}

/** A crew for a sample load: truck, trailer (or none) and driver. */
export type DemoCrew = { truck: string; trailer: string | null; driver: string };

/**
 * What a refused assignment says about the crew it was tried with, so a search can skip combinations that would be
 * refused for the same reason (demo sample speed: one try per busy truck instead of one per driver and trailer).
 * Only reasons that depend on one resource alone are named; anything else is "other" and nothing is skipped for it.
 * Read from the database's own messages (private.check_assignment, private.eligibility_message,
 * private.resource_conflict); a reworded message only makes the search slower, never wrong.
 */
export function crewRefusal(message: string): { truck: boolean; trailer: boolean; pair: boolean; driver: boolean } {
  const out = { truck: false, trailer: false, pair: false, driver: false };
  const m = message.trim();
  // Conflicts are checked truck, then trailer, then driver; the first one found is named.
  if (/ is already assigned to .+ load /.test(m)) {
    if (/^Truck /.test(m)) out.truck = true;
    else if (/^Trailer /.test(m)) out.trailer = true;
    else out.driver = true;
    return out;
  }
  const eligibility = /^Not eligible(?: on [^:]+)?: ([\s\S]*)$/.exec(m);
  if (!eligibility) return out;
  // Each sentence is one blocker of one resource (or of the truck with its trailer).
  for (const s of eligibility[1].split(/(?<=\.)\s+/)) {
    if (/trailer/i.test(s)) out.pair = true; // the trailer, or the truck with this trailer (or with none)
    else if (/hired truck is assigned only through an accepted offer/.test(s) || /^Truck /.test(s) || /\bthis truck\b/.test(s)) out.truck = true;
    else if (/^Driver is inactive\./.test(s) || /^Driver has (approved|approved partial-day|a pending) time.off/.test(s)) out.driver = true;
  }
  return out;
}

/**
 * Assigns a sample load to the first crew the dispatch rules accept, in the order trucks × drivers × trailers (the
 * trailer list may start with null for none), through demoAssign. A preferred crew is tried first. Combinations that
 * would be refused for a reason already seen on this load (crewRefusal) are skipped. Null when nobody can take it.
 */
export async function demoAssignFirstCrew(db: SupabaseClient, loadId: string, pool: { trucks: string[]; drivers: string[]; trailers: Array<string | null> }, opts: { note?: string; prefer?: DemoCrew | null } = {}): Promise<DemoCrew | null> {
  const note = opts.note ?? "";
  const tryCrew = (c: DemoCrew) => demoAssign(db, { p_load_id: loadId, p_truck_id: c.truck, p_trailer_id: c.trailer, p_driver_id: c.driver, p_note: note });
  if (opts.prefer && !(await tryCrew(opts.prefer)).error) return opts.prefer;
  const badTruck = new Set<string>();
  const badTrailer = new Set<string | null>();
  const badPair = new Set<string>();
  const badDriver = new Set<string>();
  for (const truck of pool.trucks) {
    for (const driver of pool.drivers) {
      if (badTruck.has(truck)) break;
      if (badDriver.has(driver)) continue;
      for (const trailer of pool.trailers) {
        if (badTrailer.has(trailer) || badPair.has(`${truck}|${trailer}`)) continue;
        const r = await tryCrew({ truck, trailer, driver });
        if (!r.error) return { truck, trailer, driver };
        const why = crewRefusal(r.error.message ?? "");
        if (why.truck) badTruck.add(truck);
        if (why.trailer) badTrailer.add(trailer);
        if (why.pair) badPair.add(`${truck}|${trailer}`);
        if (why.driver) badDriver.add(driver);
        if (why.truck || why.driver) break;
      }
    }
  }
  return null;
}
