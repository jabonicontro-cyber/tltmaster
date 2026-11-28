// Repeat an order and standing jobs (RO1, owner decisions 2026-11-28; migration 20261120025100):
//   * public.repeat_order copies exactly the listed fields into a new DRAFT through save_order_draft (never the PO,
//     internal notes, statuses, schedule, loads, tickets or billing state); the old order's rates are kept and, when the
//     price list now differs, the new order carries "Price to be checked"; permissions as creating an order; another
//     company's order is never found; Orders switched off refuses it.
//   * public.save_standing_job / prepare_standing_jobs: a weekly pattern; next week's drafts are prepared once per day
//     (idempotent), as drafts only, respecting paused, the first and last day, skipped days, the company's weekday and
//     time zone, credit holds and switched-off Orders; confirmation is the normal order path.
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { isoWeekday, standingWeekStart } from "@/lib/orders/standing-jobs";
import { TOP_LINE, pgError, pool, readAsAdmin, sampleIds, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

type Ids = Awaited<ReturnType<typeof sampleIds>>;

const save = async (s: Session, payload: Record<string, unknown>) =>
  (await s.query<{ r: { order_id: string; order_number: string; edit_seq: number } }>("select public.save_order_draft($1::jsonb) as r", [JSON.stringify(payload)])).rows[0].r;
const repeat = async (s: Session, id: string, dates: string[]) =>
  (await s.query<{ r: { orders: Array<{ order_id: string; order_number: string; date: string; price_check: boolean }> } }>("select public.repeat_order($1, $2::date[]) as r", [id, dates])).rows[0].r.orders;
const saveJob = async (s: Session, payload: Record<string, unknown>) =>
  (await s.query<{ r: { id: string; edit_seq: number } }>("select public.save_standing_job($1::jsonb) as r", [JSON.stringify(payload)])).rows[0].r;
const prepare = async (s: Session) => (await s.query<{ r: { prepared: number; week?: string; skipped?: string } }>("select public.prepare_standing_jobs() as r")).rows[0].r;
const today = async (s: Session) => (await readAsAdmin<{ d: string }>(s, null, "select private.business_today($1)::text d", [TOP_LINE])).rows[0].d;

/** A confirmed, scheduled order with every field filled in; gravel at a rate the owner set off the price list (12.34). */
async function sourceOrder(s: Session, ids: Ids, owner: string, opts: { gravelCents?: number } = {}) {
  await s.asAdmin();
  const contact = (await s.query<{ id: string; name: string }>("select id, name from public.customer_contacts where customer_id = $1 and company_id = $2 limit 1", [ids.customerId, TOP_LINE])).rows[0];
  await s.as(owner);
  const o = await save(s, {
    customer_id: ids.customerId, tax_rate_bp: 700, terms: "Net 15, repeat terms (test)",
    contact_id: contact?.id ?? "", contact_name: "Robin Repeat", contact_email: "robin@repeat.example", contact_phone: "555-0101",
    site_label: "North pad (test)", site_line1: "12 Repeat Road", site_line2: "Gate B", site_city: "Springfield", site_state: "IL", site_postal_code: "62701",
    project_name: "Repeat project (test)", customer_po: "PO-OLD-77", job_instructions: "Back in from the north gate.", internal_notes: "Gate code 4321 (internal)",
    lines: [
      { kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "Gravel #53 (repeat)", unit_code: "ton", quantity: "40", unit_rate_cents: opts.gravelCents ?? 1234, taxable: true },
      { kind: "hauling", calc_method: "per_unit", charge_item_id: ids.haulTonId, description: "Hauling per ton", unit_code: "ton", quantity: "40", unit_rate_cents: 500, taxable: false },
    ],
  });
  await s.query("select public.set_order_job_type($1, 'truck_day', 'hours')", [o.order_id]);
  await s.query("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
  const d = addDays(await today(s), 1);
  await s.as(owner);
  await s.query("select public.update_order_schedule($1, null, $2::jsonb)", [o.order_id, JSON.stringify({ scheduled_start: d, scheduling_notes: "Old schedule note" })]);
  await s.query("select public.set_order_status($1, 'scheduled', '')", [o.order_id]);
  await s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ order_id: o.order_id, load_date: d, start_time: "07:00", end_time: "09:00" })]);
  return o;
}

const ORDER_COLS = "status::text, customer_id, contact_id, contact_name, contact_email, contact_phone, site_id, site_label, site_line1, site_line2, site_city, site_state, site_postal_code, project_name, customer_po, job_instructions, internal_notes, terms, tax_rate_bp, job_type, truck_billing, order_date::text, requested_date::text, scheduled_start, scheduling_notes, repeated_from_order_id, standing_job_id, standing_job_date::text, subtotal_cents, total_cents, price_check_requested_by, price_checked_at, created_by";
const orderOf = async (s: Session, id: string, back: string | null) => (await readAsAdmin<Record<string, unknown>>(s, back, `select ${ORDER_COLS} from public.orders where id = $1`, [id])).rows[0];
const linesOf = async (s: Session, id: string, back: string | null) =>
  (await readAsAdmin<Record<string, unknown>>(s, back, "select line_no, kind::text, material_id, charge_item_id, description, unit_code, quantity::text, unit_rate_cents::int, price_source::text, taxable, price_entered_by from public.order_lines where order_id = $1 order by line_no", [id])).rows;

describe("Repeat this order", () => {
  it("copies exactly the listed fields into a new draft, never the PO, keeps the old rates and flags the price check", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const src = await sourceOrder(s, ids, owner);
      const t = await today(s);
      const [d1, d2] = [addDays(t, 7), addDays(t, 8)];

      await s.as(dispatcher);
      const made = await repeat(s, src.order_id, [d2, d1, d1]); // duplicates once, in date order
      expect(made.map((m) => m.date)).toEqual([d1, d2]);
      expect(made.every((m) => m.price_check)).toBe(true);

      const from = await orderOf(s, src.order_id, dispatcher);
      const o = await orderOf(s, made[0].order_id, dispatcher);
      // Copied: customer, contact, site/address, project, instructions, terms, job type.
      for (const k of ["customer_id", "contact_id", "contact_name", "contact_email", "contact_phone", "site_id", "site_label", "site_line1", "site_line2", "site_city", "site_state", "site_postal_code", "project_name", "job_instructions", "terms", "job_type", "truck_billing"]) {
        expect(o[k], k).toEqual(from[k]);
      }
      expect(o.job_type).toBe("truck_day");
      // Never copied: the PO, internal notes, the status, the schedule; tax follows the company default (0 %).
      expect(o).toMatchObject({ status: "draft", customer_po: "", internal_notes: "", scheduled_start: null, scheduling_notes: "", tax_rate_bp: 0,
        order_date: t, requested_date: d1, repeated_from_order_id: src.order_id, standing_job_id: null, created_by: dispatcher });
      // Lines as on the old order, with its rates; the gravel rate differs from the price list (10.00), so it is marked.
      const before = await linesOf(s, src.order_id, dispatcher);
      const after = await linesOf(s, made[0].order_id, dispatcher);
      const withoutWho = (rows: Array<Record<string, unknown>>) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "price_entered_by")));
      expect(withoutWho(after)).toEqual(withoutWho(before));
      expect(after.map((l) => [l.unit_rate_cents, l.price_source, l.price_entered_by])).toEqual([[1234, "override", dispatcher], [500, "standard", null]]);
      // Totals recomputed by the normal path: 40 × 12.34 + 40 × 5.00, no tax.
      expect([Number(o.subtotal_cents), Number(o.total_cents)]).toEqual([69360, 69360]);
      expect(o.price_check_requested_by).toBe(dispatcher);
      // Nothing of the old order's work: no loads, tickets or billing; one status event (created as a draft); history says where it came from.
      const work = await readAsAdmin<{ loads: string; tickets: string; events: string; repeated: string; handoffs: string }>(s, dispatcher,
        `select (select count(*) from public.order_loads where order_id = $1) loads, (select count(*) from public.delivery_tickets where order_id = $1) tickets,
                (select count(*) from public.order_status_events where order_id = $1) events,
                (select count(*) from public.billing_handoff_orders where order_id = $1) handoffs,
                (select count(*) from public.audit_events where entity_id = $1 and action = 'order.repeated' and actor_id = $2 and summary like '%repeated from ' || $3 || '%') repeated`,
        [made[0].order_id, dispatcher, src.order_number]);
      expect(work.rows[0]).toEqual({ loads: "0", tickets: "0", events: "1", handoffs: "0", repeated: "1" });
      // The old order is unchanged.
      expect(await orderOf(s, src.order_id, dispatcher)).toEqual(from);

      // A draft is not dispatchable: no load can be planned on it before it is confirmed.
      expect((await pgError(s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ order_id: made[0].order_id, load_date: d1, start_time: "07:00", end_time: "09:00" })]))).message).not.toBe("");
      // Billing waits for the check (as for a typed price); someone with pricing rights confirms it.
      const office = await s.createUser("office");
      await s.as(office);
      expect((await s.query<{ r: { confirmed: boolean } }>("select public.order_confirm_price($1, 'Old rate agreed') r", [made[0].order_id])).rows[0].r.confirmed).toBe(true);
    });
  });

  it("no price check when the rates are the price list's; editing keeps copied rates, a list rate clears the check, any other rate needs pricing.override", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const office = await s.createUser("office");
      const t = await today(s);
      const plain = await sourceOrder(s, ids, owner, { gravelCents: 1000 });
      await s.as(office);
      const [same] = await repeat(s, plain.order_id, [addDays(t, 3)]);
      expect(same.price_check).toBe(false);
      expect((await orderOf(s, same.order_id, office)).price_check_requested_by).toBeNull();

      const src = await sourceOrder(s, ids, owner);
      await s.as(dispatcher);
      const [o] = await repeat(s, src.order_id, [addDays(t, 2)]);
      const line = (q: string, cents: number) => ({ kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "Gravel #53 (repeat)", unit_code: "ton", quantity: q, unit_rate_cents: cents, taxable: true });
      const hauling = { kind: "hauling", calc_method: "per_unit", charge_item_id: ids.haulTonId, description: "Hauling per ton", unit_code: "ton", quantity: "40", unit_rate_cents: 500, taxable: false };
      const base = { order_id: o.order_id, customer_id: ids.customerId, site_line1: "12 Repeat Road" };
      // The dispatcher changes the quantity of their own draft: the copied rate stays, still to be checked.
      await save(s, { ...base, lines: [line("55", 1234), hauling] });
      expect((await linesOf(s, o.order_id, dispatcher))[0]).toMatchObject({ quantity: "55.000", unit_rate_cents: 1234, price_entered_by: dispatcher });
      expect((await orderOf(s, o.order_id, dispatcher)).price_check_requested_by).toBe(dispatcher);
      // Any other rate off the list is refused as before.
      expect((await pgError(save(s, { ...base, lines: [line("55", 1111), hauling] }))).message).toMatch(/do not have permission to override pricing/);
      // Back to the price list: nothing left to check.
      await s.as(dispatcher);
      await save(s, { ...base, lines: [line("55", 1000), hauling] });
      expect((await orderOf(s, o.order_id, dispatcher)).price_check_requested_by).toBeNull();
    });
  });

  it("permissions as for creating an order; another company's order is never found; dates are checked; Orders switched off refuses it", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      const owner = await s.createUser("owner");
      const src = await sourceOrder(s, ids, owner);
      const t = await today(s);
      for (const role of ["mechanic", "driver"] as const) {
        await s.as(await s.createUser(role));
        expect((await pgError(repeat(s, src.order_id, [addDays(t, 1)]))).code, role).toBe("42501");
      }
      const other = await s.createCompany("Elsewhere Hauling (repeat test)");
      await s.as(await s.createUser("owner", { companyId: other }));
      expect(await pgError(repeat(s, src.order_id, [addDays(t, 1)]))).toEqual({ code: "P0002", message: "Order not found." });
      expect((await pgError(saveJob(s, { name: "Not mine", source_order_id: src.order_id, weekdays: [1], loads_per_day: 2, start_date: t }))).message).toBe("Choose the order to copy each week.");

      const office = await s.createUser("office");
      await s.as(office);
      expect((await pgError(repeat(s, src.order_id, []))).message).toBe("Choose a date for the new order.");
      expect((await pgError(repeat(s, src.order_id, [addDays(t, -1)]))).message).toMatch(/has passed/);
      expect((await pgError(repeat(s, src.order_id, Array.from({ length: 15 }, (_, i) => addDays(t, i + 1))))).message).toBe("Choose at most 14 dates at once.");
      expect((await pgError(repeat(s, src.order_id, [addDays(t, 400)]))).message).toBe("Choose dates within a year from today.");
      // Today is allowed.
      expect((await repeat(s, src.order_id, [t])).length).toBe(1);

      await s.as(owner);
      await s.query("select public.set_company_modules(private.module_preset('quotes_only'))");
      await s.as(office);
      expect((await pgError(repeat(s, src.order_id, [addDays(t, 1)]))).message).toMatch(/Orders are switched off/);
      expect((await pgError(saveJob(s, { name: "Off", source_order_id: src.order_id, weekdays: [1], loads_per_day: 2, start_date: t }))).message).toMatch(/Orders are switched off/);
      expect(await prepare(s)).toEqual({ prepared: 0, skipped: "orders_off" });
    });
  });
});

describe("Standing jobs", () => {
  it("are set up and changed by people who can create orders, checked, audited and read with orders.view", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      await s.query("update public.standing_jobs set paused = true where company_id = $1", [TOP_LINE]); // other runs' patterns (rolled back)
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const src = await sourceOrder(s, ids, owner);
      const t = await today(s);
      const job = { name: "Weekly gravel (test)", source_order_id: src.order_id, weekdays: [1, 3, 5], job_type: "loads", loads_per_day: 3, start_times: ["07:00"], start_date: t };
      await s.as(await s.createUser("mechanic"));
      expect((await pgError(saveJob(s, job))).code).toBe("42501");
      await s.as(dispatcher);
      expect((await pgError(saveJob(s, { ...job, name: " " }))).message).toMatch(/Give the standing job a name/);
      expect((await pgError(saveJob(s, { ...job, weekdays: [] }))).message).toBe("Choose the days of the week it runs.");
      expect((await pgError(saveJob(s, { ...job, weekdays: [8] }))).message).toBe("Choose the days of the week it runs.");
      expect((await pgError(saveJob(s, { ...job, loads_per_day: 0 }))).message).toMatch(/number of loads a day/);
      expect((await pgError(saveJob(s, { ...job, job_type: "truck_day", start_times: [] }))).message).toMatch(/start time for each truck/);
      expect((await pgError(saveJob(s, { ...job, end_date: addDays(t, -1) }))).message).toMatch(/on or after the first day/);
      const r = await saveJob(s, job);
      const row = (await s.query("select name, customer_id, weekdays, job_type, loads_per_day, start_times::text[] st, paused from public.standing_jobs where id = $1", [r.id])).rows[0];
      expect(row).toMatchObject({ name: "Weekly gravel (test)", customer_id: ids.customerId, weekdays: [1, 3, 5], job_type: "loads", loads_per_day: 3, st: ["07:00:00"], paused: false });
      // Changed with the edit counter; a stale edit is refused; pausing is recorded.
      const r2 = await saveJob(s, { ...job, id: r.id, expected_edit_seq: r.edit_seq, job_type: "truck_day", loads_per_day: null, start_times: ["06:00", "06:00", "07:30"], paused: true });
      expect(r2.edit_seq).toBe(r.edit_seq + 1);
      expect((await pgError(saveJob(s, { ...job, id: r.id, expected_edit_seq: r.edit_seq }))).code).toBe("PT409");
      const audit = await readAsAdmin<{ action: string; summary: string }>(s, dispatcher, "select action, summary from public.audit_events where entity_id = $1 order by occurred_at, action", [r.id]);
      expect(audit.rows.map((a) => a.action).sort()).toEqual(["standing_job.created", "standing_job.paused"]);
      expect(audit.rows.find((a) => a.action === "standing_job.created")!.summary).toMatch(/3 loads a day, first at 7:00 AM/);
      // Read with orders.view only: a mechanic sees none; another company sees none.
      await s.as(await s.createUser("mechanic"));
      expect((await s.query("select 1 from public.standing_jobs where id = $1", [r.id])).rowCount).toBe(0);
      const other = await s.createCompany("Elsewhere Hauling (standing test)");
      await s.as(await s.createUser("owner", { companyId: other }));
      expect((await s.query("select 1 from public.standing_jobs where id = $1", [r.id])).rowCount).toBe(0);
      expect((await pgError(s.query("insert into public.standing_jobs (company_id, name, source_order_id, customer_id, weekdays, loads_per_day, start_date) values ($1, 'x', $2, $3, '{1}', 1, current_date)", [other, src.order_id, ids.customerId]))).code).toBe("42501");
    });
  });

  it("prepares next week's drafts once, as drafts only, respecting paused, the first and last day, skipped days and credit holds", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      await s.query("update public.standing_jobs set paused = true where company_id = $1", [TOP_LINE]); // other runs' patterns (rolled back)
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      const src = await sourceOrder(s, ids, owner);
      const t = await today(s);
      // Today is the prepare day: the coming Monday's week is prepared.
      await s.asAdmin();
      await s.query("update public.company_settings set standing_jobs_weekday = $2 where company_id = $1", [TOP_LINE, isoWeekday(t)]);
      const week = standingWeekStart(t, isoWeekday(t));
      expect((await readAsAdmin<{ w: string }>(s, null, "select private.standing_week($1)::text w", [TOP_LINE])).rows[0].w).toBe(week);
      expect(week > t && isoWeekday(week) === 1).toBe(true);

      await s.as(office);
      const all = { source_order_id: src.order_id, job_type: "loads", loads_per_day: 2, start_times: ["06:30"], start_date: t };
      const a = await saveJob(s, { ...all, name: "Every weekday (test)", weekdays: [1, 2, 3, 4, 5], skipped_dates: [addDays(week, 2)] });
      await saveJob(s, { ...all, name: "Paused (test)", weekdays: [1, 2], paused: true });
      const ended = await saveJob(s, { ...all, name: "Ends Tuesday (test)", weekdays: [1, 2, 3], end_date: addDays(week, 1) });
      const later = await saveJob(s, { ...all, name: "Starts Thursday (test)", weekdays: [1, 4], start_date: addDays(week, 3) });
      const first = await prepare(s);
      expect(first).toMatchObject({ week });
      const drafts = async () => (await s.query<{ job: string; day: string; status: string; notes: string; created_by: string }>(
        "select j.name job, o.standing_job_date::text as day, o.status::text status, o.scheduling_notes notes, o.created_by from public.orders o join public.standing_jobs j on j.id = o.standing_job_id where j.created_by = $1 and j.name like '% (test)' order by j.name, o.standing_job_date", [office])).rows;
      const made = await drafts();
      expect(made.map((d) => [d.job, d.day])).toEqual([
        ["Ends Tuesday (test)", week], ["Ends Tuesday (test)", addDays(week, 1)],
        ["Every weekday (test)", week], ["Every weekday (test)", addDays(week, 1)], ["Every weekday (test)", addDays(week, 3)], ["Every weekday (test)", addDays(week, 4)],
        ["Starts Thursday (test)", addDays(week, 3)],
      ]);
      expect(first.prepared).toBe(7);
      expect(made.every((d) => d.status === "draft" && d.created_by === office)).toBe(true);
      expect(made[0].notes).toBe("Standing job Ends Tuesday (test): 2 loads a day, first at 6:30 AM.");
      // Idempotent: a second run adds nothing; the drafts are what dispatch will see once confirmed (not before).
      expect((await prepare(s)).prepared).toBe(0);
      expect((await drafts()).length).toBe(7);
      const board = await s.query("select count(*)::int n from public.order_list where standing_job_id is not null and status not in ('draft', 'canceled')").catch(() => null);
      if (board) expect(board.rows[0].n).toBe(0);
      // A skipped draft (canceled through the normal path) is never prepared again.
      const monday = (await s.query<{ id: string }>("select id from public.orders where standing_job_id = $1 and standing_job_date = $2", [a.id, week])).rows[0].id;
      await s.query("select public.set_order_status($1, 'canceled', 'Skipped: not needed this day')", [monday]);
      expect((await prepare(s)).prepared).toBe(0);
      // Confirmed through the normal path, with its checks.
      const tuesday = (await s.query<{ id: string }>("select id from public.orders where standing_job_id = $1 and standing_job_date = $2", [a.id, addDays(week, 1)])).rows[0].id;
      await s.query("select public.set_order_status($1, 'confirmed', '')", [tuesday]);
      // Adding a weekday later prepares only the new day; the unique day index forbids a second order for one day.
      const cur = (await s.query<{ edit_seq: number }>("select edit_seq from public.standing_jobs where id = $1", [ended.id])).rows[0];
      await saveJob(s, { ...all, id: ended.id, expected_edit_seq: cur.edit_seq, name: "Ends Tuesday (test)", weekdays: [1, 2, 3], end_date: addDays(week, 2) });
      expect((await prepare(s)).prepared).toBe(1);
      await s.asAdmin();
      expect((await pgError(s.query("update public.orders set standing_job_id = $1, standing_job_date = $2 where id = $3", [later.id, addDays(week, 3), tuesday]))).code).toBe("23505");

      // A customer on credit hold is not prepared; the pattern says why, and the next run tries again.
      await s.as(owner);
      await s.query("select public.set_customer_credit_hold($1, true, 'Two invoices 60 days late')", [ids.customerId]);
      await s.as(office);
      const held = await saveJob(s, { ...all, name: "Held customer (test)", weekdays: [1, 2, 3, 4, 5] });
      expect((await prepare(s)).prepared).toBe(0);
      const problem = (await s.query<{ last_problem: string }>("select last_problem from public.standing_jobs where id = $1", [held.id])).rows[0].last_problem;
      expect(problem).toMatch(/^Not prepared: .* is on credit hold/);
      await s.as(owner);
      await s.query("select public.set_customer_credit_hold($1, false, 'Paid')", [ids.customerId]);
      await s.as(office);
      expect((await prepare(s)).prepared).toBe(5);
      expect((await s.query("select last_problem from public.standing_jobs where id = $1", [held.id])).rows[0].last_problem).toBe("");
      // Recorded on the pattern's history.
      expect((await readAsAdmin(s, office, "select 1 from public.audit_events where entity_id = $1 and action = 'standing_job.prepared'", [held.id])).rowCount).toBe(1);
    });
  });

  it("follows the company's weekday and time zone, never prepares a past day, and is not run by a mechanic or a support visit", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      await s.query("update public.standing_jobs set paused = true where company_id = $1", [TOP_LINE]); // other runs' patterns (rolled back)
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      const src = await sourceOrder(s, ids, owner);
      // Two zones 25 hours apart always have different calendar dates.
      await s.asAdmin();
      const east = (await s.query<{ d: string }>("select (now() at time zone 'Pacific/Kiritimati')::date::text d")).rows[0].d;
      const west = (await s.query<{ d: string }>("select (now() at time zone 'Pacific/Pago_Pago')::date::text d")).rows[0].d;
      await s.query("update public.company_settings set standing_jobs_weekday = $2, timezone = 'Pacific/Kiritimati' where company_id = $1", [TOP_LINE, isoWeekday(east)]);
      const eastWeek = standingWeekStart(east, isoWeekday(east));
      expect((await s.query<{ w: string }>("select private.standing_week($1)::text w", [TOP_LINE])).rows[0].w).toBe(eastWeek);
      await s.query("update public.company_settings set timezone = 'Pacific/Pago_Pago' where company_id = $1", [TOP_LINE]);
      const westWeek = standingWeekStart(west, isoWeekday(east));
      expect((await s.query<{ w: string }>("select private.standing_week($1)::text w", [TOP_LINE])).rows[0].w).toBe(westWeek);
      expect(westWeek).not.toBe(eastWeek); // in the western zone the prepare day has not come yet: the current week

      // Every day of the current week: only today and later are prepared, in the company's own calendar.
      await s.as(office);
      const job = await saveJob(s, { name: "Daily (test)", source_order_id: src.order_id, weekdays: [1, 2, 3, 4, 5, 6, 7], job_type: "truck_day", start_times: ["06:00", "07:30"], start_date: addDays(west, -14) });
      await prepare(s);
      const days = (await s.query<{ day: string }>("select standing_job_date::text as day from public.orders where standing_job_id = $1 order by 1", [job.id])).rows.map((r) => r.day);
      expect(days.length).toBeGreaterThan(0);
      expect(days.every((d) => d >= west && d >= westWeek && d <= addDays(westWeek, 6))).toBe(true);
      expect((await s.query<{ job_type: string; notes: string }>("select job_type, scheduling_notes notes from public.orders where standing_job_id = $1 limit 1", [job.id])).rows[0])
        .toEqual({ job_type: "truck_day", notes: "Standing job Daily (test): 1 truck at 6:00 AM, 1 truck at 7:30 AM." });

      await s.as(await s.createUser("mechanic"));
      expect((await pgError(prepare(s))).code).toBe("42501");
      // A Taviron support visit only looks.
      const staffId = await s.createUser(null, { membership: false });
      await s.asAdmin();
      const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [staffId])).rows[0].email;
      await s.query("set local role service_role");
      await s.query("select public.platform_admin_grant($1, 'test')", [email]);
      await s.asAdmin();
      await s.query("update private.platform_admins set level = 'support' where user_id = $1", [staffId]);
      await s.as(owner);
      await s.query("select public.support_access_grant(3)");
      await s.as(staffId);
      await s.query("select public.platform_support_enter($1, '')", [TOP_LINE]);
      expect(await prepare(s)).toEqual({ prepared: 0, skipped: "support_visit" });
    });
  });

  it("the Command Center item: drafts to confirm are read by people with orders.view (office, dispatcher), never by a mechanic", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      await s.query("update public.standing_jobs set paused = true where company_id = $1", [TOP_LINE]); // other runs' patterns (rolled back)
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const src = await sourceOrder(s, ids, owner);
      const t = await today(s);
      await s.asAdmin();
      await s.query("update public.company_settings set standing_jobs_weekday = $2 where company_id = $1", [TOP_LINE, isoWeekday(t)]);
      await s.as(dispatcher);
      const job = await saveJob(s, { name: "Mon and Fri (test)", source_order_id: src.order_id, weekdays: [1, 5], job_type: "loads", loads_per_day: 4, start_date: t });
      expect((await prepare(s)).prepared).toBe(2);
      const toConfirm = "select o.order_number, o.standing_job_date::text d from public.orders o where o.status = 'draft' and o.standing_job_id = $1 order by 2";
      for (const who of [dispatcher, await s.createUser("office")]) {
        await s.as(who);
        expect((await s.query(toConfirm, [job.id])).rowCount).toBe(2);
      }
      // The dispatcher prepared them, so they are the dispatcher's own drafts: confirmed through the normal path.
      await s.as(dispatcher);
      const first = (await s.query<{ id: string }>("select id from public.orders where standing_job_id = $1 order by standing_job_date limit 1", [job.id])).rows[0].id;
      await s.query("select public.set_order_status($1, 'confirmed', '')", [first]);
      expect((await s.query(toConfirm, [job.id])).rowCount).toBe(1);
      await s.as(await s.createUser("mechanic"));
      expect((await s.query(toConfirm, [job.id])).rowCount).toBe(0);
    });
  });
});
