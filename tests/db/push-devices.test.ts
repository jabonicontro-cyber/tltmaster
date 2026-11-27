// Lock-screen notifications (APP1, migration 20261120024800): phones registered per sign-in under row-level security,
// a push only for a notice that already exists in the app (dispatch updates on My Day, critical alerts, messages from
// dispatch), held while the driver is on a delivery with ONE catch-up afterwards, at most once per phone, never from a
// demo company, never for a Taviron support visit, and never with a customer name, an address or message text.
// Fictional data, rolled back. No push service is called: the sender is the server's job (tests/unit/push-sender.test.ts).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const sql = (dir: string, n: string) => readFileSync(join(__dirname, `../../supabase/${dir}/${n}`), "utf8").replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");
/** A token shaped like an FCM registration token (fictional). */
const token = () => `f${randomUUID().replace(/-/g, "")}:APA91b${randomUUID().replace(/-/g, "")}`;
/** An iPhone gives Apple's device token: 64 hex characters (fictional). */
const appleToken = () => `${randomUUID()}${randomUUID()}`.replace(/-/g, "");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function register(s: Session, user: string, t = token(), platform = "android") {
  await s.as(user);
  await s.query("select public.push_register_device($1, $2)", [t, platform]);
  return t;
}

type Outbox = { kind: string; time_label: string; item_count: number; path: string; state: string; hold_reason: string | null };
async function outbox(s: Session, user: string): Promise<Outbox[]> {
  await s.asAdmin();
  await s.query("set constraints all immediate"); // deferred notices (truck swap, stop added) fire as at commit
  await s.query("set constraints all deferred");
  return (await s.query<Outbox>("select kind, time_label, item_count, path, state, hold_reason from private.push_outbox where user_id = $1 order by created_at, kind", [user])).rows;
}

type Claimed = { delivery_id: string; token: string; platform: string; kind: string; time_label: string; item_count: number; path: string };
/** What the server's sender would claim now (service role), as it does before calling the push service. */
async function claim(s: Session): Promise<Claimed[]> {
  await s.asAdmin();
  await s.query("set local role service_role");
  const rows = (await s.query<Claimed>("select * from public.push_claim(500)")).rows;
  await s.asAdmin();
  return rows;
}
async function report(s: Session, results: Array<{ id: string; outcome: string; error?: string }>) {
  await s.asAdmin();
  await s.query("set local role service_role");
  const n = (await s.query<{ n: number }>("select public.push_report($1::jsonb) n", [JSON.stringify(results)])).rows[0].n;
  await s.asAdmin();
  return n;
}

/** An office person, a driver with a login and a phone, and a load in three days for a customer with a site address. */
async function world(s: Session) {
  const today = await businessToday(s);
  const office = await s.createUser("office");
  const driverUser = await s.createUser("driver");
  const f = await fleet(s, office, today);
  await s.asAdmin();
  await s.query("update public.drivers set user_id = $1 where id = $2", [driverUser, f.d1]);
  const phone = await register(s, driverUser);
  const order = await scheduledOrder(s, office, today, addDays(today, 6));
  const day = addDays(today, 3);
  const load = await planLoad(s, order.id, day, "06:00", "08:30");
  return { today, office, driverUser, f, phone, order, day, load };
}

const LABEL = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{1,2}:\d{2} (AM|PM)$/;

describe("registering a phone", () => {
  it("each person sees only their own phones, never a token; checks the token and phone type", async () => {
    await withSession(async (s) => {
      const a = await s.createUser("driver");
      const b = await s.createUser("driver");
      const t = await register(s, a, appleToken(), "ios");
      await s.as(a);
      const mine = await s.query<{ platform: string; disabled_at: string | null }>("select platform, disabled_at from public.push_devices");
      expect(mine.rows).toEqual([{ platform: "ios", disabled_at: null }]);
      expect((await pgError(s.query("select token from public.push_devices"))).code).toBe("42501");
      expect((await pgError(s.query("insert into public.push_devices (user_id, token, platform) values ($1, $2, 'ios')", [a, token()]))).code).toBe("42501");
      await s.as(b);
      expect((await s.query("select id from public.push_devices")).rows).toEqual([]);
      // Someone else's token cannot be turned off by another sign-in.
      expect((await s.query<{ r: boolean }>("select public.push_unregister_device($1) r", [t])).rows[0].r).toBe(false);
      await s.asAdmin();
      expect((await s.query("select 1 from public.push_devices where token = $1 and disabled_at is null", [t])).rowCount).toBe(1);

      await s.as(a);
      for (const bad of ["short", "x".repeat(1025), `${token()}<script>`, `${token()} with spaces`]) {
        expect((await pgError(s.query("select public.push_register_device($1, 'ios')", [bad]))).code).toBe("22023");
      }
      // An iPhone token is Apple's hex device token; a Firebase token from an iPhone is refused.
      expect((await pgError(s.query("select public.push_register_device($1, 'ios')", [token()]))).code).toBe("22023");
      await s.query("select public.push_register_device($1, 'android')", [token()]);
      expect((await pgError(s.query("select public.push_register_device($1, 'windows')", [token()]))).code).toBe("22023");
      await s.as(null);
      expect((await pgError(s.query("select public.push_register_device($1, 'ios')", [token()]))).code).toBe("42501");
      // A person without an active membership has nothing to be told about.
      const loose = await s.createUser(null, { membership: false });
      await s.as(loose);
      expect((await pgError(s.query("select public.push_register_device($1, 'ios')", [token()]))).code).toBe("42501");
    });
  });

  it("a token that moves to another sign-in takes nothing of the earlier person with it; sign-out turns it off", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await assign(s, w.load.load_id, w.f.t1, null, w.f.d1); // a push waits for the driver's phone
      await s.asAdmin();
      expect((await s.query<{ n: number }>("select count(*)::int n from private.push_deliveries where status = 'pending' and device_id = (select id from public.push_devices where token = $1)", [w.phone])).rows[0].n).toBe(1);

      const other = await s.createUser("driver");
      await register(s, other, w.phone, "android"); // someone else signs in on that phone
      expect(await claim(s)).toEqual([]); // the earlier person's notice is not shown on the new person's lock screen
      await s.as(other);
      expect((await s.query("select platform from public.push_devices")).rows).toEqual([{ platform: "android" }]);
      await s.as(w.driverUser);
      expect((await s.query("select 1 from public.push_devices")).rows).toEqual([]);

      await s.as(other);
      expect((await s.query<{ r: boolean }>("select public.push_unregister_device($1) r", [w.phone])).rows[0].r).toBe(true);
      await s.asAdmin();
      expect((await s.query<{ r: string }>("select disabled_reason r from public.push_devices where token = $1", [w.phone])).rows[0].r).toBe("signed_out");
    });
  });

  it("a Taviron support visit cannot register a phone", async () => {
    await withSession(async (s) => {
      const company = await s.createCompany(`Push Haul ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("insert into private.company_lifecycle (company_id, stage, live_at) values ($1, 'live', now())", [company]);
      const owner = await s.createUser("owner", { companyId: company });
      // A support staff member who also works for Top Line (so the membership check alone would not stop them).
      const sup = await s.createUser("office");
      await s.asAdmin();
      const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [sup])).rows[0].email;
      await s.query("set local role service_role");
      await s.query("select public.platform_admin_grant($1, 'test')", [email]);
      await s.asAdmin();
      await s.query("update private.platform_admins set level = 'support' where user_id = $1", [sup]);
      await s.as(owner);
      await s.query("select public.support_access_grant(1)");
      await s.as(sup);
      await s.query("select public.platform_support_enter($1, '')", [company]);
      expect((await pgError(s.query("select public.push_register_device($1, 'ios')", [token()]))).message).toMatch(/Taviron support cannot turn on notifications/);
    });
  });

  it("only the server's service role may claim, report or tidy pushes", async () => {
    await withSession(async (s) => {
      const u = await s.createUser("owner");
      await s.as(u);
      expect((await pgError(s.query("select * from public.push_claim(10)"))).code).toBe("42501");
      expect((await pgError(s.query("select public.push_report('[]'::jsonb)"))).code).toBe("42501");
      expect((await pgError(s.query("select public.push_housekeeping()"))).code).toBe("42501");
      expect((await pgError(s.query("select * from private.push_outbox"))).code).toBe("42501");
    });
  });
});

describe("what is pushed, and what the lock screen may show", () => {
  it("new load, changed time, changed truck and added stop: the kind and the time only, then My Day", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const asg = await assign(s, w.load.load_id, w.f.t1, null, w.f.d1);
      await s.as(w.office);
      await s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ load_id: w.load.load_id, load_date: w.day, start_time: "07:15", end_time: "09:00" })]);
      await assign(s, w.load.load_id, w.f.t2, null, w.f.d1, asg); // same driver, load and times: a truck-only swap
      await s.as(w.office);
      await s.query("set constraints all deferred");
      await s.query("select public.save_order_stops($1, $2::jsonb)", [w.order.id, JSON.stringify([
        { kind: "pickup", name: "Midwest Steel Yard", city: "Portage", state: "IN" },
        { kind: "delivery", name: "Lakeside Build Site", city: "Gary", state: "IN" },
      ])]);
      const rows = await outbox(s, w.driverUser);
      expect(rows.map((r) => r.kind).sort()).toEqual(["load_changed", "load_new", "stop_added", "truck_changed"]);
      for (const r of rows) {
        expect(r).toMatchObject({ path: "/driver", state: "queued", item_count: 1 });
        expect(r.time_label).toMatch(LABEL);
      }
      expect(rows.find((r) => r.kind === "load_new")!.time_label).toMatch(/, 6:00 AM$/);
      expect(rows.find((r) => r.kind === "load_changed")!.time_label).toMatch(/, 7:15 AM$/);

      // The in-app notices carry the order, the stops and their towns; the pushes carry none of it.
      await s.asAdmin();
      const inApp = (await s.query<{ t: string }>(
        "select string_agg(a.title || ' ' || a.detail, ' | ') t from public.alerts a join public.alert_recipients r on r.alert_id = a.id where r.user_id = $1", [w.driverUser])).rows[0].t;
      expect(inApp).toContain(w.order.number);
      expect(inApp).toContain("Midwest Steel Yard");
      const stored = JSON.stringify((await s.query("select * from private.push_outbox where user_id = $1", [w.driverUser])).rows);
      const customer = (await s.query<{ name: string; site: string }>(
        "select c.name, o.site_line1 site from public.orders o join public.customers c on c.id = o.customer_id where o.id = $1", [w.order.id])).rows[0];
      for (const secret of [customer.name, customer.site, w.order.number, "Midwest Steel", "Lakeside", "Portage", "Gary", "Driver A", "K1-", "K2-"]) {
        expect(stored).not.toContain(secret);
      }
      // What the sender gets back holds the same: kind, label, count, path and the phone's own token.
      const claimed = await claim(s);
      expect(claimed).toHaveLength(4);
      for (const c of claimed) expect(Object.keys(c).sort()).toEqual(["delivery_id", "item_count", "kind", "path", "platform", "time_label", "token"]);
      expect(claimed.every((c) => c.token === w.phone && c.path === "/driver")).toBe(true);
    });
  });

  it("a canceled assignment pushes \"Assignment canceled: <day>, <time>\" once, opens My Day; a truck-only swap does not", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const other = await s.createUser("driver");
      await s.asAdmin();
      await s.query("update public.drivers set user_id = $1 where id = $2", [other, w.f.d2]);
      await s.as(w.office);
      const first = await assign(s, w.load.load_id, w.f.t1, null, w.f.d1);
      // Only the truck changes (same driver, load and times): "Truck changed", never a cancel.
      await s.query("set constraints all deferred");
      await s.as(w.office);
      const swapped = await assign(s, w.load.load_id, w.f.t2, null, w.f.d1, first);
      let rows = await outbox(s, w.driverUser);
      expect(rows.map((r) => r.kind)).toEqual(["load_new", "truck_changed"]);
      // Another driver takes the load: the first driver's assignment is canceled.
      await s.query("set constraints all deferred");
      await s.as(w.office);
      await assign(s, w.load.load_id, w.f.t2, null, w.f.d2, swapped);
      rows = await outbox(s, w.driverUser);
      const canceled = rows.filter((r) => r.kind === "load_canceled");
      expect(canceled).toEqual([{ kind: "load_canceled", time_label: expect.stringMatching(/, 6:00 AM$/), item_count: 1, path: "/driver", state: "queued", hold_reason: null }]);
      expect(canceled[0].time_label).toMatch(LABEL);
      // The in-app notice names the order; the push does not.
      await s.asAdmin();
      const inApp = (await s.query<{ title: string }>(
        "select a.title from public.alerts a join public.alert_recipients r on r.alert_id = a.id where r.user_id = $1 and a.event_type = 'dispatch.assignment_canceled'", [w.driverUser])).rows;
      expect(inApp).toEqual([{ title: expect.stringMatching(new RegExp(`^Your assignment on ${w.order.number} load \\d+ was canceled$`)) }]);
      expect(JSON.stringify((await s.query("select * from private.push_outbox where user_id = $1 and kind = 'load_canceled'", [w.driverUser])).rows)).not.toContain(w.order.number);
      const claimed = (await claim(s)).filter((c) => c.kind === "load_canceled");
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({ token: w.phone, path: "/driver", item_count: 1 });

      // Canceled from the board (cancel_assignment) while the driver is on a delivery: held, then the ONE catch-up.
      await s.as(w.office);
      const second = await planLoad(s, w.order.id, w.day, "10:00", "11:00");
      const asg2 = await assign(s, second.load_id, w.f.t1, null, w.f.d1);
      const now = await planLoad(s, w.order.id, w.today, "00:00", "23:59");
      await assign(s, now.load_id, w.f.t1, null, w.f.d1);
      await s.asAdmin();
      await s.query("update public.dispatch_assignments set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where load_id = $1", [now.load_id]);
      await s.query("delete from private.push_outbox where user_id = $1", [w.driverUser]);
      await s.as(w.office);
      await s.query("select public.cancel_assignment($1, 'Plans changed')", [asg2]);
      rows = await outbox(s, w.driverUser);
      expect(rows).toEqual([{ kind: "load_canceled", time_label: expect.stringMatching(/, 10:00 AM$/), item_count: 1, path: "/driver", state: "held", hold_reason: "active_delivery" }]);
      expect((await claim(s)).filter((c) => c.token === w.phone)).toEqual([]); // nothing while driving
      await s.asAdmin();
      await s.query("update public.dispatch_assignments set ends_at = now() - interval '1 minute', starts_at = now() - interval '2 hours' where load_id = $1", [now.load_id]);
      const caught = (await claim(s)).filter((c) => c.token === w.phone);
      expect(caught.map((c) => [c.kind, c.item_count, c.path])).toEqual([["catch_up", 1, "/driver"]]);
    });
  });

  it("a demo company's canceled assignment never pushes", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany(`Demo Cancel ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const driverUser = await s.createUser("driver", { companyId: demo });
      await register(s, driverUser);
      await s.asAdmin();
      await s.query("select private.comm_raise_alert($1, 'dispatch.assignment_canceled', $2, 'load', null, 'Your assignment on a load was canceled', '', '/driver', array[$3]::uuid[])", [demo, `d-${randomUUID()}`, driverUser]);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.comm_notifications where user_id = $1", [driverUser])).rows[0].n).toBe(1);
      expect(await outbox(s, driverUser)).toEqual([]);
    });
  });

  it("messages: from dispatch they push (no text, opens the conversation); from another driver they do not", async () => {
    await withSession(async (s) => {
      const dispatcher = await s.createUser("dispatcher");
      const driverUser = await s.createUser("driver");
      const otherDriver = await s.createUser("driver");
      await register(s, driverUser);
      await s.as(dispatcher);
      const dm = (await s.query<{ id: string }>("select public.comm_open_direct($1) as id", [driverUser])).rows[0].id;
      await s.query("select public.comm_send($1, $2)", [dm, "Gate code 4411 at Prairie View Landscaping, 100 Test Site Rd"]);
      await s.as(otherDriver);
      const dm2 = (await s.query<{ id: string }>("select public.comm_open_direct($1) as id", [driverUser])).rows[0].id;
      await s.query("select public.comm_send($1, $2)", [dm2, "Lunch at noon?"]);
      const rows = await outbox(s, driverUser);
      expect(rows).toEqual([{ kind: "message", time_label: "", item_count: 1, path: `/communications/c/${dm}`, state: "queued", hold_reason: null }]);
      await s.asAdmin();
      const stored = JSON.stringify((await s.query("select * from private.push_outbox where user_id = $1", [driverUser])).rows);
      for (const secret of ["Gate code", "4411", "Prairie View", "Test Site", "Test dispatcher"]) expect(stored).not.toContain(secret);
    });
  });

  it("a critical alert pushes at once and opens the alert; its later priority change or resolution does not push again", async () => {
    await withSession(async (s) => {
      const mech = await s.createUser("mechanic");
      await register(s, mech);
      await s.asAdmin();
      const alert = (await s.query<{ id: string }>(
        "select private.comm_raise_alert($1, 'maintenance.safety_restriction', $2, 'truck', null, 'Truck 12 brakes at Prairie View yard', 'Detail', '/maintenance', array[$3]::uuid[]) id",
        [TOP_LINE, `t-${randomUUID()}`, mech])).rows[0].id;
      const rows = await outbox(s, mech);
      expect(rows).toEqual([{ kind: "critical", time_label: "", item_count: 1, path: `/communications/alerts/${alert}`, state: "queued", hold_reason: null }]);
      await s.query("select private.comm_resolve_alert($1, 'maintenance.safety_restriction', (select source_key from public.alerts where id = $2), 'Fixed')", [TOP_LINE, alert]);
      expect(await outbox(s, mech)).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("Prairie View");
    });
  });

  it("demo companies never queue a push", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany(`Demo Haul ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const driverUser = await s.createUser("driver", { companyId: demo });
      await register(s, driverUser);
      await s.asAdmin();
      await s.query("select private.comm_raise_alert($1, 'dispatch.assignment_new', $2, 'load', null, 'New load: sample', '', '/driver', array[$3]::uuid[])", [demo, `d-${randomUUID()}`, driverUser]);
      await s.query("select private.comm_raise_alert($1, 'maintenance.safety_restriction', $2, 'truck', null, 'Sample', '', '/maintenance', array[$3]::uuid[])", [demo, `d-${randomUUID()}`, driverUser]);
      expect((await s.query<{ n: number }>("select count(*)::int n from public.comm_notifications where user_id = $1", [driverUser])).rows[0].n).toBe(2);
      expect(await outbox(s, driverUser)).toEqual([]);
      expect(await claim(s)).toEqual([]);
    });
  });
});

describe("access that has ended (security review L3) and retired phones (L4)", () => {
  it("no push once a membership's access has ended, even if the row is still active", async () => {
    await withSession(async (s) => {
      const driverUser = await s.createUser("driver");
      await register(s, driverUser);
      await s.asAdmin();
      await s.query("update public.company_memberships set access_ends_at = now() - interval '1 minute' where user_id = $1 and company_id = $2", [driverUser, TOP_LINE]);
      await s.query("select private.comm_raise_alert($1, 'dispatch.assignment_new', $2, 'load', null, 'New load: sample', '', '/driver', array[$3]::uuid[])", [TOP_LINE, `d-${randomUUID()}`, driverUser]);
      expect(await outbox(s, driverUser)).toEqual([]);
    });
  });

  it("a queued push is canceled at claim time once access has ended", async () => {
    await withSession(async (s) => {
      const driverUser = await s.createUser("driver");
      await register(s, driverUser);
      await s.asAdmin();
      await s.query("select private.comm_raise_alert($1, 'dispatch.assignment_new', $2, 'load', null, 'New load: sample', '', '/driver', array[$3]::uuid[])", [TOP_LINE, `d-${randomUUID()}`, driverUser]);
      expect(await outbox(s, driverUser)).toHaveLength(1);
      await s.query("update public.company_memberships set access_ends_at = now() - interval '1 minute' where user_id = $1 and company_id = $2", [driverUser, TOP_LINE]);
      expect((await claim(s)).filter((c) => c.path === "/driver" && c.kind === "new_load")).toEqual([]);
    });
  });

  it("keeps at most 10 turned-off phones per person; housekeeping removes phones turned off over 30 days ago", async () => {
    await withSession(async (s) => {
      const user = await s.createUser("driver");
      for (let i = 0; i < 25; i++) await register(s, user);
      await s.asAdmin();
      const counts = async () => (await s.query<{ active: number; retired: number }>(
        "select count(*) filter (where disabled_at is null)::int active, count(*) filter (where disabled_at is not null)::int retired from public.push_devices where user_id = $1", [user])).rows[0];
      expect(await counts()).toEqual({ active: 10, retired: 10 });
      await s.query("update public.push_devices set disabled_at = now() - interval '31 days' where user_id = $1 and disabled_at is not null", [user]);
      await s.query("set local role service_role");
      await s.query("select public.push_housekeeping()");
      await s.asAdmin();
      expect(await counts()).toEqual({ active: 10, retired: 0 });
    });
  });
});

describe("safety and delivery", () => {
  it("held while the driver is on a delivery; ONE catch-up afterwards, not counting what was read; critical never waits", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const dispatcher = await s.createUser("dispatcher");
      // An active delivery right now: another load of today, assigned, no ticket yet.
      const today = await planLoad(s, w.order.id, w.today, "00:00", "23:59");
      await s.as(w.office);
      await assign(s, today.load_id, w.f.t1, null, w.f.d1);
      await s.asAdmin();
      await s.query("update public.dispatch_assignments set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour' where load_id = $1", [today.load_id]);
      expect((await s.query<{ w: string }>("select private.comm_work_status($1, $2) w", [TOP_LINE, w.driverUser])).rows[0].w).toBe("active_delivery");
      await s.query("delete from private.push_outbox where user_id = $1", [w.driverUser]); // that load's own notice: not part of this check

      await s.as(w.office);
      await assign(s, w.load.load_id, w.f.t1, null, w.f.d1); // new load
      await s.as(dispatcher);
      const dm = (await s.query<{ id: string }>("select public.comm_open_direct($1) as id", [w.driverUser])).rows[0].id;
      await s.query("select public.comm_send($1, 'Call me when parked')", [dm]);
      await s.query("select public.comm_send($1, 'Second note')", [dm]);
      await s.asAdmin();
      await s.query("select private.comm_raise_alert($1, 'maintenance.safety_restriction', $2, 'truck', null, 'Stop the truck', '', '/maintenance', array[$3]::uuid[])", [TOP_LINE, `t-${randomUUID()}`, w.driverUser]);

      let rows = await outbox(s, w.driverUser);
      expect(rows.filter((r) => r.state === "held").map((r) => r.kind).sort()).toEqual(["load_new", "message", "message"]);
      expect(rows.filter((r) => r.state === "held").every((r) => r.hold_reason === "active_delivery")).toBe(true);
      expect(rows.filter((r) => r.state === "queued").map((r) => r.kind)).toEqual(["critical"]);
      let claimed = await claim(s);
      expect(claimed.map((c) => c.kind)).toEqual(["critical"]); // nothing else while driving
      await report(s, claimed.map((c) => ({ id: c.delivery_id, outcome: "sent" })));
      expect(await claim(s)).toEqual([]);

      // The driver read one notice in the app (Got it); then the delivery ends.
      await s.asAdmin();
      await s.query("update public.comm_notifications set read_at = now() where id = (select notification_id from private.push_outbox where user_id = $1 and state = 'held' and kind = 'load_new')", [w.driverUser]);
      await s.query("update public.dispatch_assignments set ends_at = now() - interval '1 minute', starts_at = now() - interval '2 hours' where load_id = $1", [today.load_id]);
      claimed = await claim(s);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({ kind: "catch_up", item_count: 2, path: "/driver", time_label: "" });
      expect(await claim(s)).toEqual([]); // once
      await report(s, claimed.map((c) => ({ id: c.delivery_id, outcome: "sent" })));
      expect(await claim(s)).toEqual([]);
      rows = await outbox(s, w.driverUser);
      expect(rows.filter((r) => r.state === "held")).toEqual([]);
      expect(rows.filter((r) => r.kind === "catch_up")).toHaveLength(1);
    });
  });

  it("at most once per phone: a claimed push is never claimed twice, even when its result never came back", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const second = await register(s, w.driverUser, appleToken(), "ios");
      await s.as(w.office);
      await assign(s, w.load.load_id, w.f.t1, null, w.f.d1);
      const first = await claim(s);
      expect(first.map((c) => c.token).sort()).toEqual([w.phone, second].sort());
      expect(first.map((c) => c.platform).sort()).toEqual(["android", "ios"]);
      expect(await claim(s)).toEqual([]);
      // One phone's result never arrives (the server stopped); the lease runs out: not sent again.
      await report(s, [{ id: first[0].delivery_id, outcome: "sent" }]);
      await s.asAdmin();
      await s.query("update private.push_deliveries set lease_until = now() - interval '1 second' where id = $1", [first[1].delivery_id]);
      expect(await claim(s)).toEqual([]);
      await s.asAdmin();
      expect((await s.query<{ status: string; last_error: string | null }>("select status, last_error from private.push_deliveries where id = $1", [first[1].delivery_id])).rows[0]).toEqual({ status: "failed", last_error: "NO_REPORT" });
      // A late or repeated report changes nothing.
      expect(await report(s, [{ id: first[0].delivery_id, outcome: "failed" }, { id: "not-an-id", outcome: "sent" }])).toBe(0);
      // A phone added afterwards does not get the old notice.
      await register(s, w.driverUser, token(), "android");
      expect(await claim(s)).toEqual([]);
    });
  });

  it("only the phone types whose keys the server has are claimed; the others wait", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const iphone = await register(s, w.driverUser, appleToken(), "ios");
      await s.as(w.office);
      await assign(s, w.load.load_id, w.f.t1, null, w.f.d1);
      await s.asAdmin();
      await s.query("set local role service_role");
      const android = (await s.query<Claimed>("select * from public.push_claim(50, array['android'])")).rows;
      expect(android.map((c) => [c.platform, c.token])).toEqual([["android", w.phone]]);
      expect((await s.query("select * from public.push_claim(50, '{}'::text[])")).rows).toEqual([]);
      const ios = (await s.query<Claimed>("select * from public.push_claim(50, array['ios'])")).rows;
      expect(ios.map((c) => [c.platform, c.token])).toEqual([["ios", iphone]]);
    });
  });

  it("a dead token turns its phone off; a retry waits and ends after five attempts", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await assign(s, w.load.load_id, w.f.t1, null, w.f.d1);
      await s.as(w.office);
      await s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ load_id: w.load.load_id, load_date: w.day, start_time: "09:00", end_time: "10:00" })]);
      const c = await claim(s);
      expect(c).toHaveLength(2);
      await report(s, [{ id: c[0].delivery_id, outcome: "retry", error: "UNAVAILABLE" }, { id: c[1].delivery_id, outcome: "sent" }]);
      expect(await claim(s)).toEqual([]); // waits
      await s.asAdmin();
      await s.query("update private.push_deliveries set next_attempt_at = now() where id = $1", [c[0].delivery_id]);
      const again = await claim(s);
      expect(again.map((x) => x.delivery_id)).toEqual([c[0].delivery_id]);
      await report(s, [{ id: again[0].delivery_id, outcome: "unregistered", error: "UNREGISTERED" }]);
      await s.asAdmin();
      expect((await s.query<{ r: string }>("select disabled_reason r from public.push_devices where token = $1", [w.phone])).rows[0].r).toBe("unregistered");
      // The next notice finds no phone.
      await s.as(w.office);
      await s.query("select public.save_order_load($1::jsonb)", [JSON.stringify({ load_id: w.load.load_id, load_date: w.day, start_time: "11:00", end_time: "12:00" })]);
      expect(await claim(s)).toEqual([]);
    });
  });

  it("the rollback removes it all; notices keep working in the app", async () => {
    await withSession(async (s) => {
      // The local database is shared with other test runs that create notices: take the locks the rollback needs first,
      // before this transaction holds anything else, so the two can never wait on each other.
      await s.asAdmin();
      await s.query("lock table public.comm_notifications, public.push_devices, private.push_outbox, private.push_deliveries in access exclusive mode");
      const w = await world(s);
      await s.asAdmin();
      await s.query(sql("rollbacks", "20261120024800_push_devices.down.sql"));
      expect((await s.query<{ a: string | null; b: string | null; c: string | null }>(
        "select to_regclass('public.push_devices')::text a, to_regclass('private.push_outbox')::text b, to_regclass('private.push_deliveries')::text c")).rows[0]).toEqual({ a: null, b: null, c: null });
      expect((await s.query("select 1 from pg_proc where proname like 'push\\_%'")).rowCount).toBe(0);
      await s.as(w.office);
      await assign(s, w.load.load_id, w.f.t1, null, w.f.d1);
      await s.asAdmin();
      expect((await s.query<{ n: number }>("select count(*)::int n from public.comm_notifications where user_id = $1", [w.driverUser])).rows[0].n).toBe(1);
      expect(UUID.test(w.load.load_id)).toBe(true);
    });
  });
});
