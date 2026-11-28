// PAY1 decision 2 (20261120025710): 14 days after a failed Taviron payment the company is READ-ONLY, enforced in the
// database for every path: direct REST table writes (RLS would allow them) and SECURITY DEFINER functions alike.
// Reads, the audit log (Download all your data), the drivers' day, safety reports and turning access off keep
// working; paying restores everything at once. PostgREST sets request.path to "/rpc/<function>" for an RPC call; the
// tests set it the same way.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { TOP_LINE, pgError, pool, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const KEYS = ["service_brakes", "parking_brake", "steering", "lights_reflectors", "tires", "wheels_rims", "coupling", "horn", "wipers", "mirrors", "emergency_equipment", "air_lines", "hoist_body", "pto", "tarp", "tailgate"];
const items = (bad: Record<string, string> = {}) => KEYS.map((key) => ({ key, ok: !(key in bad), note: bad[key] ?? "" }));

/** What PostgREST sets for a call to /rpc/<fn> (or a table path); '' for "no RPC". */
const path = (s: Session, p: string) => s.query("select set_config('request.path', $1, true)", [p]);

async function makeReadOnly(s: Session, company: string, failedDaysAgo = 15) {
  await s.asAdmin();
  await s.query(`insert into private.company_billing (company_id, subscription_status, payment_failed_at) values ($1, 'unpaid', now() - make_interval(days => $2))
                 on conflict (company_id) do update set subscription_status = 'unpaid', payment_failed_at = excluded.payment_failed_at`, [company, failedDaysAgo]);
}

async function pay(s: Session, company: string) {
  await s.asAdmin();
  await s.query("set local role service_role");
  await s.query("select public.billing_service_invoice_paid($1, $2, 24900, now(), true)", [company, `in_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`]);
  await s.query("select public.billing_service_sync_subscription($1, $2::jsonb, true)", [company, JSON.stringify({ id: `sub_test${randomUUID().replace(/-/g, "").slice(0, 12)}`, status: "active" })]);
  await s.asAdmin();
}

describe("read-only after 14 days unpaid", () => {
  it("every company table created by the migrations carries the guard", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const dir = join(__dirname, "../../supabase/migrations");
      const created = new Set<string>();
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql"))) {
        for (const m of readFileSync(join(dir, f), "utf8").matchAll(/create table (?:if not exists )?public\.([a-z_0-9]+)/g)) created.add(m[1]);
      }
      const rows = (await s.query<{ t: string; guarded: boolean }>(`select c.relname t, exists (select 1 from pg_trigger g where g.tgrelid = c.oid and g.tgname = 'a_billing_read_only') guarded
        from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
        where n.nspname = 'public' and c.relkind = 'r'`)).rows.filter((r) => created.has(r.t));
      expect(rows.length).toBeGreaterThan(150);
      expect(rows.filter((r) => !r.guarded).map((r) => r.t)).toEqual([]);
    });
  });

  it("14 days of normal use, then nothing new can be written by REST or by a function; reads and the audit log keep working", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const owner = await s.createUser("owner");
      await s.as(office);
      const before = (await s.query<{ id: string }>("insert into public.customers (customer_number, name) values ($1, 'Read Only Test Customer (test)') returning id", [`RO-${randomUUID().slice(0, 6)}`])).rows[0].id;

      // Day 13 after the failure: everything works as usual.
      await makeReadOnly(s, TOP_LINE, 13);
      await s.as(office);
      await s.query("update public.customers set notes = 'still fine' where id = $1", [before]);

      // Day 15: read-only.
      await makeReadOnly(s, TOP_LINE, 15);
      await s.as(office);
      await path(s, "/customers");
      const ins = await pgError(s.query("insert into public.customers (customer_number, name) values ($1, 'Nope (test)')", [`RO-${randomUUID().slice(0, 6)}`]));
      expect([ins.code, ins.message]).toEqual(["42501", expect.stringMatching(/read-only until the overdue Taviron bill is paid/)]);
      expect((await pgError(s.query("update public.customers set notes = 'changed' where id = $1", [before]))).code).toBe("42501");
      expect((await pgError(s.query("delete from public.customers where id = $1", [before]))).code).toBe("42501");
      // A SECURITY DEFINER function (here: the office's own permission editor path, through an RPC).
      await s.as(owner);
      await path(s, "/rpc/set_role_permission");
      expect((await pgError(s.query("insert into public.role_permissions (company_id, role, permission) values ($1, 'office', 'safety.manage')", [TOP_LINE]))).code).toBe("42501");
      // Reads keep working, and the audit log (Download all your data records its download there).
      await s.as(office);
      expect((await s.query("select name from public.customers where id = $1", [before])).rows).toEqual([{ name: "Read Only Test Customer (test)" }]);
      await s.as(owner);
      await path(s, "/rpc/data_export_record");
      await s.query("select public.data_export_record('spreadsheets')");
      await s.asAdmin();
      expect((await s.query("select 1 from public.audit_events where company_id = $1 and actor_id = $2 and action = 'data_exported'", [TOP_LINE, owner])).rowCount).toBe(1);
      await s.as(owner);

      // Paid: restored at once (the webhook records the payment as the service role).
      await pay(s, TOP_LINE);
      await s.as(office);
      await path(s, "/customers");
      await s.query("update public.customers set notes = 'paid again' where id = $1", [before]);
    });
  });

  it("drivers keep their day: stop arrivals, inspections (with the work orders they raise) and safety reports", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const driverUser = await s.createUser("driver");
      const today = await businessToday(s);
      const f = await fleet(s, owner, today);
      await s.asAdmin();
      await s.query("update public.drivers set user_id = $2 where id = $1", [f.d1, driverUser]);
      const order = await scheduledOrder(s, owner, today);
      const load = await planLoad(s, order.id, today, "07:00", "09:00", { planned_quantity: "22", unit_code: "ton" });
      await assign(s, load.load_id, f.t1, null, f.d1);
      await makeReadOnly(s, TOP_LINE);

      await s.as(driverUser);
      await path(s, "/rpc/load_stop_mark");
      await s.query("select public.load_stop_mark($1, 'pickup', 'arrive')", [load.load_id]);
      await path(s, "/rpc/inspection_submit");
      const r = (await s.query<{ r: { work_order: string | null; safety: boolean } }>("select public.inspection_submit($1::jsonb) r", [JSON.stringify({ truck_id: f.t1, kind: "pre_trip", items: items({ service_brakes: "Air leak (test)" }) })])).rows[0].r;
      expect(r.safety).toBe(true);
      expect(typeof r.work_order).toBe("string");
      await path(s, "/rpc/safety_report");
      await s.query("select public.safety_report($1::jsonb)", [JSON.stringify({ kind: "near_miss", occurred_at: new Date().toISOString(), description: "Read-only test near miss" })]);
      // The same driver cannot write anything else directly.
      await path(s, "/load_stop_times");
      expect((await pgError(s.query("update public.load_stop_times set departed_at = now() where load_id = $1", [load.load_id]))).code).toBe("42501");

      // A dispatcher who does not drive cannot use the driver entry point to dispatch or report stops.
      await s.as(dispatcher);
      await path(s, "/rpc/load_stop_mark");
      expect((await pgError(s.query("update public.order_loads set notes = 'x' where id = $1", [load.load_id]))).code).toBe("42501");
      // Anyone who may report a safety incident still can (the owner here; safety first).
      await s.as(owner);
      await path(s, "/rpc/safety_report");
      await s.query("select public.safety_report($1::jsonb)", [JSON.stringify({ kind: "near_miss", occurred_at: new Date().toISOString(), description: "The owner saw it (test)" })]);
    });
  });

  it("turning a person's access off always works; turning it on, or adding people, does not", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const leaver = await s.createUser("dispatcher");
      const away = await s.createUser("office", { active: false });
      await makeReadOnly(s, TOP_LINE);
      await s.as(owner);
      await path(s, "/rpc/set_user_access");
      await s.query("select public.set_user_access($1, 'dispatcher', false, 'Leaving Person')", [leaver]);
      await s.asAdmin();
      expect((await s.query("select active from public.company_memberships where company_id = $1 and user_id = $2", [TOP_LINE, leaver])).rows).toEqual([{ active: false }]);
      await s.as(owner);
      expect((await pgError(s.query("select public.set_user_access($1, 'office', true, 'Coming Back')", [away]))).code).toBe("42501");
    });
  });

  it("removing access always works: portal sign-in revoked, tracking link off, accountant ended now; widening is refused", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const order = await scheduledOrder(s, owner, today);
      await s.asAdmin();
      const customer = (await s.query<{ id: string }>("select customer_id id from public.orders where id = $1", [order.id])).rows[0].id;
      const acct = (await s.query<{ id: string }>("insert into public.portal_accounts (company_id, customer_id, email, status) values ($1, $2, $3, 'active') returning id", [TOP_LINE, customer, `ro-${randomUUID().slice(0, 6)}@test.example`])).rows[0].id;
      const accountant = await s.createUser(null, { membership: false });
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role, active, access_ends_at) values ($1, $2, 'accountant', true, now() + interval '30 days')", [TOP_LINE, accountant]);
      await s.as(owner);
      const link = (await s.query<{ r: { id: string } }>("select public.portal_tracking_create($1, 7) r", [order.id])).rows[0].r.id;
      await makeReadOnly(s, TOP_LINE);
      await s.as(owner);
      await path(s, "/rpc/portal_revoke");
      await s.query("select public.portal_revoke($1)", [acct]);
      await path(s, "/rpc/portal_tracking_revoke");
      await s.query("select public.portal_tracking_revoke($1)", [link]);
      await path(s, "/rpc/accountant_set_access");
      // Extending is refused; ending now works.
      expect((await pgError(s.query("select public.accountant_set_access($1, $2::date, false, false)", [accountant, today]))).code).toBe("42501");
      await s.query("select public.accountant_set_access($1, null, false, true)", [accountant]);
      await s.asAdmin();
      expect((await s.query("select status from public.portal_accounts where id = $1", [acct])).rows[0].status).toBe("revoked");
      expect((await s.query("select revoked_at is not null r from public.portal_tracking_links where id = $1", [link])).rows[0].r).toBe(true);
      expect((await s.query("select access_ends_at <= now() r from public.company_memberships where company_id = $1 and user_id = $2", [TOP_LINE, accountant])).rows[0].r).toBe(true);
      // Giving access back, or changing anything else on those rows, is refused by the guard itself (row-level
      // security already hides these tables from direct writes: the owner's identity is kept, RLS is bypassed here).
      await s.asAdmin();
      await s.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: owner, role: "authenticated", aal: "aal2" })]);
      await path(s, "/portal_accounts");
      expect((await pgError(s.query("update public.portal_accounts set status = 'active', revoked_at = null where id = $1", [acct]))).code).toBe("42501");
      expect((await pgError(s.query("update public.portal_tracking_links set expires_at = now() + interval '90 days' where id = $1", [link]))).code).toBe("42501");
    });
  });

  it("taking work off and talking stay open: unassign, cancel a load, messages; a new assignment is refused", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const dispatcher = await s.createUser("dispatcher");
      const driverUser = await s.createUser("driver");
      const today = await businessToday(s);
      const f = await fleet(s, owner, today);
      const order = await scheduledOrder(s, owner, today);
      const l1 = await planLoad(s, order.id, today, "07:00", "09:00", { planned_quantity: "22", unit_code: "ton" });
      const l2 = await planLoad(s, order.id, today, "10:00", "12:00", { planned_quantity: "22", unit_code: "ton" });
      const l3 = await planLoad(s, order.id, today, "13:00", "15:00", { planned_quantity: "22", unit_code: "ton" });
      await s.as(dispatcher);
      const a1 = await assign(s, l1.load_id, f.t1, null, f.d1);
      await s.as(owner);
      const dm = (await s.query<{ id: string }>("select public.comm_open_direct($1) as id", [driverUser])).rows[0].id;
      await makeReadOnly(s, TOP_LINE);

      await s.as(dispatcher);
      await path(s, "/rpc/cancel_assignment");
      await s.query("select public.cancel_assignment($1, 'Truck broke down (test)')", [a1]);
      await path(s, "/rpc/cancel_order_load");
      await s.query("select public.cancel_order_load($1, 'Customer called off (test)')", [l2.load_id]);
      await path(s, "/rpc/assign_load");
      expect((await pgError(s.query("select public.assign_load($1, $2, null, $3, '', null)", [l3.load_id, f.t2, f.d2]))).code).toBe("42501");
      await s.as(owner);
      await path(s, "/rpc/comm_send_files");
      await s.query("select public.comm_send_files($1, 'Stay safe out there (test)', null, null, '{}'::uuid[])", [dm]);
      await s.as(driverUser);
      await path(s, "/rpc/comm_mark_read");
      await s.query("select public.comm_mark_read($1)", [dm]);
      await s.asAdmin();
      expect((await s.query("select private.billing_open_path('/rpc/comm_alert_acknowledge') a, private.billing_open_path('/rpc/comm_alert_resolve') b, private.billing_open_path('/rpc/assign_load') c")).rows[0])
        .toEqual({ a: "everyone", b: "everyone", c: null });
    });
  });

  it("is never applied to demo companies, free beta or never-bill companies; the service role always writes", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany(`RO Demo ${randomUUID().slice(0, 6)}`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      await makeReadOnly(s, demo, 40);
      expect((await s.query("select private.billing_read_only($1) r", [demo])).rows[0].r).toBe(false);
      const nb = await s.createCompany(`RO Never ${randomUUID().slice(0, 6)} (test)`);
      await makeReadOnly(s, nb, 40);
      expect((await s.query("select private.billing_read_only($1) r", [nb])).rows[0].r).toBe(true);
      await s.query("update private.company_billing set never_bill = true, never_bill_reason = 'Beta arrangement' where company_id = $1", [nb]);
      expect((await s.query("select private.billing_read_only($1) r", [nb])).rows[0].r).toBe(false);
      // No signed-in person (cron, webhook): writes go through even while read-only.
      await makeReadOnly(s, TOP_LINE);
      await s.query("set local role service_role");
      await s.query("update public.company_settings set updated_at = now() where company_id = $1", [TOP_LINE]);
      await s.asAdmin();
    });
  });
});
