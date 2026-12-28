// Learned trip times (CYC1, migration 20261120027800; owner decisions 2026-12-28): from the Arrived / Left times already
// recorded on loads, the typical load, drive out, unload and drive back per pit and job site; nothing shown under 5 trips;
// parts over 6 hours or with a tap missing left out; dispatch.view only, other companies see nothing; the running-late
// setting is settings.manage, validated and audited; one quiet note per load part, never repeated, cleared when the part
// ends; demo samples refused for real companies and idempotent; the rollback is tested.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assign, businessToday, fleet, insert, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const MIGRATION = "20261120027800_trip_times";
const sql = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8").replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

type Estimate = {
  order_id: string; trips: number; load_trips: number; load_minutes: number | null; drive_out_minutes: number | null;
  unload_trips: number; unload_minutes: number | null; drive_back_trips: number; drive_back_minutes: number | null;
  round_trip_minutes: number | null; round_trip_trips: number | null; pit_name: string | null;
};

/** Record one trip's times (as the database owner: the times a driver would have tapped), `base` minutes ago. */
async function trip(s: Session, load: { load_id: string }, order: string, pit: string, base: number, m: { load: number; out: number; unload: number | null }) {
  await s.query(
    `insert into public.load_stop_times (company_id, load_id, order_id, stop, location_id, arrived_at, departed_at, source)
     values ($1, $2, $3, 'pickup', $4, now() - make_interval(mins => $5), now() - make_interval(mins => $5 - $6), 'driver'),
            ($1, $2, $3, 'site', null, now() - make_interval(mins => $5 - $6 - $7), case when $8::int is null then null else now() - make_interval(mins => $5 - $6 - $7 - $8::int) end, 'driver')`,
    [TOP_LINE, load.load_id, order, pit, base, m.load, m.out, m.unload]);
}

async function estimate(s: Session, order: string): Promise<Estimate> {
  return (await s.query<Estimate>("select * from public.trip_estimates(array[$1::uuid])", [order])).rows[0];
}

describe("trip times", () => {
  it("learns per pit and site from recorded times, only from 5 trips, without outliers; dispatch.view only", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const mechanic = await s.createUser("mechanic");
      const today = await businessToday(s);
      const f = await fleet(s, office, today);
      await s.as(owner);
      const pit = await insert(s, "company_locations", { kind: "quarry", name: "Trip Test Quarry (test)" });
      const order = await scheduledOrder(s, office, today, today, today);
      await s.as(owner);
      await s.query("select public.set_order_pickup($1, $2)", [order.id, pit]);
      await s.as(dispatcher);
      const loads = [];
      for (let k = 0; k < 9; k++) loads.push(await planLoad(s, order.id, today, `${String(5 + k).padStart(2, "0")}:00`, `${String(5 + k).padStart(2, "0")}:45`));
      for (const l of loads.slice(0, 7)) await assign(s, l.load_id, f.t1, null, f.d1);

      // One truck's day, three days ago: each trip 15 + 30 + 20 minutes, then 25 minutes back to the same pit.
      await s.asAdmin();
      const start = 3 * 24 * 60;
      const cycle = 15 + 30 + 20 + 25;
      for (let k = 0; k < 4; k++) await trip(s, loads[k], order.id, pit, start - k * cycle, { load: 15, out: 30, unload: 20 });
      await s.as(dispatcher);
      // Four trips: nothing is shown yet, only the count.
      let e = await estimate(s, order.id);
      expect(e).toMatchObject({ trips: 4, load_trips: 4, load_minutes: null, unload_minutes: null, round_trip_minutes: null, pit_name: "Trip Test Quarry (test)" });

      // The fifth: load, drive out and unload are learned; driving back has 4 trips (the last trip has no next one).
      await s.asAdmin();
      await trip(s, loads[4], order.id, pit, start - 4 * cycle, { load: 15, out: 30, unload: 20 });
      await s.as(dispatcher);
      e = await estimate(s, order.id);
      expect(e).toMatchObject({ trips: 5, load_minutes: 15, drive_out_minutes: 30, unload_minutes: 20, drive_back_trips: 4, drive_back_minutes: null, round_trip_minutes: null });

      // A sixth with a 7-hour unload (a forgotten tap) and a seventh with no Left at the site: neither unload counts, the
      // median is unchanged, and the round trip appears once driving back has 5 trips.
      await s.asAdmin();
      await trip(s, loads[5], order.id, pit, start - 5 * cycle, { load: 15, out: 30, unload: 420 });
      await trip(s, loads[6], order.id, pit, start - 5 * cycle - 15 - 30 - 420 - 25, { load: 17, out: 34, unload: null });
      await s.as(dispatcher);
      e = await estimate(s, order.id);
      expect(e).toMatchObject({ trips: 7, load_trips: 7, unload_trips: 5, unload_minutes: 20, drive_back_trips: 6, drive_back_minutes: 25, round_trip_minutes: 90, round_trip_trips: 5 });
      const list = (await s.query<{ site_name: string; trips: number; round_trip_minutes: number }>("select * from public.trip_times() where pit_id = $1", [pit])).rows;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ trips: 7, round_trip_minutes: 90 });
      expect(list[0].site_name).toMatch(/100 Test Site Rd/);

      // Without dispatch.view: refused. Another company: refused for its own orders only, never sees these.
      await s.as(mechanic);
      expect((await pgError(s.query("select * from public.trip_times()"))).code).toBe("42501");
      expect((await pgError(s.query("select * from public.trip_estimates(array[$1::uuid])", [order.id]))).code).toBe("42501");
      expect((await s.query("select 1 from public.trip_late_notes")).rowCount).toBe(0);
      const other = await s.createCompany("Trips Elsewhere (test)");
      const outsider = await s.createUser("owner", { companyId: other });
      await s.as(outsider);
      expect((await s.query("select * from public.trip_estimates(array[$1::uuid])", [order.id])).rowCount).toBe(0);
      expect((await s.query("select * from public.trip_times()")).rowCount).toBe(0);
      // Internal functions are not callable by app users.
      await s.asAdmin();
      for (const fn of ["private.trip_pairs(uuid, boolean)", "private.trip_late_sweep(uuid, boolean)", "private.trip_running(uuid)", "public.trip_late_check_all()"]) {
        expect((await s.query<{ ok: boolean }>("select has_function_privilege('authenticated', $1, 'execute') ok", [fn])).rows[0].ok, fn).toBe(false);
      }

      // Running late: a second truck unloading for usual (20) + 31 minutes. The setting first, at 180 minutes: no note.
      await s.as(dispatcher);
      await assign(s, loads[7].load_id, f.t2, null, f.d2);
      await s.asAdmin();
      await trip(s, loads[7], order.id, pit, 20 + 31 + 30 + 15, { load: 15, out: 30, unload: null });
      expect((await pgError(s.query("select public.trip_time_save_settings(30)"))).code).toBe("42501"); // signed out
      await s.as(dispatcher);
      expect((await pgError(s.query("select public.trip_time_save_settings(60)"))).code).toBe("42501");
      await s.as(owner);
      for (const bad of [5, 181, null]) expect((await pgError(s.query("select public.trip_time_save_settings($1)", [bad]))).code).toBe("22023");
      await s.query("select public.trip_time_save_settings(180)");
      expect((await s.query<{ n: number }>("select count(*)::int n from public.audit_events where entity_type = 'trip_time_settings' or action = 'trip_times.settings'")).rows[0].n).toBeGreaterThan(0);
      await s.as(dispatcher);
      expect((await s.query<{ n: number }>("select public.trip_late_check() n")).rows[0].n).toBe(0);
      await s.as(owner);
      await s.query("select public.trip_time_save_settings(30)");
      await s.asAdmin();
      await s.query("delete from public.trip_late_runs where company_id = $1", [TOP_LINE]);
      await s.as(dispatcher);
      expect((await s.query<{ n: number }>("select public.trip_late_check() n")).rows[0].n).toBe(1);
      const note = (await s.query<{ title: string; part: string; usual_minutes: number; trips: number; cleared_at: string | null; alert_id: string }>("select * from public.trip_late_notes where load_id = $1", [loads[7].load_id])).rows;
      expect(note).toHaveLength(1);
      expect(note[0]).toMatchObject({ part: "unload", usual_minutes: 20, trips: 5, cleared_at: null });
      expect(note[0].title).toMatch(/^Unloading at 100 Test Site Rd.*: 3\d min longer than usual$/);
      await s.asAdmin();
      const alert = (await s.query<{ priority: string; status: string; event_type: string; detail: string }>("select priority, status, event_type, detail from public.alerts where id = $1", [note[0].alert_id])).rows[0];
      expect(alert).toMatchObject({ priority: "informational", status: "open", event_type: "dispatch.running_late" });
      expect(alert.detail).toMatch(/estimate from 5 trips/);
      expect(alert.detail).toMatch(/nothing was changed/);
      // Never repeated: throttled, and again after the throttle; the load and its assignment are unchanged.
      await s.as(dispatcher);
      expect((await s.query<{ n: number }>("select public.trip_late_check() n")).rows[0].n).toBe(0);
      await s.asAdmin();
      await s.query("delete from public.trip_late_runs where company_id = $1", [TOP_LINE]);
      await s.as(dispatcher);
      expect((await s.query<{ n: number }>("select public.trip_late_check() n")).rows[0].n).toBe(0);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.alerts where event_type = 'dispatch.running_late'")).rows[0].n).toBe(1);
      expect((await s.query<{ truck_id: string; status: string }>("select truck_id, status from public.dispatch_assignments where load_id = $1", [loads[7].load_id])).rows).toEqual([{ truck_id: f.t2, status: "active" }]);

      // The truck leaves the site: the note clears at once and the alert is resolved.
      await s.asAdmin();
      await s.query("update public.load_stop_times set departed_at = now() where load_id = $1 and stop = 'site'", [loads[7].load_id]);
      expect((await s.query<{ cleared: boolean }>("select cleared_at is not null cleared from public.trip_late_notes where load_id = $1", [loads[7].load_id])).rows[0].cleared).toBe(true);
      expect((await s.query<{ status: string }>("select status from public.alerts where id = $1", [note[0].alert_id])).rows[0].status).toBe("resolved");

      // Demo samples: refused for a real company.
      await s.as(owner);
      expect((await pgError(s.query("select public.demo_trip_time_samples('Demo: trip times (test)')"))).code).toBe("42501");
    });
  });

  it("a dispatcher limited to one base cannot read another base's running-late notes", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const v = (await s.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'growth' order by version desc limit 1")).rows[0].id;
      await s.query("insert into private.company_lifecycle (company_id, plan_version_id) values ($1, $2) on conflict (company_id) do update set plan_version_id = excluded.plan_version_id", [TOP_LINE, v]);
      await s.query("update public.dispatch_bases set active = false where company_id = $1 and not is_default", [TOP_LINE]);
      const north = (await s.query<{ id: string }>("insert into public.dispatch_bases (company_id, code, name) values ($1, $2, 'North yard (test)') returning id", [TOP_LINE, `N${randomUUID().slice(0, 5).toUpperCase()}`])).rows[0].id;
      const main = (await s.query<{ id: string }>("select id from public.dispatch_bases where company_id = $1 and is_default", [TOP_LINE])).rows[0].id;
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const atNorth = await scheduledOrder(s, owner, today, today, today);
      const atMain = await scheduledOrder(s, owner, today, today, today);
      await s.as(owner);
      const northLoad = await planLoad(s, atNorth.id, today, "07:00", "08:00");
      const mainLoad = await planLoad(s, atMain.id, today, "07:00", "08:00");
      await s.asAdmin();
      await s.query("update public.orders set base_id = $1 where id = $2", [north, atNorth.id]);
      await s.query("update public.orders set base_id = $1 where id = $2", [main, atMain.id]);
      for (const l of [northLoad, mainLoad]) {
        await s.query(
          `insert into public.trip_late_notes (company_id, load_id, part, title, started_at, usual_minutes, trips, minutes_over)
           values ($1, $2, 'unload', 'Unloading at Test Site: 35 min longer than usual', now() - interval '1 hour', 20, 5, 35)`,
          [TOP_LINE, l.load_id]);
      }
      const dispatcher = await s.createUser("dispatcher");
      await s.query("insert into public.base_members (company_id, user_id, base_id) values ($1, $2, $3)", [TOP_LINE, dispatcher, main]);
      // Read straight from the table, as PostgREST would: only the main base's note.
      await s.as(dispatcher);
      expect((await s.query("select 1 from public.trip_late_notes where load_id = $1", [northLoad.load_id])).rowCount).toBe(0);
      expect((await s.query("select 1 from public.trip_late_notes where load_id = $1", [mainLoad.load_id])).rowCount).toBe(1);
      // The owner (every base) reads both.
      await s.as(owner);
      expect((await s.query("select 1 from public.trip_late_notes where load_id = any($1)", [[northLoad.load_id, mainLoad.load_id]])).rowCount).toBe(2);
    });
  }, 60_000);

  it("demo samples give a demo trips to learn from and one running-late load, once", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const f = await fleet(s, office, today);
      await s.as(owner);
      const pit = await insert(s, "company_locations", { kind: "quarry", name: "Demo Trip Quarry (test)" });
      const order = await scheduledOrder(s, office, today, today, today);
      await s.as(owner);
      await s.query("select public.set_order_pickup($1, $2)", [order.id, pit]);
      const NOTE = "Demo: trip time history (test)";
      const loads = [];
      for (let k = 0; k < 6; k++) loads.push(await planLoad(s, order.id, today, `${String(5 + k).padStart(2, "0")}:00`, `${String(5 + k).padStart(2, "0")}:45`));
      for (const l of loads) await assign(s, l.load_id, f.t1, null, f.d1);
      const running = await planLoad(s, order.id, today, "20:00", "20:45", { notes: NOTE });
      await assign(s, running.load_id, f.t2, null, f.d2);
      // History days are in the past: move the six loads (and their assignments) back a week, as the owner of the data.
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [TOP_LINE]);
      await s.query("update public.orders set job_instructions = $2 where id = $1", [order.id, NOTE]);
      await s.query("alter table public.order_loads disable trigger user");
      await s.query("update public.order_loads set load_date = load_date - 7, starts_at = starts_at - interval '7 days', ends_at = ends_at - interval '7 days' where id = any ($1)", [loads.map((l) => l.load_id)]);
      await s.query("alter table public.order_loads enable trigger user");
      await s.as(owner);
      expect((await pgError(s.query("select public.demo_trip_time_samples('trip times')"))).code).toBe("22023");
      expect((await s.query<{ n: number }>("select public.demo_trip_time_samples($1) n", [NOTE])).rows[0].n).toBe(7);
      expect((await s.query<{ n: number }>("select public.demo_trip_time_samples($1) n", [NOTE])).rows[0].n).toBe(0);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.load_stop_times where order_id = $1", [order.id])).rows[0].n).toBe(14);
      // The first pair's outliers (a 7-hour unload, a missing Left) are not learned from; the others are.
      const e = await estimate(s, order.id);
      expect(e.trips).toBe(7); // six past trips and today's, under way (its load and drive out count)
      expect(e.load_minutes).not.toBeNull();
      expect(e.unload_trips).toBe(4);
      expect(e.unload_minutes).toBeNull();
      expect((await s.query<{ n: number }>("select public.trip_late_check() n")).rows[0].n).toBe(0); // unload not learned: no note
    });
  });

  it("rolls back and re-applies cleanly", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const has = async () => (await s.query<{ n: number }>("select count(*)::int n from pg_proc where proname in ('trip_times', 'trip_estimates', 'trip_late_check', 'trip_pairs', 'demo_trip_time_samples')")).rows[0].n;
      expect(await has()).toBe(5);
      await s.query(sql(`supabase/rollbacks/${MIGRATION}.down.sql`));
      expect(await has()).toBe(0);
      expect((await s.query("select 1 from pg_tables where tablename = 'trip_late_notes'")).rowCount).toBe(0);
      await s.query(sql(`supabase/migrations/${MIGRATION}.sql`));
      expect(await has()).toBe(5);
    });
  });
});
