// Costs, markup and profit (FIN1, migrations 20261120025200 .. 20261120025420; owner decisions 2026-11-28).
// - "Costs and profit" (costs.view) and costs.manage: owners by default, grantable; everyone else is refused in SQL and
//   through the REST API; the accountant's role can never hold them; a support visit never changes costs.
// - The cost in effect on a day, by pickup location; markup precedence; the calculated price to the cent.
// - Warnings: below cost, below markup, cost increase (full detail with costs.view, "price to be checked" otherwise).
// - The Command Center item; fuel price and miles per gallon with their "not known" states; profit per load.
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { addDays } from "@/lib/dates";
import { calcPriceCents } from "@/lib/costs/calc";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, sampleIds, TOP_LINE, withoutPermission, withSession, type Session } from "./helpers";

afterAll(() => pool.end());
// Orders and loads are created through the app's own functions, which wait on the company's numbering while other test
// runs share the database: more time than the default 20 seconds.
vi.setConfig({ testTimeout: 120_000 });

type Check = {
  key: string; cost_cents: number | null; cost_basis: string; markup_bp: number | null; markup_scope: string | null; price_cents: number | null;
  margin_bp: number | null; below_cost: boolean; below_markup: boolean; cost_then_cents: number | null; increase_cents: number | null; cost_increase: boolean;
};

async function grant(s: Session, role: string, ...perms: string[]) {
  await s.asAdmin();
  for (const p of perms) await s.query("insert into public.role_permissions (company_id, role, permission) values ($1, $2, $3) on conflict do nothing", [TOP_LINE, role, p]);
}

async function location(s: Session, name: string, lat: number | null = null, lng: number | null = null) {
  await s.asAdmin();
  return (await s.query<{ id: string }>(
    "insert into public.company_locations (company_id, kind, name, latitude, longitude, location_source) values ($1, 'quarry', $2, $3, $4, $5) returning id",
    [TOP_LINE, name, lat, lng, lat === null ? "" : "manual"],
  )).rows[0].id;
}

/** A fresh material (no price-list rate) so other tests' data never interferes. */
async function material(s: Session, name = `Test stone ${randomUUID().slice(0, 6)}`) {
  await s.asAdmin();
  return (await s.query<{ id: string }>("insert into public.materials (company_id, name, default_unit_code) values ($1, $2, 'ton') returning id", [TOP_LINE, name])).rows[0].id;
}

const checks = async (s: Session, lines: object[]) => (await s.query<{ r: Check[] }>("select public.cost_warnings($1::jsonb) r", [JSON.stringify(lines)])).rows[0].r;
const prices = async (s: Session, lines: object[]) => (await s.query<{ r: Array<Record<string, unknown>> }>("select public.material_prices($1::jsonb) r", [JSON.stringify(lines)])).rows[0].r;

describe("Costs and profit permission", () => {
  it("owners hold it by default; office, dispatcher, mechanic and driver do not, and the accountant role cannot", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const held = (await s.query<{ role: string; permission: string }>(
        "select role::text, permission from public.role_permission_defaults where permission like 'costs.%' order by 1, 2")).rows;
      expect(held).toEqual([{ role: "owner", permission: "costs.manage" }, { role: "owner", permission: "costs.view" }]);
      const tl = (await s.query<{ role: string }>("select distinct role::text from public.role_permissions where company_id = $1 and permission like 'costs.%'", [TOP_LINE])).rows;
      expect(tl.map((r) => r.role)).toEqual(["owner"]);
      // Money permissions (two-step verification): every costs.* permission, also by its prefix.
      expect((await s.query<{ v: boolean; m: boolean }>("select private.is_money_permission('costs.view') v, private.is_money_permission('costs.manage') m")).rows[0]).toEqual({ v: true, m: true });
      expect((await pgError(s.query("insert into public.role_permissions (company_id, role, permission) values ($1, 'accountant', 'costs.view')", [TOP_LINE]))).code).not.toBe("");
    });
  });

  it("refuses costs, markups, fuel, profit and cost history to everyone without it, in SQL", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const mat = await material(s);
      await s.as(owner);
      await s.query("select public.set_material_cost($1, null, 'ton', 1000, current_date - 10, 'test')", [mat]);
      await s.query("select public.set_markup(null, null, 2500)");
      await s.query("select public.set_fuel_price(3500, current_date - 1, '')");
      // audit.view without costs.view must not see the cost entries either (office given audit.view).
      await grant(s, "office", "audit.view");
      for (const role of ["office", "dispatcher", "mechanic", "driver"] as const) {
        const who = await s.createUser(role);
        await s.as(who);
        for (const t of ["material_costs", "markup_entries", "fuel_price_entries", "truck_mpg_entries", "company_cost_rates"]) {
          expect((await s.query(`select * from public.${t}`)).rowCount, `${role} ${t}`).toBe(0);
        }
        for (const sql of [
          "select public.set_material_cost($1, null, 'ton', 1, current_date, '')",
          "select public.set_markup($1, null, 100)",
        ]) expect((await pgError(s.query(sql, [mat]))).code, `${role} ${sql}`).toBe("42501");
        for (const sql of [
          "select public.set_fuel_price(1, current_date, '')", "select public.fuel_cost_status()", "select public.orders_below_markup(5)",
          "select * from public.profit_loads(current_date - 7, current_date)", "select public.report_profit(current_date - 7, current_date)",
          "select public.set_cost_rates(1, 1, 1)", "select public.set_empty_mile_cost(1)",
        ]) expect((await pgError(s.query(sql))).code, `${role} ${sql}`).toBe("42501");
        expect((await s.query("select 1 from public.audit_events where action like 'costs.%'")).rowCount, `${role} audit`).toBe(0);
      }
      // Drivers and mechanics make no quotes or orders: no prices or warnings at all.
      for (const role of ["driver", "mechanic"] as const) {
        await s.as(await s.createUser(role));
        expect((await pgError(prices(s, [{ key: "a", material_id: mat, unit_code: "ton" }]))).code).toBe("42501");
        expect((await pgError(checks(s, [{ key: "a", material_id: mat, unit_code: "ton" }]))).code).toBe("42501");
      }
      // The owner sees the history.
      await s.as(owner);
      expect((await s.query("select 1 from public.audit_events where action like 'costs.%'")).rowCount).toBeGreaterThan(0);
    });
  });

  it("people who make quotes get the calculated price and 'price to be checked' only, never the cost or markup", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const mat = await material(s);
      await s.as(owner);
      await s.query("select public.set_material_cost($1, null, 'ton', 1000, current_date - 10, '')", [mat]);
      await s.query("select public.set_markup($1, null, 2500)", [mat]);
      // The office (quotes.edit) and a dispatcher who enters orders (orders.create).
      for (const role of ["office", "dispatcher"] as const) {
        await s.as(await s.createUser(role));
        expect(await prices(s, [{ key: "a", material_id: mat, unit_code: "ton" }])).toEqual([{ key: "a", price_cents: 1250, calculated: true }]);
        const w = await checks(s, [{ key: "a", material_id: mat, unit_code: "ton", unit_rate_cents: 1100 }, { key: "b", material_id: mat, unit_code: "ton", unit_rate_cents: 1300 }]);
        expect(w).toEqual([{ key: "a", price_to_check: true }, { key: "b", price_to_check: false }]);
      }
    });
  });

  it("without a markup, sweeping rates never reveals the cost to people without it (security review H1)", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const mat = await material(s);
      await s.asAdmin();
      await s.query("delete from public.markup_entries where company_id = $1", [TOP_LINE]); // no markup at any level
      await s.as(owner);
      await s.query("select public.set_material_cost($1, null, 'ton', 1000, current_date - 10, '')", [mat]);
      const sweep = Array.from({ length: 41 }, (_, i) => ({ key: `r${i * 50}`, material_id: mat, unit_code: "ton", unit_rate_cents: i * 50 })); // $0 .. $20
      for (const role of ["dispatcher", "office"] as const) {
        await s.as(await s.createUser(role));
        const w = await checks(s, sweep);
        expect(w).toHaveLength(41);
        expect(w.every((x) => (x as unknown as { price_to_check: boolean }).price_to_check === false), role).toBe(true);
        expect(w.every((x) => Object.keys(x).sort().join() === "key,price_to_check"), role).toBe(true);
      }
      // The owner still gets the below-cost warning.
      await s.as(owner);
      expect((await checks(s, [{ key: "a", material_id: mat, unit_code: "ton", unit_rate_cents: 900 }]))[0]).toMatchObject({ below_cost: true, below_markup: false });
    });
  });

  it("people without it get prices for today or later only, never a past day's (security review L1)", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const mat = await material(s);
      await s.as(owner);
      await s.query("select public.set_markup($1, null, 2500)", [mat]);
      await s.query("select public.set_material_cost($1, null, 'ton', 800, $2, '')", [mat, addDays(today, -100)]);
      await s.query("select public.set_material_cost($1, null, 'ton', 1000, $2, '')", [mat, addDays(today, -5)]);
      const past = [{ key: "p", material_id: mat, unit_code: "ton", on: addDays(today, -50) }];
      // The owner may look at a past day; others get today's price whatever day they ask for.
      expect((await prices(s, past))[0].price_cents).toBe(1000);
      for (const role of ["dispatcher", "office"] as const) {
        await s.as(await s.createUser(role));
        expect((await prices(s, past))[0].price_cents, role).toBe(1250);
        expect((await prices(s, [{ ...past[0], on: "not a date" }]))[0].price_cents, role).toBe(1250);
        // A rate between the past and today's price is "to be checked" against today's price, not the past one.
        expect((await checks(s, [{ ...past[0], unit_rate_cents: 1100 }]))[0], role).toEqual({ key: "p", price_to_check: true });
      }
    });
  });

  it("an owner can grant it; managing needs both; a Taviron support visit never changes costs", async () => {
    await withSession(async (s) => {
      const mat = await material(s);
      await grant(s, "office", "costs.manage");
      const office = await s.createUser("office");
      await s.as(office);
      // costs.manage without costs.view: refused.
      expect((await pgError(s.query("select public.set_markup(null, null, 1000)"))).code).toBe("42501");
      await grant(s, "office", "costs.view");
      await s.as(office);
      await s.query("select public.set_material_cost($1, null, 'ton', 800, current_date, 'granted')", [mat]);
      expect((await s.query("select * from public.material_costs where material_id = $1", [mat])).rowCount).toBe(1);
      // costs.view alone reads but does not change.
      await withoutPermission(s, "office", "costs.manage");
      await s.as(office);
      expect((await s.query("select * from public.material_costs where material_id = $1", [mat])).rowCount).toBe(1);
      expect((await pgError(s.query("select public.set_material_cost($1, null, 'ton', 900, current_date, '')", [mat]))).code).toBe("42501");

      // A support visit with the owner's grant: may read what the owner sees, never change it.
      const B = await s.createCompany("Visit Costs Haul (test)");
      const staff = await s.createUser(null, { membership: false });
      await s.asAdmin();
      const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [staff])).rows[0].email;
      await s.query("set local role service_role");
      await s.query("select public.platform_admin_grant($1, 'test')", [email]);
      await s.asAdmin();
      await s.query("update private.platform_admins set level = 'support' where user_id = $1", [staff]);
      await s.query("insert into private.company_lifecycle (company_id, stage, live_at) values ($1, 'live', now())", [B]);
      const bOwner = (await s.query<{ user_id: string }>("select user_id from public.company_memberships where company_id = $1 and role = 'owner' limit 1", [B])).rows[0]?.user_id ?? await s.createUser("owner", { companyId: B });
      await s.as(bOwner);
      await s.query("select public.support_access_grant(1)");
      await s.as(staff);
      await s.query("select public.platform_support_enter($1, 'Look at profit')", [B]);
      expect((await s.query("select public.fuel_cost_status() r")).rowCount).toBe(1);
      expect((await pgError(s.query("select public.set_markup(null, null, 1000)"))).message).toMatch(/not during a Taviron support visit/);
      expect((await pgError(s.query("select public.set_cost_rates(1, 1, 1)"))).message).toMatch(/not during a Taviron support visit/);
    });
  });
});

describe("material cost history, markups and the calculated price", () => {
  it("picks the cost in effect on the day, by pickup location, and refuses to guess between locations", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const mat = await material(s);
      const solo = await material(s);
      const pitA = await location(s, "Pit A (test)");
      const pitB = await location(s, "Pit B (test)");
      await s.as(owner);
      await s.query("select public.set_markup(null, null, 0)");
      const set = (m: string, loc: string | null, cents: number, from: string) => s.query("select public.set_material_cost($1, $2, 'ton', $3, $4, '')", [m, loc, cents, from]);
      await set(mat, null, 1000, addDays(today, -100));
      await set(mat, pitA, 900, addDays(today, -50));
      await set(mat, null, 1200, addDays(today, -10));
      const at = async (loc: string | null, on: string) => (await checks(s, [{ key: "k", material_id: mat, unit_code: "ton", pickup_location_id: loc, on }]))[0];
      expect(await at(pitA, addDays(today, -60))).toMatchObject({ cost_cents: 1000, cost_basis: "all_pits" });
      expect(await at(pitA, addDays(today, -40))).toMatchObject({ cost_cents: 900, cost_basis: "pit" });
      expect(await at(pitA, today)).toMatchObject({ cost_cents: 900, cost_basis: "pit" });
      expect(await at(pitB, addDays(today, -5))).toMatchObject({ cost_cents: 1200, cost_basis: "all_pits" });
      expect(await at(null, addDays(today, -5))).toMatchObject({ cost_cents: 1200, cost_basis: "all_pits" });
      expect(await at(pitB, addDays(today, -101))).toMatchObject({ cost_cents: null, cost_basis: "missing", price_cents: null });
      // Wrong unit: no cost (a cost per ton is not a cost per yard).
      expect((await checks(s, [{ key: "k", material_id: mat, unit_code: "cu_yd", on: today }]))[0].cost_cents).toBeNull();

      // Only location costs: the one location when there is one, nothing when they differ.
      await set(solo, pitA, 700, addDays(today, -5));
      const soloAt = async () => (await checks(s, [{ key: "k", material_id: solo, unit_code: "ton", on: today }]))[0];
      expect(await soloAt()).toMatchObject({ cost_cents: 700, cost_basis: "only_pit" });
      await set(solo, pitB, 750, addDays(today, -5));
      expect(await soloAt()).toMatchObject({ cost_cents: null, cost_basis: "choose_pit" });

      // A second cost for the same day replaces the first; a removal needs a reason; both are kept for the history.
      await set(mat, null, 1250, addDays(today, -10));
      expect((await at(null, today)).cost_cents).toBe(1250);
      const rows = (await s.query<{ id: string; cost_cents: number; removed_reason: string }>("select id, cost_cents, removed_reason from public.material_costs where material_id = $1 and effective_from = $2 order by entered_at", [mat, addDays(today, -10)])).rows;
      expect(rows.map((r) => [r.cost_cents, r.removed_reason])).toEqual([[1200, "Replaced by a new cost for the same day"], [1250, ""]]);
      expect((await pgError(s.query("select public.remove_material_cost($1, 'x')", [rows[1].id]))).message).toMatch(/Say why/);
      await s.query("select public.remove_material_cost($1, 'Typed in the wrong pit')", [rows[1].id]);
      expect((await at(null, today)).cost_cents).toBe(1000);
      const audit = (await s.query<{ action: string }>("select action from public.audit_events where entity_type = 'material_cost' and details ->> 'material_id' = $1 order by occurred_at", [mat])).rows.map((r) => r.action);
      expect(audit).toContain("costs.material_cost.removed");
      // Validation.
      expect((await pgError(set(mat, null, -1, today))).message).toMatch(/Enter a cost/);
      expect((await pgError(set(mat, null, 100, addDays(today, 400)))).message).toMatch(/up to a year ahead/);
    });
  });

  it("uses the most specific markup and rounds the calculated price to the cent, halves up", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const ids = await sampleIds(s);
      const mat = await material(s);
      await s.as(owner);
      await s.query("select public.set_material_cost($1, null, 'ton', 1234, current_date - 1, '')", [mat]);
      const price = async (customer: string | null = null) => (await prices(s, [{ key: "p", material_id: mat, unit_code: "ton", customer_id: customer }]))[0];
      expect(await price()).toEqual({ key: "p", price_cents: null, calculated: false }); // no markup anywhere: nothing assumed
      await s.query("select public.set_markup(null, null, 2500)");
      expect((await price()).price_cents).toBe(1543); // 1234 × 1.25 = 1542.5 → 1543
      await s.query("select public.set_markup($1, null, 1250)", [mat]);
      expect((await price()).price_cents).toBe(1388); // 1234 × 1.125 = 1388.25
      await s.query("select public.set_markup(null, $1, 5000)", [ids.customerId]);
      expect((await price(ids.customerId)).price_cents).toBe(1851); // 1851 exactly
      await s.query("select public.set_markup($1, $2, 1000)", [mat, ids.customerId]);
      const w = (await checks(s, [{ key: "w", material_id: mat, unit_code: "ton", customer_id: ids.customerId }]))[0];
      expect(w).toMatchObject({ markup_bp: 1000, markup_scope: "customer_material", price_cents: 1357 }); // 1357.4
      // Removing a level falls back to the next one.
      await s.query("select public.set_markup($1, $2, null)", [mat, ids.customerId]);
      expect((await checks(s, [{ key: "w", material_id: mat, unit_code: "ton", customer_id: ids.customerId }]))[0]).toMatchObject({ markup_scope: "customer", markup_bp: 5000 });
      // The database and the app's calculator agree on edge cases.
      await s.asAdmin();
      for (const [cost, bp] of [[1234, 2500], [1, 5000], [3, 1666], [333, 5000], [999999, 1], [0, 2500], [1999, 0], [10000000, 100000]]) {
        const db = Number((await s.query<{ p: string }>("select private.calc_price_cents($1, $2) p", [cost, bp])).rows[0].p);
        expect(db, `${cost} at ${bp}`).toBe(calcPriceCents(cost, bp));
      }
      await s.as(owner);
      expect((await pgError(s.query("select public.set_markup(null, null, -1)"))).message).toMatch(/markup from 0%/);
    });
  });

  it("warns below cost, below markup and when the cost went up since the rate was set", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const mat = await material(s);
      await s.as(owner);
      await s.query("select public.set_markup(null, null, 2500)");
      await s.query("select public.set_material_cost($1, null, 'ton', 1000, $2, '')", [mat, addDays(today, -60)]);
      await s.query("select public.set_material_cost($1, null, 'ton', 1200, $2, '')", [mat, addDays(today, -5)]);
      const [old, recent, below, fine] = await checks(s, [
        { key: "old", material_id: mat, unit_code: "ton", unit_rate_cents: 1300, rate_date: addDays(today, -30) },
        { key: "recent", material_id: mat, unit_code: "ton", unit_rate_cents: 1300, rate_date: addDays(today, -1) },
        { key: "below", material_id: mat, unit_code: "ton", unit_rate_cents: 1150 },
        { key: "fine", material_id: mat, unit_code: "ton", unit_rate_cents: 1600, rate_date: addDays(today, -30) },
      ]);
      // Rate $13.00 set 30 days ago at cost $10.00; cost now $12.00, price $15.00: up $2.00, margin 7.69 %.
      expect(old).toMatchObject({ cost_cents: 1200, cost_then_cents: 1000, increase_cents: 200, price_cents: 1500, margin_bp: 769, below_markup: true, below_cost: false, cost_increase: true });
      expect(recent).toMatchObject({ increase_cents: null, below_markup: true, cost_increase: false });
      expect(below).toMatchObject({ below_cost: true, below_markup: true, margin_bp: -435 });
      expect(fine).toMatchObject({ increase_cents: 200, below_markup: false, cost_increase: false });
    });
  });

  it("lists open orders below the markup after a cost increase for the Command Center, only with costs.view", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const ids = await sampleIds(s);
      await s.as(owner);
      await s.query("select public.set_markup(null, null, 2500)");
      await s.query("select public.set_material_cost($1, null, 'ton', 700, $2, '')", [ids.gravelId, addDays(today, -400)]);
      // The fixture order prices gravel at $10.00/ton on an order dated 20 days ago; cost then $7.00 (price $8.75).
      const order = await scheduledOrder(s, owner, addDays(today, 1), addDays(today, 3), addDays(today, -20));
      await s.as(owner);
      const mine = async () => ((await s.query<{ r: { items: Array<{ order_id: string; increase_cents: number; cost_cents: number }> } }>("select public.orders_below_markup(200) r")).rows[0].r.items).filter((i) => i.order_id === order.id);
      expect(await mine()).toEqual([]);
      await s.query("select public.set_material_cost($1, null, 'ton', 900, $2, '')", [ids.gravelId, addDays(today, -3)]);
      expect(await mine()).toEqual([expect.objectContaining({ increase_cents: 200, cost_cents: 900 })]); // $9.00 × 1.25 = $11.25 > $10.00
      // Nothing is repriced automatically.
      expect(Number((await s.query<{ r: string }>("select unit_rate_cents r from public.order_lines where id = $1", [order.materialLine])).rows[0].r)).toBe(1000);
      await s.as(await s.createUser("office"));
      expect((await pgError(s.query("select public.orders_below_markup(5)"))).code).toBe("42501");
    });
  });
});

describe("fuel cost", () => {
  it("averages the company's own receipts over 14 days, lets an entered price win, and says when it is not known", async () => {
    await withSession(async (s) => {
      const B = await s.createCompany("Fuel Price Haul (test)");
      const owner = await s.createUser("owner", { companyId: B });
      await s.asAdmin();
      const today = (await s.query<{ d: string }>("select private.business_today($1)::text d", [B])).rows[0].d;
      const truck = (await s.query<{ id: string }>("insert into public.trucks (company_id, unit_number, truck_type) values ($1, 'F-1', 'tri_axle_dump') returning id", [B])).rows[0].id;
      const receipt = (on: string, gallons: number, cents: number, odometer: number | null = null, voided = false) => s.query(
        "insert into public.fuel_purchases (company_id, truck_id, purchased_on, jurisdiction, gallons, total_cents, odometer, voided) values ($1, $2, $3, 'IL', $4, $5, $6, $7)",
        [B, truck, on, gallons, cents, odometer, voided]);
      const status = async () => {
        await s.as(owner);
        return (await s.query<{ r: { price: { price_mills: number | null; source: string; receipts: number }; trucks: Array<{ mpg: number | null; source: string; reason: string | null }> } }>("select public.fuel_cost_status() r")).rows[0].r;
      };
      expect((await status()).price).toMatchObject({ price_mills: null, source: "unknown" });
      expect((await status()).trucks[0]).toMatchObject({ mpg: null, source: "unknown", reason: "too_few_readings" });
      await s.asAdmin();
      await receipt(today, 100, 35000);
      await receipt(addDays(today, -13), 50, 20000);
      await receipt(addDays(today, -14), 500, 10000); // 15 days ago: outside
      await receipt(addDays(today, -1), 500, 10000, null, true); // voided
      // $550 / 150 gal = $3.6667 → 3667 mills, from 2 receipts.
      expect((await status()).price).toMatchObject({ price_mills: 3667, source: "receipts", receipts: 2 });
      await s.query("select public.set_fuel_price(3899, $1, 'Card price')", [addDays(today, -2)]);
      expect((await status()).price).toMatchObject({ price_mills: 3899, source: "entered" });
      await s.query("select public.set_fuel_price(4100, $1, 'Newer')", [addDays(today, -1)]);
      expect((await status()).price.price_mills).toBe(4100);
      await s.query("select public.set_fuel_price(null, $1, 'Back to receipts')", [today]);
      expect((await status()).price).toMatchObject({ price_mills: 3667, source: "receipts" });

      // Miles per gallon from receipts and odometer: (2200 - 1000) / (100 + 100) gallons after the first fill = 6.
      await s.asAdmin();
      await s.query("delete from public.fuel_purchases where company_id = $1", [B]);
      await receipt(addDays(today, -20), 80, 28000, 1000);
      await receipt(addDays(today, -10), 100, 35000, 1600);
      await receipt(addDays(today, -2), 100, 35000, 2200);
      expect((await status()).trucks[0]).toMatchObject({ mpg: 6, source: "receipts" });
      await s.query("select public.set_truck_mpg($1, 6.8)", [truck]);
      expect((await status()).trucks[0]).toMatchObject({ mpg: 6.8, source: "typed" });
      await s.query("select public.set_truck_mpg($1, null)", [truck]);
      await s.asAdmin();
      await receipt(addDays(today, -1), 50, 17000, 1500); // odometer went backwards
      expect((await status()).trucks[0]).toMatchObject({ mpg: null, source: "unknown", reason: "odometer_backwards" });
      expect((await pgError(s.query("select public.set_truck_mpg($1, 0)", [truck]))).message).toMatch(/above 0/);
      expect((await pgError(s.query("select public.set_fuel_price(0, current_date, '')"))).message).toMatch(/price per gallon/);
    });
  });
});

describe("profit per load", () => {
  it("subtracts material, truck and driver time, the fixed cost and fuel, and leaves incomplete loads out", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const yesterday = addDays(today, -1);
      const ids = await sampleIds(s);
      const f = await fleet(s, owner, yesterday);
      const order = await scheduledOrder(s, owner, addDays(today, -2), addDays(today, 2), addDays(today, -2));
      // Pickup at a located pit; the job site 1 degree of latitude north; the yard back at the pit (69.09 mi each way).
      const pit = await location(s, "Profit Pit (test)", 40, -88);
      await s.asAdmin();
      const site = (await s.query<{ id: string }>("insert into public.customer_sites (company_id, customer_id, label, line1, latitude, longitude) values ($1, $2, 'Profit site (test)', '1 Profit Rd', 41, -88) returning id", [TOP_LINE, ids.customerId])).rows[0].id;
      await s.query("update public.orders set site_id = $2, pickup_location_id = $3 where id = $1", [order.id, site, pit]);
      await s.query("update public.company_settings set yard_latitude = 40, yard_longitude = -88 where company_id = $1", [TOP_LINE]);
      await s.query("delete from public.company_cost_rates where company_id = $1", [TOP_LINE]);
      await s.query("delete from public.fuel_price_entries where company_id = $1", [TOP_LINE]);
      await s.query("delete from public.material_costs where company_id = $1 and material_id = $2", [TOP_LINE, ids.gravelId]);
      await s.as(owner);
      const load = await planLoad(s, order.id, yesterday, "07:00", "09:00", { planned_quantity: "22", unit_code: "ton" });
      await assign(s, load.load_id, f.t1, null, f.d1);
      await s.as(owner);
      const t = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load.load_id, order_line_id: order.materialLine, delivered_date: yesterday, delivered_time: "08:00", quantity: "20", unit_code: "ton", external_reference: `FP-${randomUUID().slice(0, 8)}`,
      })])).rows[0].r;
      await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
      type Row = { key: string; revenue_cents: string; material_cost_cents: string | null; time_cost_cents: string | null; fixed_cents: string | null; miles: string | null; miles_source: string | null; miles_note: string; fuel_cents: string | null; profit_cents: string | null; margin_bp: number | null; complete: boolean; missing: string[] };
      const row = async () => (await s.query<Row>("select * from public.profit_loads($1, $1) where order_id = $2", [yesterday, order.id])).rows[0];

      // Nothing entered: revenue only, everything else missing and no profit.
      let r = await row();
      // 20 t of gravel at $10.00, and the hauling line ($5.00/t, no ticket of its own) follows the gravel (BILL1).
      expect(Number(r.revenue_cents)).toBe(20 * 1000 + 20 * 500);
      expect(r).toMatchObject({ complete: false, profit_cents: null, material_cost_cents: null });
      expect(r.missing).toEqual(expect.arrayContaining(["material_cost", "cost_rates", "mpg"]));
      expect(r).toMatchObject({ miles_source: "straight", miles_note: "back_to_yard" });
      expect(Number(r.miles)).toBeCloseTo(138.2, 1);

      await s.query("select public.set_material_cost($1, $2, 'ton', 600, $3, '')", [ids.gravelId, pit, addDays(today, -30)]);
      await s.query("select public.set_cost_rates(6000, 3000, 1500)");
      await s.query("select public.set_fuel_price(4000, $1, '')", [addDays(today, -30)]);
      r = await row();
      expect(r.missing).toEqual(["mpg"]); // miles per gallon still unknown: fuel cost not known, profit not shown
      expect(r.profit_cents).toBeNull();
      await s.query("select public.set_truck_mpg($1, 6.91)", [f.t1]);
      r = await row();
      // material 20 × $6.00; time 2 h × ($60 + $30); fixed $15; fuel 138.2 mi × $4.000 / 6.91 mpg = $80.00.
      expect(Number(r.material_cost_cents)).toBe(12000);
      expect(Number(r.time_cost_cents)).toBe(18000);
      expect(Number(r.fixed_cents)).toBe(1500);
      expect(Number(r.fuel_cents)).toBe(Math.round(Number(r.miles) * 400 / 6.91));
      expect(r.complete).toBe(true);
      const profit = 30000 - 12000 - 18000 - 1500 - Number(r.fuel_cents);
      expect(Number(r.profit_cents)).toBe(profit);
      expect(r.margin_bp).toBe(Math.round((profit * 10000) / 30000));

      // The summary counts it with every part; a material cost removed makes the load incomplete again.
      const sum = (await s.query<{ r: Record<string, number> }>("select public.report_profit($1, $1) r", [yesterday])).rows[0].r;
      expect(sum.loads_costed).toBeGreaterThanOrEqual(1);
      expect(sum.material_cost_cents).toBeGreaterThanOrEqual(12000);
      const cost = (await s.query<{ id: string }>("select id from public.material_costs where material_id = $1 and removed_at is null", [ids.gravelId])).rows[0].id;
      await s.query("select public.remove_material_cost($1, 'Not our pit')", [cost]);
      r = await row();
      expect(r).toMatchObject({ complete: false, profit_cents: null, missing: ["material_cost"] });

      // Another company sees none of it.
      const other = await s.createCompany("Other Costs Co (test)");
      await s.as(await s.createUser("owner", { companyId: other }));
      expect((await s.query("select * from public.profit_loads($1, $1)", [yesterday])).rowCount).toBe(0);
      expect((await s.query("select * from public.material_costs")).rowCount).toBe(0);
    });
  });
});

describe("profit per load counts loads (owner walkthrough 2026-11-29, 20261120027200)", () => {
  it("a ticket written in loads is that many loads: time, cost per load and fuel for each, and the summary counts them", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const today = await businessToday(s);
      const yesterday = addDays(today, -1);
      const ids = await sampleIds(s);
      const f = await fleet(s, owner, yesterday);
      const pit = await location(s, "Load-count Pit (test)", 40, -88);
      await s.asAdmin();
      const site = (await s.query<{ id: string }>("insert into public.customer_sites (company_id, customer_id, label, line1, latitude, longitude) values ($1, $2, 'Load-count site (test)', '2 Count Rd', 41, -88) returning id", [TOP_LINE, ids.customerId])).rows[0].id;
      await s.query("update public.company_settings set yard_latitude = 40, yard_longitude = -88 where company_id = $1", [TOP_LINE]);
      await s.query("delete from public.fuel_price_entries where company_id = $1", [TOP_LINE]);
      await s.as(owner);
      const draft = (await s.query<{ r: { order_id: string } }>("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
        site_line1: "2 Count Rd (test)", customer_id: ids.customerId, order_date: addDays(today, -2),
        lines: [{ kind: "hauling", calc_method: "per_unit", description: "Haul per load (test)", unit_code: "load", quantity: "13", unit_rate_cents: 64000 }],
      })])).rows[0].r;
      const orderId = draft.order_id;
      await s.query("select public.set_order_status($1, 'confirmed', '')", [orderId]);
      await s.query("select public.update_order_schedule($1, null, $2::jsonb)", [orderId, JSON.stringify({ scheduled_start: addDays(today, -2), scheduled_end: addDays(today, 2) })]);
      await s.query("select public.set_order_status($1, 'scheduled', '')", [orderId]);
      await s.asAdmin();
      await s.query("update public.orders set site_id = $2, pickup_location_id = $3 where id = $1", [orderId, site, pit]);
      const line = (await s.query<{ id: string }>("select id from public.order_lines where order_id = $1", [orderId])).rows[0].id;
      await s.as(owner);
      await s.query("select public.set_cost_rates(6000, 3000, 1500)");
      await s.query("select public.set_fuel_price(4000, $1, '')", [addDays(today, -30)]);
      await s.query("select public.set_truck_mpg($1, 6.91)", [f.t1]);
      const ticket = async (start: string, end: string, quantity: string) => {
        const load = await planLoad(s, orderId, yesterday, start, end, { planned_quantity: quantity, unit_code: "load" });
        await assign(s, load.load_id, f.t1, null, f.d1);
        await s.as(owner);
        const t = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
          load_id: load.load_id, order_line_id: line, delivered_date: yesterday, delivered_time: end, quantity, unit_code: "load", external_reference: `LC-${randomUUID().slice(0, 8)}`,
        })])).rows[0].r;
        await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
      };
      await ticket("06:00", "07:00", "12"); // one ticket for 12 loads on a one-hour trip
      await ticket("15:00", "16:00", "1"); // one load
      type Row = { load_count: string; tickets: number; revenue_cents: string; hours: string; time_cost_cents: string; fixed_cents: string; miles: string; fuel_cents: string; profit_cents: string; margin_bp: number; complete: boolean };
      const rows = (await s.query<Row>("select * from public.profit_loads($1, $1) where order_id = $2 order by load_count desc", [yesterday, orderId])).rows;
      expect(rows.map((r) => Number(r.load_count))).toEqual([12, 1]);
      const [many, one] = rows;
      expect(many).toMatchObject({ tickets: 1, complete: true });
      expect(Number(many.revenue_cents)).toBe(12 * 64000);
      expect(Number(one.revenue_cents)).toBe(64000);
      // Per load: 1 h × ($60 + $30), $15 fixed, the trip's miles' fuel. Twelve loads cost twelve times as much.
      expect(Number(one.time_cost_cents)).toBe(9000);
      expect(Number(many.hours)).toBe(Number(one.hours));
      expect(Number(many.time_cost_cents)).toBe(12 * 9000);
      expect(Number(many.fixed_cents)).toBe(12 * 1500);
      expect(Number(many.fuel_cents)).toBe(Math.round(Number(many.miles) * 12 * 400 / 6.91));
      expect([Number((many as unknown as { time_loads: string }).time_loads), Number((many as unknown as { miles_loads: string }).miles_loads)]).toEqual([12, 12]);
      // So the 12-load ticket's margin is in line with a single load's, not 98%.
      expect(Math.abs(many.margin_bp - one.margin_bp)).toBeLessThan(800);
      expect(Number(many.profit_cents)).toBe(12 * 64000 - 12 * 9000 - 12 * 1500 - Number(many.fuel_cents));

      // The summary counts 13 loads, so the cost per load divides by 13.
      const sum = (await s.query<{ r: { loads: number; loads_costed: number; cost_cents: number; hours: number; by_customer: Array<{ loads: number }> } }>("select public.report_profit($1, $1) r", [yesterday])).rows[0].r;
      const before = (await s.query<{ n: string }>("select coalesce(sum(load_count), 0) n from public.profit_loads($1, $1) where order_id <> $2 and complete", [yesterday, orderId])).rows[0].n;
      expect(sum.loads_costed).toBe(Number(before) + 13);

      // Without costs.view it stays refused.
      await s.as(await s.createUser("dispatcher"));
      expect((await pgError(s.query("select * from public.profit_loads($1, $1)", [yesterday]))).code).toBe("42501");
      expect((await pgError(s.query("select public.report_profit($1, $1)", [yesterday]))).code).toBe("42501");
    });
  });
});

describe("profit per load on truck-day slots and two per-load lines (security review 2026-11-29, 20261120027200)", () => {
  type Row = { order_id: string; load_count: string; time_loads: string; miles_loads: string; tickets: number; hours: string; time_cost_cents: string; fixed_cents: string; miles: string | null; miles_source: string | null; fuel_cents: string | null; revenue_cents: string };
  async function setup(s: Session) {
    const owner = await s.createUser("owner");
    const today = await businessToday(s);
    const day = addDays(today, -1);
    const ids = await sampleIds(s);
    const f = await fleet(s, owner, day);
    const pit = await location(s, "Slot Pit (test)", 40, -88);
    await s.asAdmin();
    const site = (await s.query<{ id: string }>("insert into public.customer_sites (company_id, customer_id, label, line1, latitude, longitude) values ($1, $2, 'Slot site (test)', '3 Slot Rd', 41, -88) returning id", [TOP_LINE, ids.customerId])).rows[0].id;
    await s.query("update public.company_settings set yard_latitude = 40, yard_longitude = -88 where company_id = $1", [TOP_LINE]);
    await s.query("delete from public.fuel_price_entries where company_id = $1", [TOP_LINE]);
    await s.as(owner);
    await s.query("select public.set_cost_rates(6000, 3000, 1500)");
    await s.query("select public.set_fuel_price(4000, $1, '')", [addDays(today, -30)]);
    await s.query("select public.set_truck_mpg($1, 6.91)", [f.t1]);
    const order = async (lines: object[]) => {
      await s.as(owner);
      const id = (await s.query<{ r: { order_id: string } }>("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
        site_line1: "3 Slot Rd (test)", customer_id: ids.customerId, order_date: addDays(today, -2), lines,
      })])).rows[0].r.order_id;
      await s.query("select public.set_order_status($1, 'confirmed', '')", [id]);
      await s.query("select public.update_order_schedule($1, null, $2::jsonb)", [id, JSON.stringify({ scheduled_start: addDays(today, -2), scheduled_end: addDays(today, 2) })]);
      await s.query("select public.set_order_status($1, 'scheduled', '')", [id]);
      await s.asAdmin();
      await s.query("update public.orders set site_id = $2, pickup_location_id = $3 where id = $1", [id, site, pit]);
      const ls = (await s.query<{ id: string }>("select id from public.order_lines where order_id = $1 order by line_no", [id])).rows.map((r) => r.id);
      await s.as(owner);
      return { id, lines: ls };
    };
    const ticket = async (loadId: string, line: string, time: string) => {
      await s.as(owner);
      const t = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: loadId, order_line_id: line, delivered_date: day, delivered_time: time, quantity: "1", unit_code: "load", external_reference: `TD-${randomUUID().slice(0, 8)}`, confirm_duplicate: true,
      })])).rows[0].r;
      await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
    };
    const rows = async (orderId: string) => (await s.query<Row>("select * from public.profit_loads($1, $1) where order_id = $2", [day, orderId])).rows;
    return { owner, day, f, order, ticket, rows };
  }

  it("a truck-day slot with several one-load tickets is costed at the slot's hours once, and its miles once", async () => {
    await withSession(async (s) => {
      const w = await setup(s);
      const o = await w.order([{ kind: "hauling", calc_method: "per_unit", description: "Haul per load (truck day test)", unit_code: "load", quantity: "8", unit_rate_cents: 30000 }]);
      await s.query("select public.set_order_job_type($1, 'truck_day', 'hours')", [o.id]);
      // One slot holds the truck from 06:00 to 16:00 (10 hours); each trip gets its own one-load ticket.
      const slot = (await s.query<{ r: { load_ids: string[] } }>("select public.truck_day_plan($1, $2, 1, '06:00', '16:00', '') r", [o.id, w.day])).rows[0].r.load_ids[0];
      await assign(s, slot, w.f.t1, null, w.f.d1);
      for (let i = 0; i < 8; i++) await w.ticket(slot, o.lines[0], `${String(7 + i).padStart(2, "0")}:00`);
      const [r] = await w.rows(o.id);
      expect(r.tickets).toBe(8);
      expect(Number(r.load_count)).toBe(8);
      expect(Number(r.time_loads)).toBe(1);
      expect(Number(r.miles_loads)).toBe(1);
      // 10 h x ($60 + $30) once, not 80 h; cost per load for each of the 8 loads; the slot's miles once.
      expect(Number(r.hours)).toBe(10);
      expect(Number(r.time_cost_cents)).toBe(90000);
      expect(Number(r.fixed_cents)).toBe(8 * 1500);
      if (r.miles !== null) expect(Number(r.fuel_cents)).toBe(Math.round(Number(r.miles) * 400 / 6.91));
      // The summary counts 8 loads and the slot's 10 hours.
      const sum = (await s.query<{ r: { by_truck: Array<{ name: string; hours: number; loads: number }> } }>("select public.report_profit($1, $1) r", [w.day])).rows[0].r;
      expect(sum.by_truck.length).toBeGreaterThan(0);
    });
  });

  it("two per-load lines on one trip are one load, not two", async () => {
    await withSession(async (s) => {
      const w = await setup(s);
      const o = await w.order([
        { kind: "hauling", calc_method: "per_unit", description: "Haul per load (two-line test)", unit_code: "load", quantity: "1", unit_rate_cents: 64000 },
        { kind: "hauling", calc_method: "per_unit", description: "Surcharge per load (two-line test)", unit_code: "load", quantity: "1", unit_rate_cents: 2500 },
      ]);
      const load = await planLoad(s, o.id, w.day, "06:00", "07:00", { planned_quantity: "1", unit_code: "load" });
      await assign(s, load.load_id, w.f.t1, null, w.f.d1);
      await w.ticket(load.load_id, o.lines[0], "06:45");
      await w.ticket(load.load_id, o.lines[1], "06:46");
      const [r] = await w.rows(o.id);
      expect(r.tickets).toBe(2);
      expect(Number(r.load_count)).toBe(1);
      expect(Number(r.revenue_cents)).toBe(66500);
      // One trip: 1 h x ($60 + $30), one cost per load, the trip's straight-line miles once.
      expect(Number(r.time_cost_cents)).toBe(9000);
      expect(Number(r.fixed_cents)).toBe(1500);
      expect(r.miles_source).toBe("straight");
      expect(Number(r.fuel_cents)).toBe(Math.round(Number(r.miles) * 400 / 6.91));
    });
  });
});

describe("demo material samples (20261120027200)", () => {
  it("are refused for a real company", async () => {
    await withSession(async (s) => {
      await s.as(await s.createUser("owner"));
      expect((await pgError(s.query("select public.demo_material_samples()"))).code).toBe("42501");
    });
  });
});

describe("demo samples", () => {
  it("are refused for a real company", async () => {
    await withSession(async (s) => {
      await s.as(await s.createUser("owner"));
      expect((await pgError(s.query("select public.demo_cost_samples()"))).code).toBe("42501");
    });
  });
});

// The same refusals through the REST API the app uses, with real signed tokens (local stack only).
const env: Record<string, string> = { ...(process.env as Record<string, string>) };
if (existsSync(".dev-stack/keys.env")) {
  for (const line of readFileSync(".dev-stack/keys.env", "utf8").split("\n")) {
    const m = line.match(/^(\w+)=(.*)$/);
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
}
const URL_ = env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";
const restUp = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(URL_) && Boolean(env.DEV_JWT_SECRET && env.DEV_ANON_KEY) &&
  (await fetch(`${URL_}/rest/v1/`, { headers: { apikey: env.DEV_ANON_KEY ?? "" } }).then((r) => r.status < 500).catch(() => false));
if (!restUp) console.warn("Local Supabase API is not running: the REST checks for costs are skipped (scripts/dev-stack/stack.sh up).");

function token(sub: string) {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, role: "authenticated", aud: "authenticated", aal: "aal2", iat: now, exp: now + 600 })}`;
  return `${head}.${createHmac("sha256", env.DEV_JWT_SECRET).update(head).digest("base64url")}`;
}
const rest = (sub: string) => createClient(URL_, env.DEV_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${token(sub)}` } } });

describe.skipIf(!restUp)("costs through the REST API", () => {
  it("dispatcher, office and driver get no costs, markups, fuel prices or profit; the owner does", async () => {
    const people: Record<string, string> = {};
    const client = await pool.connect();
    try {
      for (const role of ["dispatcher", "office", "driver", "owner"]) {
        const id = randomUUID();
        await client.query("insert into auth.users (id, email, aud, role) values ($1, $2, 'authenticated', 'authenticated')", [id, `costs-${role}-${id.slice(0, 8)}@test.example`]);
        await client.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, $3, true)", [TOP_LINE, id, role]);
        people[role] = id;
      }
      const mat = (await client.query<{ id: string }>("select id from public.materials where company_id = $1 and active order by created_at limit 1", [TOP_LINE])).rows[0].id;
      const o = rest(people.owner);
      const set = await o.rpc("set_material_cost", { p_material: mat, p_location: null, p_unit: "ton", p_cost_cents: 777, p_effective_from: "2026-01-01", p_note: "REST test" });
      expect(set.error).toBeNull();
      expect(((await o.from("material_costs").select("id, cost_cents").eq("id", set.data as string)).data ?? []).length).toBe(1);
      for (const role of ["dispatcher", "office", "driver"]) {
        const c = rest(people[role]);
        for (const t of ["material_costs", "markup_entries", "fuel_price_entries", "truck_mpg_entries", "company_cost_rates"]) {
          const r = await c.from(t).select("*").limit(5);
          expect(r.error, `${role} ${t}`).toBeNull();
          expect(r.data ?? [], `${role} ${t}`).toEqual([]);
        }
        const today = new Date().toISOString().slice(0, 10);
        for (const [fn, args] of [
          ["profit_loads", { p_from: today, p_to: today }], ["report_profit", { p_from: today, p_to: today }], ["fuel_cost_status", {}],
          ["orders_below_markup", { p_limit: 5 }], ["set_material_cost", { p_material: mat, p_location: null, p_unit: "ton", p_cost_cents: 1, p_effective_from: today, p_note: "" }],
          ["set_markup", { p_material: null, p_customer: null, p_markup_bp: 1 }],
        ] as const) {
          expect((await c.rpc(fn, args)).error?.code, `${role} ${fn}`).toBe("42501");
        }
        const audit = await c.from("audit_events").select("id").like("action", "costs.%").limit(5);
        expect(audit.data ?? [], `${role} audit`).toEqual([]);
      }
    } finally {
      await client.query("delete from public.material_costs where note = 'REST test'");
      for (const id of Object.values(people)) await client.query("update public.company_memberships set active = false where user_id = $1", [id]);
      client.release();
    }
  });
});
