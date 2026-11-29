// End-of-day close-out (EOD1, owner decisions 2026-11-28; migration 20261120026600):
//   * the checklist comes from the records themselves: loads delivered without a ticket, tickets waiting for review,
//     trucks for the day not released, open breakdowns and the next day's orders with no truck; fixing the record
//     removes the line;
//   * "Carry over" needs a short note and is recorded (who, when, in the history); a carried item still open is listed
//     first the next day;
//   * "Close today" is refused while an item is open, is recorded once per base and day (who and when), and each base is
//     closed separately; it never blocks tickets afterwards;
//   * the owners' reminder fires once per day after the set time, and closing resolves it;
//   * another company and a role without dispatch or ticket-review permission are refused.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, readAsAdmin, TOP_LINE, withSession, withoutPermission, type Session } from "./helpers";

afterAll(() => pool.end());

type Item = { key: string; kind: string; order_id: string | null; load_id: string | null; ticket_id: string | null; report_id: string | null; unit_number: string | null;
  carried_from: { day: string; note: string; by: string } | null; carried: { note: string; by: string; at: string } | null; details: Record<string, unknown> };
type State = { day: string; base: { id: string; name: string }; bases: Array<{ id: string; name: string; closed: boolean }>; closed: { by: string; at: string; carried: number } | null; items: Item[]; open: number };

const state = async (s: Session, day: string | null = null, base: string | null = null) =>
  (await s.query<{ r: State }>("select public.close_out_state($1::date, $2) r", [day, base])).rows[0].r;
const carry = (s: Session, base: string, day: string, key: string, note: string) =>
  s.query<{ r: { id: string; carried: boolean } }>("select public.close_out_carry($1, $2::date, $3, $4) r", [base, day, key, note]);
const close = (s: Session, base: string, day: string) => s.query<{ r: { id: string; closed: boolean } }>("select public.close_out_close($1, $2::date) r", [base, day]);
const mainBase = async (s: Session) => (await s.query<{ id: string }>("select id from public.dispatch_bases where company_id = $1 and is_default", [TOP_LINE])).rows[0].id;

/** Carry over every open item of the day (the test company has older open records of its own). */
async function carryAll(s: Session, base: string, day: string) {
  for (const i of (await state(s, day, base)).items.filter((x) => !x.carried)) await carry(s, base, day, i.key, "Test: picked up tomorrow");
}

/** A day with one of each open item, all at the main base: yesterday's work and today's load without a truck. */
async function openDay(s: Session) {
  const owner = await s.createUser("owner");
  const today = await businessToday(s);
  const day = addDays(today, -1);
  const f = await fleet(s, owner, day);
  const order = await scheduledOrder(s, owner, day, today, day);
  const noTicket = await planLoad(s, order.id, day, "07:00", "09:00");
  await assign(s, noTicket.load_id, f.t1, null, f.d1);
  const ticketed = await planLoad(s, order.id, day, "10:00", "11:00");
  const ticketedAsg = await assign(s, ticketed.load_id, f.t1, null, f.d1);
  const ticket = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) r", [JSON.stringify({
    load_id: ticketed.load_id, order_line_id: order.materialLine, delivered_date: day, delivered_time: "10:45", quantity: "20", unit_code: "ton", external_reference: `EOD-${randomUUID().slice(0, 8)}`,
  })])).rows[0].r.ticket_id;
  // Trucks for the day: one slot, assigned, never released.
  const td = await scheduledOrder(s, owner, day, day, day);
  await s.query("select public.set_order_job_type($1, 'truck_day', 'hours')", [td.id]);
  const slot = (await s.query<{ r: { load_ids: string[] } }>("select public.truck_day_plan($1, $2, 1, '12:00', '16:00', '') r", [td.id, day])).rows[0].r.load_ids[0];
  await assign(s, slot, f.t2, null, f.d2);
  // A breakdown the driver reported on the first load.
  await s.asAdmin();
  const report = (await s.query<{ id: string }>(
    `insert into public.field_reports (company_id, kind, equipment, truck_id, driver_id, assignment_id, load_id, order_id, description, snapshot, created_at)
     values ($1, 'breakdown', 'truck', $2, $3, $4, $5, $6, 'Air leak at the rear axle (test)', '{}', now() - interval '1 day') returning id`,
    [TOP_LINE, f.t1, f.d1, ticketedAsg, ticketed.load_id, order.id])).rows[0].id;
  // Today (the next day): a load with no truck.
  await s.as(owner);
  const tomorrow = await planLoad(s, order.id, today, "23:00", "23:30");
  return { owner, today, day, f, order, td, noTicket, ticketed, ticket, slot, report, tomorrow, base: await (async () => { await s.asAdmin(); const b = await mainBase(s); await s.as(owner); return b; })() };
}

describe("close-out checklist", () => {
  it("lists each open item from the records, and a fixed record leaves the list", async () => {
    await withSession(async (s) => {
      const w = await openDay(s);
      const dispatcher = await s.createUser("dispatcher");
      await s.as(dispatcher);
      const st = await state(s, w.day);
      expect(st.base).toEqual(expect.objectContaining({ id: w.base, name: expect.any(String) }));
      expect(st.closed).toBeNull();
      const byKey = new Map(st.items.map((i) => [i.key, i]));
      expect(byKey.get(`no_ticket:${w.noTicket.load_id}`)).toEqual(expect.objectContaining({ kind: "no_ticket", order_id: w.order.id, carried: null }));
      expect(byKey.has(`no_ticket:${w.ticketed.load_id}`)).toBe(false); // it has a ticket
      const ticketNumber = (await readAsAdmin<{ n: string }>(s, dispatcher, "select ticket_number n from public.delivery_tickets where id = $1", [w.ticket])).rows[0].n;
      expect(byKey.get(`ticket_review:${ticketNumber}`)).toEqual(expect.objectContaining({ kind: "ticket_review", ticket_id: w.ticket }));
      expect(byKey.get(`not_released:${w.slot}`)).toEqual(expect.objectContaining({ kind: "not_released", order_id: w.td.id }));
      expect(byKey.get(`breakdown:${w.report}`)).toEqual(expect.objectContaining({ kind: "breakdown", report_id: w.report }));
      expect(byKey.get(`no_truck:${w.order.id}:${w.today}`)).toEqual(expect.objectContaining({ kind: "no_truck", load_id: w.tomorrow.load_id, details: expect.objectContaining({ load_numbers: [w.tomorrow.load_number] }) }));
      expect(st.open).toBe(st.items.length);

      // Fixing the records: the ticket entered, the truck released, the report resolved, a truck assigned for tomorrow.
      await s.query("select public.submit_delivery_ticket($1::jsonb)", [JSON.stringify({
        load_id: w.noTicket.load_id, order_line_id: w.order.materialLine, delivered_date: w.day, delivered_time: "08:40", quantity: "20", unit_code: "ton", external_reference: `EOD-${randomUUID().slice(0, 8)}`,
      })]);
      await s.query("select public.truck_day_release($1, 'Site done')", [w.slot]);
      await s.as(w.owner);
      await s.query("select public.review_field_report($1, 'resolve', 'Fixed at the shop')", [w.report]);
      await s.query("select public.review_delivery_ticket($1, 'accept', '')", [w.ticket]);
      await assign(s, w.tomorrow.load_id, w.f.t2, null, w.f.d3);
      const keys = new Set((await state(s, w.day)).items.map((i) => i.key));
      for (const k of [`no_ticket:${w.noTicket.load_id}`, `ticket_review:${ticketNumber}`, `not_released:${w.slot}`, `breakdown:${w.report}`, `no_truck:${w.order.id}:${w.today}`]) {
        expect(keys.has(k), k).toBe(false);
      }
    });
  }, 60_000);

  it("carry over needs a note and is recorded; close is refused while items are open, then recorded once; tickets still go in afterwards", async () => {
    await withSession(async (s) => {
      const w = await openDay(s);
      const office = await s.createUser("office");
      await s.as(office);
      const key = `no_ticket:${w.noTicket.load_id}`;
      expect((await pgError(carry(s, w.base, w.day, key, "  "))).message).toMatch(/Add a short note/);
      expect((await pgError(carry(s, w.base, w.day, "no_ticket:" + randomUUID(), "Not on the list"))).code).toBe("P0002");
      const c = (await carry(s, w.base, w.day, key, "Driver drops the paper ticket off at 7")).rows[0].r;
      expect(c.carried).toBe(true);
      expect((await carry(s, w.base, w.day, key, "Again")).rows[0].r.carried).toBe(false);
      const carried = (await state(s, w.day)).items.find((i) => i.key === key)!;
      expect(carried.carried).toEqual(expect.objectContaining({ note: "Driver drops the paper ticket off at 7", by: "Test office" }));
      const audit = await readAsAdmin<{ summary: string; actor_id: string }>(s, office, "select summary, actor_id from public.audit_events where action = 'close_out.carried' and entity_id = $1", [c.id]);
      expect(audit.rows).toEqual([{ actor_id: office, summary: expect.stringMatching(/^Carried over to the next day \(.+\): Delivered without a ticket: .+ load \d+\. Note: Driver drops the paper ticket off at 7$/) }]);

      // Closing is refused while anything is open.
      const refused = await pgError(close(s, w.base, w.day));
      expect([refused.code, refused.message]).toEqual(["22023", expect.stringMatching(/^Fix or carry over the \d+ open items? first\.$/)]);
      await carryAll(s, w.base, w.day);
      const closed = (await close(s, w.base, w.day)).rows[0].r;
      expect(closed.closed).toBe(true);
      expect((await close(s, w.base, w.day)).rows[0].r).toEqual(expect.objectContaining({ id: closed.id, closed: false }));
      const st = await state(s, w.day);
      expect(st.closed).toEqual(expect.objectContaining({ by: "Test office", carried: st.items.length }));
      expect(st.open).toBe(0);
      const history = await readAsAdmin<{ summary: string; actor_id: string }>(s, office, "select summary, actor_id from public.audit_events where action = 'close_out.closed' and entity_id = $1", [closed.id]);
      expect(history.rows).toEqual([{ actor_id: office, summary: expect.stringMatching(/^Day closed: .+ \(\d+ carried over\)$/) }]);

      // It never blocks drivers or billing: the late ticket goes in; the line leaves the list.
      await s.query("select public.submit_delivery_ticket($1::jsonb)", [JSON.stringify({
        load_id: w.noTicket.load_id, order_line_id: w.order.materialLine, delivered_date: w.day, delivered_time: "08:40", quantity: "20", unit_code: "ton", external_reference: `EOD-${randomUUID().slice(0, 8)}`,
      })]);
      expect((await state(s, w.day)).items.some((i) => i.key === key)).toBe(false);
    });
  }, 120_000);

  it("an item carried over and still open is listed first the next day, with the note", async () => {
    await withSession(async (s) => {
      const w = await openDay(s);
      const key = `not_released:${w.slot}`;
      await carry(s, w.base, w.day, key, "Site calls the release in the morning");
      const next = await state(s, w.today);
      expect(next.items[0]).toEqual(expect.objectContaining({ key, carried_from: expect.objectContaining({ day: w.day, note: "Site calls the release in the morning", by: "Test owner" }), carried: null }));
      // Released: it no longer follows the next day.
      await s.query("select public.truck_day_release($1, '')", [w.slot]);
      expect((await state(s, w.today)).items.some((i) => i.key === key)).toBe(false);
    });
  }, 60_000);

  it("each dispatch base is closed separately; a person limited to one base cannot close another", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const v = (await s.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'growth' order by version desc limit 1")).rows[0].id;
      await s.query("insert into private.company_lifecycle (company_id, plan_version_id) values ($1, $2) on conflict (company_id) do update set plan_version_id = excluded.plan_version_id", [TOP_LINE, v]);
      await s.query("update public.dispatch_bases set active = false where company_id = $1 and not is_default", [TOP_LINE]);
      const north = (await s.query<{ id: string }>("insert into public.dispatch_bases (company_id, code, name) values ($1, $2, 'North yard (test)') returning id", [TOP_LINE, `N${randomUUID().slice(0, 5).toUpperCase()}`])).rows[0].id;
      const main = await mainBase(s);
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const day = addDays(today, -1);
      const f = await fleet(s, owner, day);
      const atNorth = await scheduledOrder(s, owner, day, day, day);
      await s.asAdmin();
      await s.query("update public.orders set base_id = $1 where id = $2", [north, atNorth.id]);
      await s.as(owner);
      const load = await planLoad(s, atNorth.id, day, "07:00", "08:00");
      await assign(s, load.load_id, f.t1, null, f.d1);

      const st = await state(s, day, north);
      expect(st.bases.map((b) => b.id)).toEqual(expect.arrayContaining([main, north]));
      expect(st.items.map((i) => i.key)).toEqual([`no_ticket:${load.load_id}`]);
      expect((await state(s, day, main)).items.some((i) => i.key === `no_ticket:${load.load_id}`)).toBe(false);
      await carry(s, north, day, `no_ticket:${load.load_id}`, "Scale ticket comes with tomorrow's run");
      await close(s, north, day);
      const after = await state(s, day, north);
      expect(after.closed).not.toBeNull();
      expect(after.bases.find((b) => b.id === north)?.closed).toBe(true);
      expect(after.bases.find((b) => b.id === main)?.closed).toBe(false);
      expect((await state(s, day, main)).closed).toBeNull();

      // A dispatcher who works at the main base only.
      const dispatcher = await s.createUser("dispatcher");
      await s.asAdmin();
      await s.query("insert into public.base_members (company_id, user_id, base_id) values ($1, $2, $3)", [TOP_LINE, dispatcher, main]);
      await s.as(dispatcher);
      expect((await state(s, day)).bases.map((b) => b.id)).toEqual([main]);
      expect((await pgError(state(s, day, north))).code).toBe("P0002");
      expect((await pgError(close(s, north, day))).code).toBe("P0002");
      // Base-limited reads through the tables (REST): nothing of the North base, only the main base's rows.
      expect((await s.query("select 1 from public.close_outs where base_id = $1", [north])).rowCount).toBe(0);
      expect((await s.query("select 1 from public.close_out_carries where base_id = $1", [north])).rowCount).toBe(0);
      expect((await s.query<{ base_id: string }>("select distinct base_id from public.close_out_carries")).rows.every((r) => r.base_id === main)).toBe(true);
      // The owner (every base) still reads them.
      await s.as(owner);
      expect((await s.query("select 1 from public.close_outs where base_id = $1", [north])).rowCount).toBe(1);
      expect((await s.query("select 1 from public.close_out_carries where base_id = $1", [north])).rowCount).toBe(1);
    });
  }, 60_000);
});

describe("close-out reminder and summary", () => {
  it("owners get one reminder per day after the set time; closing every base resolves it; the summary says the day was not closed", async () => {
    await withSession(async (s) => {
      const w = await openDay(s);
      await s.asAdmin();
      await s.query("update private.close_out_install set started = '2000-01-01'");
      await s.query("delete from private.close_out_reminders where company_id = $1", [TOP_LINE]);
      await s.query("insert into public.close_out_settings (company_id, remind_at, show_from) values ($1, '00:00', '00:00') on conflict (company_id) do update set remind_at = '00:00', show_from = '00:00'", [TOP_LINE]);
      // The end-of-day summary counts the bases with work that have not closed the day.
      const summary = (await s.query<{ r: { close_out: { bases: number; not_closed: number } } }>("select private.daily_summary($1, $2::date) r", [TOP_LINE, w.day])).rows[0].r;
      expect(summary.close_out).toEqual({ bases: 1, not_closed: 1 });

      // A dispatcher's page open runs the check: yesterday and today are past the time, one reminder each.
      const dispatcher = await s.createUser("dispatcher");
      await s.as(dispatcher);
      expect((await s.query<{ n: number }>("select public.close_out_remind_check() n")).rows[0].n).toBe(2);
      expect((await s.query<{ n: number }>("select public.close_out_remind_check() n")).rows[0].n).toBe(0);
      await s.asAdmin();
      // The scheduled job adds none for this company (other companies may get theirs in this transaction).
      await s.query("select public.close_out_remind_cron()");
      expect((await s.query("select 1 from private.close_out_reminders where company_id = $1", [TOP_LINE])).rowCount).toBe(2);
      const notes = await s.query<{ title: string; link: string }>("select title, link from public.comm_notifications where user_id = $1 and category = 'alert' and title like '%not closed%' order by link", [w.owner]);
      expect(notes.rows).toEqual([
        { title: expect.stringMatching(/ was not closed by 12:00 AM$/), link: expect.stringMatching(/^\/communications\/alerts\//) },
        { title: expect.stringMatching(/ was not closed by 12:00 AM$/), link: expect.stringMatching(/^\/communications\/alerts\//) },
      ]);
      // The dispatcher is not an owner: no reminder.
      expect((await s.query("select 1 from public.comm_notifications where user_id = $1 and category = 'alert' and title like '%not closed%'", [dispatcher])).rowCount).toBe(0);
      const alert = (await s.query<{ link: string; status: string }>("select link, status from public.alerts where company_id = $1 and event_type = 'dispatch.day_not_closed' and source_key = $2", [TOP_LINE, w.day])).rows[0];
      expect(alert).toEqual({ link: `/close-out?day=${w.day}`, status: "open" });

      // Closing the day resolves its reminder (nothing more is sent: informational).
      await s.as(w.owner);
      await carryAll(s, w.base, w.day);
      await close(s, w.base, w.day);
      await s.asAdmin();
      expect((await s.query<{ status: string }>("select status from public.alerts where company_id = $1 and event_type = 'dispatch.day_not_closed' and source_key = $2", [TOP_LINE, w.day])).rows[0].status).toBe("resolved");
      expect((await s.query("select 1 from public.comm_notifications where user_id = $1 and title like 'Resolved:%not closed%'", [w.owner])).rowCount).toBe(0);
      expect((await s.query<{ r: { close_out: { not_closed: number } } }>("select private.daily_summary($1, $2::date) r", [TOP_LINE, w.day])).rows[0].r.close_out.not_closed).toBe(0);
    });
  }, 120_000);

  it("no reminder before the set time, and none for days before the update was installed", async () => {
    await withSession(async (s) => {
      await openDay(s);
      await s.asAdmin();
      await s.query("delete from private.close_out_reminders where company_id = $1", [TOP_LINE]);
      await s.query("update private.close_out_install set started = $1::date", [addDays(await businessToday(s), 1)]);
      expect((await s.query<{ n: number }>("select private.close_out_remind($1) n", [TOP_LINE])).rows[0].n).toBe(0);
      await s.query("update private.close_out_install set started = '2000-01-01'");
      await s.query("insert into public.close_out_settings (company_id, remind_at, show_from) values ($1, '23:59', '23:59') on conflict (company_id) do update set remind_at = '23:59', show_from = '23:59'", [TOP_LINE]);
      // Only yesterday has passed 11:59 PM (unless the test runs in the last minute of the day).
      expect((await s.query<{ n: number }>("select private.close_out_remind($1) n", [TOP_LINE])).rows[0].n).toBeLessThanOrEqual(1);
      expect((await s.query("select 1 from private.close_out_reminders where company_id = $1 and day = private.business_today($1)", [TOP_LINE])).rowCount).toBeLessThanOrEqual(1);
    });
  }, 60_000);
});

describe("close-out access", () => {
  it("dispatch or ticket review can close; a role without either is refused; settings need settings.manage", async () => {
    await withSession(async (s) => {
      const today = await businessToday(s);
      const mechanic = await s.createUser("mechanic");
      await s.as(mechanic);
      expect((await pgError(state(s))).code).toBe("42501");
      expect((await s.query("select public.close_out_glance() r")).rows[0].r).toBeNull();
      // Office without dispatch.edit still closes with tickets.review; without both it is refused.
      const office = await s.createUser("office");
      await withoutPermission(s, "office", "dispatch.edit");
      await s.as(office);
      expect((await state(s)).day).toBe(today);
      await withoutPermission(s, "office", "tickets.review");
      await s.as(office);
      expect((await pgError(state(s))).code).toBe("42501");
      expect((await pgError(close(s, randomUUID(), today))).code).toBe("42501");
      // A day too far back or in the future.
      const dispatcher = await s.createUser("dispatcher");
      await s.as(dispatcher);
      expect((await pgError(state(s, addDays(today, 1)))).message).toMatch(/Choose today or one of the 14 days/);
      expect((await pgError(state(s, addDays(today, -15)))).code).toBe("22023");
      // Settings: owners (settings.manage) only, recorded.
      expect((await pgError(s.query("select public.save_close_out_settings('19:00', '17:00')"))).code).toBe("42501");
      const owner = await s.createUser("owner");
      await s.as(owner);
      expect((await pgError(s.query("select public.save_close_out_settings('17:00', '18:00')"))).message).toMatch(/at or before/);
      await s.query("select public.save_close_out_settings('18:30', '16:00')");
      expect((await state(s)).day).toBe(today);
      expect((await s.query("select to_char(date '2000-01-01' + remind_at, 'HH24:MI') r, to_char(date '2000-01-01' + show_from, 'HH24:MI') f from public.close_out_settings")).rows).toEqual([{ r: "18:30", f: "16:00" }]);
      expect((await readAsAdmin(s, owner, "select 1 from public.audit_events where action = 'close_out.settings_saved' and actor_id = $1", [owner])).rowCount).toBe(1);
    });
  });

  it("another company sees none of it and cannot act on its bases", async () => {
    await withSession(async (s) => {
      const w = await openDay(s);
      await carry(s, w.base, w.day, `no_ticket:${w.noTicket.load_id}`, "Driver drops it off");
      const other = await s.createCompany("Brookside Aggregates (test)");
      const stranger = await s.createUser("owner", { companyId: other });
      await s.as(stranger);
      expect((await pgError(state(s, null, w.base))).code).toBe("P0002");
      expect((await pgError(carry(s, w.base, w.day, `no_ticket:${w.noTicket.load_id}`, "Not mine"))).code).toBe("P0002");
      expect((await pgError(close(s, w.base, w.day))).code).toBe("P0002");
      expect((await s.query("select 1 from public.close_out_carries")).rowCount).toBe(0);
      expect((await s.query("select 1 from public.close_outs")).rowCount).toBe(0);
      // Their own (empty) day is theirs alone.
      const own = await state(s);
      expect(own.items).toEqual([]);
      expect(own.base.id).not.toBe(w.base);
    });
  }, 60_000);
});
