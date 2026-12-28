// Delivery charge per mile from the dispatch base (DLV1, owner decisions 2026-12-28; migration 20261120027700).
// Charged per load: miles from the base (typed for the order, else the job site's town, else stored road miles) x the
// per-mile rate from the price lists (customer list, then standard). Round trip doubles the miles (company setting).
// No miles: "Miles missing" and no charge. Billing adds the charge for delivered loads once, at the amount shown; money
// only with sales money access; every company sees and changes only its own; demo samples only in a demo; reversible.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { assign, businessToday, fleet, planLoad } from "./fixtures";
import { pgError, pool, sampleIds, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const MIGRATION = "20261120027700_delivery_per_mile";
const FOLLOW_UP = "20261120027710_delivery_demo_road_miles";
const sql = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8").replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

type Facts = {
  status: string; next_step: string; miles_one_way: string | number | null; miles_source: string | null; trip: string;
  miles_per_load: string | number | null; rate_cents?: number | null; per_load_cents?: number | null; charge_cents?: number | null;
  loads_delivered: number; loads_charged: number; loads_to_charge: number; road_wanted: boolean; money_visible: boolean;
  charge_miles: string | number | null; base: { id: string; name: string } | null; town: { id: string } | null;
};

const facts = async (s: Session, order: string) => (await s.query<{ f: Facts }>("select public.order_delivery($1) as f", [order])).rows[0].f;

/** A scheduled order at a saved job site of the sample customer, with `loads` delivered yesterday (accepted tickets). */
async function deliveredOrder(s: Session, office: string, owner: string, loads: number, withSite = true) {
  const ids = await sampleIds(s);
  const today = await businessToday(s);
  const yesterday = addDays(today, -1);
  const f = await fleet(s, office, yesterday);
  let siteId: string | null = null;
  if (withSite) {
    siteId = (await s.query<{ id: string }>("insert into public.customer_sites (customer_id, label, line1, latitude, longitude) values ($1, 'Delivery test site', '5 Mile Rd (test)', 41.5, -87.4) returning id", [ids.customerId])).rows[0].id;
  }
  await s.as(owner);
  const r = (await s.query<{ r: { order_id: string } }>("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
    customer_id: ids.customerId, site_id: siteId, site_line1: "5 Mile Rd (test)", order_date: addDays(today, -2),
    lines: [{ kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "Gravel #53", unit_code: "ton", quantity: "40", unit_rate_cents: 1000 }],
  })])).rows[0].r;
  const id = r.order_id;
  await s.as(office);
  await s.query("select public.set_order_status($1, 'confirmed', '')", [id]);
  await s.query("select public.update_order_schedule($1, null, $2::jsonb)", [id, JSON.stringify({ scheduled_start: addDays(today, -2), scheduled_end: addDays(today, 2) })]);
  await s.query("select public.set_order_status($1, 'scheduled', '')", [id]);
  const line = (await s.query<{ id: string }>("select id from public.order_lines where order_id = $1 order by line_no limit 1", [id])).rows[0].id;
  const loadIds: string[] = [];
  for (let i = 0; i < loads; i++) {
    const load = await planLoad(s, id, yesterday, `0${7 + i}:00`, `0${7 + i}:45`, { planned_quantity: "20", unit_code: "ton" });
    await assign(s, load.load_id, i % 2 ? f.t2 : f.t1, null, i % 2 ? f.d2 : f.d1);
    await s.as(office);
    const t = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
      load_id: load.load_id, order_line_id: line, delivered_date: yesterday, delivered_time: `0${7 + i}:30`, quantity: "20", unit_code: "ton",
      external_reference: `SC-${randomUUID().slice(0, 8)}`,
    })])).rows[0].r;
    await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
    loadIds.push(load.load_id);
  }
  return { id, siteId, loadIds };
}

describe("delivery per mile from the base", () => {
  it("miles precedence, round trip, rate from the price list, money by permission, charged once per load", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      const dispatcher = await s.createUser("dispatcher");
      const order = await deliveredOrder(s, office, owner, 2);
      await s.asAdmin();
      const base = (await s.query<{ id: string; name: string }>("select id, name from public.dispatch_bases where company_id = $1 and is_default", [TOP_LINE])).rows[0];
      // Start from a company without delivery (browser runs on the shared database leave theirs; rolled back here).
      await s.query("delete from public.price_list_entries where charge_item_id in (select id from public.charge_items where company_id = $1 and code = 'DELIVERY_MILE')", [TOP_LINE]);
      await s.query("update public.charge_items set active = false where company_id = $1 and code = 'DELIVERY_MILE'", [TOP_LINE]);

      // Not set up: no card, nothing to charge. Setting up is for people who edit the catalog; idempotent.
      await s.as(office);
      expect((await facts(s, order.id)).status).toBe("not_set_up");
      await s.as(dispatcher);
      expect((await pgError(s.query("select public.delivery_setup()"))).code).toBe("42501");
      await s.as(office);
      const item = (await s.query<{ id: string }>("select public.delivery_setup() as id")).rows[0].id;
      expect((await s.query<{ id: string }>("select public.delivery_setup() as id")).rows[0].id).toBe(item);
      const ci = (await s.query<{ code: string; default_unit_code: string; ticket_required: boolean }>("select code, default_unit_code, ticket_required from public.charge_items where id = $1", [item])).rows[0];
      expect(ci).toEqual({ code: "DELIVERY_MILE", default_unit_code: "mile", ticket_required: false });

      // No miles yet: "Miles missing", the next step names the town list, no charge.
      let f = await facts(s, order.id);
      expect(f).toMatchObject({ status: "miles_missing", miles_one_way: null, loads_delivered: 2, loads_to_charge: 2, charge_cents: null });
      expect(f.next_step).toMatch(/town/);
      expect((await pgError(s.query("select public.delivery_apply($1, 0)", [order.id]))).code).toBe("22023");

      // The town list: pricing.edit only.
      await s.as(dispatcher);
      expect((await pgError(s.query("select public.delivery_town_save(null, 'Nowhere (test)', 'IN', null, null, true)"))).code).toBe("42501");
      await s.as(office);
      const town = (await s.query<{ id: string }>("select public.delivery_town_save(null, 'Delivery Town (test)', 'in', null, null, true) as id")).rows[0].id;
      expect((await pgError(s.query("select public.delivery_town_save(null, ' delivery town (test) ', 'IN', null, null, true)"))).code).toBe("23505");
      expect((await pgError(s.query("select public.delivery_town_save(null, 'Half (test)', 'IN', 41, null, true)"))).code).toBe("22023");
      await s.query("select public.site_set_delivery_town($1, $2)", [order.siteId, town]);
      f = await facts(s, order.id);
      expect(f.status).toBe("miles_missing");
      expect(f.next_step).toContain(`Add the miles from ${base.name} to Delivery Town (test)`);
      expect((await pgError(s.query("select public.delivery_town_set_miles($1, $2, 0)", [town, base.id]))).code).toBe("22023");
      await s.query("select public.delivery_town_set_miles($1, $2, 18)", [town, base.id]);

      // Miles from the town, no rate yet.
      f = await facts(s, order.id);
      expect(f).toMatchObject({ status: "rate_missing", miles_source: "town", trip: "one_way" });
      expect(Number(f.miles_one_way)).toBe(18);
      expect(f.next_step).toMatch(/price list/);

      // The standard rate in the existing price list: $4.00 per mile -> 18 mi x $4.00 = $72.00 per load, 2 loads = $144.00.
      const std = (await s.query<{ id: string }>("select id from public.price_lists where is_standard")).rows[0].id;
      await s.query("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 400, current_date - 60)", [std, item]);
      f = await facts(s, order.id);
      expect(f).toMatchObject({ status: "ready", rate_cents: 400, per_load_cents: 7200, charge_cents: 14400, money_visible: true });

      // Most specific wins: miles typed for the order (billing.manage), in the history; clearing goes back to the town.
      await s.as(dispatcher);
      expect((await pgError(s.query("select public.order_set_delivery_miles($1, 20, '')", [order.id]))).code).toBe("42501");
      // Dispatch sees the miles, never the rate or the amounts.
      const dv = await facts(s, order.id);
      expect(dv.money_visible).toBe(false);
      expect(dv).not.toHaveProperty("rate_cents");
      expect(dv).not.toHaveProperty("charge_cents");
      expect(Number(dv.miles_one_way)).toBe(18);
      await s.as(office);
      expect((await pgError(s.query("select public.order_set_delivery_miles($1, 1001, '')", [order.id]))).code).toBe("22023");
      await s.query("select public.order_set_delivery_miles($1, 20.04, 'Customer gate on the back road')", [order.id]);
      f = await facts(s, order.id);
      expect(f).toMatchObject({ miles_source: "typed", per_load_cents: 8000 });
      expect((await s.query("select 1 from public.audit_events where action = 'delivery.miles_typed' and entity_id = $1", [order.id])).rowCount).toBe(1);
      await s.query("select public.order_set_delivery_miles($1, null)", [order.id]);
      expect((await facts(s, order.id)).miles_source).toBe("town");

      // Road miles: recorded by the server only (service role), for the coordinates they were computed for.
      await s.asAdmin();
      await s.query("update public.dispatch_bases set latitude = 41.6, longitude = -87.5 where id = $1", [base.id]);
      await s.as(office);
      await s.query("select public.site_set_delivery_town($1, null)", [order.siteId]);
      f = await facts(s, order.id);
      expect(f).toMatchObject({ status: "miles_missing", road_wanted: true });
      expect((await pgError(s.query("select public.record_site_road_miles($1, $2, 9, 41.5, -87.4, 41.6, -87.5)", [order.siteId, base.id]))).code).toBe("42501");
      await s.asAdmin();
      await s.query("set local role service_role");
      expect((await s.query<{ ok: boolean }>("select public.record_site_road_miles($1, $2, 9, 41.5, -87.4, 41.0, -87.5) as ok", [order.siteId, base.id])).rows[0].ok).toBe(false);
      expect((await s.query<{ ok: boolean }>("select public.record_site_road_miles($1, $2, 14.26, 41.5, -87.4, 41.6, -87.5) as ok", [order.siteId, base.id])).rows[0].ok).toBe(true);
      await s.as(office);
      f = await facts(s, order.id);
      expect(f).toMatchObject({ status: "ready", miles_source: "road", road_wanted: false });
      expect(Number(f.miles_one_way)).toBe(14.3);
      // The town comes before road miles.
      await s.query("select public.site_set_delivery_town($1, $2)", [order.siteId, town]);
      expect((await facts(s, order.id)).miles_source).toBe("town");
      // A moved site makes the stored road miles unusable.
      await s.query("select public.site_set_delivery_town($1, null)", [order.siteId]);
      await s.asAdmin();
      await s.query("update public.customer_sites set latitude = 41.55 where id = $1", [order.siteId]);
      await s.as(office);
      expect((await facts(s, order.id))).toMatchObject({ status: "miles_missing", road_wanted: true });
      await s.query("select public.site_set_delivery_town($1, $2)", [order.siteId, town]);

      // Round trip doubles the miles: the owner's setting (settings.manage), in the history.
      expect((await pgError(s.query("select public.delivery_save_settings('round_trip')"))).code).toBe("42501");
      await s.as(owner);
      expect((await pgError(s.query("select public.delivery_save_settings('both')"))).code).toBe("22023");
      await s.query("select public.delivery_save_settings('round_trip')");
      expect((await s.query("select 1 from public.audit_events where action = 'delivery_setting.created' and occurred_at >= now()")).rowCount).toBe(1);
      await s.as(office);
      f = await facts(s, order.id);
      expect(f).toMatchObject({ trip: "round_trip", per_load_cents: 14400, charge_cents: 28800 });
      expect(Number(f.miles_per_load)).toBe(36);

      // Billing adds it once, at the amount shown; dispatch cannot.
      await s.as(dispatcher);
      expect((await pgError(s.query("select public.delivery_apply($1, 28800)", [order.id]))).code).toBe("42501");
      await s.as(office);
      const before = Number((await s.query<{ total_cents: string }>("select total_cents from public.order_totals(array[$1::uuid])", [order.id])).rows[0].total_cents);
      expect((await pgError(s.query("select public.delivery_apply($1, 14400)", [order.id]))).code).toBe("PT409");
      const line = (await s.query<{ id: string }>("select public.delivery_apply($1, 28800) as id", [order.id])).rows[0].id;
      const added = (await s.query<{ description: string; unit_code: string; quantity: string; unit_rate_cents: string; price_source: string; amount_cents: string }>(
        "select l.description, l.unit_code, l.quantity::text, l.unit_rate_cents::text, l.price_source::text, a.amount_cents::text from public.order_lines l join public.order_line_amounts(array[l.order_id]) a on a.line_id = l.id where l.id = $1", [line])).rows[0];
      expect(added).toEqual({ description: `Delivery: 18 mi each way (round trip) × 2 loads, from ${base.name}`, unit_code: "mile", quantity: "72.000", unit_rate_cents: "400", price_source: "standard", amount_cents: "28800" });
      expect(Number((await s.query<{ total_cents: string }>("select total_cents from public.order_totals(array[$1::uuid])", [order.id])).rows[0].total_cents)).toBe(before + 28800);
      expect((await s.query("select 1 from public.billing_line_status where line_id = $1", [line])).rowCount).toBe(0);
      f = await facts(s, order.id);
      expect(f).toMatchObject({ loads_charged: 2, loads_to_charge: 0, charge_cents: 0 });
      expect((await pgError(s.query("select public.delivery_apply($1, 0)", [order.id]))).message).toMatch(/No delivered load/);
      expect((await s.query("select 1 from public.audit_events where action = 'billing.delivery_added' and entity_id = $1", [order.id])).rowCount).toBe(1);

      // A customer's own price list wins over the standard list.
      await s.as(owner);
      const ids = await sampleIds(s);
      await s.as(owner);
      const own = (await s.query<{ id: string }>("insert into public.price_lists (name) values ($1) returning id", [`Delivery list ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
      await s.query("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 350, current_date - 60)", [own, item]);
      await s.query("update public.customers set price_list_id = $1 where id = $2", [own, ids.customerId]);
      expect(await facts(s, order.id)).toMatchObject({ rate_cents: 350, per_load_cents: 12600 });
    });
  });

  it("an order without a saved job site needs typed miles; no miles means no charge", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      const order = await deliveredOrder(s, office, owner, 1, false);
      await s.as(office);
      const item = (await s.query<{ id: string }>("select public.delivery_setup() as id")).rows[0].id;
      const std = (await s.query<{ id: string }>("select id from public.price_lists where is_standard")).rows[0].id;
      await s.query("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 400, current_date - 60)", [std, item]);
      const f = await facts(s, order.id);
      expect(f).toMatchObject({ status: "miles_missing", charge_cents: null, per_load_cents: null });
      expect(f.next_step).toMatch(/Type the one-way miles/);
      const lines = (await s.query("select 1 from public.order_lines where order_id = $1", [order.id])).rowCount;
      expect((await pgError(s.query("select public.delivery_apply($1, 0)", [order.id]))).code).toBe("22023");
      expect((await s.query("select 1 from public.order_lines where order_id = $1", [order.id])).rowCount).toBe(lines);
      await s.query("select public.order_set_delivery_miles($1, 7.5, '')", [order.id]);
      expect(await facts(s, order.id)).toMatchObject({ status: "ready", miles_source: "typed", per_load_cents: 3000, charge_cents: 3000 });
    });
  });

  it("delivery is charged once, whichever way billing tries to add it", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      await s.asAdmin();
      await s.query("delete from public.price_list_entries where charge_item_id in (select id from public.charge_items where company_id = $1 and code = 'DELIVERY_MILE')", [TOP_LINE]);
      const order = await deliveredOrder(s, office, owner, 1, false);
      const other = await deliveredOrder(s, office, owner, 1, false);
      await s.as(office);
      const item = (await s.query<{ id: string }>("select public.delivery_setup() as id")).rows[0].id;
      const std = (await s.query<{ id: string }>("select id from public.price_lists where is_standard")).rows[0].id;
      await s.query("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 400, current_date - 60)", [std, item]);
      const deliveryLines = async (o: string) => (await s.query("select 1 from public.order_lines where order_id = $1 and charge_item_id = $2", [o, item])).rowCount;

      // As an extra charge it is refused, before and after the delivery card added it: one line, the load charged once.
      await s.query("select public.order_set_delivery_miles($1, 10, '')", [order.id]);
      expect((await pgError(s.query("select public.order_add_charge($1, $2, 10, 400, '')", [order.id, item]))).message).toMatch(/Delivery per mile/);
      await s.query("select public.delivery_apply($1, 4000)", [order.id]);
      expect((await pgError(s.query("select public.order_add_charge($1, $2, 10, 400, '')", [order.id, item]))).code).toBe("22023");
      expect(await deliveryLines(order.id)).toBe(1);
      expect((await s.query("select 1 from public.delivery_load_charges where order_id = $1", [order.id])).rowCount).toBe(1);

      // A delivery line put on the order another way (here written directly, as an earlier extra charge was): the card
      // refuses to bill the same loads again.
      await s.query("select public.order_set_delivery_miles($1, 10, '')", [other.id]);
      await s.asAdmin();
      await s.query("select set_config('tlt.billed_extra', 'on', true)");
      await s.query(`insert into public.order_lines (company_id, order_id, line_no, kind, calc_method, charge_item_id, description, unit_code, unit_label, quantity, unit_rate_cents, price_source, taxable, amount_cents)
        select company_id, id, 99, 'hauling', 'per_unit', $2, 'Delivery (per mile)', 'mile', '', 10, 400, 'manual', false, 4000 from public.orders where id = $1`, [other.id, item]);
      await s.query("select set_config('tlt.billed_extra', 'off', true)");
      await s.as(office);
      expect((await pgError(s.query("select public.delivery_apply($1, 4000)", [other.id]))).message).toMatch(/added by hand/);
      expect(await deliveryLines(other.id)).toBe(1);
      expect((await s.query("select 1 from public.delivery_load_charges where order_id = $1", [other.id])).rowCount).toBe(0);
    });
  });

  it("each company sees and changes only its own towns, miles and orders", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const office = await s.createUser("office");
      const order = await deliveredOrder(s, office, owner, 1);
      await s.as(office);
      await s.query("select public.delivery_setup()");
      const town = (await s.query<{ id: string }>("select public.delivery_town_save(null, 'Isolated Town (test)', 'IN', null, null, true) as id")).rows[0].id;
      await s.query("select public.site_set_delivery_town($1, $2)", [order.siteId, town]);
      await s.query("select public.order_set_delivery_miles($1, 11, '')", [order.id]);
      await s.asAdmin();
      const base = (await s.query<{ id: string }>("select id from public.dispatch_bases where company_id = $1 and is_default", [TOP_LINE])).rows[0].id;

      const other = await s.createCompany("Delivery Elsewhere (test)");
      const outsider = await s.createUser("owner", { companyId: other });
      await s.as(outsider);
      for (const t of ["delivery_towns", "delivery_town_miles", "site_delivery_towns", "order_delivery_miles", "site_road_miles", "delivery_load_charges", "delivery_settings"]) {
        expect((await s.query<{ n: number }>(`select count(*)::int as n from public.${t} where company_id = $1`, [TOP_LINE])).rows[0].n, t).toBe(0);
      }
      expect((await pgError(s.query("select public.order_delivery($1)", [order.id]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.order_set_delivery_miles($1, 5, '')", [order.id]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.delivery_town_set_miles($1, $2, 5)", [town, base]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.site_set_delivery_town($1, null)", [order.siteId]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.delivery_town_save($1, 'Taken over', 'IN', null, null, true)", [town]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.delivery_apply($1, 0)", [order.id]))).code).toBe("P0002");
      // App users cannot write the tables directly.
      await s.as(office);
      expect((await pgError(s.query("insert into public.order_delivery_miles (company_id, order_id, miles) values ($1, $2, 3)", [TOP_LINE, order.id]))).code).toBe("42501");
      expect((await pgError(s.query("update public.delivery_towns set name = 'x' where id = $1", [town]))).code).toBe("42501");
    });
  });

  it("demo samples: refused for a real company, added once in a demo", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      await s.asAdmin();
      const topLineTowns = (await s.query("select 1 from public.delivery_towns where company_id = $1", [TOP_LINE])).rowCount;
      await s.as(owner);
      expect((await pgError(s.query("select public.demo_delivery_samples()"))).code).toBe("42501");

      const demo = await s.createCompany("Delivery Demo (test)");
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const demoOwner = await s.createUser("owner", { companyId: demo });
      await s.as(demoOwner);
      // A demo base without a location (as in the seeded demos), and two recent job sites with a location.
      await s.asAdmin();
      const base = (await s.query<{ id: string }>("select id from public.dispatch_bases where company_id = $1 and is_default", [demo])).rows[0]?.id
        ?? (await s.query<{ id: string }>("insert into public.dispatch_bases (company_id, code, name, is_default) values ($1, 'MAIN', 'Main base', true) returning id", [demo])).rows[0].id;
      await s.query("update public.dispatch_bases set latitude = null, longitude = null where id = $1", [base]);
      const cust = (await s.query<{ id: string }>("insert into public.customers (company_id, customer_number, name) values ($1, 'C-DLV', 'Sample Customer (test)') returning id", [demo])).rows[0].id;
      const sites: string[] = [];
      for (const [n, lat] of [[1, 41.1], [2, 41.2], [3, 41.3]] as const) {
        const site = (await s.query<{ id: string }>("insert into public.customer_sites (company_id, customer_id, label, line1, latitude, longitude) values ($1, $2, $3, '1 Sample Rd', $4, -87.5) returning id", [demo, cust, `Site ${n}`, lat])).rows[0].id;
        sites.push(site);
        await s.query("insert into public.orders (company_id, customer_id, order_number, order_date, site_id, base_id) values ($1, $2, $3, current_date - $4::int, $5, $6)", [demo, cust, `DLV-${n}`, n, site, base]);
      }
      await s.as(demoOwner);
      const added = (await s.query<{ n: number }>("select public.demo_delivery_samples() as n")).rows[0].n;
      expect(added).toBeGreaterThanOrEqual(6);
      // Site 1 in Millbrook, site 2 automatic sample miles (no base location: a fictional 22 mi), site 3 nothing.
      expect((await s.query<{ site_id: string }>("select site_id from public.site_delivery_towns")).rows.map((r) => r.site_id)).toEqual([sites[0]]);
      expect((await s.query<{ site_id: string; miles: string; source: string }>("select site_id, miles::text, source from public.site_road_miles")).rows)
        .toEqual([{ site_id: sites[1], miles: "22.0", source: "sample" }]);
      expect((await s.query<{ n: number }>("select public.demo_delivery_samples() as n")).rows[0].n).toBe(0);
      const towns = (await s.query<{ name: string; is_sample: boolean }>("select name, is_sample from public.delivery_towns order by name")).rows;
      expect(towns.map((t) => t.name)).toEqual(["Cedar Hollow", "Millbrook", "Prairie Bend"]);
      expect(towns.every((t) => t.is_sample)).toBe(true);
      const rate = (await s.query<{ rate_cents: string }>("select e.rate_cents::text from public.price_list_entries e join public.charge_items c on c.id = e.charge_item_id where c.code = 'DELIVERY_MILE'")).rows;
      expect(rate).toEqual([{ rate_cents: "400" }]);
      // Nothing was written outside the demo.
      await s.asAdmin();
      expect((await s.query("select 1 from public.delivery_towns where company_id = $1", [TOP_LINE])).rowCount).toBe(topLineTowns);
    });
  });

  it("the rollback removes the feature and the migration applies again", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      await s.query(sql(`supabase/rollbacks/${FOLLOW_UP}.down.sql`));
      expect((await s.query("select is_nullable from information_schema.columns where table_name = 'site_road_miles' and column_name = 'base_latitude'")).rows[0].is_nullable).toBe("NO");
      await s.query(sql(`supabase/rollbacks/${MIGRATION}.down.sql`));
      expect((await s.query("select to_regclass('public.delivery_towns') as t")).rows[0].t).toBeNull();
      expect((await s.query("select 1 from pg_proc where proname = 'order_delivery'")).rowCount).toBe(0);
      await s.query(sql(`supabase/migrations/${MIGRATION}.sql`));
      expect((await s.query("select to_regclass('public.delivery_towns')::text as t")).rows[0].t).toBe("delivery_towns");
      await s.query(sql(`supabase/migrations/${FOLLOW_UP}.sql`));
      expect((await s.query("select is_nullable from information_schema.columns where table_name = 'site_road_miles' and column_name = 'base_latitude'")).rows[0].is_nullable).toBe("YES");
    });
  });
});
