"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { padCandidate } from "@/lib/ai/ticket-reading";
import { isIsoDate } from "@/lib/dates";
import { matchOfficeScan, type OfficeScanMatch } from "@/lib/tickets/office-scan-match";
import { assertPermission } from "@/server/auth";
import { isPrintedPadNumber, officeScanData } from "@/server/data/office-scan";
import type { UnitRow } from "@/server/data/types";
import { dbErrorMessage, guard, validationFailure } from "@/server/errors";
import { createClient } from "@/server/supabase/server";
import { submitAssignedTicket } from "./actions";

// SCAN2 "Scan ticket" for owners and the office (owner 2026-11-29). Two steps, both tickets.edit on the server:
// 1. findScanLoad: Taviron's match for what the ticket shows (read by AI or typed), across the company's loads at the
//    person's dispatch bases. Read only, deterministic (src/lib/tickets/office-scan-match.ts); the AI never names a load.
// 2. saveScannedTicket: the person's Confirm. Saved through the normal office ticket entry (submitAssignedTicket, then the
//    database's submit_delivery_ticket checks tickets.edit, the company, the bases and duplicates), with the truck,
//    trailer and driver of the load's own assignment. The photo is then attached through the normal ticket scan upload.

const optionalText = (max: number) => z.string().trim().max(max).default("");

const findInput = z.object({
  paper: optionalText(60),
  pad: optionalText(9),
  truck: optionalText(40),
  material: optionalText(120),
  date: z.string().nullable().default(null).refine((d) => d === null || isIsoDate(d), "Enter a valid date."),
  /** Only when the person typed it (a default time says nothing about the load). */
  time: z.string().nullable().default(null).refine((t) => t === null || /^([01]\d|2[0-3]):[0-5]\d$/.test(t), "Enter a valid time."),
  /** The number as the AI read it: Taviron says whether it is one of the company's printed pad numbers. */
  classify: z.string().trim().max(60).nullable().default(null),
});

export interface ScanLookup {
  today: string;
  /** The company's time zone, for times that cannot be in the future. */
  timezone: string;
  match: OfficeScanMatch;
  units: Array<Pick<UnitRow, "code" | "label" | "active">>;
  /** The read number sorted into the pad or the paper / scale field (only when `classify` was sent). */
  classified?: { pad?: string; paper?: string };
}

export async function findScanLoad(input: z.input<typeof findInput>): Promise<ActionResult<ScanLookup>> {
  return guard(async () => {
    const access = await assertPermission("tickets.edit");
    const parsed = findInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const f = parsed.data;
    let { paper, pad } = f;
    let classified: ScanLookup["classified"];
    if (f.classify) {
      // A digits-only number inside a range this company printed is one of its own blank tickets (TKP1, as B84).
      const n = padCandidate(f.classify);
      classified = n !== null && (await isPrintedPadNumber(f.classify)) ? { pad: String(n) } : { paper: f.classify.slice(0, 60) };
      pad = classified.pad ?? pad;
      paper = classified.paper ?? paper;
    }
    const data = await officeScanData(access, { date: f.date, paper, pad });
    const match = matchOfficeScan({
      loads: data.loads,
      today: data.today,
      bases: data.bases,
      facts: { paper: paper || null, pad: pad || null, truck: f.truck || null, material: f.material || null, date: f.date, time: f.time, pit: data.pit },
      existing: data.existing,
    });
    return ok({ today: data.today, timezone: data.timezone, match, units: data.units.map((u) => ({ code: u.code, label: u.label, active: u.active })), classified });
  });
}

const saveInput = z.object({
  loadId: z.uuid("Choose the load."),
  orderLineId: z.string(),
  deliveredDate: z.string(),
  deliveredTime: z.string(),
  quantity: z.string(),
  unitCode: z.string(),
  paper: optionalText(60),
  pad: optionalText(9),
  notes: optionalText(2000),
  submissionKey: z.uuid(),
  confirmDuplicate: z.boolean().default(false),
});

type Saved = { ticketId: string; ticketNumber: string; status: string; created: boolean };

export async function saveScannedTicket(input: z.input<typeof saveInput>): Promise<ActionResult<Saved> | { ok: false; error: string; needsConfirmation: true }> {
  return guard(async () => {
    await assertPermission("tickets.edit");
    const parsed = saveInput.safeParse(input);
    if (!parsed.success) return validationFailure(parsed.error);
    const v = parsed.data;
    const supabase = await createClient();
    // The load and its assignment as the person may read them (company and bases by the database).
    const { data: load, error } = await supabase.from("order_loads").select("id, order_id, status").eq("id", v.loadId).maybeSingle();
    if (error) return fail(dbErrorMessage(error));
    if (!load || load.status !== "planned") return fail("This load is not open for a ticket any more. Choose another load.");
    const { data: a } = await supabase.from("dispatch_assignments").select("id").eq("load_id", v.loadId).eq("status", "active").maybeSingle();
    if (!a) return fail("This load has no truck and driver any more. Choose another load, or assign it on the dispatch board first.");
    // Truck, trailer and driver are left out: the database takes the assignment active at save time.
    const r = await submitAssignedTicket({
      loadId: v.loadId, orderId: load.order_id as string, orderLineId: v.orderLineId, deliveredDate: v.deliveredDate, deliveredTime: v.deliveredTime,
      quantity: v.quantity, unitCode: v.unitCode, externalReference: v.paper, padNumber: v.pad, notes: v.notes,
      submissionKey: v.submissionKey, confirmDuplicate: v.confirmDuplicate,
    });
    if (r.ok) revalidatePath("/today");
    return r;
  }) as Promise<ActionResult<Saved> | { ok: false; error: string; needsConfirmation: true }>;
}
