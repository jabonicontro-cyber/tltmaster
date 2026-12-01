// Phone location for drivers (PHONE1, migration 20261120027500): consent, automatic Arrived / Left through the same
// checks as a tap, the driver's correction, phone positions (own writes only, inside the working window, read by
// dispatch.view in the same company), the 90-day roll-up into daily miles and the rollback. Fictional data, rolled back.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { addDays } from "@/lib/dates";
import { AREA_RADIUS_M, LOCATION_MAX_ACCURACY_M } from "@/lib/driver/location";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());
vi.setConfig({ testTimeout: 120_000 });

const migration = readFileSync(join(__dirname, "../../supabase/migrations/20261120027500_phone_location.sql"), "utf8");
const rollback = readFileSync(join(__dirname, "../../supabase/rollbacks/20261120027500_phone_location.down.sql"), "utf8")
  .replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

// A fictional pit and job site about 10 km apart.
const PIT = { lat: 40.1, lng: -86.1 };
const SITE = { lat: 40.19, lng: -86.1 };
/** About `m` metres north of a place. */
const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111_320, lng: p.lng });

type World = { today: string; office: string; dispatcher: string; mechanic: string; driverUser: string; otherDriverUser: string; driver: string; truck: string; load: string; order: string; yesterdayLoad: string };

async function world(s: Session): Promise<World> {
  const office = await s.createUser("office");
  const dispatcher = await s.createUser("dispatcher");
  const mechanic = await s.createUser("mechanic");
  const driverUser = await s.createUser("driver");
  const otherDriverUser = await s.createUser("driver");
  const today = await businessToday(s);
  const f = await fleet(s, office, today);
  await s.asAdmin();
  await s.query("update public.drivers set user_id = $1 where id = $2", [driverUser, f.d1]);
  await s.query("update public.drivers set user_id = $1 where id = $2", [otherDriverUser, f.d2]);
  const order = await scheduledOrder(s, office, addDays(today, -1), addDays(today, 2), addDays(today, -1));
  const load = await planLoad(s, order.id, today, "07:00", "09:00", { planned_quantity: "20", unit_code: "ton" });
  const yesterday = await planLoad(s, order.id, addDays(today, -1), "07:00", "09:00", { planned_quantity: "20", unit_code: "ton" });
  await assign(s, load.load_id, f.t1, null, f.d1);
  await assign(s, yesterday.load_id, f.t1, null, f.d1);
  await s.asAdmin();
  const pit = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name, latitude, longitude, location_source) values ($1, 'quarry', 'Pit 3 (test)', $2, $3, 'manual') returning id", [TOP_LINE, PIT.lat, PIT.lng])).rows[0].id;
  const customer = (await s.query<{ customer_id: string }>("select customer_id from public.orders where id = $1", [order.id])).rows[0].customer_id;
  const site = (await s.query<{ id: string }>("insert into public.customer_sites (company_id, customer_id, label, line1, latitude, longitude) values ($1, $2, 'North job (test)', '1 Test Rd', $3, $4) returning id", [TOP_LINE, customer, SITE.lat, SITE.lng])).rows[0].id;
  await s.query("update public.orders set pickup_location_id = $1, site_id = $2, site_label = 'North job (test)' where id = $3", [pit, site, order.id]);
  return { today, office, dispatcher, mechanic, driverUser, otherDriverUser, driver: f.d1, truck: f.t1, load: load.load_id, order: order.id, yesterdayLoad: yesterday.load_id };
}

const auto = (s: Session, load: string, stop: string, event: string, at: string, p: { lat: number; lng: number }, accuracy = 15) =>
  s.query<{ r: string }>("select public.load_stop_auto($1, $2, $3, $4::timestamptz, $5, $6, $7) as r", [load, stop, event, at, p.lat, p.lng, accuracy]);

const stopRow = async (s: Session, load: string, stop: string) => {
  await s.asAdmin();
  return (await s.query<{ arrived_at: string | null; departed_at: string | null; arrived_how: string | null; departed_how: string | null; source: string }>(
    "select arrived_at, departed_at, arrived_how, departed_how, source from public.load_stop_times where load_id = $1 and stop = $2", [load, stop])).rows[0];
};

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("phone location", () => {
  it("uses the same area radius and accuracy limit as the phone", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const r = (await s.query<{ radius: number; acc: number }>("select private.location_area_radius_m() radius, private.location_max_accuracy_m() acc")).rows[0];
      expect(r).toEqual({ radius: AREA_RADIUS_M, acc: LOCATION_MAX_ACCURACY_M });
    });
  });

  it("records Arrived and Left automatically only with consent, inside / outside the area, through the tap's checks", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.driverUser);
      // No consent yet: refused, nothing recorded.
      expect((await pgError(auto(s, w.load, "pickup", "arrive", ago(2), PIT))).code).toBe("42501");
      await s.as(w.driverUser);
      await s.query("select public.driver_location_set(true)");
      // Too far from the pit, or not precise enough.
      expect((await pgError(auto(s, w.load, "pickup", "arrive", ago(2), north(PIT, 900)))).message).toMatch(/not at this place/);
      expect((await pgError(auto(s, w.load, "pickup", "arrive", ago(2), PIT, 500))).message).toMatch(/precise/);
      // Left before Arrived: the tap's own rule.
      expect((await pgError(auto(s, w.load, "pickup", "depart", ago(1), north(PIT, 600)))).message).toMatch(/Arrived first/);
      // Order stops are not areas.
      expect((await pgError(auto(s, w.load, "stop:00000000-0000-4000-8000-000000000000", "arrive", ago(1), PIT))).code).toBe("22023");

      const arrivedAt = ago(3);
      expect((await auto(s, w.load, "pickup", "arrive", arrivedAt, north(PIT, 120))).rows[0].r).toBe("recorded");
      let row = await stopRow(s, w.load, "pickup");
      expect(row.arrived_how).toBe("location");
      expect(row.source).toBe("driver");
      expect(new Date(row.arrived_at!).toISOString()).toBe(arrivedAt);
      // Again: kept as it was.
      await s.as(w.driverUser);
      expect((await auto(s, w.load, "pickup", "arrive", ago(1), PIT)).rows[0].r).toBe("kept");
      // Still inside: Left refused; outside: recorded.
      expect((await pgError(auto(s, w.load, "pickup", "depart", ago(1), north(PIT, 100)))).message).toMatch(/still at this place/);
      expect((await auto(s, w.load, "pickup", "depart", ago(1), north(PIT, 500))).rows[0].r).toBe("recorded");
      row = await stopRow(s, w.load, "pickup");
      expect(row.departed_how).toBe("location");

      // The driver corrects Left: cleared and declined; the phone does not record it again, a tap does.
      await s.as(w.driverUser);
      expect((await pgError(s.query("select public.load_stop_auto_undo($1, 'pickup', 'arrive')", [w.load]))).message).toMatch(/Left first/);
      await s.query("select public.load_stop_auto_undo($1, 'pickup', 'depart')", [w.load]);
      row = await stopRow(s, w.load, "pickup");
      expect(row.departed_at).toBeNull();
      expect(row.departed_how).toBe("declined");
      await s.as(w.driverUser);
      expect((await auto(s, w.load, "pickup", "depart", ago(0), north(PIT, 500))).rows[0].r).toBe("kept");
      await s.query("select public.load_stop_mark($1, 'pickup', 'depart')", [w.load]);
      row = await stopRow(s, w.load, "pickup");
      expect(row.departed_at).not.toBeNull();
      expect(row.departed_how).toBe("declined");
      // A tapped time is not the phone's to take back.
      await s.as(w.driverUser);
      expect((await pgError(s.query("select public.load_stop_auto_undo($1, 'pickup', 'depart')", [w.load]))).message).toMatch(/not recorded automatically/);

      // An automatic time taken back with the 10-minute Undo is declined too (trigger).
      const autoSite = ago(3);
      expect((await auto(s, w.load, "site", "arrive", autoSite, SITE)).rows[0].r).toBe("recorded");
      await s.query("select public.load_stop_undo($1, 'site', 'arrive')", [w.load]);
      row = await stopRow(s, w.load, "site");
      expect(row.arrived_at).toBeNull();
      expect(row.arrived_how).toBe("declined");
      // The cleared automatic time is kept: an Arrived sent later may not be earlier than it (no longer waits).
      await s.asAdmin();
      expect(new Date((await s.query<{ t: string }>("select declined_arrived_at t from public.load_stop_times where load_id = $1 and stop = 'site'", [w.load])).rows[0].t).toISOString()).toBe(autoSite);
      await s.as(w.driverUser);
      expect((await pgError(s.query("select public.load_stop_mark_at($1, 'site', 'arrive', $2::timestamptz)", [w.load, ago(30)]))).message).toMatch(/earlier than the automatic arrival/);
      await s.query("select public.load_stop_mark_at($1, 'site', 'arrive', $2::timestamptz)", [w.load, ago(2)]);
      row = await stopRow(s, w.load, "site");
      expect(row.arrived_at).not.toBeNull();
      // The office still corrects freely.
      await s.as(w.dispatcher);
      await s.query("select public.load_stop_set($1, 'site', $2::timestamptz, null)", [w.load, ago(40)]);
      await s.as(w.driverUser);

      // Another driver, the dispatcher (not their load), yesterday's load: refused.
      await s.as(w.otherDriverUser);
      await s.query("select public.driver_location_set(true)");
      expect((await pgError(auto(s, w.load, "site", "arrive", ago(1), SITE))).code).toBe("42501");
      await s.as(w.dispatcher);
      expect((await pgError(auto(s, w.load, "site", "arrive", ago(1), SITE))).code).toBe("42501");
      await s.as(w.driverUser);
      expect((await pgError(auto(s, w.yesterdayLoad, "site", "arrive", ago(1), SITE))).message).toMatch(/today/);

      // In the history.
      await s.asAdmin();
      const log = (await s.query<{ summary: string }>("select summary from public.audit_events where action = 'wait_time.automatic' and entity_id = $1", [w.order])).rows;
      expect(log.map((l) => l.summary).sort()).toEqual([
        "Arrived at Pit 3 (test) recorded from the driver's phone location",
        "Left Pit 3 (test) recorded from the driver's phone location",
        "Arrived at North job (test) recorded from the driver's phone location",
      ].sort());
      const consent = (await s.query<{ n: number }>("select count(*)::int n from public.audit_events where action = 'location.consent' and entity_id = $1", [w.driver])).rows[0].n;
      expect(consent).toBe(1);
    });
  });

  it("stores positions only with consent, for the driver's own load, inside the working window; dispatch reads them", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const record = (load: string, points: unknown[]) => s.query<{ n: number }>("select public.driver_position_record($1, $2::jsonb) as n", [load, JSON.stringify(points)]);
      // Fixed times, so "the same point again" really is the same point.
      const at = new Map<number, string>();
      const pt = (m: number, extra: Record<string, unknown> = {}) => {
        if (!at.has(m)) at.set(m, ago(m));
        return { at: at.get(m), lat: PIT.lat + m / 1000, lng: PIT.lng, accuracy: 12, speed: 11, ...extra };
      };

      await s.as(w.driverUser);
      expect((await pgError(record(w.load, [pt(1)]))).code).toBe("42501"); // no consent
      await s.query("select public.driver_location_set(true)");
      // Before the first arrival of the day nothing is stored (the phone checks the pit area by itself).
      expect((await record(w.load, [pt(1)])).rows[0].n).toBe(0);
      const plan = (await s.query<{ p: { sharing: boolean; window_open: boolean; store: boolean; radius_m: number; loads: Array<{ load_id: string; pickup: { name: string; lat: number }; site: { name: string } }> } }>("select public.driver_location_plan() as p")).rows[0].p;
      expect(plan).toMatchObject({ sharing: true, window_open: false, store: true, radius_m: AREA_RADIUS_M });
      expect(plan.loads.map((l) => l.load_id)).toEqual([w.load]);
      expect(plan.loads[0].pickup.name).toBe("Pit 3 (test)");
      expect(Number(plan.loads[0].pickup.lat)).toBeCloseTo(PIT.lat);
      expect(plan.loads[0].site.name).toBe("North job (test)");

      await auto(s, w.load, "pickup", "arrive", ago(20), PIT);
      // Too many at once; another driver's load; a point from before the first arrival or over 30 minutes old is skipped.
      expect((await pgError(record(w.load, Array.from({ length: 61 }, (_, i) => pt(i / 10))))).code).toBe("22023");
      expect((await record(w.load, [pt(10), pt(5), pt(25), pt(1, { lat: 95 })])).rows[0].n).toBe(2);
      expect((await record(w.load, [pt(10)])).rows[0].n).toBe(0); // the same point again
      // Never off duty: the driver's latest hours record of the last 24 hours says off duty, so nothing is stored or
      // recorded; back on duty, it works again.
      await s.asAdmin();
      await s.query("insert into public.driver_hours (company_id, driver_id, as_of, duty_status, source) values ($1, $2, now() - interval '1 minute', 'off_duty', 'manual')", [TOP_LINE, w.driver]);
      await s.as(w.driverUser);
      expect((await record(w.load, [pt(3)])).rows[0].n).toBe(0);
      expect((await s.query<{ p: { window_open: boolean } }>("select public.driver_location_plan() as p")).rows[0].p.window_open).toBe(false);
      expect((await pgError(auto(s, w.load, "pickup", "depart", ago(2), north(PIT, 600)))).message).toMatch(/off duty/);
      await s.asAdmin();
      await s.query("insert into public.driver_hours (company_id, driver_id, as_of, duty_status, source) values ($1, $2, now(), 'on_duty', 'manual')", [TOP_LINE, w.driver]);
      await s.as(w.driverUser);
      expect((await record(w.load, [pt(3)])).rows[0].n).toBe(1);
      await s.as(w.otherDriverUser);
      await s.query("select public.driver_location_set(true)");
      expect((await pgError(record(w.load, [pt(1)]))).code).toBe("42501");
      // Nobody writes the table directly.
      await s.as(w.driverUser);
      expect((await pgError(s.query("insert into public.vehicle_positions (company_id, truck_id, recorded_at, latitude, longitude, source, driver_id) values ($1, $2, now(), 1, 1, 'phone', $3)", [TOP_LINE, w.truck, w.driver]))).code).toBe("42501");
      expect((await pgError(s.query("update public.vehicle_positions set latitude = 1 where source = 'phone'"))).code).toBe("42501");

      // Read: dispatch yes; the mechanic (fleet.view only) and the driver no; another company no.
      await s.as(w.dispatcher);
      const seen = await s.query<{ n: number }>("select count(*)::int n from public.vehicle_positions where source = 'phone' and driver_id = $1", [w.driver]);
      expect(seen.rows[0].n).toBe(3);
      await s.as(w.mechanic);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.vehicle_positions where source = 'phone'")).rows[0].n).toBe(0);
      await s.as(w.driverUser);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.vehicle_positions where source = 'phone'")).rows[0].n).toBe(0);
      const other = await s.createCompany("Phone Other Co (test)");
      const outsider = await s.createUser("owner", { companyId: other });
      await s.as(outsider);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.vehicle_positions where source = 'phone'")).rows[0].n).toBe(0);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.driver_location_consents")).rows[0].n).toBe(0);
      // Consent rows: their own (the driver) or dispatch.
      await s.as(w.otherDriverUser);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.driver_location_consents")).rows[0].n).toBe(1);
      await s.as(w.dispatcher);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.driver_location_consents")).rows[0].n).toBe(2);

      // Turned off: nothing more is stored.
      await s.as(w.driverUser);
      await s.query("select public.driver_location_set(false)");
      expect((await pgError(record(w.load, [pt(0)]))).code).toBe("42501");
      await s.query("select public.driver_location_set(true)");

      // The last delivery done (Left the job site): the window closes.
      await auto(s, w.load, "site", "arrive", ago(4), SITE);
      await auto(s, w.load, "site", "depart", ago(3), north(SITE, 800));
      expect((await record(w.load, [pt(0.5)])).rows[0].n).toBe(0);
      expect((await s.query<{ p: { window_open: boolean } }>("select public.driver_location_plan() as p")).rows[0].p.window_open).toBe(false);

      // A demo company stores nothing.
      await s.asAdmin();
      await s.query("delete from public.load_stop_times where load_id = $1 and stop = 'site'", [w.load]);
      await s.query("update public.companies set is_demo = true, demo_kind = 'presenter' where id = $1", [TOP_LINE]);
      await s.as(w.driverUser);
      expect((await record(w.load, [pt(0.2)])).rows[0].n).toBe(0);
      expect((await s.query<{ p: { store: boolean } }>("select public.driver_location_plan() as p")).rows[0].p.store).toBe(false);
    });
  });

  it("rolls positions older than 90 days into daily miles once; only the service role may", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const day = addDays(w.today, -100);
      await s.asAdmin();
      // Three points about 1 mile apart, ten minutes apart, at noon in the company's time zone; one jump (a bad fix).
      const tz = (await s.query<{ tz: string }>("select private.business_timezone($1) tz", [TOP_LINE])).rows[0].tz;
      for (const [i, lat] of [[0, 40], [1, 40.01449], [2, 40.02898], [3, 45]] as const) {
        await s.query(
          "insert into public.vehicle_positions (company_id, truck_id, recorded_at, latitude, longitude, source, driver_id, accuracy_m) values ($1, $2, ($3::date + time '12:00' + $4 * interval '10 minutes') at time zone $5, $6, -86, 'phone', $7, 10)",
          [TOP_LINE, w.truck, day, i, tz, lat, w.driver]);
      }
      await s.as(w.dispatcher);
      expect((await pgError(s.query("select * from public.driver_positions_rollup()"))).code).toBe("42501");
      await s.asAdmin();
      await s.query("set local role service_role");
      const run = (await s.query<{ company_id: string; cutoff: string; days: number }>("select * from public.driver_positions_rollup()")).rows.find((r) => r.company_id === TOP_LINE)!;
      expect(run.days).toBe(1);
      expect(new Date(run.cutoff) > new Date(`${day}T23:59:59Z`)).toBe(true);
      const miles = (await s.query<{ miles: string; points: number }>("select miles, points from public.driver_daily_miles where driver_id = $1 and day = $2", [w.driver, day])).rows[0];
      expect(Number(miles.miles)).toBeCloseTo(2, 0);
      expect(miles.points).toBe(4);
      // Again: the day is kept as it was; then the job removes the old positions (service role).
      expect((await s.query<{ company_id: string; days: number }>("select * from public.driver_positions_rollup()")).rows.find((r) => r.company_id === TOP_LINE)!.days).toBe(0);
      await s.query("delete from public.vehicle_positions where source = 'phone' and company_id = $1 and recorded_at < $2", [TOP_LINE, run.cutoff]);
      await s.asAdmin();
      expect((await s.query<{ n: number }>("select count(*)::int n from public.vehicle_positions where source = 'phone' and driver_id = $1", [w.driver])).rows[0].n).toBe(0);
      await s.as(w.dispatcher);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.driver_daily_miles where driver_id = $1", [w.driver])).rows[0].n).toBe(1);
      await s.as(w.mechanic);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.driver_daily_miles")).rows[0].n).toBe(0);
    });
  });
});

describe("rollback", () => {
  it("the rollback removes everything and the migration applies again", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      await s.query(rollback);
      expect((await s.query("select to_regclass('public.driver_location_consents') t")).rows[0].t).toBeNull();
      expect((await s.query("select count(*)::int n from pg_proc where proname in ('load_stop_auto', 'driver_position_record', 'driver_location_plan', 'driver_positions_rollup')")).rows[0].n).toBe(0);
      expect((await s.query("select count(*)::int n from information_schema.columns where table_name = 'load_stop_times' and column_name = 'arrived_how'")).rows[0].n).toBe(0);
      await s.query(migration);
      expect((await s.query("select to_regclass('public.driver_location_consents') t")).rows[0].t).toBe("driver_location_consents");
    });
  });
});
