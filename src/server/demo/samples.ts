import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { pinToCompany } from "./pin";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addDays } from "@/lib/dates";
import { DEFAULT_PREPARE_WEEKDAY, standingWeekStart } from "@/lib/orders/standing-jobs";
import { calculatePeriod, loadActiveRules } from "@/server/payroll/calculate";
import { triageRules } from "@/lib/maintenance-triage";
import { deliveredWindows, nextWindows, TOMORROW_WINDOWS, underWayWindows, type Window as DayWindow } from "@/lib/demo/driver-day";
import { demoAssign, demoAssignFirstCrew, demoConfirmOffer, type DemoCrew } from "./assign";
import { SAMPLE_TICKET_PHOTOS } from "./ticket-photo-images";

// Feature sample data shared by every demo (presenter seed, prospect seed and Refresh demo data), so each
// released feature is demonstrable in every demo mode and existing demos receive it without being recreated
// (CLAUDE.md, docs/DEMO_TENANTS.md §3 and §5).
//
// Rules:
// - Only in a demo company: refuses unless the caller's active company has is_demo (never a customer tenant).
// - Idempotent: each feature's samples are added only when that feature has no records in the company yet, so a
//   second run adds nothing and the prospect's own work is never changed or deleted.
// - Real feature paths only: the same database functions the app uses (permissions and rules apply). A refusal
//   by the rules (leave, shop, conflict) is left as it is, as it would be for a person.
// - Fictional only: no real names, plates, VINs, DOT/MC numbers or contact details. Rates come from the demo's own
//   order lines, never invented here.
// - A feature whose database update is not installed is skipped (its page shows "not available yet").

type Db = SupabaseClient;

export interface SampleResult {
  added: number;
  features: string[];
  /** Steps that could not run for this person, in plain words for the refresh report (never silently skipped). */
  notes: string[];
}

/** The refresh report's line when the person refreshing may not open the demo's customer portal. */
export const PORTAL_NOT_OPENED = "Customer portal not opened: only the Taviron platform owner can turn it on.";

/** The one-line refresh report: what was added, then anything that could not be done. */
export function refreshSummary(r: { added: number; loads?: number; notes?: string[] }): string {
  const head = r.loads === undefined ? `${r.added} missing records added` : `${r.loads} loads and ${r.added} missing records added`;
  return [head, ...(r.notes ?? [])].join(". ");
}

const MISSING = new Set(["42P01", "PGRST202", "PGRST205", "42883", "PGRST200"]);
const missing = (e: { code?: string } | null) => Boolean(e && e.code && MISSING.has(e.code));

async function must<T>(label: string, p: PromiseLike<{ data: T; error: { message: string; code?: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(`Demo samples (${label}): ${error.message}`);
  return data;
}

/** Number of rows the caller can see in a table, or null when the table is not installed. */
async function count(db: Db, table: string): Promise<number | null> {
  const { count: n, error } = await db.from(table).select("company_id", { count: "exact", head: false }).limit(1);
  if (missing(error)) return null;
  if (error) throw new Error(`Demo samples (${table}): ${error.message}`);
  return n ?? 0;
}

/** The caller and their current company, which must be a demo (resolved by the database from the token). */
async function demoCompany(db: Db): Promise<{ userId: string; companyId: string }> {
  const { data, error } = await db.rpc("my_access");
  const a = data as { user_id?: string; company_id?: string | null } | null;
  if (error || !a?.user_id || !a.company_id) throw new Error("Demo samples: no signed-in person with a current company.");
  const { data: c } = await db.from("companies").select("is_demo").eq("id", a.company_id).maybeSingle();
  if (!(c as { is_demo?: boolean } | null)?.is_demo) throw new Error("Demo samples are only added to demo companies.");
  return { userId: a.user_id, companyId: a.company_id };
}

/** Add every feature's samples that the demo does not have yet. Safe to run on every Refresh. */
export async function ensureFeatureSamples(unpinned: Db, today: string): Promise<SampleResult> {
  const { userId, companyId } = await demoCompany(unpinned);
  // Every write below stays in this demo, whoever called it (pin.ts).
  const db = pinToCompany(unpinned, companyId);
  const result: SampleResult = { added: 0, features: [], notes: [] };
  const note = (feature: string, n: number) => { if (n > 0) { result.added += n; result.features.push(feature); } };
  // Closed days (CD1, 20261120026200), first: one closure on the next common holiday more than three weeks ahead with no
  // work on it, so the samples below (at most about two weeks ahead) never land on it. A sample closure the work is about
  // to reach moves to a later holiday; closures added in the demo are never changed. Once per demo.
  note("closed day", await closedDaySample(db));
  const trucks = ((await db.from("trucks").select("id, unit_number").eq("active", true).order("unit_number")).data ?? []) as Array<{ id: string; unit_number: string }>;
  note("maintenance", await maintenance(db, today, trucks));
  note("maintenance board", await maintenanceBoard(db, trucks));
  note("maintenance history for learned estimates", await maintenanceHistory(db, today));
  note("trailer maintenance", await trailerMaintenance(db, today));
  note("maintenance crews", await maintenanceCrews(db, today));
  note("my jobs for each demo owner", await ownerCrews(db));
  note("shop capacity", await shopCapacity(db));
  note("shop schedule", await shopSchedule(db, today));
  note("maintenance triage", await maintenanceTriage(db));
  note("vehicle documents", await documents(db, today, trucks));
  note("VINs", await demoVins(db));
  note("driver day for the demo owner", await ownerDriverDay(db, today));
  // One earlier load of the owner's still waiting for its ticket, so My Day shows "Tickets to enter" (owner 2026-11-09).
  note("ticket to enter for the demo owner", await ownerTicketToEnter(db, today));
  // A day under way at any time of day for everyone who drives in the demo (owner 2026-11-28: "Loads today 0").
  note("today's loads for drivers who sign in", await signedInDriverDay(db, today));
  // Schedules first: full-day requests then count scheduled hours (20261114000300).
  note("work schedules", await workSchedules(db));
  note("shift schedules", await shiftSchedules(db, today));
  // Balances first: once a bank covers vacation and personal time, requests on it need hours and a balance.
  note("time-off balances", await ptoBalances(db, today));
  note("time off", await timeOff(db, today));
  note("time off on the schedule", await scheduleTimeOff(db, today));
  note("quotes", await quotes(db, today));
  note("issued quote", await issuedQuote(db, today));
  // Accepting it asks for the customer's PO (BL1): a sent quote for a customer marked "PO required", without one.
  note("quote waiting for a PO", await poQuote(db, today));
  // Decided quotes for Reports → Quotes won and lost (B95): wins, losses with reasons, across materials and customers.
  note("quote history", await quoteHistory(db, today));
  // More decided quotes on the open draft's item, so Pricing help (B114) shows a suggestion on it.
  note("pricing history", await pricingHistory(db, today));
  note("operational workspace", await workspace(db, today, userId));
  note("assigned attention item", await assignedItem(db, userId));
  note("order waiting for a date", await needsScheduling(db, today));
  note("planning day", await planningDay(db, today));
  // After the planning day: one of tomorrow's open loads gets a crew to copy from today (B85).
  note("previous crew to copy", await previousCrew(db, today));
  // Businesses before the billing samples, so a new demo's handoff is already split between them.
  note("billing businesses", await billingEntities(db, companyId));
  note("billing: ready and handed off", await billing(db, today));
  // An order delivered about six weeks ago and handed off, so the invoice sample has an honestly past-due invoice.
  note("past-due order to invoice", await pastDueOrder(db, today));
  // Price to be checked (financial review M1, owner 2026-11-10): a phoned-in order whose typed price the office checks
  // before billing, so the order and billing pages show the check and its Confirm price action. Once per demo.
  note("price to be checked", await priceCheckSample(db, today, result.notes));
  // Own-order actions (MD1, 20261120016000): a direct draft order the person running the samples started, so the
  // Dispatcher and "Dispatcher who also drives" modes show Cancel (and Confirm) on their own draft. Once per demo owner.
  note("own draft order", await ownDraftSample(db, today, userId));
  // Standing jobs (RO1, 20261120025100): one weekly pattern copied from one of the demo's own orders, with one day of
  // the coming week skipped, and its drafts prepared through the real path, so Owner, Office and Dispatcher modes see
  // "Standing jobs to confirm". Once per demo; each later Refresh prepares the coming week (never a day twice).
  note("standing job", await standingJobSample(db, today));
  // After the driver day, so the owner's own load can carry the flagged site.
  note("site directions verification", await siteDirections(db, today, userId));
  note("payroll period", await payrollPeriod(db, today));
  // Driver pay statements (UX16, owner 2026-11-04): a clearly labelled fictional rule and one approved past period, so
  // drivers and the office see real-looking statements in the demo. Never in a real company (demoCompany above).
  note("sample pay statements", await samplePayStatements(db, today));
  note("CRM pipeline", await crm(db, today, userId));
  note("customer portal", await customerPortal(db, result.notes));
  // Customer self-booking (B115): switched on with open loads on the next weekdays, one pending and one approved request.
  note("customer booking", await rpcCount(db, "demo_booking_samples"));
  note("guided onboarding", await guidedOnboarding(db));
  // After the planning day (tomorrow's open loads exist): hired trucks with an open and a confirmed offer (B83).
  note("hired trucks", await hiredTrucks(db, today, companyId));
  // Hauler settlements (B129): a past hired job with an accepted ticket, a 10 % commission and a draft settlement.
  note("hauler settlement", await haulerSettlement(db, today));
  // Last: spreads this demo's past assignment and review times so Command Center "Speed" has measurements (B86).
  note("speed history", await speedHistory(db));
  // Proof of delivery (B98): some confirmed tickets placed at their job site, as a driver's phone would record them.
  note("proof of delivery positions", await ticketLocations(db));
  // Site notes from customers (B94): one pending note for the office to review.
  note("site note from a customer", await siteNote(db));
  // Safety incidents (B103): a closed near miss, an accident under investigation with an open action, a new spill.
  note("safety incidents", await safetyIncidents(db));
  // Profit per load (B104): cost rates a small hauler might use, so Reports shows estimated profit.
  note("cost rates", await rpcCount(db, "demo_cost_rates"));
  // Profit-aware dispatch (B113): a fictional cost per empty mile, so proposals show an estimated cost.
  note("cost per empty mile", await rpcCount(db, "demo_empty_mile_cost"));
  // Priority customers (owner 2026-11-02): the demo's busiest customer is priority, so the board shows it.
  note("priority customer", await rpcCount(db, "demo_priority_customer"));
  // Credit holds (B128): one customer on a manual hold, so orders and the board show the warning.
  note("credit hold", await rpcCount(db, "demo_credit_hold_sample"));
  // Fuel and IFTA (B130): about a quarter of trip sheets and fuel for two trucks, a few days in a neighbouring state.
  note("fuel and trip sheets", await rpcCount(db, "demo_fuel_samples"));
  // Inspections (B132): a week of pre-trips for the working trucks, one minor defect with its work order; today open.
  note("inspections", await rpcCount(db, "demo_inspection_samples"));
  // Parts inventory (B105): a small shelf with one low part and one used on an open work order.
  note("parts inventory", await rpcCount(db, "demo_parts_samples"));
  // Parts used per job (UX20): the sample part used from stock gets the part cost line that using it in the app adds,
  // so job cards show the parts cost.
  note("parts cost on jobs", await partCostLines(db));
  // Parts on order (2026-11-09): the demo's job waiting for parts lists its part, vendor, PO and expected date; and an
  // outside repair with a fictional vendor invoice and a running warranty (after the maintenance board and history).
  note("parts on order", await rpcCount(db, "demo_part_wait_samples"));
  note("outside repair", await rpcCount(db, "demo_outside_repair_samples"));
  // Scan a parts invoice (PINV1, 20261120027640), after the parts and the open work orders: one priced invoice into stock
  // and one entered without prices (a line on the open work order, one on a truck, one into stock) waiting on
  // Invoices to price-check with the sample reading's prices as unconfirmed suggestions.
  note("parts invoices", await rpcCount(db, "demo_parts_invoice_samples"));
  // Compliance calendar (CC1): a driver training credential and a truck permit coming due, kept in the future.
  note("compliance calendar", await complianceSamples(db, today));
  // Spreadsheet import (B106): a customer file waiting for review. Shift offers (B102): an open driver shift with a request.
  note("spreadsheet import", await rpcCount(db, "demo_import_samples"));
  note("shift offers", await rpcCount(db, "demo_shift_offer_samples"));
  // Billing tolerance (UX2): a sample 1 % so scale-weight differences of a few hundred pounds do not block billing.
  // Only when the demo has never set one; a value chosen in the demo is never changed.
  note("billing tolerance", await billingTolerance(db));
  // Invoicing (B99): Taviron issues the demo's invoices; one past due, one partly paid, one paid (after the billing sample).
  note("invoices", await rpcCount(db, "demo_invoice_samples"));
  // One invoice for several orders (UX10): a draft that bills two handed-off orders of one customer (nothing is sent).
  note("combined invoice", await rpcCount(db, "demo_combined_invoice_sample"));
  // Payments by ticket (TP1): a check paying one ticket in full and one in part, with a little kept as credit.
  note("payments by ticket", await rpcCount(db, "demo_ticket_payment_samples"));
  // Invoice from picked tickets (TKINV1, 20261120027900), after the invoice samples (Taviron issues the demo's invoices):
  // two orders of one customer under way with accepted tickets to pick, and one order whose fuel surcharge is billed on
  // the whole order, so its tickets say why they cannot be picked. Nothing is invoiced by the sample. Once per demo.
  note("tickets ready to invoice", await ticketInvoiceSamples(db, today));
  // Customer money fields (financial review L1, 20261120016200): a fictional credit limit on one customer, so Owner and
  // Office see it on the customer page and Dispatcher does not. After the invoice samples; once per demo.
  note("credit limit", await creditLimitSample(db));
  // Cash coming in (CASH1, 20261120026700), after the invoice samples: customers with different paying habits (paid
  // history), open invoices that reach reminder days, and one customer on "Don't remind". Nothing is ever sent.
  note("cash coming in", await cashSamples(db, today));
  // GPS and hours (B101): hand-entered sample positions (one stale) and drivers' hours (one nearly out of drive time).
  note("GPS and hours", await rpcCount(db, "demo_telematics_samples"));
  // Wait times (B111): finished pickup and site stops on recent delivered loads, one site clearly slow, 45 free minutes.
  note("wait times", await rpcCount(db, "demo_wait_time_samples"));
  // After the driver day and planning samples: assigns some of today's own open loads so routes exist today.
  note("route planner", await routePlanner(db, today));
  // After the routes: one truck delivers twice today, so its second drive starts where the first delivery left it.
  note("second delivery for one truck", await secondDelivery(db, today));
  // Driver reports (DP1, 20261120020000): after the day's assignments, four reports from the fictional drivers on their
  // own recent loads (a breakdown not resolved, a delay acknowledged, an equipment problem resolved, and a "can't finish
  // the load" from an earlier day still open), once per demo; and one open equipment problem for each demo owner who
  // drives relief and has none, so the driver modes see it under My reports.
  note("driver reports", await rpcCount(db, "demo_field_report_samples"));
  // A driver's "Mistake on my ticket" (TM1): after the driver samples, in the office's ticket review and on the phone.
  note("ticket mistake report", await ticketMistake(db));
  // Truck-day job (UX11): one of today's orders runs as trucks for the day, billed by truck-hours; two trucks from
  // 06:30, the first released. Aggregate demos only; once per demo (any truck-day order counts).
  note("truck-day job", await truckDaySample(db, today));
  // End-of-day close-out (EOD1, 20261120026600), after the day's assignments, tickets and the truck-day job: today
  // shows at least one load delivered without a ticket, one ticket waiting for review and one truck for the day not
  // released, so Close today has open items to fix or carry over. Each part only while today has none of its kind.
  note("close-out day", await closeOutSample(db, today, result.notes));
  // Learned trip times (CYC1, 20261120027800), after the day's assignments: a few past days of trips at two pits and
  // job sites (enough to learn from), one pair with too few trips, and a truck at a job site longer than usual today, so
  // dispatch sees estimates and a running-late note. Through the normal order, dispatch and ticket paths; times once.
  note("trip times", await tripTimeSamples(db, today, result.notes));
  // Pickups (UX7): open orders load at one of the demo's quarries or plants, so drivers see "Load at" with Navigate.
  // Orders numbered …5 are left without one (the "Not set" case). An existing pickup is never changed.
  note("order pickups", await orderPickups(db));
  // Costs, markup and profit (FIN1, 20261120025420), after the pickups: fictional material costs (one that went up two
  // days ago, so open orders priced before show the cost-increase warning), markups, an entered fuel price and typed miles
  // per gallon for all but one truck (its loads read "fuel cost not known"). Each part once per demo.
  note("costs, markups and fuel", await rpcCount(db, "demo_cost_samples"));
  // Materials for a demo whose orders carry none (the hauling prospect demos; owner walkthrough 2026-11-29,
  // 20261120027200): fictional materials with costs at the demo's pits (one went up two days ago) and a markup, then a
  // delivered order and an open order priced before the increase, so Material costs, Markups, the cost-increase
  // warning and Profit by material have data. Once per demo.
  note("sample materials", await materialSamples(db, today));
  // Its delivered order was assigned and accepted just now, after the speed history above: the same realistic times
  // (a second run moves nothing), so Command Center "Speed" is not skewed.
  note("speed history", await speedHistory(db));
  // Ticket photos for demo customers (UX13, 20261120020900): one fictional photo stamped SAMPLE on each demo customer's
  // latest confirmed ticket (at most 8), stored the way a driver's phone stores one, so the portal shows them. After the
  // cash and material samples, which can deliver for a customer that had no accepted ticket yet.
  note("sample ticket photos", await ticketPhotoSamples(db, result.notes));
  // Yard fuel tanks (FUEL3, 20261120026500), after the cost samples: a sample diesel and gas tank with priced deliveries,
  // drivers' fills over the last 19 days (topped up at each Refresh, once per day), weekly tank checks with one gap on
  // Fuel to check, and the fuel price back to receipts and yard tank after FIN1's sample price (only while that sample
  // price is the latest entry). Demo companies only (the database refuses a real company).
  note("yard fuel tanks", await rpcCount(db, "demo_yard_fuel_samples"));
  // Stops (MK2): one of today's assigned orders makes two deliveries from its pickup, with appointment windows and
  // reference numbers, so the order page, the board and the driver's card show stops. Once per demo.
  note("order stops", await orderStopSamples(db, today));
  // Pit tickets (PT1, 20261120025500): after the ticket samples and the order pickups (a match by number needs the
  // ticket's order to load at that pit or have no pickup), a fictional pit report at the demo's main pickup with
  // matches, a difference, a suggestion, loads hauled but not ticketed and one "not ours". Once per demo.
  note("pit tickets", await rpcCount(db, "demo_pit_ticket_samples"));
  // Freight (MK3): a demo set to haul general freight (Settings → What you haul) gets shipper-to-receiver stops on a
  // few of today's and tomorrow's orders, so it demonstrates a freight carrier. Aggregate demos are unchanged.
  note("freight stops", await freightStopSamples(db, today));
  // Brokers (MK2, owner 2026-11-09): in a freight demo, one customer books loads as a freight broker.
  note("freight broker", await brokerSample(db));
  // Support center (B138): a 4-hour first-reply target and three cases (one waiting past it, one answered with an
  // internal note, one closed recently). Once per demo.
  note("support cases", await rpcCount(db, "demo_support_samples"));
  // The sample late-delivery case already has the office's reply (owner 2026-11-09: no "waiting past the reply target"
  // banner on every demo screen). Through the database function only: it records the reply and sends nothing.
  note("support reply", await supportSampleReply(db));
  // Freight (MK4): the samples the database writes (support cases, portal booking, shift offer, safety findings) are
  // reworded for a freight demo, so a freight carrier never sees quarries, stone or pours. Exact sample text only.
  note("freight wording", await freightSampleWording(db));
  // Detention (DT1): the customer whose recorded waits run longest gets free time and an hourly rate, so billing sees
  // proposals; extra charges (detention, lumper, truck ordered not used) are billed without a ticket. Once per demo.
  note("detention", await detentionSample(db));
  // Delivery per mile from the base (DLV1, 20261120027700): "Delivery (per mile)" at a fictional $4.00 a mile in the
  // standard price list, three fictional towns with one-way miles from each base, one recent job site in a town, one with
  // sample road miles (the routing provider is never called for a demo) and the next left without miles ("Miles
  // missing"). Once per demo; the demo's own towns and rates are never changed.
  note("delivery per mile", await rpcCount(db, "demo_delivery_samples"));
  // Sample dates that read right (owner 2026-11-09): quote history sent on its quote date and decided within its
  // validity; back-dated orders confirmed and scheduled before their deliveries. Times only, sample records only.
  note("sample history times", await rpcCount(db, "demo_sample_timeline"));
  // One invoice for several orders (UX10), once more after every sample that delivers an order: it hands off two ready
  // orders of one customer only while a third stays ready, and a later sample (for example the sample material's
  // delivery) can make that third one. Without this, the first Refresh would add the combined draft. Once per demo.
  note("combined invoice", await rpcCount(db, "demo_combined_invoice_sample"));
  // Last, after every sample assignment: documents mostly valid, one lapsed registration on idle equipment (UX, 2026-11-09).
  note("vehicle document edge cases", await documentEdgeCases(db, today));
  // Mechanic and dispatcher decisions (MD1, 2026-11-09), last (after the parts on order and every sample assignment, so a
  // truck it parks has nothing booked): a part on order for a job not started (the truck stays dispatchable with a
  // note), a wrong reading with a correct one the feed did not use, an inspection certificate the shop recorded and the
  // office has not checked, and a truck parked by hand whose shop work is done.
  note("shop decisions", await rpcCount(db, "demo_shop_decision_samples"));
  // A shop job scheduled before its ordered part arrives (WK3, 20261120024630): the schedule warns and offers to move it.
  note("job scheduled before its part arrives", await rpcCount(db, "demo_part_arrival_sample"));
  // Realistic repair history (owner 2026-11-16/17, WK3; 20261120024620), last of all: the sample completed jobs move back
  // over the past months, so only one or two demo trucks read At risk and the rest Watch or Good. Times only, sample
  // jobs only; a second run moves nothing.
  note("repair history spread over months", await rpcCount(db, "demo_repair_history"));
  return result;
}

/**
 * The demo's sample closed day (CD1), through public.demo_closed_day_sample (demo owner only). Run before anything
 * schedules sample work (the refreshes call it first too). Nothing before 20261120026200 is installed.
 */
export async function closedDaySample(db: Db): Promise<number> {
  const { data, error } = await db.rpc("demo_closed_day_sample");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (closed day): ${error.message}`);
  return Number(data ?? 0);
}

/** Demo sample rate and free time for detention: fictional, set on one demo customer only. */
const DEMO_DETENTION = { freeMinutes: 30, rateCents: 7500 };

async function detentionSample(db: Db): Promise<number> {
  // The detention rate is billing data (financial review L1, 20261120016200): read through customer_money_terms (the
  // demo owner has billing.view); before that update straight from the table, as before.
  let hasDetention: boolean;
  const terms = await db.rpc("customer_money_terms", { p_customers: null });
  if (!terms.error) {
    hasDetention = ((terms.data ?? []) as Array<{ detention_rate_cents: number | null }>).some((t) => t.detention_rate_cents !== null);
  } else {
    const probe = await db.from("customers").select("id").not("detention_rate_cents", "is", null).limit(1);
    if (probe.error) return 0; // before 20261120008200
    hasDetention = (probe.data ?? []).length > 0;
  }
  let n = 0;
  const extras = await db.from("charge_items").update({ ticket_required: false }).in("code", ["DETENTION", "DET-HR", "LUMPER", "TONU"]).eq("ticket_required", true).select("id");
  n += extras.data?.length ?? 0;
  if (hasDetention) return n;
  const waits = ((await db.from("load_stop_times").select("order_id, arrived_at, departed_at").not("arrived_at", "is", null).not("departed_at", "is", null).limit(500)).data ?? []) as Array<{ order_id: string; arrived_at: string; departed_at: string }>;
  const longest = waits
    .map((w) => ({ order: w.order_id, minutes: (Date.parse(w.departed_at) - Date.parse(w.arrived_at)) / 60000 }))
    .filter((w) => w.minutes > DEMO_DETENTION.freeMinutes)
    .sort((a, b) => b.minutes - a.minutes)[0];
  if (!longest) return n;
  const order = (await db.from("orders").select("customer_id").eq("id", longest.order).maybeSingle()).data as { customer_id: string } | null;
  if (!order) return n;
  const set = await db.from("customers").update({ detention_free_minutes: DEMO_DETENTION.freeMinutes, detention_rate_cents: DEMO_DETENTION.rateCents }).eq("id", order.customer_id).select("id");
  return n + (set.data?.length ?? 0);
}

/** What the demo hauls (Settings → What you haul); aggregate when unknown or not installed. */
async function demoIndustry(db: Db): Promise<string> {
  const r = await db.from("company_settings").select("industry").maybeSingle();
  return r.error ? "aggregate" : ((r.data as { industry?: string } | null)?.industry ?? "aggregate");
}

/** The database-written samples reworded for a freight demo (20261120008100); nothing before it is installed. */
async function freightSampleWording(db: Db): Promise<number> {
  if ((await demoIndustry(db)) !== "freight") return 0;
  return rpcCount(db, "demo_freight_sample_wording");
}

/**
 * The demo's own billing business name, so an invoice's "From" is clearly the demo company (owner 2026-11-09): the
 * company name with one demo marker ("Northfield Aggregates (Demo)", "Cobalt Plains Freight (demo)").
 */
export function demoBillingName(company: string): string {
  const name = company.replace(/\s+/g, " ").trim() || "Demo company";
  return /\(demo\)/i.test(name) ? name : `${name} (demo)`;
}

/**
 * Billing businesses (B89, 20261120003400): the demo bills everything by default (hauling, surcharges) from a business
 * named as the demo company itself, and materials from a sister sand and gravel business with the same first name, as a
 * company with two businesses would. Added only while the demo has no business. Handoffs made before this (in older
 * demos) keep their single-business snapshot; new ones split. Existing demos: the earlier sample default business
 * ("<name> Trucking (demo)", untouched since) is renamed to the company's own name; nothing else is changed, and issued
 * invoices keep the name they were issued with.
 */
async function billingEntities(db: Db, companyId: string): Promise<number> {
  const n = await count(db, "billing_entities");
  if (n === null) return 0;
  const { data: c } = await db.from("companies").select("name").eq("id", companyId).maybeSingle();
  const company = (c as { name?: string } | null)?.name ?? "Demo";
  const own = demoBillingName(company);
  if (n > 0) return renameSampleBusiness(db, own);
  const base = company.replace(/\(demo\)/gi, "").replace(/\b(freight|trucking|hauling|aggregates?|logistics|transport|inc\.?|llc)\b/gi, "").replace(/\s+/g, " ").trim() || "Demo";
  const save = (p: Record<string, unknown>) => db.rpc("billing_entity_save", { p_id: null, p });
  const hauling = await save({ name: own, invoice_prefix: "TR", is_default: true, city: "Fictional City", region: "ZZ" });
  if (hauling.error) return 0;
  // A freight carrier's second business is a brokerage (MK4); it has no rule, so everything bills from the carrier.
  if ((await demoIndustry(db)) === "freight") {
    const brokerage = await save({ name: `${base} Logistics (demo)`, invoice_prefix: "LG", city: "Fictional City", region: "ZZ" });
    return brokerage.error ? 1 : 2;
  }
  const materials = await save({ name: `${base} Stone & Sand (demo)`, invoice_prefix: "SS", city: "Fictional City", region: "ZZ" });
  if (materials.error) return 1;
  const rules = await db.rpc("billing_entity_rules_save", { p: { material: materials.data as string, hauling: hauling.data as string } });
  return rules.error ? 2 : 3;
}

/** Renames the earlier sample default business ("… Trucking (demo)", every other field as the sample left it). */
async function renameSampleBusiness(db: Db, name: string): Promise<number> {
  type Entity = { id: string; name: string; legal_name: string; address_line1: string; address_line2: string; city: string; region: string; postal_code: string; phone: string; email: string; invoice_prefix: string };
  const r = await db.from("billing_entities").select("id, name, legal_name, address_line1, address_line2, city, region, postal_code, phone, email, invoice_prefix").eq("is_default", true).eq("active", true).limit(1);
  const e = ((r.data ?? []) as Entity[])[0];
  const untouched = e && e.name !== name && / Trucking \(demo\)$/i.test(e.name) && e.invoice_prefix === "TR" && e.city === "Fictional City" && e.region === "ZZ"
    && !e.legal_name && !e.address_line1 && !e.address_line2 && !e.postal_code && !e.phone && !e.email;
  if (!untouched) return 0;
  const saved = await db.rpc("billing_entity_save", { p_id: e.id, p: { name, invoice_prefix: "TR", is_default: true, city: "Fictional City", region: "ZZ" } });
  return saved.error ? 0 : 1;
}

/**
 * Guided onboarding (B68, 20261120001000): a fictional mid-onboarding checklist — finished, submitted for review,
 * changes requested, blocked, awaiting the customer and not started — built by the database from the demo's own plan,
 * fleet and bases. Only while the demo has no checklist; nothing is sent.
 */
async function guidedOnboarding(db: Db): Promise<number> {
  const { data, error } = await db.rpc("onboarding_demo_samples");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (guided onboarding): ${error.message}`);
  return Number(data ?? 0);
}

/**
 * Company CRM (20261119000100): on the demo's three most recent customers with orders — an opportunity in Quoting
 * valued at that customer's latest order total (the demo's own figure), one in Negotiation with no value (a stated
 * unknown), an overdue follow-up and a follow-up for this week assigned to the viewer, and one logged call each.
 * Only while the demo has no opportunity; nothing is sent.
 */
async function crm(db: Db, today: string, me: string): Promise<number> {
  const n = await count(db, "crm_opportunities");
  if (n === null || n > 0) return 0;
  const orders = ((await db.from("orders").select("id, customer_id, order_date").neq("status", "canceled").order("order_date", { ascending: false }).limit(200)).data ?? []) as Array<{ id: string; customer_id: string }>;
  // Order totals through order_totals (SEC7, 20261120024700): the demo owner running the samples has money access.
  const totals = new Map((((await db.rpc("order_totals", { p_orders: orders.map((o) => o.id) })).data ?? []) as Array<{ order_id: string; total_cents: number | string }>).map((t) => [t.order_id, Number(t.total_cents)]));
  const latest = new Map<string, number>();
  for (const o of orders) if (!latest.has(o.customer_id) && totals.has(o.id)) latest.set(o.customer_id, totals.get(o.id)!);
  const customers = [...latest.keys()].slice(0, 3);
  if (customers.length === 0) return 0;
  let added = 0;
  const [a, b = a, c = a] = customers;
  await must("opportunity", db.from("crm_opportunities").insert({ customer_id: a, title: "Repeat of the last order (demo)", stage: "quoting", value_cents: latest.get(a) ?? null, probability: 50, owner_id: me, follow_up_on: addDays(today, 2), next_action: "Send the updated quote" }));
  await must("opportunity", db.from("crm_opportunities").insert({ customer_id: b, title: "Next season's work (demo)", stage: "negotiation", owner_id: me, next_action: "Agree the start date" }));
  added += 2;
  await must("task", db.from("customer_tasks").insert({ customer_id: a, title: "Call back about delivery windows (demo)", due_on: addDays(today, -1), assigned_to: me }));
  await must("task", db.from("customer_tasks").insert({ customer_id: c, title: "Check how the last delivery went (demo)", due_on: addDays(today, 3), assigned_to: me }));
  added += 2;
  for (const id of new Set([a, b, c])) {
    await must("activity", db.from("customer_activities").insert({ customer_id: id, kind: "call", subject: "Check-in call (demo)", body: "Fictional sample activity.", occurred_at: `${addDays(today, -2)}T15:00:00Z` }));
    added++;
  }
  return added;
}

/**
 * Driver payroll (B27, 20261118000200): one open period over the last two weeks, so the owner sees the demo's verified
 * tickets waiting for payroll. Pay rules are each company's own (docs/PAYROLL.md); in a demo only, samplePayStatements
 * adds a clearly labelled fictional rule (owner 2026-11-04). Only while the demo has no payroll period.
 */
async function payrollPeriod(db: Db, today: string): Promise<number> {
  const n = await count(db, "payroll_periods");
  if (n === null || n > 0) return 0;
  await must("payroll period", db.rpc("payroll_period_create", { p_starts: addDays(today, -14), p_ends: addDays(today, -1) }));
  return 1;
}

/**
 * Sample pay statements (owner 2026-11-04: publish Driver pay statements, with a clearly labelled sample rule in demos).
 * A fictional flat amount per delivered load, named as a demo sample, then the demo's open two-week period recorded
 * through the normal calculation and approved (only when it has paid tickets), so statements exist. Only while the demo has no approved period; a rule someone in
 * the demo wrote is used as it is (no sample added). Anything the rule does not cover is excluded with a note.
 */
async function samplePayStatements(db: Db, today: string): Promise<number> {
  // Never fails the refresh: a step that cannot run is logged (no data) and the rest of the samples continue.
  const skip = (step: string, why?: string, n = 0) => { console.warn("Demo pay sample stopped", { step, why: (why ?? "").slice(0, 200) }); return n; };
  const approved = await db.from("payroll_periods").select("id, totals").in("status", ["approved", "exported", "reconciled"]);
  if (approved.error) return skip("period check", approved.error.message);
  if (((approved.data ?? []) as Array<{ totals: { total_cents?: number } | null }>).some((p) => Number(p.totals?.total_cents ?? 0) > 0)) return 0;
  let rules: Awaited<ReturnType<typeof loadActiveRules>>;
  // The refresh's own client: it can run inside after() (auto-refresh), where cookies cannot be read.
  try { rules = await loadActiveRules(db); } catch (e) { return skip("rules", e instanceof Error ? e.message : ""); }
  let added = 0;
  if (!rules.length) {
    const draft = await db.rpc("payroll_rule_draft", { p: {
      rule_id: "", name: "Sample pay rule (demo, fictional)", formula: "loads * rate", rate: "85", unit_code: "", scope: {},
      effective_from: addDays(today, -90), effective_to: "", evidence_note: "Demo only: a fictional flat amount per delivered load, not a real pay formula.",
    } });
    if (draft.error || !draft.data) return skip("draft", draft.error?.message);
    const act = await db.rpc("payroll_rule_activate", { p_version: draft.data as string, p_note: "Demo sample (fictional)" });
    if (act.error) return skip("activate", act.error.message);
    added++;
  }
  // Calculation on (the demo's own setting; only when it is off, keeping any period length chosen in the demo).
  const settings = (await db.from("payroll_settings").select("enabled, period_length, period_anchor").maybeSingle()).data as { enabled: boolean; period_length: string | null; period_anchor: string | null } | null;
  if (!settings?.enabled) {
    const on = await db.rpc("payroll_settings_save", { p: { enabled: true, period_length: settings?.period_length ?? "biweekly", period_anchor: settings?.period_anchor ?? "" } });
    if (on.error) return skip("settings", on.error.message, added);
  }
  // The demo's open period (the last two weeks, where its verified tickets are); a past one only if there is none.
  let period = ((await db.from("payroll_periods").select("id").eq("status", "open").order("starts_on", { ascending: false }).limit(1).maybeSingle()).data as { id: string } | null)?.id ?? null;
  if (!period) {
    const created = await db.rpc("payroll_period_create", { p_starts: addDays(today, -14), p_ends: addDays(today, -1) });
    if (created.error) return skip("period", created.error.message, added);
    period = ((await db.from("payroll_periods").select("id").eq("status", "open").order("starts_on", { ascending: false }).limit(1).maybeSingle()).data as { id: string } | null)?.id ?? null;
    if (!period) return added;
  }
  try { await calculatePeriod(period, true, db); } catch (e) { return skip("calculate", e instanceof Error ? e.message : "", added); }
  // Never approve an empty period: without paid tickets there is nothing to show on a statement.
  const paid = ((await db.from("payroll_entries").select("id").eq("period_id", period).eq("status", "calculated").limit(1)).data ?? []).length;
  if (!paid) return skip("no paid tickets in the period", "", added);
  const exceptions = ((await db.from("payroll_entries").select("id").eq("period_id", period).eq("status", "exception")).data ?? []) as Array<{ id: string }>;
  for (const e of exceptions) await db.rpc("payroll_entry_set", { p_entry: e.id, p_status: "excluded", p_note: "Demo: not covered by the sample rule" });
  const ok = await db.rpc("payroll_period_approve", { p_period: period });
  return ok.error ? skip("approve", ok.error.message, added) : added + 1;
}

/**
 * Site directions verification (B51, 20261115000200): three job sites that have no directions get fictional ones —
 * safety/access critical and not verified (flagged to dispatch and drivers), safety/access critical and verified
 * through the real database function, and standard and not verified. Sites of loads assigned from today on come
 * first (loads of drivers who sign in first, for My Day). Demo orders were created with the site's address
 * but not linked to the saved site, so those upcoming orders are linked through the normal order edit
 * (update_order_details, every other detail kept). The three samples are added only while nobody in the demo has used
 * the feature (no verification, no critical site); directions someone already typed are never changed. On every run,
 * a driver who signs in (an owner's relief load added by Refresh) whose upcoming loads have no site directions gets
 * the flagged sample on their first load's site, if it has none, so My Day shows the check.
 */
async function siteDirections(db: Db, today: string, me: string): Promise<number> {
  const used = await db.from("customer_sites").select("id").or("directions_verified_at.not.is.null,directions_risk.eq.safety_access").limit(1);
  if (used.error && (missing(used.error) || used.error.code === "42703")) return 0;
  if (used.error) throw new Error(`Demo samples (site directions): ${used.error.message}`);
  type Site = { id: string; customer_id: string; line1: string; directions: string | null };
  const sites = ((await db.from("customer_sites").select("id, customer_id, line1, directions").eq("active", true).order("label")).data ?? []) as Site[];
  const blank = sites.filter((x) => !x.directions?.trim());

  type Order = {
    id: string; customer_id: string; status: string; site_id: string | null; site_label: string; site_line1: string; site_line2: string; site_city: string; site_state: string; site_postal_code: string;
    contact_id: string | null; contact_name: string; contact_email: string; contact_phone: string; project_name: string; customer_po: string; job_instructions: string; internal_notes: string; requested_date: string | null;
  };
  // Drivers who sign in (the demo's owners who drive relief, and the viewer) see these loads on My Day.
  const drivers = ((await db.from("drivers").select("id, user_id").not("user_id", "is", null)).data ?? []) as Array<{ id: string; user_id: string }>;
  const own = new Set(drivers.filter((d) => d.user_id === me).map((d) => d.id));
  const signIn = new Set(drivers.map((d) => d.id));
  type Load = { orders: Order | null; dispatch_assignments: Array<{ driver_id: string | null }> };
  const upcoming = (only: string[] | null) => {
    let q = db.from("order_loads")
      .select("orders(id, customer_id, status, site_id, site_label, site_line1, site_line2, site_city, site_state, site_postal_code, contact_id, contact_name, contact_email, contact_phone, project_name, customer_po, job_instructions, internal_notes, requested_date), dispatch_assignments!inner(status, driver_id)")
      .gte("load_date", today).eq("status", "planned").eq("dispatch_assignments.status", "active");
    if (only) q = q.in("dispatch_assignments.driver_id", only);
    return q.order("starts_at").limit(200).then((r) => (r.data ?? []) as unknown as Load[]);
  };
  const loads = [...(signIn.size ? await upcoming([...signIn]) : []), ...(await upcoming(null))];
  const by = (set: Set<string>) => (l: Load) => l.dispatch_assignments.some((a) => a.driver_id !== null && set.has(a.driver_id));
  const siteOf = (o: Order, among: Site[] = sites) => among.find((x) => x.customer_id === o.customer_id && (o.site_id ? o.site_id === x.id : x.line1.trim() === o.site_line1.trim()));
  const linked = new Set<string>();
  // Upcoming orders at a saved site with directions are linked to it (normal order edit, every other detail kept).
  const link = async (only: (o: Order) => boolean) => {
    for (const l of loads) {
      const o = l.orders;
      if (!o || o.site_id || linked.has(o.id) || ["completed", "canceled"].includes(o.status) || !only(o)) continue;
      const site = siteOf(o);
      if (!site?.directions?.trim()) continue;
      linked.add(o.id);
      const payload: Record<string, unknown> = { ...o, site_id: site.id };
      for (const k of ["id", "customer_id", "status"]) delete payload[k];
      await must("link order to site", db.rpc("update_order_details", { p_order_id: o.id, p_expected_edit_seq: null, p_payload: payload }));
    }
  };
  // Freight receivers (MK4) get dock directions instead of dump-site ones.
  const samples = (await demoIndustry(db)) === "freight" ? [
    { risk: "safety_access", verify: false, directions: "Enter by the north gate only: trucks may not turn left from the highway. Check in at the guard shack; vest required on the dock." },
    { risk: "safety_access", verify: true, directions: "Low canopy over doors 1 to 4 (13 ft 2 in): use doors 5 to 12. Chock wheels before the dock plate goes down." },
    { risk: "standard", verify: false, directions: "Receiving at the back, doors 7 to 9. Drop the trailer in row B if the dock is full and call receiving." },
  ] : [
    { risk: "safety_access", verify: false, directions: "Enter by the north gate only: the east entrance has a soft shoulder. Gate code from the site contact on arrival. Hard hat and vest past the scale house." },
    { risk: "safety_access", verify: true, directions: "Low power line over the back lot: dump only at the marked pad by the fence. Call the site contact before raising the bed." },
    { risk: "standard", verify: false, directions: "Dump at the north end of the lot, past the stockpiles. Turn around in the gravel area." },
  ];
  const give = async (site: Site, sample: (typeof samples)[number]) => {
    await must("site directions", db.from("customer_sites").update({ directions: sample.directions, directions_risk: sample.risk }).eq("id", site.id));
    if (sample.verify) await must("verify directions", db.rpc("verify_site_directions", { p_site: site.id }));
    site.directions = sample.directions;
  };
  // Every driver who signs in sees the check on My Day: when none of their upcoming loads is at a site with directions,
  // the site of their first one (if it has none) gets the flagged sample. Runs after Refresh adds an owner's relief load.
  const forDrivers = async () => {
    let added = 0;
    for (const d of signIn) {
      const theirs = loads.filter(by(new Set([d])));
      if (!theirs.length || theirs.some((l) => l.orders && siteOf(l.orders)?.directions?.trim())) continue;
      const site = theirs.map((l) => (l.orders ? siteOf(l.orders, blank) : undefined)).find(Boolean);
      if (!site || site.directions?.trim()) continue;
      await give(site, samples[0]);
      added++;
    }
    const mine = new Set(loads.filter(by(signIn)).map((l) => l.orders?.id));
    await link((o) => mine.has(o.id));
    return added;
  };
  if ((used.data ?? []).length || !blank.length) return forDrivers();
  const chosen: Site[] = [];
  for (const l of [...loads.filter(by(own)), ...loads.filter(by(signIn)), ...loads]) {
    const site = l.orders ? siteOf(l.orders, blank) : undefined;
    if (site && !chosen.includes(site)) chosen.push(site);
  }
  for (const x of blank) if (!chosen.includes(x)) chosen.push(x);

  let n = 0;
  for (const [i, site] of chosen.slice(0, samples.length).entries()) {
    await give(site, samples[i]);
    n++;
  }
  const samplesAt = new Set(chosen.slice(0, samples.length).map((x) => x.id));
  await link((o) => samplesAt.has(siteOf(o)?.id ?? ""));
  return n + (await forDrivers());
}

/**
 * Billing (docs/IMPLEMENTATION_PLAN.md §5k): the Ready to bill and Handed off views need an order delivered exactly as
 * ordered. When the demo has neither, two small past orders are created through the real paths — order, schedule,
 * loads, assignment, tickets entered and accepted — copying a per-unit line (rate included) from the demo's own
 * orders, for a customer that needs no PO. The second is handed off to billing (an internal batch: nothing is sent,
 * exported or invoiced). Each state is checked on its own: late in the day the seed's own same-day orders become
 * ready by themselves, and the Handed off example must still be added. A second run adds nothing.
 */
async function billing(db: Db, today: string): Promise<number> {
  const [ready, handed] = await Promise.all(["ready", "handed_off"].map((r) => db.from("billing_order_status").select("readiness").eq("readiness", r).limit(1)));
  for (const q of [ready, handed]) {
    if (missing(q.error)) return 0;
    if (q.error) throw new Error(`Demo samples (billing): ${q.error.message}`);
  }
  const needed = [!(ready.data ?? []).length, !(handed.data ?? []).length]; // [a ready order, a handed-off order]
  if (!needed.some(Boolean)) return 0;
  const tmpl = await billingTemplate(db);
  if (!tmpl) return 0;
  let n = 0;
  for (const [i, back] of [4, 6].entries()) {
    if (!needed[i]) continue;
    const o = await deliveredOrder(db, tmpl, weekdayOnOrBefore(addDays(today, -back)), "Demo: delivered exactly as ordered.");
    n += o.delivered;
    if (o.delivered === 2 && i === 1) {
      await must("hand off", db.rpc("hand_off_orders", { p_order_ids: [o.orderId], p_reference: "Demo batch", p_notes: "Demo: handed to billing; nothing is sent or exported.", p_submission_key: randomUUID() }));
      n++;
    }
  }
  return n;
}

/** The job note that marks the past-due sample order (pastDueOrder). */
const PAST_DUE_NOTE = "Demo: delivered about six weeks ago; invoiced and not paid yet.";

/**
 * An honest past-due invoice (owner 2026-11-09): the demo's other deliveries are only days old, so an invoice past its
 * 30-day terms needs an order delivered earlier. One small order delivered about six weeks ago, through the same real
 * paths as the billing sample (tickets entered and accepted), handed off to billing; the invoice sample then dates its
 * invoice the day after that delivery, so it is genuinely past due. Only while the demo has no invoices (existing demos
 * keep theirs) and once (marked by its job note).
 */
async function pastDueOrder(db: Db, today: string): Promise<number> {
  const invoices = await count(db, "invoices");
  if (invoices === null || invoices > 0) return 0;
  const done = await db.from("orders").select("id").eq("job_instructions", PAST_DUE_NOTE).limit(1);
  if (done.error || (done.data ?? []).length) return 0;
  const tmpl = await billingTemplate(db);
  if (!tmpl) return 0;
  const o = await deliveredOrder(db, tmpl, weekdayOnOrBefore(addDays(today, -46)), PAST_DUE_NOTE);
  if (o.delivered !== 2) return o.delivered;
  await must("hand off", db.rpc("hand_off_orders", { p_order_ids: [o.orderId], p_reference: "Demo batch", p_notes: "Demo: handed to billing; nothing is sent or exported.", p_submission_key: randomUUID() }));
  return o.delivered + 1;
}

/**
 * The project name of the price-check sample, found again by it so Refresh never adds a second one. The first version
 * ("Rush job phoned in (sample)") marked its order after confirming it, which the order guard refuses (a confirmed
 * order's lines are fixed), so no demo got a flagged order: those orders stay as ordinary scheduled orders, and the next
 * Refresh adds this one, flagged.
 */
export const PRICE_CHECK_PROJECT = "Rush job phoned in, price to check (sample)";

/**
 * A direct order with a typed hauling price (a line without any price-list rate), marked as typed through
 * public.demo_price_check_sample while it is still a draft (the same flag a dispatcher's own save sets; demos have no
 * dispatcher login, so it names the demo's first dispatcher login if there is one, else the person running the samples),
 * then confirmed and scheduled for tomorrow: the check holds up only handoff and invoicing. The office (or owner)
 * confirms the price on the order or billing page. A draft left behind by a refusal is marked on the next run. Nothing
 * before 20261120016100 is installed.
 */
async function priceCheckSample(db: Db, today: string, notes: string[]): Promise<number> {
  // Orders copied by Repeat or prepared from a standing job (RO1, 20261120025100) carry their own checks and do not count;
  // before that update the column is missing and every flagged order counts, as before.
  const notCopied = await db.from("orders").select("id").not("price_check_requested_at", "is", null).is("repeated_from_order_id", null).limit(1);
  const probe = notCopied.error ? await db.from("orders").select("id").not("price_check_requested_at", "is", null).limit(1) : notCopied;
  if (probe.error || (probe.data ?? []).length) return 0;
  const done = await db.from("orders").select("id, status").eq("project_name", PRICE_CHECK_PROJECT).limit(1);
  if (done.error) return 0;
  const found = ((done.data ?? []) as Array<{ id: string; status: string }>)[0];
  if (found && found.status !== "draft") return 0; // added already; a confirmed order's lines can no longer be marked
  const day = addDays(today, 1);
  let orderId = found?.id;
  let n = 0;
  if (!orderId) {
    const tmpl = await billingTemplate(db);
    if (!tmpl) return 0;
    const { src } = tmpl;
    orderId = ((await must("price-check order", db.rpc("save_order_draft", { p_payload: {
      customer_id: tmpl.customer_id, order_date: today, requested_date: day, project_name: PRICE_CHECK_PROJECT,
      job_instructions: "Demo: the customer phoned this in; dispatch typed the rush price.", site_label: tmpl.site_label, site_line1: tmpl.site_line1, site_city: tmpl.site_city,
      lines: [
        { kind: src.kind, calc_method: "per_unit", material_id: src.material_id, description: src.description, unit_code: src.unit_code, quantity: "24", unit_rate_cents: Number(src.unit_rate_cents), taxable: src.taxable },
        { kind: "hauling", calc_method: "per_unit", description: "Rush haul, same day", unit_code: src.unit_code, quantity: "24", unit_rate_cents: 650, taxable: false },
      ],
    } }))) as { order_id: string }).order_id;
    n = 1;
  }
  // Marked while a draft: the lines of a confirmed order cannot change (private.guard_order_lines).
  const flagged = await db.rpc("demo_price_check_sample", { p_order_id: orderId });
  if (flagged.error || Number(flagged.data ?? 0) !== 1) {
    notes.push(`Price to be checked sample not marked yet (${flagged.error?.message ?? "no typed price on the order"}); the next refresh tries again`);
    return 0;
  }
  await must("confirm", db.rpc("set_order_status", { p_order_id: orderId, p_status: "confirmed", p_note: "" }));
  await must("schedule", db.rpc("update_order_schedule", { p_order_id: orderId, p_expected_edit_seq: null, p_payload: { scheduled_start: day, scheduled_end: day } }));
  await must("scheduled", db.rpc("set_order_status", { p_order_id: orderId, p_status: "scheduled", p_note: "" }));
  return n + 1;
}

/** The project name of each demo owner's own draft order (ownDraftSample). */
export const OWN_DRAFT_PROJECT = "Phoned-in order, not confirmed yet (sample)";

/**
 * A direct order the person running the samples started and left as a draft (MD1 own-order actions, 20261120016000):
 * with orders.create a person may confirm or cancel their own draft, so the Dispatcher modes show Cancel on it. Saved
 * through save_order_draft by the demo owner (who prices lines as before: nothing to check), for a customer not on
 * credit hold, copying a per-unit line and its rate from the demo's own orders. Once per demo owner (the operator and a
 * prospect owner each get their own when they refresh), found again by its project name and its creator.
 */
async function ownDraftSample(db: Db, today: string, userId: string): Promise<number> {
  const done = await db.from("orders").select("id").eq("project_name", OWN_DRAFT_PROJECT).eq("created_by", userId).limit(1);
  if (done.error || (done.data ?? []).length) return 0;
  const holds = await db.rpc("customer_credit_holds", { p_customers: null });
  const held = new Set(((holds.error ? [] : holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
  const tmpl = await billingTemplate(db, held);
  if (!tmpl) return 0;
  const { src } = tmpl;
  await must("own draft order", db.rpc("save_order_draft", { p_payload: {
    customer_id: tmpl.customer_id, order_date: today, requested_date: weekdayOnOrAfter(addDays(today, 3)), project_name: OWN_DRAFT_PROJECT,
    job_instructions: "Demo: taken by phone; not confirmed with the customer yet.", site_label: tmpl.site_label, site_line1: tmpl.site_line1, site_city: tmpl.site_city,
    lines: [{ kind: src.kind, calc_method: "per_unit", material_id: src.material_id, description: src.description, unit_code: src.unit_code, quantity: "36", unit_rate_cents: Number(src.unit_rate_cents), taxable: src.taxable }],
  } }));
  return 1;
}

/** The name of the demo's standing job sample (standingJobSample). */
export const STANDING_JOB_SAMPLE = "Weekly stone, Mon to Fri (sample)";

/**
 * Standing jobs (RO1): when the demo has none, one weekday pattern (3 loads a day from 7:00) copied from one of the
 * demo's own confirmed orders, for a customer not on credit hold who needs no PO, through public.save_standing_job as
 * the person running the samples; the last weekday of the coming week is skipped when another day is left (the edge
 * case). Then the coming week's drafts are prepared through public.prepare_standing_jobs, the same path the Command
 * Center uses, so they are drafts a person confirms. Rates come from that order, never invented here. Nothing before
 * 20261120025100 is installed.
 */
async function standingJobSample(db: Db, today: string): Promise<number> {
  const probe = await db.from("standing_jobs").select("id").limit(1);
  if (probe.error) return 0;
  let n = 0;
  if (!(probe.data ?? []).length) {
    const holds = await db.rpc("customer_credit_holds", { p_customers: null });
    const held = new Set(((holds.error ? [] : holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
    type Src = { id: string; customer_id: string; project_name: string; site_label: string; site_line1: string; price_check_requested_at: string | null; price_checked_at: string | null; customers: { po_required: boolean } | null; order_lines: Array<{ calc_method: string; unit_rate_cents: number | null }> };
    const orders = ((await db.from("orders")
      .select("id, customer_id, project_name, site_label, site_line1, price_check_requested_at, price_checked_at, customers(po_required), order_lines(calc_method, unit_rate_cents)")
      .in("status", ["confirmed", "scheduled", "dispatched", "in_progress", "completed"])
      .neq("site_line1", "").order("order_number").limit(60)).data ?? []) as unknown as Src[];
    // A settled order only (the database refuses any other): no price still to be checked.
    const src = orders.find((o) => o.customers && !o.customers.po_required && !held.has(o.customer_id) && !(o.price_check_requested_at && !o.price_checked_at)
      && ![PRICE_CHECK_PROJECT, OWN_DRAFT_PROJECT].includes(o.project_name)
      && o.order_lines.some((l) => l.calc_method === "per_unit" && Number(l.unit_rate_cents) > 0));
    if (!src) return 0;
    const settings = (await db.from("company_settings").select("standing_jobs_weekday").maybeSingle()).data as { standing_jobs_weekday?: number } | null;
    const weekStart = standingWeekStart(today, settings?.standing_jobs_weekday ?? DEFAULT_PREPARE_WEEKDAY);
    const days = [0, 1, 2, 3, 4].map((i) => addDays(weekStart, i)).filter((d) => d >= today);
    const saved = await db.rpc("save_standing_job", { p_payload: {
      name: STANDING_JOB_SAMPLE, source_order_id: src.id, weekdays: [1, 2, 3, 4, 5], job_type: "loads", loads_per_day: 3, start_times: ["07:00"],
      start_date: today, end_date: null, paused: false, skipped_dates: days.length >= 2 ? [days[days.length - 1]] : [],
    } });
    if (saved.error) return 0;
    n = 1;
  }
  const prepared = await db.rpc("prepare_standing_jobs");
  return n + (prepared.error ? 0 : Number((prepared.data as { prepared?: number } | null)?.prepared ?? 0));
}

/** The fictional credit limit of the demo samples (customer money fields). */
export const DEMO_CREDIT_LIMIT_CENTS = 2_500_000;

/**
 * One demo customer gets a fictional $25,000 credit limit through the app's own path (set_customer_credit_limit, which
 * needs billing.manage), so the customer page shows it to Owner and Office and hides it from Dispatcher. Only while no
 * customer has a limit (a value set in the demo is never changed), and only on a customer with orders, not on hold and
 * without open issued invoices, so the limit puts nobody on hold. Nothing before 20261120016200 is installed.
 */
async function creditLimitSample(db: Db): Promise<number> {
  const terms = await db.rpc("customer_money_terms", { p_customers: null });
  if (terms.error) return 0;
  if (((terms.data ?? []) as Array<{ credit_limit_cents: number | null }>).some((t) => t.credit_limit_cents !== null)) return 0;
  const holds = await db.rpc("customer_credit_holds", { p_customers: null });
  if (holds.error) return 0;
  const skip = new Set(((holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
  const issued = await db.from("invoices").select("customer_id").eq("status", "issued");
  if (issued.error && !missing(issued.error)) return 0;
  for (const i of (issued.data ?? []) as Array<{ customer_id: string }>) skip.add(i.customer_id);
  const orders = ((await db.from("orders").select("customer_id").order("order_number").limit(200)).data ?? []) as Array<{ customer_id: string }>;
  const customer = orders.map((o) => o.customer_id).find((id) => !skip.has(id));
  if (!customer) return 0;
  const set = await db.rpc("set_customer_credit_limit", { p_customer: customer, p_limit_cents: DEMO_CREDIT_LIMIT_CENTS });
  return set.error ? 0 : 1;
}

/** The job note that marks each cash coming in sample order (found again by it, so Refresh never adds one twice). */
export const CASH_SAMPLE_NOTE = (key: string) => `Demo: cash coming in sample (${key}); fictional, nothing is sent.`;
/** The "Don't remind" note of the cash sample customer. */
export const CASH_DONT_REMIND_NOTE = "Demo: pays by contract; the office calls instead of emailing.";

/**
 * Cash coming in (CASH1): what the page needs to show every state, through the app's own paths (orders delivered with
 * tickets accepted, handed off, invoiced, paid with invoice_add_payment), dated in the past within the 90 days an invoice
 * may be backdated:
 * - "steady": three invoices paid within two days of the due date (usually pays on time) and one open invoice due in
 *   three days (a reminder 3 days before the due date);
 * - "late": three invoices paid 10, 12 and 14 days late (usually pays 12 days late) and one open invoice 8 days late
 *   (a 7-days-late reminder, expected about four days from now);
 * - "contract": one invoice 17 days late with no paying history, on "Don't remind" (listed with the reason, never sent).
 * The two customers who get reminders are given a fictional billing contact (an .example address) when they have none;
 * the past-due invoice of the invoice sample keeps its customer as it is (often "No billing email", the fixable case).
 * Only where Taviron issues the demo's invoices; each sample once (by its order's note); nothing is emailed.
 */
async function cashSamples(db: Db, today: string): Promise<number> {
  const probe = await db.rpc("payment_reminder_drafts");
  if (probe.error) return 0; // before 20261120026700
  const settings = await db.from("invoicing_settings").select("issuer, terms_days").maybeSingle();
  const inv = settings.data as { issuer: string; terms_days: number } | null;
  if (settings.error || inv?.issuer !== "taviron") return 0;
  const terms = Number(inv.terms_days ?? 30);
  type Plan = { key: string; issueAgo: number; paidLate: number | null };
  const groups: Array<{ who: string; plans: Plan[] }> = [
    { who: "steady", plans: [{ key: "steady-1", issueAgo: 84, paidLate: -1 }, { key: "steady-2", issueAgo: 70, paidLate: 0 }, { key: "steady-3", issueAgo: 56, paidLate: 2 }, { key: "steady-open", issueAgo: terms - 3, paidLate: null }] },
    { who: "late", plans: [{ key: "late-1", issueAgo: 86, paidLate: 10 }, { key: "late-2", issueAgo: 76, paidLate: 12 }, { key: "late-3", issueAgo: 66, paidLate: 14 }, { key: "late-open", issueAgo: terms + 8, paidLate: null }] },
    { who: "contract", plans: [{ key: "contract-open", issueAgo: terms + 17, paidLate: null }] },
  ];
  // Every plan must fit the rules: issued at most 90 days back and paid by today (other payment terms: no sample).
  for (const g of groups) for (const p of g.plans) if (p.issueAgo > 89 || p.issueAgo < 1 || (p.paidLate !== null && p.issueAgo - terms - p.paidLate < 1)) return 0;

  const holds = await db.rpc("customer_credit_holds", { p_customers: null });
  const exclude = new Set(((holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
  // Customers with invoices already (the invoice samples) are left out, so each habit comes from its own history only.
  // (An earlier run's customers are found by their orders' notes below, not through this list.)
  const invoiced = await db.from("invoices").select("customer_id").neq("status", "void").limit(500);
  for (const r of (invoiced.data ?? []) as Array<{ customer_id: string }>) exclude.add(r.customer_id);
  // Customers with accepted deliveries already first, so the samples add few new customers to the delivery samples (the
  // sample ticket photos, taken after these samples, cover each customer with an accepted ticket); else any other.
  // Those first ones are few, and which they are depends on the time of day (today's loads count once they end) and
  // on the other samples' picks: with only them allowed, the third group often found none and its sample was missing
  // (8 of 9, CI 2026-11-29).
  const accepted = await db.from("delivery_tickets").select("orders(customer_id)").eq("status", "accepted").limit(1000);
  const delivering = new Set(((accepted.data ?? []) as unknown as Array<{ orders: { customer_id: string } | null }>).map((t) => t.orders?.customer_id));
  const notDelivering = new Set<string>();
  for (const c of ((await db.from("customers").select("id").limit(1000)).data ?? []) as Array<{ id: string }>) if (!delivering.has(c.id)) notDelivering.add(c.id);
  let n = 0;
  let delivered = 0;
  // The new past deliveries are assigned, entered and accepted just now: they get realistic times, as the speed history
  // sample gives the demo's recent deliveries, so Command Center "Speed" is not skewed (idempotent). On every way out,
  // including a group that finds no customer or a step that fails: an early return once skipped it and left weeks-long
  // delivered-to-reviewed spans behind (billing-ready median 700 h, CI 2026-11-29).
  try {
    for (const g of groups) {
      // The customer: the one an earlier run used for this group, else a new one (not on hold, needs no PO).
      const first = await db.from("orders").select("customer_id").eq("job_instructions", CASH_SAMPLE_NOTE(g.plans[0].key)).limit(1);
      const earlier = ((first.data ?? []) as Array<{ customer_id: string }>)[0]?.customer_id ?? null;
      const tmpl = earlier ? await billingTemplateFor(db, earlier) : (await billingTemplate(db, new Set([...exclude, ...notDelivering]))) ?? (await billingTemplate(db, exclude));
      if (!tmpl) return n;
      const customer = tmpl.customer_id;
      exclude.add(customer);
      for (const p of g.plans) {
        const added = await cashSampleInvoice(db, tmpl, today, terms, p);
        if (added < 0) break; // could not be delivered (nobody to drive that day): stop this customer
        n += added;
        delivered += added;
      }
      if (g.who === "contract") {
        const set = await db.from("customer_reminder_settings").select("customer_id").eq("customer_id", customer).limit(1);
        if (!set.error && !(set.data ?? []).length) {
          await must("don't remind", db.rpc("payment_reminder_set_customer", { p_customer: customer, p_dont_remind: true, p_note: CASH_DONT_REMIND_NOTE }));
          n++;
        }
      } else {
        const contacts = await db.from("customer_contacts").select("id").eq("customer_id", customer).eq("is_billing", true).eq("active", true).neq("email", "").limit(1);
        if (!contacts.error && !(contacts.data ?? []).length) {
          await must("billing contact", db.from("customer_contacts").insert({ customer_id: customer, name: "Accounts payable (demo)", email: `ap-${g.who}@billing.example`, is_billing: true, notes: "Fictional demo contact: nothing is ever sent to it." }));
          n++;
        }
      }
    }
  } finally {
    if (delivered > 0) await rpcCount(db, "demo_cash_sample_timing");
  }
  return n;
}

/** A billing template for one given customer (an earlier cash sample's), so Refresh keeps each sample's customer. */
async function billingTemplateFor(db: Db, customer: string): Promise<BillingTemplate | null> {
  const orders = ((await db.from("orders")
    .select("customer_id, site_label, site_line1, site_city, order_lines(kind, calc_method, material_id, description, unit_code, unit_rate_cents, taxable)")
    .eq("customer_id", customer).not("site_line1", "is", null).order("order_number").limit(10)).data ?? []) as unknown as Array<Omit<BillingTemplate, "src"> & { order_lines: BillingLine[] }>;
  const usable = (l: BillingLine) => l.calc_method === "per_unit" && Boolean(l.unit_code) && Number(l.unit_rate_cents) > 0;
  const o = orders.find((x) => x.order_lines.some(usable));
  return o ? { customer_id: o.customer_id, site_label: o.site_label, site_line1: o.site_line1, site_city: o.site_city, src: o.order_lines.find(usable)! } : null;
}

/**
 * One cash sample: its order delivered the weekday before the issue date, handed off, invoiced and issued on that date,
 * and paid in full `paidLate` days after the due date when it has one. Each step only when it is missing, so a run that
 * stopped part way finishes on the next Refresh. Returns the steps added, or -1 when the order could not be delivered.
 */
async function cashSampleInvoice(db: Db, tmpl: BillingTemplate, today: string, terms: number, p: { key: string; issueAgo: number; paidLate: number | null }): Promise<number> {
  const note = CASH_SAMPLE_NOTE(p.key);
  const issueDate = addDays(today, -p.issueAgo);
  let n = 0;
  const found = ((await must("cash order", db.from("orders").select("id").eq("job_instructions", note).limit(1))) as Array<{ id: string }>)[0];
  let orderId = found?.id;
  if (!orderId) {
    const o = await deliveredOrder(db, tmpl, weekdayOnOrBefore(addDays(issueDate, -1)), note);
    if (o.delivered !== 2) return -1;
    orderId = o.orderId;
    n += 2;
  }
  const activeHandoff = async () => ((await must("cash handoff", db.from("billing_handoff_orders").select("id").eq("order_id", orderId).is("reverted_at", null).limit(1))) as Array<{ id: string }>)[0]?.id;
  let handoff = await activeHandoff();
  if (!handoff) {
    const h = await db.rpc("hand_off_orders", { p_order_ids: [orderId], p_reference: "Demo batch", p_notes: "Demo: handed to billing; nothing is sent or exported.", p_submission_key: randomUUID() });
    if (h.error) return n; // not ready yet (for example a ticket still under review): the next Refresh tries again
    handoff = await activeHandoff();
    if (!handoff) return n;
    n++;
  }
  type Inv = { id: string; status: string; total_cents: number; due_date: string | null; invoice_payments: Array<{ amount_cents: number; voided_at: string | null }> };
  const read = async (q: { col: "order_id" | "id"; value: string }) =>
    ((await must("cash invoice", db.from("invoices").select("id, status, total_cents, due_date, invoice_payments(amount_cents, voided_at)").eq(q.col, q.value).neq("status", "void").limit(1))) as Inv[])[0];
  // On an invoice for several orders (e.g. the combined invoice sample took this handed-off order): left as it is, never
  // issued or paid as a cash sample, and never invoiced a second time (invoice_create refuses it).
  const billed = ((await db.from("invoice_orders").select("invoice_id").eq("handoff_order_id", handoff).eq("active", true).limit(1)).data ?? []) as Array<{ invoice_id: string }>;
  if (billed.length) {
    const lines = await db.from("invoice_orders").select("id").eq("invoice_id", billed[0].invoice_id).eq("active", true).limit(2);
    if ((lines.data ?? []).length > 1) return n;
  }
  let invoice = await read({ col: "order_id", value: orderId });
  if (!invoice) {
    const id = (await must("cash invoice", db.rpc("invoice_create", { p_handoff_order: handoff }))) as string;
    invoice = await read({ col: "id", value: id });
    n++;
  }
  if (invoice.status === "draft") {
    await must("cash issue", db.rpc("invoice_issue", { p_invoice: invoice.id, p_issue_date: issueDate }));
    invoice = await read({ col: "id", value: invoice.id });
    n++;
  }
  if (p.paidLate === null || invoice.status !== "issued") return n;
  const owed = Number(invoice.total_cents) - invoice.invoice_payments.filter((x) => !x.voided_at).reduce((t, x) => t + Number(x.amount_cents), 0);
  const paidOn = addDays(invoice.due_date ?? addDays(issueDate, terms), p.paidLate);
  if (owed > 0 && paidOn <= today) {
    await must("cash payment", db.rpc("invoice_add_payment", { p_invoice: invoice.id, p_amount_cents: owed, p_received_on: paidOn, p_method: "check", p_reference: "", p_note: "Paid (demo)" }));
    n++;
  }
  return n;
}

/** The job notes that mark the ticket-invoice sample orders (ticketInvoiceSamples). */
export const TICKET_INVOICE_NOTES = {
  first: "Demo: job under way; its accepted tickets can go on an invoice now (Billing, Tickets ready to invoice).",
  second: "Demo: second job for the same customer; its tickets can go on the same invoice.",
  surcharge: "Demo: job with a fuel surcharge on the whole order, so it is billed as a whole, not by ticket.",
} as const;

/**
 * Tickets ready to invoice (TKINV1): for one customer that needs no PO and is not on credit hold, two jobs under way
 * (24 of 36 ordered delivered, the job running until next week, so neither is ready to bill as a whole) with two
 * accepted tickets each, and a third job with a 5 % fuel surcharge on the whole order, whose tickets show the reason
 * they cannot be picked. Through the real order, dispatch and ticket paths; nothing is invoiced. Once per demo (marked
 * by the first job's note); nothing before 20261120027900 is installed.
 */
async function ticketInvoiceSamples(db: Db, today: string): Promise<number> {
  const probe = await db.rpc("ticket_invoice_candidates", { p_customer: null, p_from: null, p_to: null, p_order: null, p_site: "no such site (probe)" });
  if (probe.error) return 0; // not installed, or no billing access for the person running the samples
  const done = await db.from("orders").select("id").eq("job_instructions", TICKET_INVOICE_NOTES.first).limit(1);
  if (done.error || (done.data ?? []).length) return 0;
  const holds = await db.rpc("customer_credit_holds", { p_customers: null });
  const exclude = new Set(((holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
  const tmpl = await billingTemplate(db, exclude);
  if (!tmpl) return 0;
  const end = weekdayOnOrAfter(addDays(today, 5));
  // The last three weekdays, one job each, delivered early in the afternoon: three jobs on one day at the usual sample
  // hours (16:00 and 17:00) took every trailer of a small demo, so the sample material's delivery that day found no crew.
  const days: string[] = [];
  for (let d = weekdayOnOrBefore(addDays(today, -1)); days.length < 3; d = weekdayOnOrBefore(addDays(d, -1))) days.push(d);
  const times = [["13:00", "13:45"], ["14:00", "14:45"]] as const;
  let n = 0;
  for (const [note, day] of [[TICKET_INVOICE_NOTES.first, days[2]], [TICKET_INVOICE_NOTES.second, days[1]]] as const) {
    const o = await deliveredOrder(db, tmpl, day, note, { ordered: 36, end, times });
    n += o.delivered;
    if (!o.delivered) return n;
  }
  const fuel = { kind: "surcharge", calc_method: "percent_of_subtotal", description: "Fuel surcharge", percent_bp: 500, taxable: false };
  const o = await deliveredOrder(db, tmpl, days[0], TICKET_INVOICE_NOTES.surcharge, { ordered: 36, end, extra: [fuel], times });
  return n + o.delivered;
}

/** The weekday on or before a date. */
function weekdayOnOrBefore(day: string): string {
  let d = day;
  while ([0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) d = addDays(d, -1);
  return d;
}

/** The weekday on or after a date. */
function weekdayOnOrAfter(day: string): string {
  let d = day;
  while ([0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) d = addDays(d, 1);
  return d;
}

type BillingLine = { kind: string; calc_method: string; material_id: string | null; description: string; unit_code: string | null; unit_rate_cents: number; taxable: boolean };
type BillingTemplate = { customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; src: BillingLine };

/**
 * A per-unit line (rate included) of the demo's own orders, for a customer that needs no PO and a site with an address
 * (and not one of `exclude`, e.g. customers on credit hold).
 */
async function billingTemplate(db: Db, exclude: Set<string> = new Set()): Promise<BillingTemplate | null> {
  type Tmpl = { customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; customers: { po_required: boolean } | null; order_lines: BillingLine[] };
  const candidates = ((await must("billing template", db.from("orders")
    .select("customer_id, site_label, site_line1, site_city, customers(po_required), order_lines(kind, calc_method, material_id, description, unit_code, unit_rate_cents, taxable)")
    .not("site_line1", "is", null).order("order_number").limit(40))) as unknown as Tmpl[]);
  const usable = (l: BillingLine) => l.calc_method === "per_unit" && Boolean(l.unit_code) && Number(l.unit_rate_cents) > 0;
  const tmpl = candidates.find((o) => o.customers && !o.customers.po_required && !exclude.has(o.customer_id) && o.order_lines.some(usable));
  if (!tmpl) return null;
  return { customer_id: tmpl.customer_id, site_label: tmpl.site_label, site_line1: tmpl.site_line1, site_city: tmpl.site_city, src: tmpl.order_lines.find(usable)! };
}

/**
 * One order delivered exactly as ordered on `day`: confirmed, scheduled, two loads assigned (any truck, with a trailer
 * when it needs one, and driver the dispatch rules accept at that time) and their tickets entered and accepted.
 * Returns how many loads were delivered (stops at the first load nobody can take).
 */
async function deliveredOrder(db: Db, t: BillingTemplate, day: string, note: string, opts: {
  /** Ordered quantity (default both loads exactly). More than delivered keeps the order under way, not ready to bill. */
  ordered?: number;
  /** The last day of the job (default the delivery day). */
  end?: string;
  /** Lines after the delivered one (for example a percentage surcharge). */
  extra?: Array<Record<string, unknown>>;
  /** The two loads' start and end times (default 16:00–16:45 and 17:00–17:45). */
  times?: ReadonlyArray<readonly [string, string]>;
} = {}): Promise<{ orderId: string; delivered: number }> {
  const qty = 12;
  const { src } = t;
  const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const drivers = ((await db.from("drivers").select("id").eq("active", true).order("name")).data ?? []) as Array<{ id: string }>;
  const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((x) => x.id)];
  const pool = { trucks: trucks.map((x) => x.id), drivers: drivers.map((x) => x.id), trailers };
  const o = (await must("billing order", db.rpc("save_order_draft", { p_payload: {
    customer_id: t.customer_id, order_date: day, project_name: `${t.site_label ?? "Site"} · ${src.description}`,
    job_instructions: note, site_label: t.site_label, site_line1: t.site_line1, site_city: t.site_city,
    lines: [
      { kind: src.kind, calc_method: "per_unit", material_id: src.material_id, description: src.description, unit_code: src.unit_code, quantity: String(opts.ordered ?? qty * 2), unit_rate_cents: Number(src.unit_rate_cents), taxable: src.taxable },
      ...(opts.extra ?? []),
    ],
  } }))) as { order_id: string; order_number: string };
  await must("confirm", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "confirmed", p_note: "" }));
  await must("schedule", db.rpc("update_order_schedule", { p_order_id: o.order_id, p_expected_edit_seq: null, p_payload: { scheduled_start: day, scheduled_end: opts.end ?? day } }));
  await must("scheduled", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "scheduled", p_note: "" }));
  const lineId = (((await must("line", db.from("order_lines").select("id").eq("order_id", o.order_id).order("line_no").limit(1))) as Array<{ id: string }>)[0]).id;
  let delivered = 0;
  for (const [k, [start, end]] of (opts.times ?? [["16:00", "16:45"], ["17:00", "17:45"]]).entries()) {
    const loadId = ((await must("billing load", db.rpc("save_order_load", { p_payload: { order_id: o.order_id, load_date: day, start_time: start, end_time: end, planned_quantity: String(qty), unit_code: src.unit_code } }))) as { load_id: string }).load_id;
    // The first crew the dispatch rules accept, trucks × drivers × trailers in order, skipping combinations already refused.
    if (!(await demoAssignFirstCrew(db, loadId, pool))) break;
    const ticket = ((await must("billing ticket", db.rpc("submit_delivery_ticket", { p_payload: { load_id: loadId, order_line_id: lineId, delivered_date: day, delivered_time: end, quantity: String(qty), unit_code: src.unit_code, external_reference: `DEMO-${o.order_number}-${k + 1}` } }))) as { ticket_id: string }).ticket_id;
    await must("accept", db.rpc("review_delivery_ticket", { p_ticket_id: ticket, p_action: "accept", p_note: "" }));
    delivered++;
  }
  return { orderId: o.order_id, delivered };
}

export const SAMPLE_MATERIAL = "Crushed limestone 3/4 in (sample)";
export const SAMPLE_MATERIAL_NOTE = "Demo: sample material order (fictional).";

/**
 * Sample materials for a demo without any (public.demo_material_samples, demo owner only), then, once, a delivered
 * order of the sample limestone at the demo's first pit (two loads of 12 tons, three weekdays back, before the cost
 * increase) and an open order priced five days ago, now below cost + markup. Through the normal order, dispatch and
 * ticket paths; nothing before 20261120027200 is installed.
 */
async function materialSamples(db: Db, today: string): Promise<number> {
  let n = await rpcCount(db, "demo_material_samples");
  const mat = ((await db.from("materials").select("id").eq("name", SAMPLE_MATERIAL).eq("is_sample", true).maybeSingle()).data ?? null) as { id: string } | null;
  if (!mat) return n;
  const used = await db.from("order_lines").select("id").eq("material_id", mat.id).limit(1);
  if (used.error || (used.data ?? []).length) return n;
  const pit = (((await db.from("company_locations").select("id").eq("active", true).in("kind", ["quarry", "plant"]).order("name").limit(1)).data ?? [])[0] ?? null) as { id: string } | null;
  // A customer of its own: not on credit hold, without a customer markup (so the material's markup applies), without
  // invoices and without an order ready to bill (so the invoice and cash samples' customers are not changed).
  const holds = await db.rpc("customer_credit_holds", { p_customers: null });
  const exclude = new Set(((holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
  for (const r of ((await db.from("markup_entries").select("customer_id").not("customer_id", "is", null)).data ?? []) as Array<{ customer_id: string }>) exclude.add(r.customer_id);
  for (const r of ((await db.from("invoices").select("customer_id").limit(1000)).data ?? []) as Array<{ customer_id: string }>) exclude.add(r.customer_id);
  const ready = ((await db.from("billing_order_status").select("order_id").eq("readiness", "ready").limit(1000)).data ?? []) as Array<{ order_id: string }>;
  if (ready.length) {
    for (const r of ((await db.from("orders").select("customer_id").in("id", ready.map((x) => x.order_id))).data ?? []) as Array<{ customer_id: string }>) exclude.add(r.customer_id);
  }
  const base = await billingTemplate(db, exclude);
  if (!base) return n;
  const line = (rate: number): BillingLine => ({ kind: "material", calc_method: "per_unit", material_id: mat.id, description: SAMPLE_MATERIAL, unit_code: "ton", unit_rate_cents: rate, taxable: true });
  const setPickup = async (orderId: string) => {
    if (!pit) return;
    const { error } = await db.rpc("set_order_pickup", { p_order: orderId, p_location: pit.id });
    if (error && !missing(error)) throw new Error(`Demo samples (sample material pickup): ${error.message}`);
  };
  // Delivered, $26.50 a ton delivered (the haul included).
  const delivered = await deliveredOrder(db, { ...base, src: line(2650) }, weekdayOnOrBefore(addDays(today, -3)), SAMPLE_MATERIAL_NOTE);
  await setPickup(delivered.orderId);
  n += 1 + delivered.delivered;
  // Its assignments and ticket reviews get realistic past times like every other sample delivery (speed history runs
  // earlier in ensureFeatureSamples, before this order exists); a later run then moves nothing.
  await speedHistory(db);
  // Open, priced five days ago at $21.00 a ton (cost $11.50 + 80% = $20.70 then): the cost went up to $13.35 since, so
  // it is now below cost + markup ($24.03).
  const day = weekdayOnOrAfter(addDays(today, 2));
  const open = (await must("sample material order", db.rpc("save_order_draft", { p_payload: {
    customer_id: base.customer_id, order_date: addDays(today, -5), project_name: `${base.site_label ?? "Site"} · ${SAMPLE_MATERIAL}`,
    job_instructions: SAMPLE_MATERIAL_NOTE, site_label: base.site_label, site_line1: base.site_line1, site_city: base.site_city,
    lines: [{ ...line(2100), quantity: "48" }],
  } }))) as { order_id: string };
  await must("confirm", db.rpc("set_order_status", { p_order_id: open.order_id, p_status: "confirmed", p_note: "" }));
  await must("schedule", db.rpc("update_order_schedule", { p_order_id: open.order_id, p_expected_edit_seq: null, p_payload: { scheduled_start: day, scheduled_end: day } }));
  await must("scheduled", db.rpc("set_order_status", { p_order_id: open.order_id, p_status: "scheduled", p_note: "" }));
  await setPickup(open.order_id);
  return n + 1;
}

/**
 * Dispatch's "Needs scheduling" queue lists confirmed orders without a delivery date; demos had none. One is added
 * through the real path (draft → confirmed), copying a per-unit line and its rate from the demo's own orders. Added
 * only while no confirmed order is waiting for a date.
 */
async function needsScheduling(db: Db, today: string): Promise<number> {
  const waiting = await must("waiting", db.from("orders").select("id").eq("status", "confirmed").is("scheduled_start", null).limit(1));
  if ((waiting as unknown[]).length) return 0;
  type Line = { kind: string; calc_method: string; material_id: string | null; description: string; unit_code: string | null; unit_rate_cents: number; taxable: boolean };
  type Tmpl = { customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; order_lines: Line[] };
  const candidates = (await must("template", db.from("orders")
    .select("customer_id, site_label, site_line1, site_city, order_lines(kind, calc_method, material_id, description, unit_code, unit_rate_cents, taxable)")
    .not("site_line1", "is", null).order("order_number", { ascending: false }).limit(20))) as unknown as Tmpl[];
  const tmpl = candidates.find((o) => o.order_lines.some((l) => l.calc_method === "per_unit" && l.unit_code));
  if (!tmpl) return 0;
  const src = tmpl.order_lines.find((l) => l.calc_method === "per_unit" && l.unit_code)!;
  const o = (await must("waiting order", db.rpc("save_order_draft", { p_payload: {
    customer_id: tmpl.customer_id, order_date: today, project_name: `${tmpl.site_label ?? "Site"}: next phase`,
    job_instructions: "Demo: the customer will call with a start date.", site_label: tmpl.site_label, site_line1: tmpl.site_line1, site_city: tmpl.site_city,
    lines: [{ kind: src.kind, calc_method: "per_unit", material_id: src.material_id, description: src.description, unit_code: src.unit_code, quantity: "40", unit_rate_cents: Number(src.unit_rate_cents), taxable: src.taxable }],
  } }))) as { order_id: string };
  await must("confirm", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "confirmed", p_note: "Demo: waiting for the customer's start date." }));
  return 1;
}

/**
 * Plan the day (docs/OPTIMIZATION.md) needs open loads on an upcoming day. When tomorrow has fewer than four
 * unassigned loads, add planned loads to orders already scheduled for tomorrow (same unit and quantity as their
 * other loads), at staggered times. Nothing is assigned; a second run adds nothing while four stay open.
 */
async function planningDay(db: Db, today: string): Promise<number> {
  const day = addDays(today, 1);
  const loads = ((await must("loads", db.from("order_loads").select("id, order_id, planned_quantity, unit_code").eq("load_date", day).eq("status", "planned"))) as Array<{ id: string; order_id: string; planned_quantity: number | null; unit_code: string | null }>);
  const assigned = loads.length
    ? new Set((((await must("assignments", db.from("dispatch_assignments").select("load_id").eq("status", "active").in("load_id", loads.map((l) => l.id)))) as Array<{ load_id: string }>)).map((a) => a.load_id))
    : new Set<string>();
  const open = loads.filter((l) => !assigned.has(l.id)).length;
  if (open >= 4) return 0;
  const orders = ((await must("orders", db.from("orders").select("id, scheduled_start, scheduled_end").in("status", ["scheduled", "dispatched", "in_progress", "partially_completed"]).lte("scheduled_start", day).order("order_number"))) as Array<{ id: string; scheduled_start: string; scheduled_end: string | null }>)
    .filter((o) => (o.scheduled_end ?? o.scheduled_start) >= day)
    .slice(0, 3);
  if (!orders.length) return 0;
  const slots = [["07:00", "08:30"], ["09:00", "10:30"], ["11:00", "12:30"], ["13:00", "14:30"], ["15:00", "16:30"]];
  let n = 0;
  for (let i = 0; i < 4 - open; i++) {
    const order = orders[i % orders.length];
    const like = loads.find((l) => l.order_id === order.id) ?? (((await db.from("order_loads").select("planned_quantity, unit_code").eq("order_id", order.id).limit(1)).data ?? [])[0] as { planned_quantity: number | null; unit_code: string | null } | undefined);
    const [start, end] = slots[(i + loads.length) % slots.length];
    await must("planning load", db.rpc("save_order_load", { p_payload: {
      order_id: order.id, load_date: day, start_time: start, end_time: end,
      planned_quantity: like?.planned_quantity != null ? String(like.planned_quantity) : "", unit_code: like?.planned_quantity != null ? like.unit_code ?? "" : "",
    } }));
    n++;
  }
  return n;
}

/**
 * "Copy the previous crew" (B85): tomorrow needs an open load on an order a crew worked today. Picks an order scheduled
 * over today and tomorrow, gives it a crew today if it has none (a free truck and driver; assign_load checks them and
 * candidates that fail are skipped) and an open load tomorrow. Nothing when such a load already exists, and the
 * sample's own loads are found again by their note, so Refresh never adds a second one.
 */
async function previousCrew(db: Db, today: string): Promise<number> {
  const day = addDays(today, 1);
  const copyable = async () => {
    const tomorrow = ((await must("loads", db.from("order_loads").select("id, order_id").eq("load_date", day).eq("status", "planned"))) as Array<{ id: string; order_id: string }>);
    if (!tomorrow.length) return false;
    const taken = new Set((((await must("assignments", db.from("dispatch_assignments").select("load_id").eq("status", "active").in("load_id", tomorrow.map((l) => l.id)))) as Array<{ load_id: string }>)).map((a) => a.load_id));
    const orderIds = [...new Set(tomorrow.filter((l) => !taken.has(l.id)).map((l) => l.order_id))];
    if (!orderIds.length) return false;
    const earlier = ((await must("earlier loads", db.from("order_loads").select("id").in("order_id", orderIds).lt("load_date", day).gte("load_date", addDays(day, -14)).neq("status", "canceled"))) as Array<{ id: string }>);
    if (!earlier.length) return false;
    return ((await must("earlier crews", db.from("dispatch_assignments").select("id").eq("status", "active").in("load_id", earlier.map((l) => l.id)).limit(1))) as unknown[]).length > 0;
  };
  if (await copyable()) return 0;

  type Row = { id: string; scheduled_start: string; scheduled_end: string | null; window_start: string | null; window_end: string | null; scheduling_notes: string | null };
  const running = ((await must("orders", db.from("orders").select("id, scheduled_start, scheduled_end, window_start, window_end, scheduling_notes").in("status", ["scheduled", "dispatched", "in_progress", "partially_completed"]).lte("scheduled_start", today).order("order_number"))) as Row[])
    .filter((o) => (o.scheduled_end ?? o.scheduled_start) >= today);
  let orders = running.filter((o) => (o.scheduled_end ?? o.scheduled_start) >= day);
  let n = 0;
  if (!orders.length) {
    // Demo orders are single-day: one that a crew works today becomes a two-day job (as multi-day hauls are), through
    // the same schedule function the order page uses.
    const loadsToday = ((await must("today loads", db.from("order_loads").select("id, order_id").eq("load_date", today).neq("status", "canceled").in("order_id", running.length ? running.map((o) => o.id) : ["00000000-0000-0000-0000-000000000000"]))) as Array<{ id: string; order_id: string }>);
    const crewed = new Set((((await must("today crews", db.from("dispatch_assignments").select("load_id").eq("status", "active").in("load_id", loadsToday.length ? loadsToday.map((l) => l.id) : ["00000000-0000-0000-0000-000000000000"]))) as Array<{ load_id: string }>)).map((a) => a.load_id));
    const pick = running.find((o) => loadsToday.some((l) => l.order_id === o.id && crewed.has(l.id)));
    if (!pick) return 0;
    const r = await db.rpc("update_order_schedule", { p_order_id: pick.id, p_expected_edit_seq: null, p_payload: { scheduled_start: pick.scheduled_start, scheduled_end: day, window_start: pick.window_start ?? "", window_end: pick.window_end ?? "", scheduling_notes: pick.scheduling_notes ?? "" } });
    if (r.error) return 0;
    orders = [{ ...pick, scheduled_end: day }];
    n++;
  }
  const todayLoads = ((await must("today loads", db.from("order_loads").select("id, order_id").eq("load_date", today).neq("status", "canceled").in("order_id", orders.map((o) => o.id)))) as Array<{ id: string; order_id: string }>);
  const staffed = new Set((((await must("today crews", db.from("dispatch_assignments").select("load_id").eq("status", "active").in("load_id", todayLoads.length ? todayLoads.map((l) => l.id) : ["00000000-0000-0000-0000-000000000000"]))) as Array<{ load_id: string }>)).map((a) => a.load_id));
  const withCrew = orders.find((o) => todayLoads.some((l) => l.order_id === o.id && staffed.has(l.id)));
  const order = withCrew ?? orders[0];

  if (!withCrew) {
    const TODAY_NOTE = "Demo: worked today, so tomorrow can copy this crew.";
    const mine = ((await db.from("order_loads").select("id").eq("order_id", order.id).eq("load_date", today).eq("notes", TODAY_NOTE).neq("status", "canceled").limit(1)).data ?? [])[0] as { id: string } | undefined;
    let loadId = mine?.id;
    if (!loadId) {
      const saved = await db.rpc("save_order_load", { p_payload: { order_id: order.id, load_date: today, start_time: "06:00", end_time: "07:00", planned_quantity: "", unit_code: "", notes: TODAY_NOTE } });
      if (saved.error) return 0;
      loadId = (saved.data as { load_id: string }).load_id;
      n++;
    }
    const busy = new Set((((await db.from("dispatch_assignments").select("truck_id, driver_id").eq("status", "active").gte("starts_at", `${today}T00:00:00`).lt("starts_at", `${day}T00:00:00`)).data ?? []) as Array<{ truck_id: string; driver_id: string }>).flatMap((a) => [a.truck_id, a.driver_id]));
    const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").neq("truck_type", "tractor").order("unit_number")).data ?? []) as Array<{ id: string }>;
    const drivers = ((await db.from("driver_list").select("id").eq("active", true).order("display_name")).data ?? []) as Array<{ id: string }>;
    let staffedNow = false;
    for (const t of trucks.filter((t) => !busy.has(t.id)).slice(0, 6)) {
      for (const d of drivers.filter((d) => !busy.has(d.id)).slice(0, 6)) {
        const r = await demoAssign(db, { p_load_id: loadId, p_truck_id: t.id, p_trailer_id: null, p_driver_id: d.id, p_note: "Demo sample", p_replace_assignment_id: null });
        if (!r.error) { staffedNow = true; break; }
      }
      if (staffedNow) break;
    }
    if (!staffedNow) return n;
    n++;
  }

  const TOMORROW_NOTE = "Demo: open. Copy today's crew from the board.";
  const exists = ((await db.from("order_loads").select("id").eq("order_id", order.id).eq("load_date", day).eq("notes", TOMORROW_NOTE).neq("status", "canceled").limit(1)).data ?? []).length > 0;
  if (!exists) {
    const saved = await db.rpc("save_order_load", { p_payload: { order_id: order.id, load_date: day, start_time: "07:30", end_time: "09:00", planned_quantity: "", unit_code: "", notes: TOMORROW_NOTE } });
    if (!saved.error) n++;
  }
  return n;
}

/** Open work orders (one safety-critical on an idle truck) and preventive schedules (one coming due). */
async function maintenance(db: Db, today: string, trucks: Array<{ id: string; unit_number: string }>): Promise<number> {
  let n = 0;
  const orders = await count(db, "work_orders");
  if (orders === 0 && trucks.length >= 3) {
    // The safety-critical defect takes its truck out of service: use a truck with no upcoming booking.
    const busy = new Set((((await db.from("dispatch_assignments").select("truck_id").eq("status", "active").gte("ends_at", new Date().toISOString())).data ?? []) as Array<{ truck_id: string }>).map((a) => a.truck_id));
    const idle = trucks.filter((t) => !busy.has(t.id));
    const wo = (p: Record<string, unknown>) => must("work order", db.rpc("maintenance_create_work_order", { p: { submission_key: randomUUID(), ...p } }));
    if (idle.length) { await wo({ truck_id: idle[idle.length - 1].id, title: "Rear brake chamber leaking", category: "brakes", urgency: "immediate", safety_critical: true, description: "Air leak found at the pre-trip inspection." }); n++; }
    await wo({ truck_id: trucks[1].id, title: "Replace worn steer tires", category: "tires", urgency: "high", safety_critical: false, description: "Tread near the limit on both steer tires." }); n++;
    await wo({ truck_id: trucks[2].id, title: "Dash warning light intermittent", category: "electrical", urgency: "normal", safety_critical: false, description: "" }); n++;
  }
  const schedules = await count(db, "maintenance_schedules");
  if (schedules === 0 && trucks.length) {
    for (const [i, t] of trucks.entries()) {
      await must("schedule", db.rpc("maintenance_save_schedule", { p: { truck_id: t.id, name: "Oil and filter", interval_days: 90, interval_miles: 15000, warn_days: 14, warn_miles: 1000, last_done_on: addDays(today, -20 - (i % 8) * 9) } }));
      n++;
    }
    await must("schedule", db.rpc("maintenance_save_schedule", { p: { truck_id: trucks[0].id, name: "Annual inspection", interval_days: 365, warn_days: 30, last_done_on: addDays(today, -350) } }));
    n++;
  }
  return n;
}

/**
 * A demo status change through maintenance_set_status with the work order's current edit counter; a "changed by
 * someone else" answer (the counter read just before was not the latest) is read again and retried, twice at most.
 */
async function moveWorkOrder(db: Db, id: string, status: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const seq = (((await db.from("work_orders").select("edit_seq").eq("id", id).maybeSingle()).data ?? null) as { edit_seq: number } | null)?.edit_seq;
    if (seq === undefined) return false;
    const r = await db.rpc("maintenance_set_status", { p_id: id, p_status: status, p_note: "Demo", p_expected_seq: seq });
    if (!r.error) return true;
    if (r.error.code !== "PT409") return false;
  }
  return false;
}

/**
 * The Maintenance board's later columns (owner 2026-10-26: demos showcase everything): one job in progress, one waiting
 * for parts and one waiting for inspection, on trucks that are in service. Created and moved through
 * maintenance_create_work_order and maintenance_set_status (the work order page's own functions); found again by
 * title, so Refresh adds nothing twice. A step the rules refuse is skipped, never forced.
 */
async function maintenanceBoard(db: Db, trucks: Array<{ id: string; unit_number: string }>): Promise<number> {
  if ((await count(db, "work_orders")) === null) return 0;
  const jobs = [
    { title: "Alternator belt squeal", category: "electrical", path: ["in_progress"] },
    { title: "Replace DEF level sensor", category: "engine", path: ["in_progress", "awaiting_parts"] },
    { title: "Brake adjustment after shoe replacement", category: "brakes", path: ["in_progress", "awaiting_inspection"] },
  ];
  const inService = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const pool = inService.length ? inService : trucks;
  let n = 0;
  for (const [i, job] of jobs.entries()) {
    const found = ((await db.from("work_orders").select("id").eq("title", job.title).limit(1)).data ?? []) as Array<{ id: string }>;
    if (found.length || !pool.length) continue;
    const created = await db.rpc("maintenance_create_work_order", {
      p: { submission_key: randomUUID(), truck_id: pool[(i + 3) % pool.length].id, title: job.title, category: job.category, urgency: "normal", safety_critical: false, description: "Demo work order for the Maintenance board." },
    });
    if (created.error) continue;
    n++;
    const createdId = (created.data as { id: string }).id;
    for (const status of job.path) if (!(await moveWorkOrder(db, createdId, status))) break;
  }
  return n;
}

/**
 * Completed jobs with recorded labor (B91, owner 2026-10-26), so Time estimates and each work order's learned estimate
 * have history in demos: four kinds of job, three to four of each, on past days, led by the demo's own logins (crew
 * must be real people). Through the work order functions (estimate, start, crew, time, complete); found again by
 * their description, so Refresh adds nothing twice. Fictional hours, recorded the same way a shop records them.
 */
async function maintenanceHistory(db: Db, today: string): Promise<number> {
  if ((await count(db, "work_order_time_entries")) === null) return 0;
  const MARK = "Demo: a completed job, so maintenance estimates have history.";
  const done = ((await db.from("work_orders").select("id").eq("description", MARK).limit(1)).data ?? []) as Array<{ id: string }>;
  if (done.length) return 0;
  const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const people = (((await db.rpc("maintenance_assignee_options")).data ?? []) as Array<{ user_id: string }>).map((p) => p.user_id).slice(0, 2);
  if (!trucks.length || !people.length) return 0;
  const jobs: Array<[string, string, number, number]> = [
    ["brakes", "Replace brake shoes", 3.5, 3.2], ["brakes", "Replace brake shoes, rear axle", 3.5, 3.6], ["brakes", "Replace brake shoes and drums", 3.5, 4.1], ["brakes", "Replace brake shoes", 3.5, 2.9],
    ["tires", "Replace steer tires", 1.5, 1.4], ["tires", "Replace steer tires", 1.5, 1.8], ["tires", "Replace drive tires", 1.5, 2.6], ["tires", "Replace steer tire, cut sidewall", 1.5, 1.6],
    ["electrical", "Trace lighting fault", 2, 2.2], ["electrical", "Trace lighting fault, trailer plug", 2, 1.1], ["electrical", "Replace alternator", 2, 3],
    ["engine", "Oil leak repair, valve cover", 5, 4.5], ["engine", "Oil leak repair, rear main seal", 5, 5.2], ["engine", "Oil leak repair", 5, 3.8],
  ];
  let n = 0;
  for (const [i, [category, title, estimate, hours]] of jobs.entries()) {
    const created = await db.rpc("maintenance_create_work_order", { p: { submission_key: randomUUID(), truck_id: trucks[i % trucks.length].id, title, category, urgency: "normal", safety_critical: false, description: MARK } });
    if (created.error) continue;
    const id = (created.data as { id?: string } | null)?.id;
    if (!id) continue;
    n++;
    await db.rpc("maintenance_set_estimate", { p_wo: id, p_hours: estimate });
    if (!(await moveWorkOrder(db, id, "in_progress"))) continue;
    const lead = people[i % people.length];
    await db.rpc("maintenance_add_mechanic", { p_wo: id, p_user: lead, p_lead: true });
    // Each job on its own past day, so no two time blocks of one person overlap.
    const day = addDays(today, -(6 + i));
    const start = new Date(`${day}T13:00:00Z`);
    await db.rpc("maintenance_add_time", { p_wo: id, p_user: lead, p_started: start.toISOString(), p_ended: new Date(start.getTime() + hours * 3_600_000).toISOString(), p_note: "Demo: recorded labor" });
    await moveWorkOrder(db, id, "completed");
  }
  return n;
}

/**
 * One trailer shop visit (annual inspection in three days), so the trailer side of Maintenance and its dispatch rule
 * have data. Not safety-critical: no demo trailer is taken out of service. Skipped until trailer work orders exist
 * (20261115000100) and once any trailer work order exists.
 */
async function trailerMaintenance(db: Db, today: string): Promise<number> {
  const { data: existing, error } = await db.from("work_orders").select("id").not("trailer_id", "is", null).limit(1);
  if (error && (missing(error) || error.code === "42703")) return 0;
  if (error) throw new Error(`Demo samples (trailer work orders): ${error.message}`);
  if ((existing ?? []).length) return 0;
  const trailers = ((await db.from("trailers").select("id, unit_number").eq("active", true).eq("service_status", "in_service").order("unit_number").limit(1)).data ?? []) as Array<{ id: string }>;
  if (!trailers.length) return 0;
  await must("trailer work order", db.rpc("maintenance_create_work_order", { p: {
    submission_key: randomUUID(), trailer_id: trailers[0].id, title: "Annual trailer inspection", category: "inspection",
    urgency: "normal", safety_critical: false, scheduled_for: addDays(today, 3), description: "Brakes, lights, tires and landing gear.",
  } }));
  return 1;
}

/**
 * Registrations for every truck and trailer and an annual inspection due soon (it matches the sample "Annual inspection"
 * schedule). All current: the one lapsed registration is added last, on equipment with no work booked
 * (documentEdgeCases), so dispatch still proposes the working crews. References are placeholders.
 */
async function documents(db: Db, today: string, trucks: Array<{ id: string; unit_number: string }>): Promise<number> {
  if ((await count(db, "vehicle_documents")) !== 0 || !trucks.length) return 0;
  const trailers = ((await db.from("trailers").select("id, unit_number").eq("active", true).order("unit_number")).data ?? []) as Array<{ id: string; unit_number: string }>;
  const rows = [
    ...trucks.map((t, i) => ({ truck_id: t.id, kind: "registration", title: "Registration", reference_number: `DEMO-REG-${t.unit_number}`, issuing_authority: "", expires_on: addDays(today, 120 + (i % 8) * 20), submission_key: randomUUID() })),
    { truck_id: trucks[0].id, kind: "inspection", title: "Annual inspection", reference_number: `DEMO-INSP-${trucks[0].unit_number}`, issuing_authority: "", expires_on: addDays(today, 15), submission_key: randomUUID() },
    ...trailers.map((t, i) => ({ trailer_id: t.id, kind: "registration", title: "Trailer registration", reference_number: `DEMO-REG-${t.unit_number}`, issuing_authority: "", expires_on: addDays(today, 150 + (i % 6) * 25), submission_key: randomUUID() })),
  ];
  await must("documents", db.from("vehicle_documents").insert(rows));
  return rows.length;
}

/** Marks the one lapsed sample registration, so it is added once per demo (kept once renewed or archived in the demo). */
const LAPSED_SAMPLE_NOTE = "Demo sample: lapsed on purpose, so the expired-document check shows.";
/** Sample registrations and inspections written by the demo seeds (placeholders, never verified, no issuer). */
const SAMPLE_DOCUMENT = /^(DEMO|PLF|CPF)-(REG|INSP)-/;

/**
 * Vehicle documents mostly valid with one realistic lapse (owner 2026-11-09). Expired documents keep a truck or trailer
 * out of Smart Dispatch and Plan the day, so a lapse on equipment the crews use hid every tractor-and-trailer crew from
 * proposals. Each refresh, on sample registrations and inspections only (seed references, unverified, no issuer or notes):
 * 1. a lapsed one is renewed (earlier seeds lapsed a trailer the crews use; "due soon" samples lapse as a demo ages);
 * 2. once per demo (marked by LAPSED_SAMPLE_NOTE), the equipment with the least work booked (a trailer before a truck)
 *    gets one lapsed registration, so the expired-document rule is still shown: an untouched sample registration is set
 *    lapsed, or one is added when it has none. Skipped while the demo already shows an expired document.
 * Documents someone added or changed in the demo are never touched.
 */
async function documentEdgeCases(db: Db, today: string): Promise<number> {
  type Doc = { id: string; truck_id: string | null; trailer_id: string | null; kind: string; reference_number: string; expires_on: string | null; verified_at: string | null; issuing_authority: string; notes: string; created_at: string; updated_at: string };
  const read = await db.from("vehicle_documents").select("id, truck_id, trailer_id, kind, reference_number, expires_on, verified_at, issuing_authority, notes, created_at, updated_at").is("archived_at", null);
  if (missing(read.error) || read.error) return 0;
  const docs = (read.data ?? []) as Doc[];
  const sample = (d: Doc) => ["registration", "inspection"].includes(d.kind) && SAMPLE_DOCUMENT.test(d.reference_number) && !d.verified_at && d.issuing_authority === "" && d.notes === "";
  const booked = new Map<string, number>();
  const work = await db.from("dispatch_assignments").select("truck_id, trailer_id, order_loads!inner(load_date)").eq("status", "active").gte("order_loads.load_date", today).limit(2000);
  for (const a of (work.data ?? []) as Array<{ truck_id: string | null; trailer_id: string | null }>) {
    for (const id of [a.truck_id, a.trailer_id]) if (id) booked.set(id, (booked.get(id) ?? 0) + 1);
  }
  const vehicle = (d: { truck_id: string | null; trailer_id: string | null }) => (d.truck_id ?? d.trailer_id) as string;
  let n = 0;
  for (const d of docs.filter((x) => sample(x) && x.expires_on !== null && x.expires_on < today)) {
    const renewed = addDays(today, d.kind === "inspection" ? 365 : 200);
    await must("renew sample document", db.from("vehicle_documents").update({ expires_on: renewed }).eq("id", d.id));
    d.expires_on = renewed;
    d.updated_at = ""; // changed now: no longer an untouched sample
    n++;
  }
  const marked = await db.from("vehicle_documents").select("id").eq("notes", LAPSED_SAMPLE_NOTE).limit(1);
  if (marked.error || (marked.data ?? []).length) return n;
  if (docs.some((d) => d.expires_on !== null && d.expires_on < today)) return n;
  const [trailers, trucks] = await Promise.all([
    db.from("trailers").select("id, unit_number").eq("active", true).eq("service_status", "in_service"),
    db.from("trucks").select("id, unit_number").eq("active", true).eq("service_status", "in_service").is("hauler_id", null),
  ]);
  const candidates = [
    ...((trailers.data ?? []) as Array<{ id: string; unit_number: string }>).map((v) => ({ ...v, trailer: true })),
    ...((trucks.data ?? []) as Array<{ id: string; unit_number: string }>).map((v) => ({ ...v, trailer: false })),
  ].sort((a, b) => (booked.get(a.id) ?? 0) - (booked.get(b.id) ?? 0) || Number(b.trailer) - Number(a.trailer) || b.unit_number.localeCompare(a.unit_number));
  const lapsed = addDays(today, -4);
  for (const v of candidates) {
    const own = docs.filter((d) => vehicle(d) === v.id && d.kind === "registration");
    if (!own.length) {
      await must("lapsed sample registration", db.from("vehicle_documents").insert({ ...(v.trailer ? { trailer_id: v.id } : { truck_id: v.id }), kind: "registration", title: v.trailer ? "Trailer registration" : "Registration", reference_number: `DEMO-REG-${v.unit_number}`, issuing_authority: "", expires_on: lapsed, notes: LAPSED_SAMPLE_NOTE, submission_key: randomUUID() }));
      return n + 1;
    }
    const untouched = own.length === 1 && sample(own[0]) && own[0].created_at === own[0].updated_at ? own[0] : null;
    if (untouched) {
      await must("lapsed sample registration", db.from("vehicle_documents").update({ expires_on: lapsed, notes: LAPSED_SAMPLE_NOTE }).eq("id", untouched.id));
      return n + 1;
    }
  }
  return n;
}

/**
 * Team: approved leave next week and a pending request for two drivers. The person viewing the demo (presenter persona
 * or prospect owner who drives relief) gets a pending day three weeks out, so the Driver mode's "My requests" is not
 * empty; pending leave does not affect dispatch, so their driving day stays as it is.
 */
async function timeOff(db: Db, today: string): Promise<number> {
  const total = await count(db, "time_off_requests");
  if (total === null) return 0;
  let n = 0;
  if (total === 0) {
    const people = (await must("employees", db.from("employees").select("id").eq("status", "active").not("driver_id", "is", null).is("user_id", null).order("full_name").limit(2))) as Array<{ id: string }>;
    if (people.length === 2) {
      const approved = (await must("time off", db.rpc("time_off_save", { p: { employee_id: people[0].id, category: "vacation", start_date: addDays(today, 7), end_date: addDays(today, 9), hours: 24, reason: "" } }))) as { id: string };
      await must("approve", db.rpc("time_off_decide", { p_id: approved.id, p_decision: "approved", p_note: "Approved. Enjoy the time off." }));
      await must("time off", db.rpc("time_off_save", { p: { employee_id: people[1].id, category: "personal", start_date: addDays(today, 12), end_date: addDays(today, 12), hours: 8, reason: "" } }));
      n += 2;
    }
  }
  const viewers = (await must("employees", db.from("employees").select("id").eq("status", "active").not("user_id", "is", null).not("driver_id", "is", null))) as Array<{ id: string }>;
  for (const v of viewers) {
    const mine = (await must("time off", db.from("time_off_requests").select("id").eq("employee_id", v.id).limit(1))) as Array<{ id: string }>;
    if (mine.length) continue;
    await must("time off", db.rpc("time_off_save", { p: { employee_id: v.id, category: "personal", start_date: addDays(today, 21), end_date: addDays(today, 21), hours: 8, reason: "" } }));
    n++;
  }
  return n;
}

/**
 * Time off on the Schedule (owner 2026-10-26): one approved, one pending and one denied request starting today, for
 * three different people, so the Schedule shows all three states. Through time_off_save and time_off_decide (the
 * page's own functions); found again by their reason, so Refresh adds nothing twice.
 */
async function scheduleTimeOff(db: Db, today: string): Promise<number> {
  if ((await count(db, "time_off_requests")) === null) return 0;
  const REASON = "Demo: shows on the Schedule.";
  const done = (await must("time off", db.from("time_off_requests").select("id").eq("reason", REASON).neq("status", "canceled"))) as Array<{ id: string }>;
  if (done.length) return 0;
  const people = (await must("employees", db.from("employees").select("id").eq("status", "active").order("full_name"))) as Array<{ id: string }>;
  const plan: Array<{ category: string; day: number; decision: "approved" | "denied" | null; note: string }> = [
    { category: "sick", day: 0, decision: "approved", note: "Approved. Feel better." },
    { category: "unpaid", day: 1, decision: null, note: "" },
    { category: "other", day: 2, decision: "denied", note: "Denied: two crews already off that day." },
  ];
  let n = 0;
  let i = 0;
  for (const step of plan) {
    while (i < people.length) {
      const who = people[i++];
      const saved = await db.rpc("time_off_save", { p: { employee_id: who.id, category: step.category, start_date: addDays(today, step.day), end_date: addDays(today, step.day), hours: 8, reason: REASON } });
      if (saved.error) continue;
      n++;
      if (step.decision) await db.rpc("time_off_decide", { p_id: (saved.data as { id: string }).id, p_decision: step.decision, p_note: step.note });
      break;
    }
  }
  return n;
}

/**
 * Time-off balances (20261112000100): one combined "Paid time off" bank (vacation and personal; full- and part-time)
 * and a fictional opening grant for each current employee who has no entry on it yet, so My balances, Banks and
 * balances and the request form show real numbers. Grants go through pto_adjust (owner's time_off.balances); amounts
 * are demo data, labelled as such in the history, never a policy.
 */
/**
 * Work schedules (migration 20261114000300): fictional weekly hours for current full- and part-time people without
 * one — full-time Monday–Friday 8 h (every third person 10 h days Monday–Thursday), part-time Monday, Wednesday and
 * Friday 6 h — so full-day time off counts scheduled hours in the demo. Existing schedules are kept; a second run adds
 * nothing. Skipped on a database without the table.
 */
async function workSchedules(db: Db): Promise<number> {
  const existing = await db.from("employee_work_schedules").select("employee_id");
  if (existing.error) return 0; // not installed yet
  const have = new Set(((existing.data ?? []) as Array<{ employee_id: string }>).map((r) => r.employee_id));
  const people = (await must("employees", db.from("employees").select("id, employment_type").in("status", ["active", "on_leave"]).in("employment_type", ["full_time", "part_time"]).order("full_name"))) as Array<{ id: string; employment_type: string }>;
  const rows = people.filter((p) => !have.has(p.id)).map((p, i) =>
    p.employment_type === "part_time"
      ? { employee_id: p.id, mon_hours: 6, tue_hours: 0, wed_hours: 6, thu_hours: 0, fri_hours: 6, sat_hours: 0, sun_hours: 0 }
      : i % 3 === 2
        ? { employee_id: p.id, mon_hours: 10, tue_hours: 10, wed_hours: 10, thu_hours: 10, fri_hours: 0, sat_hours: 0, sun_hours: 0 }
        : { employee_id: p.id, mon_hours: 8, tue_hours: 8, wed_hours: 8, thu_hours: 8, fri_hours: 8, sat_hours: 0, sun_hours: 0 });
  if (!rows.length) return 0;
  await must("work schedules", db.from("employee_work_schedules").insert(rows));
  return rows.length;
}

async function ptoBalances(db: Db, today: string): Promise<number> {
  const banks = await db.from("pto_banks").select("id, active");
  if (missing(banks.error)) return 0;
  if (banks.error) throw new Error(`Demo samples (time-off banks): ${banks.error.message}`);
  let n = 0;
  let bankId = ((banks.data ?? []) as Array<{ id: string; active: boolean }>).find((b) => b.active)?.id;
  if (!bankId) {
    if ((banks.data ?? []).length) return 0; // banks exist but none is active: the demo owner changed them, leave them be
    bankId = ((await must("time-off bank", db.rpc("pto_bank_save", { p: { name: "Paid time off", categories: ["vacation", "personal"], employment_types: ["full_time", "part_time"], waiting_days: 0 } }))) as { id: string }).id;
    n++;
  }
  const people = (await must("employees", db.from("employees").select("id, employment_type").in("status", ["active", "on_leave"]).in("employment_type", ["full_time", "part_time"]).order("full_name"))) as Array<{ id: string; employment_type: string }>;
  const have = new Set(((await must("balances", db.from("pto_ledger").select("employee_id").eq("bank_id", bankId))) as Array<{ employee_id: string }>).map((r) => r.employee_id));
  for (const [i, p] of people.entries()) {
    if (have.has(p.id)) continue;
    const hours = p.employment_type === "part_time" ? 16 : 40 + (i % 3) * 8;
    await must("time-off grant", db.rpc("pto_adjust", { p: { employee_id: p.id, bank_id: bankId, kind: "grant", hours, note: "Demo: opening balance (fictional)" } }));
    n++;
  }
  // Accruals (20261112000300): a fictional every-two-weeks policy for full-time employees, started eight weeks ago,
  // and one run so the history shows accrued hours. A demo with a policy already keeps it.
  const policies = await db.from("pto_policies").select("id").eq("bank_id", bankId).eq("active", true).limit(1);
  if (!missing(policies.error) && !policies.error && !(policies.data ?? []).length) {
    const start = addDays(today, -56);
    await must("time-off policy", db.rpc("pto_policy_save", { p: { bank_id: bankId, employment_type: "full_time", method: "per_pay_period", amount: 3.08, pay_period: "biweekly", anchor_date: start, effective_from: start } }));
    const run = (await must("time-off accruals", db.rpc("pto_run_accruals", { p_through: today }))) as { entries: number };
    n += 1 + run.entries;
  }
  return n;
}

/** A draft quote for an existing customer, priced with a line copied from the demo's own orders. */
async function quotes(db: Db, today: string): Promise<number> {
  if ((await count(db, "quotes")) !== 0) return 0;
  const lines = (await must("order lines", db.from("order_lines").select("kind, calc_method, material_id, charge_item_id, description, unit_code, quantity, unit_rate_cents, taxable").order("line_no").limit(1))) as Array<Record<string, unknown>>;
  const customers = (await must("customers", db.from("customers").select("id").order("name").limit(1))) as Array<{ id: string }>;
  if (!lines.length || !customers.length) return 0;
  const site = ((await db.from("customer_sites").select("label, line1, city").eq("customer_id", customers[0].id).limit(1)).data ?? [])[0] as { label: string; line1: string; city: string } | undefined;
  const base = Object.fromEntries(Object.entries(lines[0]).filter(([, v]) => v !== null));
  await must("quote", db.rpc("save_quote_draft", { p_payload: {
    customer_id: customers[0].id, quote_date: today, valid_until: addDays(today, 30), tax_rate_bp: 0,
    ...(site ? { site_label: site.label, site_line1: site.line1, site_city: site.city } : {}),
    lines: [{ ...base, quantity: String(Number(base.quantity ?? 1) * 4) }],
  } }));
  return 1;
}

/**
 * Quotes show their locked, issued versions only once a version is issued. Demos never send email (the app records a
 * preview), so the sample uses the app's manual path: a second quote, copied like the draft above, marked as handed to
 * the customer outside Taviron. That locks version 1 and the quote reads Sent; nothing is sent. Added only while the
 * demo has no quote beyond Draft.
 */
async function issuedQuote(db: Db, today: string): Promise<number> {
  const beyondDraft = await db.from("quotes").select("id").neq("status", "draft").limit(1);
  if (missing(beyondDraft.error)) return 0;
  if (beyondDraft.error) throw new Error(`Demo samples (issued quote): ${beyondDraft.error.message}`);
  if ((beyondDraft.data ?? []).length) return 0;
  const lines = (await must("order lines", db.from("order_lines").select("kind, calc_method, material_id, charge_item_id, description, unit_code, quantity, unit_rate_cents, taxable").order("line_no").limit(1))) as Array<Record<string, unknown>>;
  const customers = (await must("customers", db.from("customers").select("id").order("name").limit(2))) as Array<{ id: string }>;
  const customer = customers[1] ?? customers[0];
  if (!lines.length || !customer) return 0;
  const site = ((await db.from("customer_sites").select("label, line1, city").eq("customer_id", customer.id).limit(1)).data ?? [])[0] as { label: string; line1: string; city: string } | undefined;
  const base = Object.fromEntries(Object.entries(lines[0]).filter(([, v]) => v !== null));
  const saved = (await must("issued quote", db.rpc("save_quote_draft", { p_payload: {
    customer_id: customer.id, quote_date: addDays(today, -3), valid_until: addDays(today, 27), tax_rate_bp: 0,
    ...(site ? { site_label: site.label, site_line1: site.line1, site_city: site.city } : {}),
    lines: [{ ...base, quantity: String(Number(base.quantity ?? 1) * 6) }],
  } }))) as { quote_id: string; edit_seq: number };
  await must("mark sent", db.rpc("mark_quote_sent", { p_quote_id: saved.quote_id, p_expected_edit_seq: saved.edit_seq, p_note: "Demo: printed and handed to the customer at the yard (fictional. Nothing was sent)." }));
  return 1;
}

/**
 * "PO required" on acceptance (owner 2026-11-17, BL1): one sent quote for a demo customer marked "PO required", without a
 * PO, so Mark accepted asks for it. Issued through the manual path (nothing is sent); added once (marked by its project
 * name). None when the demo has no such customer.
 */
async function poQuote(db: Db, today: string): Promise<number> {
  const done = await db.from("quote_versions").select("id").eq("project_name", "PO needed on acceptance (demo)").limit(1);
  if (missing(done.error)) return 0;
  if (done.error) throw new Error(`Demo samples (PO quote): ${done.error.message}`);
  if ((done.data ?? []).length) return 0;
  const customer = ((await db.from("customers").select("id").eq("po_required", true).eq("active", true).order("name").limit(1)).data ?? [])[0] as { id: string } | undefined;
  const line = ((await db.from("order_lines").select("kind, calc_method, material_id, charge_item_id, description, unit_code, quantity, unit_rate_cents, taxable").eq("calc_method", "per_unit").or("material_id.not.is.null,charge_item_id.not.is.null").order("line_no").limit(1)).data ?? [])[0] as Record<string, unknown> | undefined;
  if (!customer || !line) return 0;
  const base = Object.fromEntries(Object.entries(line).filter(([, v]) => v !== null));
  const saved = (await must("PO quote", db.rpc("save_quote_draft", { p_payload: {
    customer_id: customer.id, quote_date: addDays(today, -2), valid_until: addDays(today, 28), tax_rate_bp: 0,
    project_name: "PO needed on acceptance (demo)",
    lines: [{ ...base, quantity: String(Number(base.quantity ?? 1) * 4) }],
  } }))) as { quote_id: string; edit_seq: number };
  await must("mark sent", db.rpc("mark_quote_sent", { p_quote_id: saved.quote_id, p_expected_edit_seq: saved.edit_seq, p_note: "Demo: emailed from the office's own inbox (fictional. Nothing was sent)." }));
  return 1;
}

/** One open "Mistake on my ticket" report on a demo driver's ticket (TM1, 20261120024720); added once. */
async function ticketMistake(db: Db): Promise<number> {
  const r = await db.rpc("demo_ticket_mistake_sample");
  if (missing(r.error)) return 0;
  if (r.error) throw new Error(`Demo samples (ticket mistake): ${r.error.message}`);
  return Number(r.data ?? 0);
}

/**
 * Quote win/loss history (B95): eight fictional quotes, issued through the app's manual path (nothing is sent), then
 * decided — three accepted (each becomes its Confirmed order, as in the app), three declined with a reason and two
 * expired — across the demo's customers and up to three catalog materials or charges, with won rates a little under lost ones. Added once
 * (marked by the project name).
 */
async function quoteHistory(db: Db, today: string): Promise<number> {
  const done = await db.from("quote_versions").select("id").like("project_name", "Quote history (demo)%").limit(1);
  if (missing(done.error)) return 0;
  if (done.error) throw new Error(`Demo samples (quote history): ${done.error.message}`);
  if ((done.data ?? []).length) return closeHistoryOrders(db);
  // Catalog lines of the demo's own orders: materials for a supplier, hauling charges for a freight hauler.
  const lines = (await must("order lines", db.from("order_lines").select("kind, material_id, charge_item_id, description, unit_code, unit_rate_cents").eq("calc_method", "per_unit").or("material_id.not.is.null,charge_item_id.not.is.null").order("line_no").limit(60))) as Array<{ kind: string; material_id: string | null; charge_item_id: string | null; description: string; unit_code: string; unit_rate_cents: number }>;
  const materials = [...new Map(lines.map((l) => [l.material_id ?? l.charge_item_id, l])).values()].slice(0, 3);
  const customers = (await must("customers", db.from("customers").select("id").order("name").limit(4))) as Array<{ id: string }>;
  if (!materials.length || !customers.length) return 0;
  const plan: Array<{ outcome: "accepted" | "declined" | "expired"; reason: string; markup: number }> = [
    { outcome: "accepted", reason: "", markup: 0.97 },
    { outcome: "declined", reason: "Went with a supplier closer to the site (demo).", markup: 1.08 },
    { outcome: "accepted", reason: "", markup: 1.0 },
    { outcome: "declined", reason: "Price per ton too high for the budget (demo).", markup: 1.12 },
    { outcome: "expired", reason: "No answer before the quote expired (demo).", markup: 1.05 },
    { outcome: "accepted", reason: "", markup: 0.98 },
    { outcome: "declined", reason: "Project postponed to next season (demo).", markup: 1.02 },
    { outcome: "expired", reason: "", markup: 1.1 },
  ];
  let n = 0;
  for (const [i, p] of plan.entries()) {
    const m = materials[i % materials.length];
    const customer = customers[i % customers.length];
    const site = ((await db.from("customer_sites").select("id, label, line1, city").eq("customer_id", customer.id).limit(1)).data ?? [])[0] as { id: string; label: string; line1: string; city: string } | undefined;
    const saved = (await must("history quote", db.rpc("save_quote_draft", { p_payload: {
      // Decided quotes lie in the past (UX13): quoted 60 to 25 days ago, each valid 20 days, so an expired one has expired.
      customer_id: customer.id, quote_date: addDays(today, -60 + i * 5), valid_until: addDays(today, -40 + i * 5), tax_rate_bp: 0,
      project_name: `Quote history (demo) ${i + 1}`,
      ...(site ? { site_id: site.id, site_label: site.label, site_line1: site.line1, site_city: site.city } : {}),
      lines: [{ kind: m.kind, calc_method: "per_unit", ...(m.material_id ? { material_id: m.material_id } : { charge_item_id: m.charge_item_id }), description: m.description, unit_code: m.unit_code, quantity: String(m.unit_code === "load" ? 2 + (i % 3) : 18 + i * 6), unit_rate_cents: Math.max(100, Math.round(Number(m.unit_rate_cents) * p.markup)) }],
    } }))) as { quote_id: string; edit_seq: number };
    await must("mark sent", db.rpc("mark_quote_sent", { p_quote_id: saved.quote_id, p_expected_edit_seq: saved.edit_seq, p_note: "Demo: handed to the customer outside Taviron (fictional. Nothing was sent)." }));
    await must("decide", db.rpc("set_quote_status", { p_quote_id: saved.quote_id, p_status: p.outcome, p_note: p.reason }));
    n++;
  }
  await closeHistoryOrders(db);
  return n;
}

/**
 * Quote pricing help (B114): four more decided quotes for the item and unit of the demo's open draft quote — three won
 * around its rate, one lost above it — so the draft shows a suggestion with its reasoning. Issued through the manual path
 * (nothing is sent), added once (marked by the project name); accepted ones are closed like the quote history.
 */
async function pricingHistory(db: Db, today: string): Promise<number> {
  const done = await db.from("quote_versions").select("id").like("project_name", "Pricing history (demo)%").limit(1);
  if (missing(done.error)) return 0;
  if (done.error) throw new Error(`Demo samples (pricing history): ${done.error.message}`);
  if ((done.data ?? []).length) return 0;
  const draft = ((await db.from("quotes").select("current_version_id").in("status", ["draft", "sent"]).order("created_at").limit(1)).data ?? [])[0] as { current_version_id: string | null } | undefined;
  if (!draft?.current_version_id) return 0;
  const line = ((await db.from("quote_lines").select("kind, material_id, charge_item_id, description, unit_code, unit_rate_cents").eq("quote_version_id", draft.current_version_id).eq("calc_method", "per_unit").or("material_id.not.is.null,charge_item_id.not.is.null").order("line_no").limit(1)).data ?? [])[0] as
    { kind: string; material_id: string | null; charge_item_id: string | null; description: string; unit_code: string; unit_rate_cents: number | null } | undefined;
  const customers = (await must("customers", db.from("customers").select("id").order("name").limit(3))) as Array<{ id: string }>;
  if (!line?.unit_rate_cents || !customers.length) return 0;
  const plan = [
    { outcome: "accepted", reason: "", markup: 0.97 },
    { outcome: "accepted", reason: "", markup: 1.0 },
    { outcome: "declined", reason: "Another supplier was cheaper per unit (demo).", markup: 1.14 },
    { outcome: "accepted", reason: "", markup: 1.03 },
  ] as const;
  let n = 0;
  for (const [i, p] of plan.entries()) {
    const customer = customers[i % customers.length];
    const site = ((await db.from("customer_sites").select("id, label, line1, city").eq("customer_id", customer.id).limit(1)).data ?? [])[0] as { id: string; label: string; line1: string; city: string } | undefined;
    const saved = (await must("pricing quote", db.rpc("save_quote_draft", { p_payload: {
      customer_id: customer.id, quote_date: addDays(today, -60 + i * 5), valid_until: addDays(today, -30 + i * 5), tax_rate_bp: 0,
      project_name: `Pricing history (demo) ${i + 1}`,
      ...(site ? { site_id: site.id, site_label: site.label, site_line1: site.line1, site_city: site.city } : {}),
      lines: [{ kind: line.kind, calc_method: "per_unit", ...(line.material_id ? { material_id: line.material_id } : { charge_item_id: line.charge_item_id }), description: line.description, unit_code: line.unit_code, quantity: String(line.unit_code === "load" ? 3 : 40 + i * 10), unit_rate_cents: Math.max(100, Math.round(line.unit_rate_cents * p.markup)) }],
    } }))) as { quote_id: string; edit_seq: number };
    await must("mark sent", db.rpc("mark_quote_sent", { p_quote_id: saved.quote_id, p_expected_edit_seq: saved.edit_seq, p_note: "Demo: handed to the customer outside Taviron (fictional. Nothing was sent)." }));
    await must("decide", db.rpc("set_quote_status", { p_quote_id: saved.quote_id, p_status: p.outcome, p_note: p.reason }));
    n++;
  }
  await closeHistoryOrders(db);
  return n;
}

/**
 * The accepted history quotes became Confirmed orders (as in the app). They are past sales kept for the win rate, not
 * work to schedule, so they are canceled with a note — otherwise they would fill "Needs scheduling" on the board.
 * Idempotent: only history orders still Confirmed; existing demos are tidied by Refresh.
 */
async function closeHistoryOrders(db: Db): Promise<number> {
  const open: Array<{ id: string }> = [];
  for (const prefix of ["Quote history (demo)%", "Pricing history (demo)%"]) {
    open.push(...((await must("history orders", db.from("orders").select("id").like("project_name", prefix).eq("status", "confirmed"))) as Array<{ id: string }>));
  }
  for (const o of open) {
    await must("close history order", db.rpc("set_order_status", { p_order_id: o.id, p_status: "canceled", p_note: "Sample quote history: kept to show the win rate, not work to schedule (demo)." }));
  }
  return 0;
}

/**
 * The Driver and "Dispatcher who also drives" previews show the signed-in person's own day. In the presenter demo
 * the presenter is linked to a relief driver; a prospect owner (a linked employee without a driver record) gets the
 * same: a relief-driver record with valid qualifications and, when the rules allow, one of today's open loads.
 */
/**
 * The owner's relief day also has one load from yesterday that was delivered but whose ticket is not entered yet
 * (owner 2026-11-09: My Day should not read "Tickets to enter 0"). Added only while the owner has no earlier load
 * without a ticket, so a daily Refresh never piles them up. Fictional; nothing is sent.
 */
async function ownerTicketToEnter(db: Db, today: string): Promise<number> {
  const drivers = ((await db.from("drivers").select("id").not("user_id", "is", null).eq("active", true)).data ?? []) as Array<{ id: string }>;
  if (drivers.length === 0) return 0;
  const ids = drivers.map((d) => d.id);
  const earlier = ((await db.from("dispatch_assignments").select("load_id, order_loads!inner(load_date)").eq("status", "active").in("driver_id", ids).lt("order_loads.load_date", today)).data ?? []) as Array<{ load_id: string }>;
  if (earlier.length) {
    const ticketed = new Set((((await db.from("delivery_tickets").select("load_id").in("load_id", earlier.map((e) => e.load_id))).data ?? []) as Array<{ load_id: string }>).map((t) => t.load_id));
    if (earlier.some((e) => !ticketed.has(e.load_id))) return 0;
  }
  const yesterday = addDays(today, -1);
  const source = ((await db.from("order_loads").select("order_id").eq("load_date", yesterday).limit(1)).data ?? []) as Array<{ order_id: string }>;
  if (source.length === 0) return 0;
  const made = await db.rpc("save_order_load", { p_payload: { order_id: source[0].order_id, load_date: yesterday, start_time: "13:00", end_time: "14:30", planned_quantity: "", unit_code: "", notes: "Demo: delivered; the driver has not entered the ticket yet." } });
  if (missing(made.error)) return 0;
  if (made.error) throw new Error(`Demo samples (ticket to enter): ${made.error.message}`);
  const loadId = (made.data as { load_id: string }).load_id;
  const busy = new Set((((await db.from("dispatch_assignments").select("truck_id, order_loads!inner(load_date)").eq("status", "active").eq("order_loads.load_date", yesterday)).data ?? []) as Array<{ truck_id: string | null }>).map((a) => a.truck_id));
  const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((t) => t.id)];
  for (const t of [...trucks.filter((x) => !busy.has(x.id)), ...trucks.filter((x) => busy.has(x.id))]) {
    for (const tr of trailers) {
      const a = await demoAssign(db, { p_load_id: loadId, p_truck_id: t.id, p_trailer_id: tr, p_driver_id: ids[0], p_note: "" });
      if (!a.error) return 1;
    }
  }
  // No crew fits: leave no unassigned stray load behind.
  await db.rpc("cancel_order_load", { p_load_id: loadId, p_reason: "Demo sample could not be assigned." });
  return 0;
}

/** Minutes since midnight in the company's time zone. */
function minutesNow(timeZone: string, at = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return (n("hour") % 24) * 60 + n("minute");
}
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/**
 * Every driver who signs in to a demo (the presenter's relief driver, a prospect owner's relief driver; the Driver and
 * "Dispatcher who also drives" previews show that person's own day) has a realistic day at any time of day (owner
 * 2026-11-28: My Day read "Loads today 0" in the evening): a load under way now (left the pickup, on the way to the
 * site), a load still to come, and a load delivered earlier today whose ticket is not entered yet. The day's other
 * samples are fixed clock times (7:30 AM, 1 PM, …) and the relief day was only given once, when the driver record was
 * made, so from the second day on, and every evening, the person's My Day was empty.
 *
 * Each kind is added only while the driver has none today, so the Refresh (every two hours, auto-refresh.ts) never piles
 * them up; the windows are sized to that interval (the load under way covers the next 80 minutes, the next one starts
 * after two hours). Loads go on an order that already has loads today, through the real load and assignment functions
 * (the dispatch rules decide; a refused one is canceled, never left unassigned); stop times are recorded as the office
 * does. Fictional; nothing is sent. Late at night the next load is tomorrow morning; just after midnight nothing was
 * delivered yet today (yesterday's ticket to enter is ownerTicketToEnter).
 */
async function signedInDriverDay(db: Db, today: string): Promise<number> {
  const drivers = ((await db.from("drivers").select("id").not("user_id", "is", null).eq("active", true)).data ?? []) as Array<{ id: string }>;
  if (!drivers.length) return 0;
  const tz = (((await db.from("company_settings").select("timezone").maybeSingle()).data ?? null) as { timezone?: string | null } | null)?.timezone || "America/Chicago";
  const nowMin = minutesNow(tz);
  const now = Date.now();
  const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((t) => t.id)];
  // An order that already runs today (scheduled, with loads today): the new loads join it.
  const todays = ((await db.from("order_loads").select("order_id, orders!inner(status)").eq("load_date", today).neq("status", "canceled").in("orders.status", ["scheduled", "in_progress", "confirmed"]).limit(20)).data ?? []) as unknown as Array<{ order_id: string }>;
  const withStops = new Set((((await db.from("order_stops").select("order_id").is("removed_at", null)).data ?? []) as Array<{ order_id: string }>).map((x) => x.order_id));
  const sources = [...new Set(todays.map((t) => t.order_id))].sort((a, b) => Number(withStops.has(a)) - Number(withStops.has(b)));
  if (!sources.length) return 0;

  const NOT_ASSIGNED = "Demo sample could not be assigned.";
  /**
   * A load on `day` at the first of these windows (minutes) that a crew can take, assigned to the driver; null when none
   * can. One load is made and moved from window to window (save_order_load edits it), so trying several leaves at most
   * one row behind; when none fits it is canceled (a refused sample is never left unassigned), and the same windows are
   * not tried again within one Refresh interval. Tractors need a trailer and every demo trailer can be out at one time of day:
   * a single window often found no crew and was tried again at every run, a new canceled row each time (demo-samples,
   * 2026-11-29: a second Refresh added 2 loads).
   */
  const addLoad = async (driverId: string, day: string, windows: DayWindow[], note: string): Promise<{ id: string; starts: number; ends: number } | null> => {
    if (!windows.length) return null;
    const since = new Date(now - 110 * 60_000).toISOString();
    // (The canceled load keeps the last window tried: the same windows again, within the interval, are not retried.)
    const [lastStart, lastEnd] = windows[windows.length - 1];
    const tried = await db.from("order_loads").select("id").eq("load_date", day).eq("notes", note).eq("status", "canceled").eq("cancel_reason", NOT_ASSIGNED)
      .eq("start_time", `${hhmm(lastStart)}:00`).eq("end_time", `${hhmm(lastEnd)}:00`).gte("created_at", since).limit(1);
    if (!tried.error && (tried.data ?? []).length) return null;
    let loadId: string | null = null;
    for (const [start, end] of windows) {
      const payload = { order_id: sources[0], load_date: day, start_time: hhmm(start), end_time: hhmm(end), planned_quantity: "", unit_code: "", notes: note };
      const saved: { data: unknown; error: unknown } = await db.rpc("save_order_load", { p_payload: loadId ? { ...payload, load_id: loadId } : payload });
      if (saved.error) continue;
      loadId = (saved.data as { load_id: string }).load_id;
      for (const t of trucks) {
        for (const tr of trailers) {
          const a = await demoAssign(db, { p_load_id: loadId, p_truck_id: t.id, p_trailer_id: tr, p_driver_id: driverId, p_note: "" });
          if (!a.error) {
            const row = ((await db.from("order_loads").select("starts_at, ends_at").eq("id", loadId).single()).data ?? null) as { starts_at: string; ends_at: string } | null;
            return { id: loadId, starts: row ? Date.parse(row.starts_at) : now, ends: row ? Date.parse(row.ends_at) : now };
          }
        }
      }
    }
    if (loadId) await db.rpc("cancel_order_load", { p_load_id: loadId, p_reason: NOT_ASSIGNED });
    return null;
  };
  const stop = (load: string, s: "pickup" | "site", event: "arrive" | "depart", at: number) =>
    db.rpc("load_stop_mark_at", { p_load: load, p_stop: s, p_event: event, p_at: new Date(Math.min(at, now)).toISOString() });
  /** Arrived at the pickup and left it, as the office records a driver's taps, within the time the load has run so far. */
  const leftPickup = async (load: string, starts: number) => {
    const ran = Math.max(0, now - starts);
    await stop(load, "pickup", "arrive", starts + Math.min(5 * 60_000, ran / 3));
    await stop(load, "pickup", "depart", starts + Math.min(20 * 60_000, (2 * ran) / 3));
  };
  let n = 0;
  for (const d of drivers) {
    // Today's and tomorrow's loads: late at night the load still to come is tomorrow morning's (made once, not at every run).
    const mine = ((await db.from("dispatch_assignments").select("load_id, order_loads!inner(load_date, starts_at, ends_at, status)").eq("status", "active").eq("driver_id", d.id).in("order_loads.load_date", [today, addDays(today, 1)])).data ?? []) as unknown as Array<{ load_id: string; order_loads: { load_date: string; starts_at: string; ends_at: string; status: string } }>;
    const upcoming = mine.filter((m) => m.order_loads.status !== "canceled");
    const live = upcoming.filter((m) => m.order_loads.load_date === today);
    const ids = live.map((m) => m.load_id).concat(["00000000-0000-0000-0000-000000000000"]);
    const ticketed = new Set((((await db.from("delivery_tickets").select("load_id").in("load_id", ids)).data ?? []) as Array<{ load_id: string }>).map((t) => t.load_id));
    const departed = new Set((((await db.from("load_stop_times").select("load_id").eq("stop", "pickup").not("departed_at", "is", null).in("load_id", ids)).data ?? []) as Array<{ load_id: string }>).map((t) => t.load_id));
    const startsOf = (m: (typeof upcoming)[number]) => Date.parse(m.order_loads.starts_at);
    const endsOf = (m: (typeof upcoming)[number]) => Date.parse(m.order_loads.ends_at);
    // The driver's day in minutes (company time zone): new loads never overlap one they already have (the dispatch
    // rules would refuse them).
    const busy = live.map((m) => [minutesNow(tz, new Date(startsOf(m))), Math.max(minutesNow(tz, new Date(startsOf(m))) + 5, minutesNow(tz, new Date(endsOf(m))))] as DayWindow);
    // Under way now: left the pickup, on the way to the site. When a load of theirs is already under way (one booked
    // for them, or another sample's), that is the load: it gets the pickup departure the office records, never a second
    // load beside it (a 4 PM load booked for the owner read "under way" without having left the pickup).
    const under = live.filter((m) => startsOf(m) <= now && now < endsOf(m) && !ticketed.has(m.load_id));
    if (under.length) {
      if (nowMin >= 20 && !under.some((m) => departed.has(m.load_id))) await leftPickup(under[0].load_id, startsOf(under[0]));
    } else {
      // From 00:20 to 23:50, running at least 20 more minutes where the day allows (src/lib/demo/driver-day.ts).
      const windows = underWayWindows(nowMin, busy);
      if (windows.length) {
        const load = await addLoad(d.id, today, windows, "Demo: under way now (left the pickup).");
        if (load) {
          n++;
          busy.push([minutesNow(tz, new Date(load.starts)), minutesNow(tz, new Date(load.ends))]);
          await leftPickup(load.id, load.starts);
        }
      }
    }
    // Still to come: today when it fits, otherwise tomorrow morning.
    if (!upcoming.some((m) => startsOf(m) > now)) {
      const later = nextWindows(nowMin, busy);
      const made = (later.length ? await addLoad(d.id, today, later, "Demo: the next load today.") : null)
        ?? (await addLoad(d.id, addDays(today, 1), TOMORROW_WINDOWS, "Demo: first load tomorrow."));
      if (made) n++;
    }
    // Delivered earlier today, ticket not entered yet.
    if (!live.some((m) => endsOf(m) <= now && !ticketed.has(m.load_id))) {
      const load = await addLoad(d.id, today, deliveredWindows(nowMin, busy), "Demo: delivered; the driver has not entered the ticket yet.");
      if (load) {
        n++;
        await stop(load.id, "pickup", "arrive", load.starts);
        await stop(load.id, "pickup", "depart", load.starts + 15 * 60_000);
        await stop(load.id, "site", "arrive", load.ends - 20 * 60_000);
        await stop(load.id, "site", "depart", load.ends - 5 * 60_000);
      }
    }
  }
  return n;
}

async function ownerDriverDay(db: Db, today: string): Promise<number> {
  const owners = ((await db.from("employees").select("id, full_name, user_id").not("user_id", "is", null).is("driver_id", null).eq("department", "management")).data ?? []) as Array<{ id: string; full_name: string; user_id: string }>;
  let n = 0;
  for (const o of owners) {
    const existing = ((await db.from("drivers").select("id").eq("user_id", o.user_id).limit(1)).data ?? []) as Array<{ id: string }>;
    if (existing.length) continue;
    const d = (await must("relief driver", db.from("drivers").insert({ name: o.full_name, user_id: o.user_id, notes: "Demo: the owner drives relief shifts.", active: true }).select("id").single())) as { id: string };
    await must("link", db.from("employees").update({ driver_id: d.id }).eq("id", o.id));
    const verified = new Date().toISOString();
    await must("qualifications", db.from("driver_qualifications").insert([
      { driver_id: d.id, kind: "cdl", cdl_class: "A", expires_on: addDays(today, 700), verified_at: verified },
      { driver_id: d.id, kind: "medical_card", expires_on: addDays(today, 300), verified_at: verified },
    ]));
    n += 2;
    // One open load today (or tomorrow), with a truck free at that time; refused assignments stay open. Each candidate
    // load is tried in turn until the dispatch rules accept one: a single pick that no crew could take (all its trucks
    // busy or in the shop) left the owner without a day, and My Day without loads (CI 2026-11-18).
    const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
    // Tractors need a trailer: try without one, then each in-service trailer; the dispatch rules decide.
    const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((t) => t.id)];
    let assigned = false;
    for (const day of [today, addDays(today, 1)]) {
      const open = ((await db.from("order_loads").select("id, order_id, starts_at, ends_at, orders(customer_id, site_line1)").eq("load_date", day).eq("status", "planned").order("starts_at").order("id")).data ?? []) as unknown as Array<{ id: string; order_id: string; orders: { customer_id: string; site_line1: string } | null }>;
      const booked = new Set((((await db.from("dispatch_assignments").select("load_id").eq("status", "active")).data ?? []) as Array<{ load_id: string }>).map((a) => a.load_id));
      // A load at a site with directions first, so My Day shows the site directions check (B51).
      const withDirections = (((await db.from("customer_sites").select("customer_id, line1").neq("directions", "")).data ?? []) as Array<{ customer_id: string; line1: string }>);
      const atSite = (l: (typeof open)[number]) => withDirections.some((x) => x.customer_id === l.orders?.customer_id && x.line1.trim() === l.orders?.site_line1.trim());
      // Not an order that makes stops (MK2) first: its card shows the stops route, and My Day should show the plain
      // pickup (UX7). An order with stops only when no plain load can be assigned.
      const withStops = new Set((((await db.from("order_stops").select("order_id").is("removed_at", null)).data ?? []) as Array<{ order_id: string }>).map((x) => x.order_id));
      const allFree = open.filter((l) => !booked.has(l.id));
      const plain = allFree.filter((l) => !withStops.has(l.order_id));
      const stops = allFree.filter((l) => withStops.has(l.order_id));
      const byDirections = (list: typeof open) => [...list.filter(atSite), ...list.filter((l) => !atSite(l))];
      // A few candidates at most, so Refresh stays quick on a busy demo day.
      for (const load of [...byDirections(plain), ...byDirections(stops)].slice(0, 6)) {
        for (const t of trucks) {
          for (const tr of trailers) {
            const a = await demoAssign(db, { p_load_id: load.id, p_truck_id: t.id, p_trailer_id: tr, p_driver_id: d.id, p_note: "" });
            if (!a.error) { assigned = true; break; }
          }
          if (assigned) break;
        }
        if (assigned) break;
      }
      if (assigned) { n++; break; }
    }
  }
  return n;
}

/**
 * Command Center: "Assigned to you" is empty until someone assigns an item. One open item that stays open in a demo
 * (a ticket to review, a blocked billing order, equipment out of service; failing those, the first open item) is assigned to the person viewing the demo through the real assignment path, which checks
 * that their role can resolve it. Added only while the demo has never had an assignment.
 */
async function assignedItem(db: Db, me: string): Promise<number> {
  const existing = await count(db, "exception_assignments");
  if (existing === null || existing > 0) return 0;
  // Kinds that stay open in a demo first (a load without a truck may be assigned by another sample).
  for (const kind of ["ticket_review", "billing_blocked", "equipment_out_of_service", "missing_ticket", null]) {
    const page = await db.rpc("command_center_exceptions", { p_kind: kind, p_mine: false, p_limit: 5, p_offset: 0, p_hidden: false });
    if (missing(page.error)) return 0;
    for (const item of ((page.data as { items?: Array<{ exception_key: string }> } | null)?.items ?? [])) {
      const r = await db.rpc("assign_exception", { p_key: item.exception_key, p_user_id: me, p_note: "Demo: please take this one today." });
      if (!r.error) return 1;
    }
  }
  return 0;
}

/** An operational workspace for an upcoming scheduled order, created through the real feature (members follow dispatch). */
async function workspace(db: Db, today: string, me: string): Promise<number> {
  // operation_workspaces is visible to everyone with comms.operations (owners), so this sees workspaces others made.
  const existing = await count(db, "operation_workspaces");
  if (existing === null || existing > 0) return 0;
  const orders = ((await db.from("orders").select("id, order_number").eq("status", "scheduled").gte("scheduled_start", today).order("scheduled_start").limit(1)).data ?? []) as Array<{ id: string; order_number: string }>;
  if (!orders.length) return 0;
  const dir = await db.rpc("comm_directory");
  if (missing(dir.error)) return 0;
  const staff = (((dir.data ?? []) as Array<{ user_id: string }>).map((p) => p.user_id)).filter((id) => id !== me);
  const r = await db.rpc("comm_create_operation", { p_title: `${orders[0].order_number} job`, p: { scope_type: "project", order_ids: [orders[0].id] }, p_staff: staff });
  if (missing(r.error)) return 0;
  if (r.error) throw new Error(`Demo samples (workspace): ${r.error.message}`);
  return 1;
}

/**
 * Customer portal (20261120000700): entitle and open the demo's portal with a public page, plus a few published help
 * articles. Entitlement is the platform owner's call (platform_portal_set_entitlement): when the person refreshing may
 * not set it, the portal stays closed and the refresh report says so (PORTAL_NOT_OPENED). The company's own portal
 * choices are never overwritten.
 */
async function customerPortal(db: Db, notes: string[]): Promise<number> {
  const state = await db.rpc("portal_admin_state");
  if (missing(state.error)) return 0;
  let added = 0;
  const s = state.data as { entitled: boolean; slug: string; settings: Record<string, unknown> | null };
  const { data: access } = await db.rpc("my_access");
  const companyId = (access as { company_id?: string } | null)?.company_id;
  let entitled = s.entitled;
  if (!entitled && companyId) {
    const r = await db.rpc("platform_portal_set_entitlement", { p_company: companyId, p_entitled: true, p_note: "Demo company (sample data)" });
    if (!r.error) {
      added++;
      entitled = true;
    }
  }
  if (!entitled) notes.push(PORTAL_NOT_OPENED);
  // Settings only once the demo is entitled (a company cannot turn on a portal it is not entitled to).
  if (entitled && !s.settings) {
    const r = await db.rpc("portal_save_settings", {
      p: {
        enabled: true, public_page: true, feature_orders: true, feature_quotes: true, feature_documents: true, feature_support: true, feature_help: true, feature_tracking: true,
        welcome: "Welcome to our customer portal. Follow your orders and deliveries, see your quotes and ask us anything. (Demo company: all records are fictional.)",
        hours: "Mon–Fri 6:30 AM – 5:00 PM\nSat 7:00 AM – noon",
      },
    });
    if (!r.error) added++;
  }
  const existing = await count(db, "portal_help_articles");
  if (existing === 0) {
    const articles: Array<[string, string, string]> = [
      ["Ordering", "How do I place an order?", "Request a quote in the portal (Quotes → Request a Quote) or call the office. Once you accept a quote and we confirm it, your order appears under Orders with its planned deliveries. (Sample article in a demo company.)"],
      ["Deliveries", "What should the site have ready?", "A clear, safe place to dump, a contact on site, and the gate code if there is one. Add site notes when you request a quote. (Sample article in a demo company.)"],
      ["Tickets", "How do I get a copy of a delivery ticket?", "Open the order under Orders, then open the ticket. Each ticket has a printable customer copy. (Sample article in a demo company.)"],
    ];
    for (const [category, title, body] of articles) {
      const r = await db.rpc("portal_help_save", { p_id: null, p_title: title, p_category: category, p_body: body, p_status: "published" });
      if (r.error) throw new Error(`Demo samples (portal help): ${r.error.message}`);
      added++;
    }
  }
  return added;
}


/**
 * Route Planner (B10, 20261120002600): saved places around the demo's own yard, routing dimensions on two trucks, saved
 * routes, and today's routes (up to three of today's open loads assigned through assign_load; the dispatch rules decide
 * and a refusal leaves the load open).
 *
 * Places are fictional (named so) and placed a few miles out from the yard, not at real businesses; their address is
 * the demo's own town only. One of each kind, a yard per extra dispatch base (Growth and Professional demos), and one
 * place without a location yet so locating can be tried. Each place and route is added by name when missing, so
 * existing demos receive new samples on Refresh and a person's own edits are kept.
 */
export const DEMO_PLACES = [
  { kind: "yard", name: "Main yard (demo)", d: [0, 0], notes: "Demo: trucks start and end the day here." },
  { kind: "quarry", name: "North Pit (fictional)", d: [0.11, -0.04], notes: "Demo: scale house opens 6:00. Queue on the east lane." },
  { kind: "quarry", name: "River Gravel Pit (fictional)", d: [-0.08, 0.12], notes: "Demo: washed stone and sand." },
  { kind: "plant", name: "Asphalt Plant 2 (fictional)", d: [0.03, 0.19], notes: "Demo: hot mix loads by appointment." },
  { kind: "terminal", name: "Rail Terminal (fictional)", d: [-0.14, -0.09], notes: "Demo: rail-delivered stone; trucks load at track 3." },
  { kind: "pickup", name: "Sand Pickup, Hwy 24 (fictional)", d: [0.06, -0.16], notes: "Demo: self-load; bring a ticket from the office." },
  { kind: "other", name: "Overflow parking (demo, not located yet)", d: null, notes: "Demo: no location yet. Use Edit to place it on the map." },
] as const;

/** The same sample places for a demo that hauls freight (MK4): shippers, a cross-dock and a drop yard, no quarries. */
export const FREIGHT_DEMO_PLACES = [
  { kind: "yard", name: "Main yard (demo)", d: [0, 0], notes: "Demo: trucks start and end the day here." },
  { kind: "shipper", name: "Ridgeway Distribution Center (fictional)", d: [0.11, -0.04], notes: "Demo: live load at doors 12–20; check in at the guard shack." },
  { kind: "shipper", name: "Lakeshore Paper Mill (fictional)", d: [-0.08, 0.12], notes: "Demo: drop-and-hook; empty trailers in row C." },
  { kind: "warehouse", name: "Cross-dock, Portage (fictional)", d: [0.03, 0.19], notes: "Demo: appointments only, 24-hour dock." },
  { kind: "terminal", name: "Intermodal ramp (fictional)", d: [-0.14, -0.09], notes: "Demo: container pickups by reservation." },
  { kind: "receiver", name: "Drop yard, Hwy 24 (fictional)", d: [0.06, -0.16], notes: "Demo: gate code from dispatch; seal check on arrival." },
  { kind: "other", name: "Overflow parking (demo, not located yet)", d: null, notes: "Demo: no location yet. Use Edit to place it on the map." },
] as const;

async function routePlanner(db: Db, today: string): Promise<number> {
  if ((await count(db, "company_locations")) === null) return 0;
  let n = 0;
  const freight = (await demoIndustry(db)) === "freight";
  const settings = (await db.from("company_settings").select("yard_latitude, yard_longitude, city, state").maybeSingle()).data as { yard_latitude: number | null; yard_longitude: number | null; city: string | null; state: string | null } | null;
  const yard = settings?.yard_latitude != null && settings.yard_longitude != null ? { lat: Number(settings.yard_latitude), lng: Number(settings.yard_longitude) } : null;
  const town = { city: (settings?.city ?? "").slice(0, 80), state: (settings?.state ?? "").slice(0, 40) };
  if (yard) {
    const at = (d: readonly [number, number] | null) => d
      ? { latitude: Math.round((yard.lat + d[0]) * 1e6) / 1e6, longitude: Math.round((yard.lng + d[1]) * 1e6) / 1e6, location_source: "manual" }
      : { latitude: null, longitude: null, location_source: "" };
    const existing = new Set((((await db.from("company_locations").select("name")).data ?? []) as Array<{ name: string }>).map((r) => r.name));
    const bases = ((await db.from("dispatch_bases").select("id, code, name").eq("active", true).neq("code", "MAIN").order("code")).data ?? []) as Array<{ id: string; code: string; name: string }>;
    const rows = [
      ...(freight ? FREIGHT_DEMO_PLACES : DEMO_PLACES).map((p) => ({ kind: p.kind, name: p.name, notes: p.notes, ...at(p.d) })),
      // A yard per extra base, spread around the main yard.
      ...bases.map((b, i) => ({ kind: "yard", name: `${b.name} yard (demo)`.slice(0, 120), notes: "Demo: this dispatch base's trucks start here.", base_id: b.id, ...at([0.22 * Math.cos(i * 2.1), 0.28 * Math.sin(i * 2.1)]) })),
    ].filter((r) => !existing.has(r.name)).map((r) => ({ ...town, ...r }));
    if (rows.length) {
      await must("locations", db.from("company_locations").insert(rows));
      n += rows.length;
    }
    // Earlier samples had no address: give them the demo's town (only where still blank).
    if (town.city) await db.from("company_locations").update(town).in("name", DEMO_PLACES.map((p) => p.name)).eq("city", "").eq("address_line1", "");
  }

  // Routing dimensions on two trucks that have none (a typical tri-axle dump truck; fictional).
  const dims = await db.from("trucks").select("id").eq("active", true).is("height_cm", null).order("unit_number").limit(2);
  if (!dims.error && (await db.from("trucks").select("id", { count: "exact", head: true }).not("height_cm", "is", null)).count === 0) {
    for (const t of (dims.data ?? []) as Array<{ id: string }>) {
      const r = await db.from("trucks").update({ height_cm: 396, width_cm: 259, length_cm: 1036, gross_weight_kg: 33112, axle_count: 4 }).eq("id", t.id);
      if (!r.error) n++;
    }
  }

  // Today's routes: assign up to three of today's open loads to free trucks and drivers.
  const loads = ((await db.from("order_loads").select("id").eq("load_date", today).eq("status", "planned").order("starts_at")).data ?? []) as Array<{ id: string }>;
  if (loads.length) {
    const active = new Set((((await db.from("dispatch_assignments").select("load_id").eq("status", "active").in("load_id", loads.map((l) => l.id))).data ?? []) as Array<{ load_id: string }>).map((a) => a.load_id));
    if (active.size < 3) {
      const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
      const drivers = ((await db.from("drivers").select("id").eq("active", true).order("name")).data ?? []) as Array<{ id: string }>;
      const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((t) => t.id)];
      let made = active.size;
      for (const load of loads.filter((l) => !active.has(l.id))) {
        if (made >= 3) break;
        let done = false;
        for (const t of trucks) {
          for (const d of drivers) {
            for (const tr of trailers) {
              if ((await demoAssign(db, { p_load_id: load.id, p_truck_id: t.id, p_trailer_id: tr, p_driver_id: d.id, p_note: "Demo: today's route sample." })).error) continue;
              done = true;
              break;
            }
            if (done) break;
          }
          if (done) break;
        }
        if (done) { made++; n++; }
      }
    }
  }

  // Saved routes, each added by name when missing: a first load of the day, and a plant run with a sized truck.
  const placeIds = new Map((((await db.from("company_locations").select("id, name").eq("active", true)).data ?? []) as Array<{ id: string; name: string }>).map((p) => [p.name, p.id]));
  const routeNames = new Set((((await db.from("saved_routes").select("name")).data ?? []) as Array<{ name: string }>).map((r) => r.name));
  const site = (((await db.from("customer_sites").select("id, label").not("latitude", "is", null).eq("active", true).order("label").limit(1)).data ?? []) as Array<{ id: string; label: string }>)[0];
  const sized = (((await db.from("trucks").select("id").eq("active", true).not("height_cm", "is", null).order("unit_number").limit(1)).data ?? []) as Array<{ id: string }>)[0];
  const place = (name: string, minutes: number) => (placeIds.has(name) ? { company_location_id: placeIds.get(name)!, label: name, service_minutes: minutes } : null);
  const samples = freight ? [
    { name: "Yard → Ridgeway DC → receiver (demo)", notes: "Demo: a typical first load of the day.", truck_id: null, stops: [place("Main yard (demo)", 0), place("Ridgeway Distribution Center (fictional)", 45), site ? { customer_site_id: site.id, label: site.label, service_minutes: 30 } : null, place("Main yard (demo)", 0)] },
    { name: "Paper mill run via the cross-dock (demo)", notes: "Demo: a sized truck, so its height and weight go to the routing provider.", truck_id: sized?.id ?? null, stops: [place("Main yard (demo)", 0), place("Lakeshore Paper Mill (fictional)", 30), place("Cross-dock, Portage (fictional)", 40), place("Intermodal ramp (fictional)", 20), place("Main yard (demo)", 0)] },
  ] : [
    { name: "Yard → North Pit → job site (demo)", notes: "Demo: a typical first load of the day.", truck_id: null, stops: [place("Main yard (demo)", 0), place("North Pit (fictional)", 25), site ? { customer_site_id: site.id, label: site.label, service_minutes: 15 } : null, place("Main yard (demo)", 0)] },
    { name: "Plant run via River Gravel (demo)", notes: "Demo: a sized truck, so its height and weight go to the routing provider.", truck_id: sized?.id ?? null, stops: [place("Main yard (demo)", 0), place("River Gravel Pit (fictional)", 20), place("Asphalt Plant 2 (fictional)", 30), place("Rail Terminal (fictional)", 20), place("Main yard (demo)", 0)] },
  ];
  for (const r of samples) {
    if (routeNames.has(r.name) || r.stops.some((x) => !x)) continue;
    const head = (await must("saved route", db.from("saved_routes").insert({ name: r.name, notes: r.notes, truck_id: r.truck_id }).select("id").single())) as { id: string };
    await must("saved route stops", db.from("saved_route_stops").insert(r.stops.map((x, i) => ({ route_id: head.id, position: i + 1, ...x }))));
    n++;
  }
  return n;
}


/**
 * One truck with two deliveries today (owner 2026-10-26: a load's drive starts where the truck's previous delivery left
 * it). Skipped when a truck already has two; otherwise a load on another of today's orders, an hour after a crewed
 * truck's only load ends, assigned to the same crew through assign_load. Found again by its note, so Refresh never
 * duplicates it.
 */
async function secondDelivery(db: Db, today: string): Promise<number> {
  const NOTE = "Demo: this truck's second delivery today.";
  const loads = ((await db.from("order_loads").select("id, order_id, start_time, end_time, notes").eq("load_date", today).eq("status", "planned").order("start_time")).data ?? []) as Array<{ id: string; order_id: string; start_time: string; end_time: string; notes: string }>;
  if (!loads.length) return 0;
  const asg = ((await db.from("dispatch_assignments").select("load_id, truck_id, trailer_id, driver_id").eq("status", "active").in("load_id", loads.map((l) => l.id))).data ?? []) as Array<{ load_id: string; truck_id: string; trailer_id: string | null; driver_id: string }>;
  const perTruck = new Map<string, typeof asg>();
  for (const a of asg) perTruck.set(a.truck_id, [...(perTruck.get(a.truck_id) ?? []), a]);
  if ([...perTruck.values()].some((l) => l.length >= 2)) return 0;
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const running = ((await db.from("orders").select("id, site_id").in("status", ["scheduled", "dispatched", "in_progress", "partially_completed"]).lte("scheduled_start", today).or(`scheduled_end.gte.${today},and(scheduled_end.is.null,scheduled_start.eq.${today})`).order("order_number")).data ?? []) as Array<{ id: string; site_id: string | null }>;
  let n = 0;
  let mine = loads.find((l) => l.notes === NOTE);
  for (const [, [a]] of perTruck) {
    const first = loads.find((l) => l.id === a.load_id)!;
    // An hour after the truck's only delivery, or, late in the day, two hours before it (between 05:00 and 23:00, as demo days can run late).
    const slots = [minutes(first.end_time) + 60, minutes(first.start_time) - 120].filter((m) => m >= 5 * 60 && m + 60 <= 23 * 60);
    // Another of today's orders (located ones first); every truck, slot and order is tried in turn, since a rule
    // (the order's window, the driver's hours) can refuse one combination.
    const others = [...running.filter((o) => o.id !== first.order_id && o.site_id), ...running.filter((o) => o.id !== first.order_id && !o.site_id)];
    for (const other of others.slice(0, 3)) for (const start of slots) {
      let load = mine && minutes(mine.start_time) === start ? mine : undefined;
      if (!load) {
        if (mine && mine.order_id === other.id) {
          // Move the earlier attempt to this slot rather than leaving a second open load behind.
          const moved = await db.rpc("save_order_load", { p_payload: { load_id: mine.id, load_date: today, start_time: hhmm(start), end_time: hhmm(start + 60), planned_quantity: "", unit_code: "", notes: NOTE } });
          if (moved.error) continue;
          load = { ...mine, start_time: hhmm(start), end_time: hhmm(start + 60) };
        } else if (!mine) {
          const saved = await db.rpc("save_order_load", { p_payload: { order_id: other.id, load_date: today, start_time: hhmm(start), end_time: hhmm(start + 60), planned_quantity: "", unit_code: "", notes: NOTE } });
          if (saved.error) continue;
          load = { id: (saved.data as { load_id: string }).load_id, order_id: other.id, start_time: hhmm(start), end_time: hhmm(start + 60), notes: NOTE };
          n++;
        } else continue;
        mine = load;
      }
      const r = await demoAssign(db, { p_load_id: load.id, p_truck_id: a.truck_id, p_trailer_id: a.trailer_id, p_driver_id: a.driver_id, p_note: "Demo: second delivery of the day." });
      if (!r.error) return n + 1;
    }
  }
  return n;
}

async function truckDaySample(db: Db, today: string): Promise<number> {
  if ((await demoIndustry(db)) === "freight") return 0;
  const existing = await db.from("orders").select("id").eq("job_type", "truck_day").limit(1);
  if (existing.error || (existing.data ?? []).length) return 0; // not installed, or already there
  // Company rule for the demo only (fictional): hours from the scheduled start, minimum 4 h, short days flagged.
  const th = await db.from("truck_hours_settings").select("basis").maybeSingle();
  if (!th.error && !th.data) await db.rpc("save_truck_hours_settings", { p_basis: "scheduled", p_minimum: 4, p_shortfall: "review" });
  // Today when trucks and drivers are free all day; otherwise tomorrow (demo days are busy).
  const tomorrow = addDays(today, 1);
  // Dump trucks first; a tractor needs a free trailer of the same day.
  const trucks = (((await db.from("trucks").select("id, truck_type").eq("active", true).eq("service_status", "in_service").is("hauler_id", null).order("unit_number")).data ?? []) as Array<{ id: string; truck_type: string }>)
    .sort((a, b) => Number(a.truck_type === "tractor") - Number(b.truck_type === "tractor"));
  const trailerRows = ((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  // Hired trucks and drivers are assigned only through an accepted offer, never here.
  const drivers = ((await db.from("drivers").select("id").eq("active", true).is("hauler_id", null).order("name")).data ?? []) as Array<{ id: string }>;
  const freeOn = async (day: string) => {
    const busy = ((await db.from("dispatch_assignments").select("truck_id, trailer_id, driver_id, order_loads!inner(load_date)").eq("status", "active").eq("order_loads.load_date", day)).data ?? []) as Array<{ truck_id: string; trailer_id: string | null; driver_id: string }>;
    return { t: trucks.filter((t) => !busy.some((b) => b.truck_id === t.id)), d: drivers.filter((d) => !busy.some((b) => b.driver_id === d.id)), tr: trailerRows.filter((x) => !busy.some((b) => b.trailer_id === x.id)) };
  };
  // Usable trucks: dump trucks, and tractors only as far as free trailers go.
  const usable = (f: Awaited<ReturnType<typeof freeOn>>) =>
    Math.min(f.d.length, f.t.filter((t) => t.truck_type !== "tractor").length + Math.min(f.t.filter((t) => t.truck_type === "tractor").length, f.tr.length));
  let day = today;
  let free = await freeOn(today);
  if (!usable(free)) { day = tomorrow; free = await freeOn(tomorrow); }
  if (!usable(free)) return 0; // no truck free today or tomorrow: nothing is created; a later Refresh tries again
  // Its own order, through the real path (draft, confirmed, scheduled today), copying a per-unit line and its rate from
  // the demo's own orders; marked by its project name.
  type Line = { kind: string; calc_method: string; material_id: string | null; description: string; unit_code: string | null; unit_rate_cents: number; taxable: boolean };
  type Tmpl = { customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; order_lines: Line[] };
  const candidates = ((await db.from("orders")
    .select("customer_id, site_label, site_line1, site_city, order_lines(kind, calc_method, material_id, description, unit_code, unit_rate_cents, taxable)")
    .not("site_line1", "is", null).order("order_number", { ascending: false }).limit(20)).data ?? []) as unknown as Tmpl[];
  const tmpl = candidates.find((o) => o.order_lines.some((l) => l.calc_method === "per_unit" && l.unit_code && l.kind !== "discount"));
  if (!tmpl) return 0;
  const src = tmpl.order_lines.find((l) => l.calc_method === "per_unit" && l.unit_code && l.kind !== "discount")!;
  const draft = await db.rpc("save_order_draft", { p_payload: {
    customer_id: tmpl.customer_id, order_date: today, project_name: `${tmpl.site_label ?? "Site"}: trucks for the day`,
    job_instructions: "Demo: two trucks from 6:30. Work until the site releases you; a ticket for every trip.", site_label: tmpl.site_label, site_line1: tmpl.site_line1, site_city: tmpl.site_city,
    lines: [{ kind: src.kind, calc_method: "per_unit", material_id: src.material_id, description: src.description, unit_code: src.unit_code, quantity: "200", unit_rate_cents: Number(src.unit_rate_cents), taxable: src.taxable }],
  } });
  if (draft.error) return 0;
  const orderId = (draft.data as { order_id: string }).order_id;
  for (const step of [
    () => db.rpc("set_order_status", { p_order_id: orderId, p_status: "confirmed", p_note: "Demo: trucks for the day." }),
    () => db.rpc("update_order_schedule", { p_order_id: orderId, p_expected_edit_seq: null, p_payload: { scheduled_start: today, scheduled_end: day === today ? null : day } }),
    () => db.rpc("set_order_status", { p_order_id: orderId, p_status: "scheduled", p_note: "" }),
  ]) { const r = await step(); if (r.error) return 1; }
  const set = await db.rpc("set_order_job_type", { p_order: orderId, p_job_type: "truck_day", p_billing: "hours" });
  if (set.error) return 0;
  const count = Math.min(2, usable(free));
  // Staggered starts (6:30 and 7:30, UX11 "different start times in one step", 20261120022100); before that update, both
  // trucks start at 6:30 as they always did.
  const note = "Demo: trucks for the day. Enter a ticket for every trip.";
  const staggered = await db.rpc("truck_day_slots", { p_order: orderId, p_date: day, p_starts: ["06:30", "07:30"].slice(0, count), p_end: "16:30", p_note: note });
  const plan = staggered.error ? await db.rpc("truck_day_plan", { p_order: orderId, p_date: day, p_trucks: count, p_start: "06:30", p_end: "16:30", p_note: note }) : staggered;
  if (plan.error) return 1;
  const slots = (plan.data as { load_ids: string[] }).load_ids;
  let assigned = 0;
  for (const slot of slots) {
    let done = false;
    for (const t of [...free.t].slice(0, 10)) {
      const trailer = t.truck_type === "tractor" ? free.tr[0]?.id ?? null : null;
      if (t.truck_type === "tractor" && !trailer) continue;
      for (const d of [...free.d].slice(0, 6)) {
        const r = await demoAssign(db, { p_load_id: slot, p_truck_id: t.id, p_trailer_id: trailer, p_driver_id: d.id, p_note: "Demo: truck for the day." });
        if (!r.error) { free.t.splice(free.t.indexOf(t), 1); free.d.splice(free.d.indexOf(d), 1); if (trailer) free.tr.shift(); done = true; break; }
      }
      if (done) break;
    }
    if (done) assigned++;
  }
  // Today's first truck was released early (the database refuses before the day has started).
  if (assigned && day === today) await db.rpc("truck_day_release", { p_load: slots[0], p_note: "Demo: site finished early." });
  return 1;
}

/**
 * Maintenance crews, labor time and checklists (20261120002900): on up to three open work orders, the demo's owner (a
 * real login, as crew must be) on the crew (lead on the first), time logged yesterday (no timer is left running), and a four-step checklist
 * half done on the first. Only while the demo has no checklist yet; every write goes through the same functions as
 * the work order page, so the overlap and permission rules apply.
 */
async function maintenanceCrews(db: Db, today: string): Promise<number> {
  const tasks = await count(db, "work_order_tasks");
  if (tasks === null || tasks > 0) return 0;
  const { userId } = await demoCompany(db);
  const open = ((await db.from("work_orders").select("id, status, title").in("status", ["in_progress", "scheduled", "triaged", "reported"]).order("created_at").limit(3)).data ?? []) as Array<{ id: string; status: string; title: string }>;
  if (!open.length) return 0;
  let n = 0;
  const yesterday = addDays(today, -1);
  // Yesterday, mid-morning and early afternoon UTC: two separate, non-overlapping blocks.
  const blocks: Array<[string, string]> = [[`${yesterday}T14:00:00Z`, `${yesterday}T16:15:00Z`], [`${yesterday}T17:00:00Z`, `${yesterday}T18:30:00Z`], [`${yesterday}T19:00:00Z`, `${yesterday}T19:45:00Z`]];
  for (const [i, w] of open.entries()) {
    // Lead on the first job (it shows the Lead badge), helping on the others.
    const added = await db.rpc("maintenance_add_mechanic", { p_wo: w.id, p_user: userId, p_lead: i === 0 });
    if (added.error) continue;
    const t = await db.rpc("maintenance_add_time", { p_wo: w.id, p_user: userId, p_started: blocks[i][0], p_ended: blocks[i][1], p_note: "Demo: logged labor" });
    if (!t.error) n++;
  }
  const first = open[0];
  const steps = ["Inspect and photograph the defect", "Order the parts", "Replace and torque to spec", "Road test and sign off"];
  const ids: string[] = [];
  for (const title of steps) {
    const r = await db.rpc("maintenance_add_task", { p_wo: first.id, p_title: title });
    if (!r.error) { ids.push(r.data as string); n++; }
  }
  for (const id of ids.slice(0, 2)) await db.rpc("maintenance_set_task", { p_task: id, p_status: "done" });
  return n;
}


/**
 * The Mechanic view's My jobs (docs/COMPANION_APP.md) shows the signed-in person's own jobs. Every demo owner login (the
 * platform team and a prospect's owner) helps on at least one open job, so the view is never empty for them. Adds only
 * people who are on no open job yet.
 */
async function ownerCrews(db: Db): Promise<number> {
  const owners = ((await db.from("employees").select("user_id").not("user_id", "is", null).eq("department", "management")).data ?? []) as Array<{ user_id: string }>;
  const crew = await db.from("work_order_mechanics").select("user_id, work_orders(status)").neq("status", "done");
  if (crew.error) return 0;
  const busy = new Set(((crew.data ?? []) as unknown as Array<{ user_id: string; work_orders: { status: string } | null }>)
    .filter((c) => c.work_orders && !["completed", "closed", "canceled"].includes(c.work_orders.status)).map((c) => c.user_id));
  const job = ((await db.from("work_orders").select("id").in("status", ["in_progress", "scheduled", "triaged"]).order("created_at").limit(1)).data ?? []) as Array<{ id: string }>;
  if (!job.length) return 0;
  let n = 0;
  for (const o of owners) {
    if (busy.has(o.user_id)) continue;
    const r = await db.rpc("maintenance_add_mechanic", { p_wo: job[0].id, p_user: o.user_id, p_lead: false });
    if (!r.error) n++;
  }
  return n;
}

/**
 * Fictional VINs for record keeping (Fleet → Edit; the list shows the last six characters). They follow the VIN format
 * (17 characters, no I, O or Q) but are made up: "1DEM" plus TRK or TRL plus the unit number. The last truck keeps a
 * blank VIN so the missing case shows. Only fills VINs that are still blank, so it runs on every Refresh without changes.
 */
async function demoVins(db: Db): Promise<number> {
  const clean = (unit: string) => unit.toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, "").slice(-10).padStart(10, "0");
  let n = 0;
  for (const [table, tag] of [["trucks", "TRK"], ["trailers", "TRL"]] as const) {
    const { data, error } = await db.from(table).select("id, unit_number, vin").eq("active", true).order("unit_number");
    if (error) continue;
    const rows = (data ?? []) as Array<{ id: string; unit_number: string; vin: string }>;
    // The last truck (by unit number) always stays without a VIN, so the missing case shows.
    const keepBlank = table === "trucks" && rows.length > 1 ? rows[rows.length - 1].id : null;
    const blank = rows.filter((r) => !r.vin && r.id !== keepBlank);
    for (const r of blank) {
      const u = await db.from(table).update({ vin: `1DEM${tag}${clean(r.unit_number)}` }).eq("id", r.id);
      if (!u.error) n++;
    }
  }
  return n;
}

/**
 * Shift schedules (20261120003300), so the Schedule page, the dispatch shift check and Plan the day have real cases:
 * drivers on a Monday–Friday day crew (6:00 AM–4:30 PM, from last week so there is history), one driver on a 4 on /
 * 4 off night rotation (8:00 PM–6:00 AM, overnight), one driver left without a schedule (not checked), the shop on
 * 7:00 AM–3:30 PM, a day off and a Saturday shift as one-day changes. Owner and office logins (management) keep no
 * schedule, so their own driver day is unaffected. Only while the demo has no schedules.
 */
async function shiftSchedules(db: Db, today: string): Promise<number> {
  const existing = await count(db, "shift_patterns");
  if (existing === null || existing > 0) return 0;
  const people = ((await db.from("employees").select("id, department, driver_id").eq("status", "active").order("full_name")).data ?? []) as Array<{ id: string; department: string | null; driver_id: string | null }>;
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  const monday = addDays(today, -((dow + 6) % 7) - 7);
  const weekday = (start: string, end: string) => [0, 1, 2, 3, 4].map((day) => ({ day, start, end, break: 30 }));
  let n = 0;
  const pattern = async (id: string, kind: "weekly" | "rotation", cycle: number, days: Array<{ day: number; start: string; end: string; break?: number }>, note: string) => {
    const r = await db.rpc("schedule_set_pattern", { p_employee: id, p_kind: kind, p_cycle_days: cycle, p_anchor: kind === "rotation" ? monday : null, p_effective_from: monday, p_days: days, p_note: note });
    if (!r.error) n++;
  };
  const drivers = people.filter((p) => p.driver_id && p.department !== "management");
  for (const [i, d] of drivers.entries()) {
    if (i === drivers.length - 1 && drivers.length > 2) continue; // no schedule: shown as "–", not checked by dispatch
    if (i === 1) await pattern(d.id, "rotation", 8, [0, 1, 2, 3].map((day) => ({ day, start: "20:00", end: "06:00" })), "Demo: night rotation, 4 on / 4 off");
    else await pattern(d.id, "weekly", 7, weekday("06:00", "16:30"), "Demo: day crew");
  }
  for (const s of people.filter((p) => p.department === "shop")) await pattern(s.id, "weekly", 7, weekday("07:00", "15:30"), "Demo: shop hours");
  // One-day changes on the next weekday and the next Saturday.
  const next = (want: (d: number) => boolean) => { let d = addDays(today, 1); while (!want(new Date(`${d}T12:00:00Z`).getUTCDay())) d = addDays(d, 1); return d; };
  const dayCrew = drivers.filter((_, i) => i !== 1 && !(i === drivers.length - 1 && drivers.length > 2));
  if (dayCrew[0] && !(await db.rpc("schedule_set_day", { p_employee: dayCrew[0].id, p_date: next((d) => d >= 1 && d <= 5), p_kind: "off", p_start: null, p_end: null, p_break: 0, p_reason: "Demo: doctor appointment" })).error) n++;
  if (dayCrew[1] && !(await db.rpc("schedule_set_day", { p_employee: dayCrew[1].id, p_date: next((d) => d === 6), p_kind: "shift", p_start: "07:00", p_end: "12:00", p_break: 0, p_reason: "Demo: plant open Saturday" })).error) n++;
  return n;
}

/**
 * Shop capacity (20261120003000): a two-bay shop open 7:00–15:30 Monday to Friday, estimates on open work orders that
 * have none (one left without, to show the warning), and the demo owner's skills. Only while the demo has no shop set.
 */
async function shopCapacity(db: Db): Promise<number> {
  const shop = await db.from("maintenance_shop_settings").select("company_id").maybeSingle();
  if (shop.error || shop.data) return 0;
  const saved = await db.rpc("maintenance_save_shop", { p_bays: 2, p_shift_start: "07:00", p_shift_end: "15:30", p_work_days: [1, 2, 3, 4, 5] });
  if (saved.error) return 0;
  let n = 1;
  const open = ((await db.from("work_orders").select("id, category").is("estimated_hours", null).not("status", "in", "(completed,closed,canceled)").order("created_at")).data ?? []) as Array<{ id: string; category: string }>;
  const hours: Record<string, number> = { brakes: 6, tires: 3, electrical: 2.5, inspection: 2, preventive: 1.5, engine: 8 };
  for (const w of open.slice(0, Math.max(0, open.length - 1))) {
    const r = await db.rpc("maintenance_set_estimate", { p_wo: w.id, p_hours: hours[w.category] ?? 4 });
    if (!r.error) n++;
  }
  const { userId } = await demoCompany(db);
  const skills = await db.rpc("maintenance_set_skills", { p_user: userId, p_categories: ["brakes", "tires", "preventive", "inspection"] });
  if (!skills.error) n++;
  return n;
}


/**
 * Shop capacity needs planned work to show anything: while no estimated open work order is scheduled in the next two weeks, put
 * up to five estimated ones on the next working days (Mon–Fri, the demo shop's days) — three on the first day, more
 * jobs than the two bays, so the over-capacity warning shows, then one a day. Booking a date leaves the status (and
 * any triage waiting for review) as it is.
 */
async function shopSchedule(db: Db, today: string): Promise<number> {
  const until = addDays(today, 14);
  const planned = await db.from("work_orders").select("id", { count: "exact", head: true }).not("estimated_hours", "is", null).gte("scheduled_for", today).lte("scheduled_for", until).not("status", "in", "(completed,closed,canceled)");
  if (planned.error || (planned.count ?? 0) > 0) return 0;
  const jobs = ((await db.from("work_orders").select("id, edit_seq").not("estimated_hours", "is", null).not("status", "in", "(in_progress,awaiting_inspection,completed,closed,canceled)").order("estimated_hours", { ascending: false }).limit(5)).data ?? []) as Array<{ id: string; edit_seq: number }>;
  const days: string[] = [];
  for (let d = addDays(today, 1); days.length < 3; d = addDays(d, 1)) {
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd >= 1 && wd <= 5) days.push(d);
  }
  const plan = [days[0], days[0], days[0], days[1], days[2]];
  let n = 0;
  for (const [i, w] of jobs.entries()) {
    const r = await db.rpc("maintenance_update_work_order", { p_id: w.id, p_expected_seq: w.edit_seq, p: { scheduled_for: plan[i] } });
    if (!r.error) n++;
  }
  return n;
}

/**
 * Maintenance triage (20261120003100): a rules suggestion waiting for review on up to two reported work orders, made by
 * the same rules and function as the page. Nothing is accepted: a person decides in the demo. Only while the demo has
 * no triage yet.
 */
async function maintenanceTriage(db: Db): Promise<number> {
  const existing = await count(db, "work_order_triage");
  if (existing === null || existing > 0) return 0;
  const reported = ((await db.from("work_orders").select("id, title, description, truck_id, trailer_id").eq("status", "reported").order("created_at").limit(2)).data ?? []) as Array<{ id: string; title: string; description: string; truck_id: string | null; trailer_id: string | null }>;
  let n = 0;
  for (const w of reported) {
    let others = db.from("work_orders").select("id, number, title, category").neq("id", w.id).not("status", "in", "(completed,closed,canceled)").limit(20);
    others = w.trailer_id ? others.eq("trailer_id", w.trailer_id) : others.eq("truck_id", w.truck_id ?? "");
    const suggestion = triageRules({ title: w.title, description: w.description, openOnUnit: ((await others).data ?? []) as Array<{ id: string; number: string; title: string; category: string }> });
    const r = await db.rpc("maintenance_save_triage", { p_wo: w.id, p_source: "rules", p_model: "", p_suggestion: suggestion });
    if (!r.error) n++;
  }
  return n;
}

/**
 * Demo speed history (20261120003600, owner 2026-10-26): the seed writes every record in seconds, so the Speed figures
 * (time to plan tomorrow, delivery to billing-ready, review pace) would have nothing to measure. The database function
 * moves only the times of this demo's past seeded assignments and clean accepted tickets to realistic ones; it refuses
 * real companies and a second run moves nothing.
 */
async function siteNote(db: Db): Promise<number> {
  const { data, error } = await db.rpc("demo_site_note");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (site note): ${error.message}`);
  return Number(data ?? 0);
}

/** A demo sample function that returns how many rows it added (0 before its migration is installed). */
/** A sample billing tolerance (1 %, fictional) when the demo has none yet; 0 when already set or not installed. */
/**
 * Compliance calendar samples (CC1): one driver credential due in about three weeks and one truck permit due in about
 * six, marked "(sample)". Added once; on later runs only these sample records are moved forward when they get within a
 * week of their date, so a demo never shows them overdue and they never restrict a demo truck or driver. Real records
 * and anything a prospect entered are never touched. Returns how many were added or moved.
 */
const SAMPLE_CREDENTIAL = "Safety training refresher (sample)";
const SAMPLE_PERMIT = "Overweight permit (sample)";
async function complianceSamples(db: Db, today: string): Promise<number> {
  const quals = await db.from("driver_qualifications").select("id, expires_on").eq("kind", "other").eq("description", SAMPLE_CREDENTIAL).limit(1);
  const docs = await db.from("vehicle_documents").select("id, expires_on").eq("title", SAMPLE_PERMIT).is("archived_at", null).limit(1);
  if (missing(quals.error) || missing(docs.error)) return 0;
  if (quals.error) throw new Error(`Demo samples (compliance calendar): ${quals.error.message}`);
  if (docs.error) throw new Error(`Demo samples (compliance calendar): ${docs.error.message}`);
  const soon = (d: string | null) => !d || d < addDays(today, 7);
  let n = 0;
  const q = (quals.data ?? [])[0] as { id: string; expires_on: string | null } | undefined;
  if (q) {
    if (soon(q.expires_on)) {
      await must("compliance credential", db.from("driver_qualifications").update({ expires_on: addDays(today, 20) }).eq("id", q.id));
      n++;
    }
  } else {
    const driver = (await db.from("drivers").select("id").eq("active", true).order("name").limit(1)).data?.[0] as { id: string } | undefined;
    if (driver) {
      await must("compliance credential", db.from("driver_qualifications").insert({ driver_id: driver.id, kind: "other", description: SAMPLE_CREDENTIAL, issued_on: addDays(today, -345), expires_on: addDays(today, 20) }));
      n++;
    }
  }
  const d = (docs.data ?? [])[0] as { id: string; expires_on: string | null } | undefined;
  if (d) {
    if (soon(d.expires_on)) {
      await must("compliance permit", db.from("vehicle_documents").update({ expires_on: addDays(today, 45) }).eq("id", d.id));
      n++;
    }
  } else {
    const truck = (await db.from("trucks").select("id").eq("active", true).order("unit_number").limit(1)).data?.[0] as { id: string } | undefined;
    if (truck) {
      await must("compliance permit", db.from("vehicle_documents").insert({ truck_id: truck.id, kind: "permit", title: SAMPLE_PERMIT, reference_number: "SAMPLE-PERMIT", issued_on: addDays(today, -320), expires_on: addDays(today, 45) }));
      n++;
    }
  }
  return n;
}

async function billingTolerance(db: Db): Promise<number> {
  const current = await db.from("billing_tolerance_settings").select("company_id").maybeSingle();
  if (missing(current.error)) return 0;
  if (current.error) throw new Error(`Demo samples (billing tolerance): ${current.error.message}`);
  if (current.data) return 0;
  const { error } = await db.rpc("billing_save_tolerance", { p_percent: 1 });
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (billing tolerance): ${error.message}`);
  return 1;
}

/**
 * Part cost lines for parts the demo used from stock (UX20), at the part's latest received cost, as part_use adds
 * them. Only while the demo has no part cost lines at all, so a second run, or a cost the prospect entered, is left
 * alone. A part with no known cost gets no line (nothing is invented). 0 before the parts update is installed.
 */
async function partCostLines(db: Db): Promise<number> {
  const existing = await db.from("work_order_costs").select("id").eq("kind", "part").limit(1);
  if (missing(existing.error)) return 0;
  if (existing.error) throw new Error(`Demo samples (parts cost): ${existing.error.message}`);
  if ((existing.data ?? []).length > 0) return 0;
  const used = await db.from("part_movements").select("part_id, quantity, work_order_id, parts(name, part_number), work_orders(status)")
    .eq("kind", "used").not("work_order_id", "is", null).limit(50);
  if (missing(used.error)) return 0;
  if (used.error) throw new Error(`Demo samples (parts cost): ${used.error.message}`);
  const { data: costs, error } = await db.rpc("part_costs");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (parts cost): ${error.message}`);
  const unit = new Map(((costs ?? []) as Array<{ part_id: string; unit_cost_cents: number | null }>).map((c) => [c.part_id, c.unit_cost_cents]));
  type Used = { part_id: string; quantity: number; work_order_id: string; parts: { name: string; part_number: string } | null; work_orders: { status: string } | null };
  let n = 0;
  for (const m of (used.data ?? []) as unknown as Used[]) {
    const cents = unit.get(m.part_id);
    if (cents === null || cents === undefined || !m.parts || ["closed", "canceled"].includes(m.work_orders?.status ?? "")) continue;
    await must("parts cost", db.from("work_order_costs").insert({
      work_order_id: m.work_order_id, kind: "part", description: m.parts.name.slice(0, 200), part_number: m.parts.part_number, quantity: -Number(m.quantity), unit_cost_cents: Number(cents),
    }));
    n += 1;
  }
  return n;
}

/** Pickups on open demo orders that have none (UX7); 0 before that update is installed or without loading places. */
/** Orders with an active load assigned to a driver who signs in (the demo owner's relief day, ownerDriverDay). */
async function personaOrderIds(db: Db): Promise<Set<string>> {
  const ids = new Set<string>();
  const persona = ((await db.from("drivers").select("id").not("user_id", "is", null)).data ?? []) as Array<{ id: string }>;
  if (persona.length === 0) return ids;
  const rows = ((await db.from("dispatch_assignments").select("order_loads(order_id)").eq("status", "active").in("driver_id", persona.map((d) => d.id))).data ?? []) as unknown as Array<{ order_loads: { order_id: string } | null }>;
  for (const r of rows) if (r.order_loads?.order_id) ids.add(r.order_loads.order_id);
  return ids;
}

async function orderPickups(db: Db): Promise<number> {
  const orders = await db.from("orders").select("id, order_number")
    .in("status", ["scheduled", "dispatched", "in_progress", "partially_completed"]).is("pickup_location_id", null).order("order_number").limit(200);
  if (missing(orders.error) || orders.error?.code === "42703") return 0; // column not there before 20261120006600
  if (orders.error) throw new Error(`Demo samples (order pickups): ${orders.error.message}`);
  // Quarries first, then by name: the order the pit ticket sample breaks a tie in when it looks for the demo's main pickup.
  const located = ((await db.from("company_locations").select("id, kind, name").eq("active", true).in("kind", ["quarry", "plant"]).order("name")).data ?? []) as Array<{ id: string; kind: string; name: string }>;
  const places = [...located.filter((l) => l.kind === "quarry"), ...located.filter((l) => l.kind !== "quarry")];
  if (places.length === 0) return 0;
  // The main pickup loads every other order and the rest take turns, so it stays the pickup most orders load at
  // whatever the number of orders: with an even rotation the most used one (the pit ticket sample's pit) changed with
  // the order count, and a demo with one more sample order got a pit with too few recent tickets for the sample's
  // suggestion (demo-samples test, 2026-11-29).
  const placeFor = (i: number) => (places.length === 1 || i % 2 === 0 ? places[0] : places[1 + (Math.floor(i / 2) % (places.length - 1))]);
  // Orders driven by a signed-in person (the owner's relief day, ownerDriverDay) always get a pickup, so their My Day
  // shows one in every demo mode; the others ending in 5 stay without, to show that case.
  const personal = await personaOrderIds(db);
  let n = 0;
  for (const [i, o] of ((orders.data ?? []) as Array<{ id: string; order_number: string }>).entries()) {
    if (o.order_number.endsWith("5") && !personal.has(o.id)) continue;
    const { error } = await db.rpc("set_order_pickup", { p_order: o.id, p_location: placeFor(i).id });
    if (missing(error)) return n;
    if (error) throw new Error(`Demo samples (order pickups): ${error.message}`);
    n++;
  }
  return n;
}

/**
 * Stops on one of today's assigned open orders (MK2): load at the order's pickup (or a demo quarry), deliver to the
 * order's job site, then to another site of the same customer when it has one. Only while the demo has no stops;
 * 0 before 20261120007800 is installed. Places come from the demo's own records, never invented here.
 */
async function orderStopSamples(db: Db, today: string): Promise<number> {
  const n = await count(db, "order_stops");
  if (n === null || n > 0) return 0;
  const loads = ((await db.from("order_loads").select("id, order_id, start_time").eq("load_date", today).eq("status", "planned").order("start_time")).data ?? []) as Array<{ id: string; order_id: string; start_time: string }>;
  if (loads.length === 0) return 0;
  const assigned = new Set((((await db.from("dispatch_assignments").select("load_id").in("load_id", loads.map((l) => l.id)).eq("status", "active")).data ?? []) as Array<{ load_id: string }>).map((a) => a.load_id));
  // Not the owner's own relief load when there is another: their My Day keeps the plain pickup line (UX7) in every mode.
  const personal = await personaOrderIds(db);
  const all = [...new Set(loads.filter((l) => assigned.has(l.id)).map((l) => l.order_id))];
  const others = all.filter((id) => !personal.has(id));
  const orderIds = others.length ? others : all;
  if (orderIds.length === 0) return 0;
  type O = { id: string; customer_id: string; site_id: string | null; site_label: string | null; site_line1: string | null; site_city: string | null; site_state: string | null; site_postal_code: string | null; pickup_location_id: string | null; customer_po: string | null; order_number: string };
  const orders = ((await db.from("orders").select("id, customer_id, site_id, site_label, site_line1, site_city, site_state, site_postal_code, pickup_location_id, customer_po, order_number")
    .in("id", orderIds).in("status", ["scheduled", "dispatched", "in_progress", "partially_completed"]).order("order_number")).data ?? []) as O[];
  // Prefer an order whose customer has a second site, so the sample shows two deliveries.
  let chosen: { o: O; second: { label: string; line1: string; city: string; state: string; postal_code: string } | null } | null = null;
  for (const o of orders) {
    if (!o.site_label && !o.site_line1 && !o.site_city) continue;
    const others = ((await db.from("customer_sites").select("id, label, line1, city, state, postal_code").eq("customer_id", o.customer_id).eq("active", true).order("label")).data ?? []) as Array<{ id: string; label: string; line1: string | null; city: string | null; state: string | null; postal_code: string | null }>;
    const second = others.find((x) => x.id !== o.site_id && x.label !== o.site_label);
    const pick = { o, second: second ? { label: second.label, line1: second.line1 ?? "", city: second.city ?? "", state: second.state ?? "", postal_code: second.postal_code ?? "" } : null };
    if (!chosen) chosen = pick;
    if (second) { chosen = pick; break; }
  }
  if (!chosen) return 0;
  const { o, second } = chosen;
  let place = o.pickup_location_id
    ? ((await db.from("company_locations").select("name, address_line1, city, state, postal_code").eq("id", o.pickup_location_id).maybeSingle()).data as { name: string; address_line1: string | null; city: string | null; state: string | null; postal_code: string | null } | null)
    : null;
  if (!place) place = ((await db.from("company_locations").select("name, address_line1, city, state, postal_code").eq("active", true).in("kind", ["quarry", "plant"]).order("name").limit(1).maybeSingle()).data as typeof place) ?? null;
  if (!place) return 0;
  const start = (loads.find((l) => l.order_id === o.id)?.start_time ?? "07:00").slice(0, 5);
  const h0 = Number(start.slice(0, 2));
  // Windows only when the day leaves room for them (a load starting late in the evening gets dates without times).
  const timed = Number.isFinite(h0) && h0 <= 17;
  const hour = (h: number) => (timed ? `${String(h).padStart(2, "0")}:${start.slice(3, 5)}` : "");
  const stops = [
    { kind: "pickup", name: place.name, address_line1: place.address_line1 ?? "", city: place.city ?? "", state: place.state ?? "", postal_code: place.postal_code ?? "", appointment_date: today, window_start: hour(h0), window_end: hour(h0 + 1), reference: `PU-${o.order_number.replace(/\D/g, "").slice(-4)}`, notes: "" },
    { kind: "delivery", name: o.site_label || o.site_line1 || "Job site", address_line1: o.site_line1 ?? "", city: o.site_city ?? "", state: o.site_state ?? "", postal_code: o.site_postal_code ?? "", appointment_date: today, window_start: hour(h0 + 1), window_end: hour(h0 + 3), reference: o.customer_po ?? "", notes: second ? "Drop half the load here." : "" },
    ...(second ? [{ kind: "delivery", name: second.label, address_line1: second.line1, city: second.city, state: second.state, postal_code: second.postal_code, appointment_date: today, window_start: hour(h0 + 3), window_end: hour(h0 + 5), reference: o.customer_po ?? "", notes: "Rest of the load. Call the site contact on arrival." }] : []),
  ];
  const { data, error } = await db.rpc("save_order_stops", { p_order: o.id, p_stops: stops });
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (order stops): ${error.message}`);
  return Number(data ?? 0);
}

/**
 * Freight stops (MK3) for a demo that hauls general freight: up to three of today's and tomorrow's open orders load at
 * another customer's site (the shipper) and deliver to the order's own site, with appointment windows and reference
 * numbers. Only while fewer than three orders have stops; only when the demo's industry is freight or both. Places
 * come from the demo's own customers and sites.
 */
/** A freight demo's broker customer (fictional MC number); once, and never when one is already marked. */
async function brokerSample(db: Db): Promise<number> {
  const settings = await db.from("company_settings").select("industry").maybeSingle();
  const industry = (settings.data as { industry?: string } | null)?.industry ?? "aggregate";
  if (settings.error || (industry !== "freight" && industry !== "both")) return 0;
  const already = await db.from("customers").select("id").eq("is_broker", true).limit(1);
  if (missing(already.error) || already.error?.code === "42703" || (already.data ?? []).length) return 0;
  const first = ((await db.from("customers").select("id").eq("active", true).eq("customer_type", "commercial").order("name").limit(1)).data ?? []) as Array<{ id: string }>;
  if (!first.length) return 0;
  await must("broker", db.from("customers").update({ is_broker: true, mc_number: "0000123" }).eq("id", first[0].id));
  return 1;
}

async function freightStopSamples(db: Db, today: string): Promise<number> {
  const settings = await db.from("company_settings").select("industry").maybeSingle();
  if (settings.error) return 0; // before 20261120007600
  const industry = (settings.data as { industry?: string } | null)?.industry ?? "aggregate";
  if (industry !== "freight" && industry !== "both") return 0;
  const existing = await db.from("order_stops").select("order_id").is("removed_at", null);
  if (missing(existing.error)) return 0;
  const withStops = new Set(((existing.data ?? []) as Array<{ order_id: string }>).map((r) => r.order_id));
  if (withStops.size >= 3) return 0;
  type O = { id: string; customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; site_state: string | null; site_postal_code: string | null; customer_po: string | null; order_number: string };
  const loads = ((await db.from("order_loads").select("order_id, load_date, start_time").in("load_date", [today, addDays(today, 1)]).eq("status", "planned").order("load_date").order("start_time")).data ?? []) as Array<{ order_id: string; load_date: string; start_time: string }>;
  const first = new Map<string, { load_date: string; start_time: string }>();
  for (const l of loads) if (!first.has(l.order_id) && !withStops.has(l.order_id)) first.set(l.order_id, l);
  if (first.size === 0) return 0;
  const orders = ((await db.from("orders").select("id, customer_id, site_label, site_line1, site_city, site_state, site_postal_code, customer_po, order_number")
    .in("id", [...first.keys()]).in("status", ["scheduled", "dispatched", "in_progress", "partially_completed"]).order("order_number")).data ?? []) as O[];
  const shippers = ((await db.from("customer_sites").select("customer_id, label, line1, city, state, postal_code").eq("active", true).order("label").limit(50)).data ?? []) as Array<{ customer_id: string; label: string; line1: string | null; city: string | null; state: string | null; postal_code: string | null }>;
  const customerRows = ((await db.from("customers").select("id, name")).data ?? []) as Array<{ id: string; name: string }>;
  const names = new Map(customerRows.map((c) => [c.id, c.name]));
  let n = 0;
  for (const o of orders) {
    if (withStops.size + n >= 3) break;
    if (!o.site_label && !o.site_line1 && !o.site_city) continue;
    const from = shippers.find((x) => x.customer_id !== o.customer_id && (x.city ?? "") !== (o.site_city ?? ""));
    if (!from) continue;
    const l = first.get(o.id)!;
    const h = Number(l.start_time.slice(0, 2));
    const timed = Number.isFinite(h) && h <= 15;
    const at = (x: number) => (timed ? `${String(x).padStart(2, "0")}:${l.start_time.slice(3, 5)}` : "");
    const ref = o.order_number.replace(/\D/g, "").slice(-4) || "0001";
    const stops = [
      { kind: "pickup", name: `${names.get(from.customer_id) ?? "Shipper"}, ${from.label}`, address_line1: from.line1 ?? "", city: from.city ?? "", state: from.state ?? "", postal_code: from.postal_code ?? "",
        appointment_date: l.load_date, window_start: at(h), window_end: at(h + 1), reference: `PU-${ref}`, notes: "Check in at shipping. Count pallets before you sign." },
      { kind: "delivery", name: o.site_label || o.site_line1 || "Receiver", address_line1: o.site_line1 ?? "", city: o.site_city ?? "", state: o.site_state ?? "", postal_code: o.site_postal_code ?? "",
        appointment_date: l.load_date, window_start: at(h + 3), window_end: at(h + 5), reference: o.customer_po ? `PO ${o.customer_po}` : `BOL ${ref}`, notes: "" },
    ];
    const { error } = await db.rpc("save_order_stops", { p_order: o.id, p_stops: stops });
    if (missing(error)) return n;
    if (error) throw new Error(`Demo samples (freight stops): ${error.message}`);
    n++;
  }
  return n;
}

async function supportSampleReply(db: Db): Promise<number> {
  const open = await db.from("portal_support_requests").select("id").is("first_reply_at", null).like("subject", "Load arrived after%(demo)").limit(1);
  if (missing(open.error) || !open.data?.length) return 0;
  const { error } = await db.rpc("support_reply", {
    p_request: (open.data[0] as { id: string }).id,
    p_body: "Sorry about that. We moved tomorrow's loads earlier so they arrive while your crew is on site. (demo)",
    p_internal: false, p_close: false,
  });
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (support reply): ${error.message}`);
  return 1;
}

/** The instructions on the trip-time sample history orders (CYC1), and the note on today's sample load. */
export const TRIP_SAMPLE_NOTE = "Demo: sample trips for learned trip times (fictional).";

/**
 * Learned trip times (CYC1): sample trip history for the demo, through the real order, dispatch and ticket paths, then
 * their recorded times through public.demo_trip_time_samples (demo owner only). Three past orders on weekdays more than
 * two weeks back (so no other sample day is touched): the first pit and job site 3 days of 4 loads, a second 2 days of 4,
 * a third one day of 3 (fewer than 5 trips: "not enough trips yet"); each day's loads on one truck, one after another,
 * tickets entered and accepted. And one load of today at the first job site, at the site longer than usual, for the
 * running-late note, and one open load tomorrow there, for Plan the day. The history is made once per 60 days and today's load once per day; a second run adds nothing.
 * Aggregate demos only (freight stops are not learned from). Nothing before 20261120027800 is installed.
 */
async function tripTimeSamples(db: Db, today: string, notes: string[]): Promise<number> {
  if ((await demoIndustry(db)) === "freight") return 0;
  const probe = await db.from("trip_time_settings").select("company_id").limit(1);
  if (missing(probe.error)) return 0;
  const pits = ((await db.from("company_locations").select("id, kind, name").eq("active", true).in("kind", ["quarry", "plant"]).order("name")).data ?? []) as Array<{ id: string; kind: string }>;
  const places = [...pits.filter((p) => p.kind === "quarry"), ...pits.filter((p) => p.kind !== "quarry")];
  if (!places.length) {
    notes.push("Trip times: no quarry or plant in the demo to learn from");
    return 0;
  }
  const holds = await db.rpc("customer_credit_holds", { p_customers: null });
  const held = new Set(((holds.error ? [] : holds.data ?? []) as Array<{ customer_id: string }>).map((h) => h.customer_id));
  const tmpl = await billingTemplate(db, held);
  if (!tmpl) return 0;
  type Site = { customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; customers: { po_required: boolean } | null };
  const seen = new Set<string>();
  const sites = (((await db.from("orders").select("customer_id, site_label, site_line1, site_city, customers(po_required)").not("site_line1", "is", null).neq("site_line1", "").order("order_number").limit(200)).data ?? []) as unknown as Site[])
    .filter((o) => o.customers && !o.customers.po_required && !held.has(o.customer_id))
    .filter((o) => { const k = `${o.site_line1}|${o.site_city}`.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 3);
  if (!sites.length) return 0;
  const site = (i: number) => sites[i % sites.length];
  const pit = (i: number) => places[i % places.length].id;
  const { src } = tmpl;
  const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const drivers = ((await db.from("drivers").select("id").eq("active", true).order("name")).data ?? []) as Array<{ id: string }>;
  const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((x) => x.id)];
  const qty = 12;
  let n = 0;

  const DAY_ORDER = "Demo: a trip at a job site with learned trip times (fictional).";
  const newOrder = async (s: Site, pickup: string, from: string, to: string, instructions = TRIP_SAMPLE_NOTE) => {
    const o = (await must("trip sample order", db.rpc("save_order_draft", { p_payload: {
      customer_id: s.customer_id, order_date: from, project_name: `${s.site_label || s.site_line1} · ${src.description}`,
      job_instructions: instructions, site_label: s.site_label, site_line1: s.site_line1, site_city: s.site_city,
      // More than the history ever delivers (at most 12 loads of 12), so a sample job stays under way and is never ready
      // to bill as a whole: a past job ready to bill would hand the next Refresh's invoice samples a new order.
      lines: [{ kind: src.kind, calc_method: "per_unit", material_id: src.material_id, description: src.description, unit_code: src.unit_code, quantity: String(qty * 16), unit_rate_cents: Number(src.unit_rate_cents), taxable: src.taxable }],
    } }))) as { order_id: string; order_number: string };
    await must("pickup", db.rpc("set_order_pickup", { p_order: o.order_id, p_location: pickup }));
    await must("confirm", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "confirmed", p_note: "" }));
    await must("schedule", db.rpc("update_order_schedule", { p_order_id: o.order_id, p_expected_edit_seq: null, p_payload: { scheduled_start: from, scheduled_end: to } }));
    await must("scheduled", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "scheduled", p_note: "" }));
    const lineId = (((await must("line", db.from("order_lines").select("id").eq("order_id", o.order_id).limit(1))) as Array<{ id: string }>)[0]).id;
    return { ...o, lineId };
  };
  // A load assigned to the crew that took the day's first load, else to the first crew the dispatch rules accept.
  type Crew = DemoCrew;
  const pool = { trucks: trucks.map((x) => x.id), drivers: drivers.map((x) => x.id), trailers };
  const assignTo = (loadId: string, crew: Crew | null): Promise<Crew | null> => demoAssignFirstCrew(db, loadId, pool, { prefer: crew });

  const recent = await db.from("orders").select("id").eq("job_instructions", TRIP_SAMPLE_NOTE).gte("scheduled_end", addDays(today, -60)).limit(1);
  if (!recent.error && !(recent.data ?? []).length) {
    // Six weekdays, the newest 16 days back.
    const days: string[] = [];
    for (let d = addDays(today, -16); days.length < 6; d = addDays(d, -1)) if (![0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) days.push(d);
    days.reverse(); // oldest first
    const plan: Array<{ pair: number; days: string[]; loads: number }> = [
      { pair: 0, days: days.slice(0, 3), loads: 4 },
      { pair: 1, days: days.slice(3, 5), loads: 4 },
      { pair: 2, days: days.slice(5, 6), loads: 3 },
    ];
    // The three jobs run side by side (demo creation speed): each has its own order and its own days, so they never
    // compete for a truck, trailer or driver. Within a job, days and loads go one after another.
    const made = await Promise.allSettled(plan.map(async (p) => {
      let added = 0;
      const o = await newOrder(site(p.pair), pit(p.pair === 2 ? 0 : p.pair), p.days[0], p.days[p.days.length - 1]);
      for (const day of p.days) {
        let crew: Crew | null = null;
        for (let k = 0; k < p.loads; k++) {
          const start = 6 * 60 + 30 + k * 100;
          const saved = await db.rpc("save_order_load", { p_payload: { order_id: o.order_id, load_date: day, start_time: hhmm(start), end_time: hhmm(start + 60), planned_quantity: String(qty), unit_code: src.unit_code } });
          if (saved.error) break; // e.g. a closed day: the rules decide
          const loadId = (saved.data as { load_id: string }).load_id;
          crew = await assignTo(loadId, crew);
          if (!crew) {
            await db.rpc("cancel_order_load", { p_load_id: loadId, p_reason: "Demo: no truck free for this sample trip." });
            break;
          }
          const ticket = ((await must("trip sample ticket", db.rpc("submit_delivery_ticket", { p_payload: { load_id: loadId, order_line_id: o.lineId, delivered_date: day, delivered_time: hhmm(start + 60), quantity: String(qty), unit_code: src.unit_code, external_reference: `DEMO-${o.order_number}-${day.slice(5).replace("-", "")}-${k + 1}` } }))) as { ticket_id: string }).ticket_id;
          await must("accept", db.rpc("review_delivery_ticket", { p_ticket_id: ticket, p_action: "accept", p_note: "" }));
          added++;
        }
      }
      return added;
    }));
    // Every job finishes (or fails) before the first failure is reported, so nothing is still writing afterwards.
    for (const r of made) if (r.status === "rejected") throw r.reason;
    n += made.reduce((a, r) => a + (r.status === "fulfilled" ? r.value : 0), 0);
  }

  // Today: one load at the first pit and job site, started two hours ago, unloading longer than usual.
  const todays = await db.from("order_loads").select("id").eq("load_date", today).eq("notes", TRIP_SAMPLE_NOTE).limit(1);
  if (!todays.error && !(todays.data ?? []).length) {
    const tz = (((await db.from("company_settings").select("timezone").maybeSingle()).data ?? null) as { timezone?: string | null } | null)?.timezone || "America/Chicago";
    const start = Math.max(0, minutesNow(tz) - 120);
    const o = await newOrder(site(0), pit(0), today, today, DAY_ORDER);
    const saved = await db.rpc("save_order_load", { p_payload: { order_id: o.order_id, load_date: today, start_time: hhmm(start), end_time: hhmm(Math.min(start + 180, 23 * 60 + 59)), planned_quantity: String(qty), unit_code: src.unit_code, notes: TRIP_SAMPLE_NOTE } });
    if (!saved.error) {
      const loadId = (saved.data as { load_id: string }).load_id;
      if (await assignTo(loadId, null)) n++;
      else await db.rpc("cancel_order_load", { p_load_id: loadId, p_reason: "Demo: no truck free for this sample trip." });
    }
  }
  // Tomorrow: one open load at the first pit and job site, so Plan the day shows its trip time (left for the dispatcher).
  const PLANNED = "Demo: a planned trip at a job site with learned trip times (fictional).";
  const tomorrow = addDays(today, 1);
  const planned = await db.from("order_loads").select("id").eq("load_date", tomorrow).eq("notes", PLANNED).limit(1);
  if (!planned.error && !(planned.data ?? []).length) {
    const o = await newOrder(site(0), pit(0), tomorrow, tomorrow, DAY_ORDER);
    const saved = await db.rpc("save_order_load", { p_payload: { order_id: o.order_id, load_date: tomorrow, start_time: "08:00", end_time: "09:00", planned_quantity: String(qty), unit_code: src.unit_code, notes: PLANNED } });
    if (!saved.error) n++;
  }
  const { data, error } = await db.rpc("demo_trip_time_samples", { p_note: TRIP_SAMPLE_NOTE });
  if (missing(error)) return n;
  if (error) throw new Error(`Demo samples (trip times): ${error.message}`);
  return n + Number(data ?? 0);
}

async function rpcCount(db: Db, fn: string): Promise<number> {
  const { data, error } = await db.rpc(fn);
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (${fn}): ${error.message}`);
  return Number(data ?? 0);
}

async function safetyIncidents(db: Db): Promise<number> {
  const { data, error } = await db.rpc("demo_safety_samples");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (safety incidents): ${error.message}`);
  return Number(data ?? 0);
}

async function ticketLocations(db: Db): Promise<number> {
  const { data, error } = await db.rpc("demo_ticket_locations");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (proof of delivery): ${error.message}`);
  return Number(data ?? 0);
}

/** The refresh report's line when sample ticket photos could not be stored. */
export const TICKET_PHOTOS_NOT_STORED = "Sample ticket photos not added: the photo files could not be stored. Try Refresh demo data again later.";

/**
 * Sample ticket photos (UX13): the database names the tickets that still need one (demo owner only), reserves each
 * photo's path, the demo owner's own session uploads the file under the existing storage policy (only that reserved
 * path), and the database attaches it after checking the stored size and type. The images are fictional and stamped
 * SAMPLE; freight demos get bills of lading. A repeat adds nothing: each ticket's sample is recognised by its key.
 */
async function ticketPhotoSamples(db: Db, notes: string[]): Promise<number> {
  const targets = await db.rpc("demo_ticket_photo_targets");
  if (missing(targets.error)) return 0;
  if (targets.error) throw new Error(`Demo samples (ticket photos): ${targets.error.message}`);
  // At most 8 sample photos in all: the target list can name more (one per customer without one, newest first), so it
  // is cut to what is left of the 8 (a sample photo is known by its upload key, as in the database).
  const photoKey = (ticket: string) => createHash("md5").update(`demo-ticket-photo:${ticket}`).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const attached = ((await db.from("ticket_attachments").select("ticket_id, upload_key").eq("status", "attached").limit(1000)).data ?? []) as Array<{ ticket_id: string; upload_key: string | null }>;
  const have = attached.filter((a) => a.upload_key === photoKey(a.ticket_id)).length;
  const list = ((targets.data ?? []) as Array<{ ticket_id: string; ticket_number: string }>).slice(0, Math.max(0, 8 - have));
  if (!list.length) return 0;
  const images = SAMPLE_TICKET_PHOTOS[(await demoIndustry(db)) === "freight" ? "freight" : "aggregate"];
  let added = 0;
  for (const t of list) {
    // The same image for the same ticket every time, so a retry declares the same file.
    const bytes = Buffer.from(images[parseInt(t.ticket_id.slice(-2), 16) % images.length], "base64");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const begin = await db.rpc("demo_ticket_photo_begin", { p_ticket: t.ticket_id, p_mime: "image/jpeg", p_size: bytes.length, p_sha256: sha256 });
    // Another owner of this demo is adding this one at the same moment: theirs completes it.
    if (begin.error?.code === "42501") continue;
    if (begin.error) throw new Error(`Demo samples (ticket photo): ${begin.error.message}`);
    const r = begin.data as { attachment_id: string | null; object_path: string | null; status: string };
    if (!r.attachment_id || !r.object_path || (r.status !== "pending" && r.status !== "uploaded")) continue;
    if (r.status === "pending") {
      const up = await db.storage.from("ticket-photos").upload(r.object_path, bytes, { contentType: "image/jpeg", upsert: false, cacheControl: "private, max-age=0" });
      if (up.error && !/exists|duplicate/i.test(up.error.message)) {
        notes.push(TICKET_PHOTOS_NOT_STORED);
        return added;
      }
    }
    const attach = await db.rpc("demo_ticket_photo_attach", { p_attachment: r.attachment_id });
    if (attach.error) throw new Error(`Demo samples (ticket photo): ${attach.error.message}`);
    if (attach.data) added++;
  }
  return added;
}

async function speedHistory(db: Db): Promise<number> {
  const { data, error } = await db.rpc("demo_speed_history");
  if (missing(error)) return 0;
  if (error) throw new Error(`Demo samples (speed history): ${error.message}`);
  const r = (data ?? {}) as { assignments?: number; tickets?: number };
  return (r.assignments ?? 0) + (r.tickets ?? 0);
}

/**
 * Hired trucks (20261120003700, B83): switched on by the platform owner refreshing the demo (as the customer portal is;
 * skipped for anyone else), then two fictional haulers — one ready, one with expired insurance — each with a truck and
 * a driver, an offer waiting for the hauler on one of tomorrow's open loads, and one accepted by phone and confirmed
 * (through assign_load) on another. Added once; nothing is texted or sent.
 */
async function hiredTrucks(db: Db, today: string, companyId: string): Promise<number> {
  const on = await db.rpc("hired_trucks_enabled");
  if (missing(on.error)) return 0;
  let added = 0;
  if (!on.data) {
    const r = await db.rpc("platform_hired_trucks_set", { p_company: companyId, p_entitled: true, p_note: "Demo company (sample data)" });
    if (r.error) return 0;
    added++;
  }
  if (((await count(db, "haulers")) ?? 0) > 0) return added;
  const freight = (await demoIndustry(db)) === "freight";
  const far = addDays(today, 240);
  const makeHauler = async (name: string, contact: string, unit: string, driver: string, insuranceUntil: string) => {
    const h = await must("hauler", db.rpc("hauler_save", { p_id: null, p_name: name, p_contact_name: contact, p_phone: "555-0142", p_email: "", p_notes: "Demo hauler (fictional).", p_active: true })) as string;
    // A freight demo hires box trucks (MK4, 20261120008100); a tractor before that type exists.
    const boxTruck = freight ? await db.rpc("hauler_add_truck", { p_hauler: h, p_unit: unit, p_type: "straight_truck", p_plate: "" }) : null;
    const truck = (boxTruck && !boxTruck.error ? boxTruck.data : await must("hauler truck", db.rpc("hauler_add_truck", { p_hauler: h, p_unit: unit, p_type: freight ? "tractor" : "tri_axle_dump", p_plate: "" }))) as string;
    const d = await must("hauler driver", db.rpc("hauler_add_driver", { p_hauler: h, p_name: driver, p_phone: "555-0143" })) as string;
    await must("hauler driver qualifications", db.from("driver_qualifications").insert([
      { driver_id: d, kind: "cdl", cdl_class: "A", expires_on: far, verified_at: new Date().toISOString() },
      { driver_id: d, kind: "medical_card", expires_on: far, verified_at: new Date().toISOString() },
    ]));
    for (const [kind, truckId, exp] of [["insurance", null, insuranceUntil], ["w9", null, null], ["agreement", null, null], ["registration", truck, far], ["inspection", truck, far]] as const) {
      await must("hauler document", db.rpc("hauler_record_document", { p_hauler: h, p_truck: truckId, p_kind: kind, p_reference: "Demo (fictional)", p_expires_on: exp }));
    }
    return { h, truck, d };
  };
  const ready = await makeHauler("Ridgeline Hauling (demo)", "Pat Ridge", "H-21", "Casey Hollis", far);
  await makeHauler("Bluestem Owner-Operator (demo)", "Lee Bluestem", "H-35", "Morgan Vale", addDays(today, -6));
  added += 2;

  // Tomorrow's open loads (no truck, no offer yet).
  const tomorrow = addDays(today, 1);
  const loads = ((await db.from("order_loads").select("id").eq("load_date", tomorrow).eq("status", "planned").order("start_time")).data ?? []) as Array<{ id: string }>;
  const assigned = loads.length ? new Set((((await db.from("dispatch_assignments").select("load_id").in("load_id", loads.map((l) => l.id)).eq("status", "active")).data ?? []) as Array<{ load_id: string }>).map((a) => a.load_id)) : new Set<string>();
  const open = loads.filter((l) => !assigned.has(l.id));
  let offers = 0;
  for (const [i, l] of open.entries()) {
    if (offers >= 2) break;
    const sent = await db.rpc("hauler_offer_send", { p_load: l.id, p_truck: ready.truck, p_trailer: null, p_driver: ready.d, p_rate_cents: freight ? (i === 0 ? 85000 : 95000) : i === 0 ? 1450 : 9500, p_rate_unit: freight || i !== 0 ? "load" : "ton", p_note: "Demo offer (nothing is texted)." });
    if (sent.error) continue; // the rules refused this load (overlap, eligibility): try the next one
    offers++;
    if (offers === 1) {
      // The first: accepted by phone and confirmed by dispatch, so the board and hauler pay show a hired load. Confirmed
      // before the open offer is sent, so the open offer's own checks skip a load that overlaps it (walkthrough D2: the
      // open offer used to clash with the confirmed one and could never be confirmed).
      const answered = await db.rpc("hauler_offer_respond", { p_offer: sent.data, p_accept: true, p_note: "Answered by phone (demo)" });
      if (!answered.error) await demoConfirmOffer(db, sent.data);
    }
  }
  return added + offers;
}

/**
 * Hauler settlements (B129): once, for the demo's ready hauler, a delivered hired job three weekdays ago (an order and
 * load, an offer accepted by phone and confirmed by dispatch, an accepted ticket — all through the app's own functions,
 * nothing texted), a 10 % commission, and a draft settlement for that day with a fuel-advance deduction. Fictional.
 */
async function haulerSettlement(db: Db, today: string): Promise<number> {
  const existing = await db.from("hauler_settlements").select("id").limit(1);
  if (missing(existing.error)) return 0;
  if (existing.error) throw new Error(`Demo samples (hauler settlement): ${existing.error.message}`);
  if ((existing.data ?? []).length) return 0;
  const on = await db.rpc("hired_trucks_enabled");
  if (on.error || !on.data) return 0;
  const hauler = ((await db.from("haulers").select("id, name").eq("name", "Ridgeline Hauling (demo)").limit(1)).data ?? [])[0] as
    { id: string; name: string } | undefined;
  if (!hauler) return 0;
  const truck = ((await db.from("trucks").select("id").eq("hauler_id", hauler.id).limit(1)).data ?? [])[0] as { id: string } | undefined;
  const driver = ((await db.from("drivers").select("id").eq("hauler_id", hauler.id).limit(1)).data ?? [])[0] as { id: string } | undefined;
  if (!truck || !driver) return 0;
  // A real-looking order: a customer and a per-ton material line from the demo's own orders.
  const tmpl = ((await db.from("orders").select("customer_id, site_label, site_line1, site_city, customers(po_required), order_lines(kind, calc_method, material_id, description, unit_code, unit_rate_cents, taxable)").not("status", "in", "(draft,canceled)").limit(40)).data ?? []) as unknown as Array<{
    customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; customers: { po_required: boolean } | null;
    order_lines: Array<{ kind: string; calc_method: string; material_id: string | null; description: string; unit_code: string | null; unit_rate_cents: number | null; taxable: boolean }> }>;
  const payable = (l: { calc_method: string; unit_code: string | null; unit_rate_cents: number | null }) => l.calc_method === "per_unit" && ["ton", "load", "hour"].includes(l.unit_code ?? "") && Number(l.unit_rate_cents) > 0;
  const pick = tmpl.find((o) => o.customers && !o.customers.po_required && o.order_lines.some(payable));
  if (!pick) return 0;
  const line = pick.order_lines.find(payable)!;
  const unit = line.unit_code as "ton" | "load" | "hour";
  // What the hauler is paid per unit and what each job delivered (fictional, typical for the unit).
  const rate = { ton: 1350, load: 9500, hour: 9000 }[unit];
  const qtys = { ton: ["22", "21.5"], load: ["1", "1"], hour: ["2.5", "3"] }[unit];
  let day = addDays(today, -3);
  while ([0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay())) day = addDays(day, -1);
  const o = (await must("hauler order", db.rpc("save_order_draft", { p_payload: {
    customer_id: pick.customer_id, order_date: day, project_name: "Hired truck haul (demo)", site_label: pick.site_label, site_line1: pick.site_line1, site_city: pick.site_city,
    lines: [{ kind: line.kind, calc_method: "per_unit", material_id: line.material_id, description: line.description, unit_code: unit, quantity: unit === "ton" ? "44" : "2", unit_rate_cents: Number(line.unit_rate_cents), taxable: line.taxable }],
  } }))) as { order_id: string; order_number: string };
  await must("confirm", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "confirmed", p_note: "" }));
  await must("schedule", db.rpc("update_order_schedule", { p_order_id: o.order_id, p_expected_edit_seq: null, p_payload: { scheduled_start: day, scheduled_end: day } }));
  await must("scheduled", db.rpc("set_order_status", { p_order_id: o.order_id, p_status: "scheduled", p_note: "" }));
  const lineId = ((await must("line", db.from("order_lines").select("id").eq("order_id", o.order_id).limit(1))) as Array<{ id: string }>)[0].id;
  let jobs = 0;
  for (const [k, [start, end, qty]] of ([["06:30", "07:30", qtys[0]], ["08:30", "09:30", qtys[1]]] as const).entries()) {
    const loadId = ((await must("hauler load", db.rpc("save_order_load", { p_payload: { order_id: o.order_id, load_date: day, start_time: start, end_time: end, planned_quantity: qty, unit_code: unit } }))) as { load_id: string }).load_id;
    const offer = await db.rpc("hauler_offer_send", { p_load: loadId, p_truck: truck.id, p_trailer: null, p_driver: driver.id, p_rate_cents: rate, p_rate_unit: unit, p_note: "Demo offer (nothing is texted)." });
    if (offer.error) continue;
    const answered = await db.rpc("hauler_offer_respond", { p_offer: offer.data, p_accept: true, p_note: "Answered by phone (demo)" });
    if (answered.error) continue;
    const confirmed = await demoConfirmOffer(db, offer.data);
    if (confirmed.error) continue;
    const ticket = ((await must("hauler ticket", db.rpc("submit_delivery_ticket", { p_payload: { load_id: loadId, order_line_id: lineId, delivered_date: day, delivered_time: end, quantity: qty, unit_code: unit, external_reference: `DEMO-H-${o.order_number}-${k + 1}` } }))) as { ticket_id: string }).ticket_id;
    await must("accept", db.rpc("review_delivery_ticket", { p_ticket_id: ticket, p_action: "accept", p_note: "" }));
    jobs++;
  }
  if (!jobs) return 0;
  await must("commission", db.rpc("hauler_set_commission", { p_hauler: hauler.id, p_bp: 1000 }));
  const st = (await must("settlement", db.rpc("hauler_settlement_create", { p_hauler: hauler.id, p_from: day, p_to: day }))) as { id: string };
  await must("deduction", db.rpc("hauler_settlement_deduct", { p_settlement: st.id, p_description: "Fuel advance (demo)", p_amount_cents: 7500 }));
  return jobs + 1;
}

/**
 * A day with open close-out items (EOD1, 20261120026600; owner 2026-11-28, demo parity). Today, at the demo's default
 * base, through the real paths (save_order_load, assign_load, submit_delivery_ticket, truck_day_plan): a load that ended
 * earlier today with a truck and no ticket; a ticket waiting for review; a truck for the day not released. Each part is
 * added only while today's close-out list has no item of that kind, so a second run adds nothing, and nothing a person
 * entered is changed. Trucks for the day are an aggregate job (as the truck-day sample): a freight demo gets the first
 * two parts only. Before the update is installed nothing is added.
 */
export async function closeOutSample(db: Db, today: string, notes: string[] = []): Promise<number> {
  // Demo companies only, also when called on its own (it uses the app's ordinary functions).
  await demoCompany(db);
  const read =await db.rpc("close_out_state", { p_day: today, p_base: null });
  if (missing(read.error)) return 0;
  if (read.error) throw new Error(`Demo samples (close-out): ${read.error.message}`);
  const st = read.data as { items: Array<{ kind: string }>; now_local: string; base: { id: string } };
  const has = (kind: string) => st.items.some((i) => i.kind === kind);
  const [h, m] = st.now_local.split(":").map(Number);
  const now = h * 60 + m;
  const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  const ended = Math.floor((now - 10) / 5) * 5;
  // An order of today at the default base that runs as loads, with a per-unit line to ticket against.
  type Line = { id: string; calc_method: string; kind: string; unit_code: string | null };
  type Src = { order_id: string; orders: { base_id: string | null; job_type: string; status: string; order_lines: Line[] } | null };
  const perUnit = (l: Line) => l.calc_method === "per_unit" && l.kind !== "discount" && Boolean(l.unit_code);
  const sources = ((await db.from("order_loads").select("order_id, orders!inner(base_id, job_type, status, order_lines(id, calc_method, kind, unit_code))")
    .eq("load_date", today).eq("status", "planned").limit(40)).data ?? []) as unknown as Src[];
  const src = sources.find((x) => x.orders && x.orders.base_id === st.base.id && x.orders.job_type !== "truck_day"
    && ["scheduled", "dispatched", "in_progress"].includes(x.orders.status) && x.orders.order_lines.some(perUnit));
  const trucks = ((await db.from("trucks").select("id, truck_type").eq("active", true).eq("service_status", "in_service").is("hauler_id", null).order("unit_number")).data ?? []) as Array<{ id: string; truck_type: string }>;
  const trailers = ((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>;
  const drivers = ((await db.from("drivers").select("id").eq("active", true).is("hauler_id", null).order("name")).data ?? []) as Array<{ id: string }>;
  // A crew the dispatch rules accept (busy trucks, drivers off or trucks in the shop are refused, as for a person).
  const crew = async (loadId: string, note: string) => {
    for (const t of trucks.slice(0, 12)) {
      for (const tr of t.truck_type === "tractor" ? trailers.slice(0, 3).map((x) => x.id) : [null]) {
        for (const d of drivers.slice(0, 6)) {
          const r = await demoAssign(db, { p_load_id: loadId, p_truck_id: t.id, p_trailer_id: tr, p_driver_id: d.id, p_note: note });
          if (!r.error) return true;
        }
      }
    }
    return false;
  };
  // A load of the source order that ended at least ten minutes ago today (not possible right after midnight).
  const pastLoad = async (minutes: number, note: string) => {
    const start = Math.max(0, ended - minutes);
    if (!src || ended - start < 15) return null;
    const made = await db.rpc("save_order_load", { p_payload: { order_id: src.order_id, load_date: today, start_time: hhmm(start), end_time: hhmm(ended), planned_quantity: "", unit_code: "", notes: note } });
    if (made.error) return null;
    const loadId = (made.data as { load_id: string }).load_id;
    if (await crew(loadId, "Demo: close-out sample.")) return loadId;
    // No crew fits: leave no stray load behind.
    await db.rpc("cancel_order_load", { p_load_id: loadId, p_reason: "Demo sample could not be assigned." });
    return null;
  };
  let added = 0;
  if (!has("no_ticket")) {
    if (await pastLoad(60, "Demo: delivered; the driver has not sent the ticket yet.")) added++;
    else notes.push("Close-out sample: no load delivered without a ticket could be added today (too early in the day, or no free truck)");
  }
  if (!has("ticket_review") && src) {
    const line = src.orders!.order_lines.find(perUnit)!;
    const loadId = await pastLoad(45, "Demo: delivered; the ticket waits for the office to review it.");
    if (loadId) {
      const t = await db.rpc("submit_delivery_ticket", { p_payload: {
        load_id: loadId, order_line_id: line.id, delivered_date: today, delivered_time: hhmm(ended), quantity: "1", unit_code: line.unit_code,
        external_reference: `DEMO-EOD-${today.replaceAll("-", "")}`,
      } });
      if (!t.error) added++;
    }
  }
  if (!has("not_released") && (await demoIndustry(db)) !== "freight") {
    // Its own small order through the real path (draft, confirmed, scheduled today, trucks for the day), copying a
    // per-unit line and its rate from one of the demo's orders at the same base.
    type TLine = { kind: string; calc_method: string; material_id: string | null; description: string; unit_code: string | null; unit_rate_cents: number; taxable: boolean };
    type Tmpl = { customer_id: string; site_label: string | null; site_line1: string | null; site_city: string | null; base_id: string | null; order_lines: TLine[] };
    const ok = (l: TLine) => l.calc_method === "per_unit" && Boolean(l.unit_code) && l.kind !== "discount";
    const tmpl = (((await db.from("orders").select("customer_id, site_label, site_line1, site_city, base_id, order_lines(kind, calc_method, material_id, description, unit_code, unit_rate_cents, taxable)")
      .not("site_line1", "is", null).neq("status", "draft").order("order_number", { ascending: false }).limit(20)).data ?? []) as unknown as Tmpl[])
      .find((o) => o.base_id === st.base.id && o.order_lines.some(ok));
    const line = tmpl?.order_lines.find(ok);
    let slot: string | null = null;
    // Today's sample order from an earlier run that found no free truck is used again (never a second order a day).
    const earlier = ((await db.from("orders").select("id").like("project_name", "%: one truck for the day").eq("job_type", "truck_day")
      .eq("scheduled_start", today).eq("status", "scheduled").limit(1)).data ?? []) as Array<{ id: string }>;
    if (tmpl && line) {
      const draft = earlier.length ? { error: null, data: { order_id: earlier[0].id } } : await db.rpc("save_order_draft", { p_payload: {
        customer_id: tmpl.customer_id, order_date: today, project_name: `${tmpl.site_label ?? "Site"}: one truck for the day`,
        job_instructions: "Demo: one truck for the day. The site releases it when the work is done.", site_label: tmpl.site_label, site_line1: tmpl.site_line1, site_city: tmpl.site_city,
        lines: [{ kind: line.kind, calc_method: "per_unit", material_id: line.material_id, description: line.description, unit_code: line.unit_code, quantity: "40", unit_rate_cents: Number(line.unit_rate_cents), taxable: line.taxable }],
      } });
      const orderId = draft.error ? null : (draft.data as { order_id: string }).order_id;
      let fine = Boolean(orderId);
      for (const step of [
        () => db.rpc("set_order_status", { p_order_id: orderId, p_status: "confirmed", p_note: "Demo: one truck for the day." }),
        () => db.rpc("update_order_schedule", { p_order_id: orderId, p_expected_edit_seq: null, p_payload: { scheduled_start: today, scheduled_end: null } }),
        () => db.rpc("set_order_status", { p_order_id: orderId, p_status: "scheduled", p_note: "" }),
        () => db.rpc("set_order_job_type", { p_order: orderId, p_job_type: "truck_day", p_billing: "hours" }),
      ]) {
        if (!fine || earlier.length) break;
        fine = !(await step()).error;
      }
      // A few hours that some truck has free (demo days are busy): the last two hours, then earlier, then the next two.
      // A truck for the day whose time has passed and that nobody released is exactly what the close-out lists.
      const windows = [[now - 130, now - 10], [now - 260, now - 140], [now + 10, now + 130]]
        .map(([a, b]) => [Math.floor(Math.max(0, a) / 5) * 5, Math.floor(Math.min(b, 23 * 60 + 55) / 5) * 5])
        .filter(([a, b]) => b - a >= 60);
      for (const [a, b] of fine ? windows : []) {
        const plan = await db.rpc("truck_day_plan", { p_order: orderId, p_date: today, p_trucks: 1, p_start: hhmm(a), p_end: hhmm(b), p_note: "Demo: release the truck when the site is done." });
        const id = plan.error ? null : (plan.data as { load_ids: string[] }).load_ids[0] ?? null;
        if (!id) break;
        if (await crew(id, "Demo: truck for the day.")) { slot = id; break; }
        await db.rpc("cancel_order_load", { p_load_id: id, p_reason: "Demo sample could not be assigned." });
      }
    }
    if (slot) added++;
    else notes.push("Close-out sample: no truck for the day could be added today (no free truck)");
  }
  return added;
}
