// Closed days for dispatch (CD1, owner decisions 2026-11-28; migration 20261120026200):
//   * scheduling an order, planning a load or assigning a truck on a closed day is refused with "Closed: <name> (<day>)."
//     (hint closed_day), from the company's today on; work recorded from a delivery ticket is never refused;
//   * "Schedule on closed days" (dispatch.closed_days, owners by default) keeps an order's work on the day with a
//     reason, recorded in the order's history; without it, or without a reason, nothing is kept;
//   * a closure limited to one dispatch base applies only to that base's orders;
//   * standing jobs skip closed days on their own; Repeat this order refuses them unless kept with a reason;
//   * portal customers see the closure and cannot request that day;
//   * the Command Center lists existing work on a closed day until it moves or is kept; nothing is moved or canceled;
//   * another company neither sees nor changes the closures; holiday suggestions are computed for any year.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { isoWeekday, standingWeekStart } from "@/lib/orders/standing-jobs";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, readAsAdmin, sampleIds, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

type Added = { added: Array<{ id: string; day: string; name: string; affected: Array<{ order_id: string; order_number: string; load_numbers: number[]; order_dates: boolean }> }>; skipped: number };
const addClosed = async (s: Session, items: Array<{ day: string; name: string; holiday_key?: string }>, base: string | null = null) =>
  (await s.query<{ r: Added }>("select public.closed_days_add($1::jsonb, $2) r", [JSON.stringify(items), base])).rows[0].r;
const schedule = (s: Session, order: string, start: string, end: string | null = null) =>
  s.query("select public.update_order_schedule($1, null, $2::jsonb)", [order, JSON.stringify({ scheduled_start: start, scheduled_end: end })]);
const keep = (s: Session, order: string, day: string, reason: string) => s.query("select public.keep_closed_day($1, $2::date, $3)", [order, day, reason]);
const closedItems = async (s: Session) =>
  (await s.query<{ r: { items: Array<{ exception_key: string; kind: string; priority: number; order_id: string; load_date: string; details: Record<string, unknown> }> } }>(
    "select public.command_center_exceptions('closed_day_work', false, 100, 0) r")).rows[0].r.items;

/** Throwaway closures and work would collide with other test runs' rows only inside this rolled-back transaction. */
async function clearClosures(s: Session) {
  await s.asAdmin();
  await s.query("update public.closed_days set removed_at = now() where company_id = $1 and removed_at is null", [TOP_LINE]);
}

describe("closed days: scheduling is refused, an allowed person keeps the day with a reason", () => {
  it("refuses an order date, a load and an assignment on a closed day, with the plain message", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const today = await businessToday(s);
      const closed = addDays(today, 10);
      const open = addDays(today, 9);

      // Only settings managers add closed days.
      await s.as(dispatcher);
      expect((await pgError(addClosed(s, [{ day: closed, name: "Thanksgiving" }]))).code).toBe("42501");
      await s.as(owner);
      const r = await addClosed(s, [{ day: closed, name: "Thanksgiving", holiday_key: "thanksgiving" }]);
      expect(r.added.map((a) => [a.day, a.name, a.affected])).toEqual([[closed, "Thanksgiving", []]]);
      expect((await addClosed(s, [{ day: closed, name: "Again" }])).skipped).toBe(1);
      expect((await pgError(addClosed(s, [{ day: addDays(today, -1), name: "Past" }]))).message).toMatch(/has passed/);
      expect((await pgError(addClosed(s, [{ day: open, name: " " }]))).message).toMatch(/Give each closed day a name/);
      const audit = await readAsAdmin<{ summary: string }>(s, owner, "select summary from public.audit_events where action = 'closed_day.added' and entity_id = $1", [r.added[0].id]);
      expect(audit.rows[0].summary).toMatch(/^Closed day added: Thanksgiving, \w{3} \w{3} \d+, \d{4} \(company-wide\)$/);

      const label = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${closed}T12:00:00Z`)).replace(",", "");
      const message = `Closed: Thanksgiving (${label}).`;
      // A new order dated on it.
      const o = await scheduledOrder(s, owner, open);
      await s.as(dispatcher);
      const refused = await pgError(schedule(s, o.id, closed));
      expect([refused.code, refused.message]).toEqual(["P0001", message]);
      // An order whose range ends on it, too; a range around it is fine (its loads are checked one by one).
      expect((await pgError(schedule(s, o.id, open, closed))).message).toBe(message);
      await schedule(s, o.id, open, addDays(closed, 1));
      // A load planned on it, and an existing load moved onto it.
      expect((await pgError(planLoad(s, o.id, closed, "08:00", "10:00"))).message).toBe(message);
      const load = await planLoad(s, o.id, open, "08:00", "10:00");
      expect((await pgError(s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ load_id: load.load_id, order_id: o.id, load_date: closed, start_time: "08:00", end_time: "10:00" })]))).message).toBe(message);
      // Other changes to an open day's load still work.
      await s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ load_id: load.load_id, order_id: o.id, load_date: open, start_time: "09:00", end_time: "11:00" })]);

      // A closure added over an assigned load: the existing assignment stays; a new one (Smart Dispatch's approval goes
      // through assign_load too) is refused until the day is kept.
      const f = await fleet(s, owner, today);
      await s.as(dispatcher);
      await assign(s, load.load_id, f.t1, null, f.d1);
      const late = await planLoad(s, o.id, addDays(closed, 1), "08:00", "10:00");
      await s.as(owner);
      const added = await addClosed(s, [{ day: addDays(closed, 1), name: "Day after Thanksgiving" }]);
      expect(added.added[0].affected).toEqual([expect.objectContaining({ order_id: o.id, load_numbers: [late.load_number], order_dates: true })]);
      await s.as(dispatcher);
      expect((await pgError(assign(s, late.load_id, f.t2, null, f.d2))).message).toMatch(/^Closed: Day after Thanksgiving/);
      // Nothing was moved or canceled by adding the closure.
      expect((await s.query("select load_date::text d, status from public.order_loads where id = $1", [late.load_id])).rows[0]).toEqual({ d: addDays(closed, 1), status: "planned" });

      // Removing the closure (settings.manage) lets the work go ahead; the record stays, marked removed.
      await s.as(owner);
      await s.query("select public.closed_day_remove($1)", [added.added[0].id]);
      await s.as(dispatcher);
      await assign(s, late.load_id, f.t2, null, f.d2);
      expect((await s.query("select removed_at is not null r from public.closed_days where id = $1", [added.added[0].id])).rows[0].r).toBe(true);
    });
  });

  it("keeping the day needs Schedule on closed days and a reason; it is recorded and covers the order's work that day", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const today = await businessToday(s);
      const closed = addDays(today, 12);
      await s.as(owner);
      await addClosed(s, [{ day: closed, name: "Christmas Eve" }]);
      const o = await scheduledOrder(s, owner, addDays(closed, -1), addDays(closed, 1));

      // A dispatcher does not hold it by default.
      await s.as(dispatcher);
      expect((await pgError(keep(s, o.id, closed, "Plant pour that cannot move"))).code).toBe("42501");
      // An owner does; a reason is required, and the day must be closed.
      await s.as(owner);
      expect((await pgError(keep(s, o.id, closed, " "))).message).toMatch(/Say why/);
      expect((await pgError(keep(s, o.id, addDays(closed, 1), "Not closed"))).message).toMatch(/not a closed day/);
      await keep(s, o.id, closed, "Plant pour that cannot move");
      // Kept: loads, the order's dates and assignments on that day go through for this order.
      await s.as(dispatcher);
      const load = await planLoad(s, o.id, closed, "07:00", "09:00");
      await schedule(s, o.id, closed, addDays(closed, 1));
      const history = await readAsAdmin<{ summary: string; actor_id: string; details: { reason: string } }>(s, dispatcher,
        "select summary, actor_id, details from public.audit_events where entity_id = $1 and action = 'order.closed_day_kept'", [o.id]);
      expect(history.rows).toEqual([{ summary: expect.stringMatching(/goes ahead on a closed day: Christmas Eve, .*Reason: Plant pour that cannot move$/), actor_id: owner, details: expect.objectContaining({ reason: "Plant pour that cannot move" }) }]);
      // Read with orders.view or dispatch.view: the dispatcher sees the decision.
      expect((await s.query("select reason from public.closed_day_keeps where order_id = $1", [o.id])).rows).toEqual([{ reason: "Plant pour that cannot move" }]);
      // Another order on the same day is still refused.
      const other = await scheduledOrder(s, owner, addDays(closed, -1), addDays(closed, 1));
      await s.as(dispatcher);
      expect((await pgError(planLoad(s, other.id, closed, "07:00", "09:00"))).message).toMatch(/^Closed: Christmas Eve/);
      expect(load.load_number).toBe(1);

      // An owner can give the permission to dispatchers (Settings → Roles and permissions).
      await s.asAdmin();
      await s.query("insert into public.role_permissions (company_id, role, permission) values ($1, 'dispatcher', 'dispatch.closed_days') on conflict do nothing", [TOP_LINE]);
      await s.as(dispatcher);
      await keep(s, other.id, closed, "Customer agreed to receive");
      await planLoad(s, other.id, closed, "07:00", "09:00");
    });
  });

  it("a closure at one dispatch base applies to that base's orders only", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      await s.asAdmin();
      const v = (await s.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'growth' order by version desc limit 1")).rows[0].id;
      await s.query("insert into private.company_lifecycle (company_id, plan_version_id) values ($1, $2) on conflict (company_id) do update set plan_version_id = excluded.plan_version_id", [TOP_LINE, v]);
      // At most two active bases on Growth: keep the default and add one (others are set aside in this transaction).
      await s.query("update public.dispatch_bases set active = false where company_id = $1 and not is_default", [TOP_LINE]);
      const north = (await s.query<{ id: string }>("insert into public.dispatch_bases (company_id, code, name) values ($1, $2, 'North yard (test)') returning id", [TOP_LINE, `N${randomUUID().slice(0, 5).toUpperCase()}`])).rows[0].id;
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const today = await businessToday(s);
      const day = addDays(today, 8);
      const main = await scheduledOrder(s, owner, addDays(day, -1), addDays(day, 1));
      const atNorth = await scheduledOrder(s, owner, addDays(day, -1), addDays(day, 1));
      await s.asAdmin();
      await s.query("update public.orders set base_id = $1 where id = $2", [north, atNorth.id]);

      await s.as(owner);
      const r = await addClosed(s, [{ day, name: "Yard inventory" }], north);
      expect(r.added).toHaveLength(1);
      // A base of another company, or an inactive one, is refused.
      expect((await pgError(addClosed(s, [{ day: addDays(day, 1), name: "x" }], randomUUID()))).message).toMatch(/active base/);

      await s.as(dispatcher);
      await planLoad(s, main.id, day, "07:00", "09:00");
      expect((await pgError(planLoad(s, atNorth.id, day, "07:00", "09:00"))).message).toMatch(/^Closed: Yard inventory/);
      // Moving the main order to North on a day North is closed is refused too.
      await schedule(s, main.id, day);
      await s.asAdmin();
      expect((await pgError(s.query("update public.orders set base_id = $1 where id = $2", [north, main.id]))).message).toMatch(/^Closed: Yard inventory/);
      // A move that leaves a date closed where it already was adds no work to a closed day: an order ending on a
      // company-wide closure moves between bases (a demo switched to Growth spreads its orders), and stays listed.
      await s.as(owner);
      expect((await addClosed(s, [{ day: addDays(day, 1), name: "Company picnic" }])).added).toHaveLength(1);
      await s.asAdmin();
      await s.query("update public.orders set base_id = (select id from public.dispatch_bases where company_id = $1 and is_default) where id = $2", [TOP_LINE, atNorth.id]);
      await s.query("update public.orders set base_id = $1 where id = $2", [north, atNorth.id]);
      const listed = await s.query("select 1 from private.closed_day_work($1) w where w.order_id = $2 and w.day = $3", [TOP_LINE, atNorth.id, addDays(day, 1)]);
      expect(listed.rowCount).toBe(1);
    });
  });
});

describe("closed days: standing jobs, Repeat this order, the portal and the Command Center", () => {
  it("standing jobs skip a closed day on their own; Repeat this order refuses it unless kept with a reason", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      await s.query("update public.standing_jobs set paused = true where company_id = $1", [TOP_LINE]); // other runs' patterns (rolled back)
      const ids = await sampleIds(s);
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      const today = await businessToday(s);
      const src = await scheduledOrder(s, owner, addDays(today, 1));
      void ids;
      await s.asAdmin();
      await s.query("update public.company_settings set standing_jobs_weekday = $2 where company_id = $1", [TOP_LINE, isoWeekday(today)]);
      const week = standingWeekStart(today, isoWeekday(today));
      await s.as(owner);
      await addClosed(s, [{ day: addDays(week, 2), name: "Plant shutdown" }]);

      await s.as(office);
      await s.query("select public.save_standing_job($1::jsonb)", [JSON.stringify({ name: "Weekdays (closed test)", source_order_id: src.id, job_type: "loads", loads_per_day: 1, start_times: ["07:00"], start_date: today, weekdays: [1, 2, 3, 4, 5] })]);
      const prepared = (await s.query<{ r: { prepared: number } }>("select public.prepare_standing_jobs() r")).rows[0].r;
      const days = (await s.query<{ d: string }>("select o.standing_job_date::text d from public.orders o join public.standing_jobs j on j.id = o.standing_job_id where j.name = 'Weekdays (closed test)' order by 1")).rows.map((r) => r.d);
      expect(days).toEqual([week, addDays(week, 1), addDays(week, 3), addDays(week, 4)]);
      expect(prepared.prepared).toBe(4);
      expect((await s.query("select last_problem from public.standing_jobs where name = 'Weekdays (closed test)'")).rows[0].last_problem).toBe("");

      // Repeat this order onto the closed day: refused; with the permission and a reason, made and kept.
      await s.as(owner);
      const closedDay = addDays(week, 2);
      expect((await pgError(s.query("select public.repeat_order($1, $2::date[])", [src.id, [closedDay, addDays(week, 3)]]))).message).toMatch(/^Closed: Plant shutdown/);
      await s.as(office);
      expect((await pgError(s.query("select public.repeat_order_closed_day($1, $2::date[], 'Customer insists')", [src.id, [closedDay]]))).code).toBe("42501");
      await s.as(owner);
      const made = (await s.query<{ r: { orders: Array<{ order_id: string; date: string }> } }>("select public.repeat_order_closed_day($1, $2::date[], 'Customer insists') r", [src.id, [closedDay]])).rows[0].r.orders;
      expect(made.map((m) => m.date)).toEqual([closedDay]);
      expect((await s.query("select reason from public.closed_day_keeps where order_id = $1 and day = $2", [made[0].order_id, closedDay])).rows).toEqual([{ reason: "Customer insists" }]);
    });
  });

  it("portal customers see the closure and cannot request that day", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      const ids = await sampleIds(s);
      const owner = await s.createUser("owner");
      await s.asAdmin();
      await s.query("insert into private.portal_entitlements (company_id, entitled) values ($1, true) on conflict (company_id) do update set entitled = true", [TOP_LINE]);
      await s.query("insert into public.portal_settings (company_id, enabled) values ($1, true) on conflict (company_id) do update set enabled = true", [TOP_LINE]);
      const slug = (await s.query<{ slug: string }>("select slug from public.companies where id = $1", [TOP_LINE])).rows[0].slug;
      const email = `closed-${randomUUID().slice(0, 8)}@cust.example`;
      await s.as(owner);
      const inv = (await s.query<{ r: { token: string } }>("select public.portal_invite($1, null, $2) r", [ids.customerId, email])).rows[0].r;
      const today = await businessToday(s);
      const day = addDays(today, 3);
      await s.as(owner);
      await s.query("select public.booking_save_settings(true, 1, 14)");
      await s.query("select public.booking_set_capacity($1, 5)", [day]);
      await addClosed(s, [{ day, name: "Thanksgiving" }]);
      await s.asAdmin();
      const user = randomUUID();
      await s.query("insert into auth.users (id, email, aud, role) values ($1, $2, 'authenticated', 'authenticated')", [user, email]);
      const asCustomer = async () => {
        await s.as(user);
        await s.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: "authenticated", email })]);
      };
      await asCustomer();
      await s.query("select public.portal_accept($1)", [inv.token]);
      const st = (await s.query<{ r: { days: Array<{ day: string; open: boolean; closed: string | null }> } }>("select public.portal_booking_state($1) r", [slug])).rows[0].r;
      expect(st.days.find((d) => d.day === day)).toEqual({ day, open: false, closed: "Thanksgiving", offered: true });
      expect(st.days.find((d) => d.day === addDays(today, 4))).toEqual({ day: addDays(today, 4), open: false, closed: null, offered: false });
      const refused = await pgError(s.query("select public.portal_booking_request($1, $2::jsonb)", [slug, JSON.stringify({ day, loads: 1, material: "Base rock" })]));
      expect(refused.message).toMatch(/^Closed: Thanksgiving \(.*\)\. Choose another open day\.$/);
    });
  });

  it("the Command Center lists work on a closed day until it moves or is kept; nothing is moved automatically", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const mechanic = await s.createUser("mechanic");
      const today = await businessToday(s);
      const day = addDays(today, 5);
      const o = await scheduledOrder(s, owner, day);
      await s.as(dispatcher);
      await planLoad(s, o.id, day, "07:00", "09:00");
      await planLoad(s, o.id, day, "10:00", "12:00");
      const moving = await scheduledOrder(s, owner, day);

      await s.as(owner);
      const r = await addClosed(s, [{ day, name: "Snow day" }]);
      expect(r.added[0].affected.map((a) => [a.order_id, a.load_numbers, a.order_dates]).sort()).toEqual([[o.id, [1, 2], true], [moving.id, [], true]].sort());

      await s.as(dispatcher);
      const items = await closedItems(s);
      const mine = items.filter((i) => [o.id, moving.id].includes(i.order_id));
      expect(mine.map((i) => [i.exception_key, i.priority, i.load_date]).sort()).toEqual([
        [`closed_day_work:${o.id}:${day}`, 2, day], [`closed_day_work:${moving.id}:${day}`, 2, day]].sort());
      expect(mine.find((i) => i.order_id === o.id)!.details).toMatchObject({ closure: "Snow day", load_numbers: [1, 2], order_dates: true });
      // A mechanic does not see dispatch's items.
      await s.as(mechanic);
      expect((await closedItems(s)).filter((i) => i.order_id === o.id)).toEqual([]);

      // Moving the order off the day clears its item; keeping the other clears that one.
      await s.as(dispatcher);
      await schedule(s, moving.id, addDays(day, 1));
      await s.as(owner);
      await keep(s, o.id, day, "Crew volunteered");
      await s.as(dispatcher);
      expect((await closedItems(s)).filter((i) => [o.id, moving.id].includes(i.order_id))).toEqual([]);
      // Nothing about the loads changed.
      expect((await s.query<{ n: number }>("select count(*)::int n from public.order_loads where order_id = $1 and status = 'planned' and load_date = $2", [o.id, day])).rows[0].n).toBe(2);
    });
  });
});

describe("closed days: tenancy and holiday suggestions", () => {
  it("another company neither sees nor changes the closures, and is not affected by them", async () => {
    await withSession(async (s) => {
      await clearClosures(s);
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const day = addDays(today, 6);
      await s.as(owner);
      const r = await addClosed(s, [{ day, name: "Top Line inventory" }]);
      const o = await scheduledOrder(s, owner, addDays(day, -1), addDays(day, 1));

      const other = await s.createCompany("Brookside Closures (test)");
      const bOwner = await s.createUser("owner", { companyId: other });
      await s.as(bOwner);
      expect((await s.query("select 1 from public.closed_days where id = $1", [r.added[0].id])).rowCount).toBe(0);
      expect((await pgError(s.query("select public.closed_day_remove($1)", [r.added[0].id]))).message).toMatch(/not found/);
      expect((await pgError(keep(s, o.id, day, "Not ours to keep"))).message).toMatch(/Order not found/);
      expect(await s.query<{ r: unknown[] }>("select public.closed_day_affected($1::date) r", [day]).then((x) => x.rows[0].r)).toEqual([]);
      // Direct writes are refused (functions only).
      expect((await pgError(s.query("insert into public.closed_days (day, name) values ($1, 'x')", [day]))).code).toBe("42501");
      // Top Line's closure stays in place.
      await s.as(owner);
      expect((await pgError(planLoad(s, o.id, day, "07:00", "09:00"))).message).toMatch(/^Closed: Top Line inventory/);
    });
  });

  it("suggests the US federal holidays, the day after Thanksgiving and Christmas Eve for 2026 and 2027, with observed days", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      await s.as(office);
      type S = { key: string; name: string; day: string; observed: string | null };
      const year = async (y: number) => (await s.query<{ r: S[] }>("select public.closed_day_suggestions($1) r", [y])).rows[0].r.map((x) => [x.key, x.day, x.observed]);
      expect(await year(2026)).toEqual([
        ["new_years_day", "2026-01-01", null], ["mlk_day", "2026-01-19", null], ["presidents_day", "2026-02-16", null],
        ["memorial_day", "2026-05-25", null], ["juneteenth", "2026-06-19", null], ["independence_day", "2026-07-04", "2026-07-03"],
        ["labor_day", "2026-09-07", null], ["columbus_day", "2026-10-12", null], ["veterans_day", "2026-11-11", null],
        ["thanksgiving", "2026-11-26", null], ["day_after_thanksgiving", "2026-11-27", null], ["christmas_eve", "2026-12-24", null],
        ["christmas_day", "2026-12-25", null],
      ]);
      expect(await year(2027)).toEqual([
        ["new_years_day", "2027-01-01", null], ["mlk_day", "2027-01-18", null], ["presidents_day", "2027-02-15", null],
        ["memorial_day", "2027-05-31", null], ["juneteenth", "2027-06-19", "2027-06-18"], ["independence_day", "2027-07-04", "2027-07-05"],
        ["labor_day", "2027-09-06", null], ["columbus_day", "2027-10-11", null], ["veterans_day", "2027-11-11", null],
        ["thanksgiving", "2027-11-25", null], ["day_after_thanksgiving", "2027-11-26", null], ["christmas_eve", "2027-12-24", null],
        ["christmas_day", "2027-12-25", "2027-12-24"],
      ]);
      expect((await pgError(s.query("select public.closed_day_suggestions(1999)"))).message).toMatch(/between 2000 and 2100/);
    });
  });
});
