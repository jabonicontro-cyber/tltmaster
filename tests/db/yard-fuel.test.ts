// FUEL3 yard fuel tanks and bulk deliveries (20261120026500; owner decisions 2026-11-28).
// - The tank's moving weighted average cost from recorded deliveries only; each fill charged at the average at that
//   moment (a late delivery re-prices the fills after it; a fill before the first delivery has no known cost).
// - Yard fills feed FIN1's fuel price and miles per gallon.
// - Dollars only with Costs and profit (tables and functions; REST in a second block); gallons with fleet.view.
// - Another company is refused; a driver fills only a truck they may fuel that day; an offline replay records once.
// - The weekly tank check: the gap is always shown; over the company's threshold it is on Fuel to check until an owner
//   marks it OK (follow-up stays open).
// - Read-only after an unpaid bill: drivers keep recording fills; deliveries and office changes are refused.
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { addDays } from "@/lib/dates";
import { pgError, pool, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());
vi.setConfig({ testTimeout: 120_000 });

type World = { company: string; owner: string; office: string; today: string; truck: string; truck2: string; tank: string };

/** A throwaway company with an owner, an office user, two trucks and one 4,000-gallon diesel tank. */
async function world(s: Session, name = "Yard Fuel Haul (test)"): Promise<World> {
  const company = await s.createCompany(name);
  const owner = await s.createUser("owner", { companyId: company });
  const office = await s.createUser("office", { companyId: company });
  await s.asAdmin();
  const today = (await s.query<{ d: string }>("select private.business_today($1)::text d", [company])).rows[0].d;
  const truck = (await s.query<{ id: string }>("insert into public.trucks (company_id, unit_number, truck_type) values ($1, 'Y-1', 'tri_axle_dump') returning id", [company])).rows[0].id;
  const truck2 = (await s.query<{ id: string }>("insert into public.trucks (company_id, unit_number, truck_type) values ($1, 'Y-2', 'tri_axle_dump') returning id", [company])).rows[0].id;
  await s.as(office);
  const tank = (await s.query<{ id: string }>("select public.yard_fuel_tank_save($1::jsonb) id", [JSON.stringify({ name: "Diesel tank", fuel_type: "diesel", capacity_gallons: 4000 })])).rows[0].id;
  return { company, owner, office, today, truck, truck2, tank };
}

/** A moment on a day in Chicago (the default company time zone), as an ISO string. */
async function at(s: Session, day: string, time: string) {
  return (await s.query<{ t: string }>("select to_char((($1::date + $2::time) at time zone 'America/Chicago') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') t", [day, time])).rows[0].t;
}

const delivery = (s: Session, p: Record<string, unknown>) => s.query<{ id: string }>("select public.yard_fuel_delivery_record($1::jsonb) id", [JSON.stringify(p)]).then((r) => r.rows[0].id);
const fill = (s: Session, p: Record<string, unknown>) => s.query<{ r: { fill_id: string; created: boolean } }>("select public.yard_fuel_fill_record($1::jsonb) r", [JSON.stringify(p)]).then((r) => r.rows[0].r);

async function cost(s: Session, fillId: string) {
  await s.asAdmin();
  return (await s.query<{ avg_mills: number | null; cost_cents: string | null }>("select avg_mills, cost_cents from public.yard_fuel_fill_costs where id = $1", [fillId])).rows[0];
}

describe("yard tank average cost", () => {
  it("averages recorded deliveries by gallons and charges each fill at the average at that moment", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = w.today;
      await s.as(w.office);
      // A fill before the tank's first delivery: no known cost (never guessed).
      const early = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "40", filled_at: await at(s, addDays(t, -12), "08:00") });
      await s.as(w.owner);
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(t, -10), time: "07:00", gallons: "1000", price_mills: 3000, supplier: "Test Fuel" });
      await s.as(w.office);
      const a = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "100", filled_at: await at(s, addDays(t, -9), "08:00") });
      await s.as(w.owner);
      // Entered as a total: $3,600 for 1,000 gal.
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(t, -5), time: "07:00", gallons: "1000", total_cents: 360000 });
      await s.as(w.office);
      const b = await fill(s, { tank_id: w.tank, truck_id: w.truck2, gallons: "50", filled_at: await at(s, addDays(t, -4), "08:00") });

      expect(await cost(s, early.fill_id)).toEqual({ avg_mills: null, cost_cents: null });
      // 1,000 gal at $3.000 = $3,000: 100 gal = $300.00.
      expect(await cost(s, a.fill_id)).toEqual({ avg_mills: 3000, cost_cents: "30000" });
      // In the tank before the second delivery: 1,000 - 100 = 900 gal at $3.000 = $2,700 (the early 40 gal came before any
      // fuel of known cost); + 1,000 gal for $3,600 = 1,900 gal for $6,300 = 331.579 cents a gallon; 50 gal = $165.79.
      expect(await cost(s, b.fill_id)).toEqual({ avg_mills: 3316, cost_cents: "16579" });

      // A delivery recorded late (backdated before fill A) re-prices the fills after it, not the earlier one.
      await s.as(w.owner);
      const late = await delivery(s, { tank_id: w.tank, delivered_on: addDays(t, -11), time: "07:00", gallons: "100", price_mills: 4000 });
      expect(await cost(s, early.fill_id)).toEqual({ avg_mills: null, cost_cents: null });
      // Before fill A: 100 gal at $4 + 1,000 at $3 = 1,100 gal for $3,400 = 309.0909 cents; 100 gal = $309.09.
      expect(await cost(s, a.fill_id)).toEqual({ avg_mills: 3091, cost_cents: "30909" });
      // Voiding it restores the earlier charges.
      await s.as(w.owner);
      await s.query("select public.yard_fuel_delivery_void($1, 'Entered twice')", [late]);
      expect(await cost(s, a.fill_id)).toEqual({ avg_mills: 3000, cost_cents: "30000" });
      expect(await cost(s, b.fill_id)).toEqual({ avg_mills: 3316, cost_cents: "16579" });

      // A corrected fill moves the charges after it; a voided fill charges nothing.
      await s.as(w.office);
      await s.query("select public.yard_fuel_fill_correct($1, $2::jsonb)", [a.fill_id, JSON.stringify({ gallons: "200", reason: "Pump showed 200" })]);
      // 1,000 - 200 = 800 at $3 = $2,400; + $3,600 = $6,000 for 1,800 gal = 333.333 cents; 50 gal = $166.67.
      expect(await cost(s, b.fill_id)).toEqual({ avg_mills: 3333, cost_cents: "16667" });
      await s.as(w.office);
      await s.query("select public.yard_fuel_fill_void($1, 'Test fill')", [b.fill_id]);
      expect(await cost(s, b.fill_id)).toEqual({ avg_mills: null, cost_cents: null });

      // The tank's average now (owner, status): unchanged by fills.
      await s.as(w.owner);
      const st = (await s.query<{ r: { tanks: Array<{ avg_mills: number | null; pumped_period: string }> } }>("select public.yard_fuel_status() r")).rows[0].r;
      expect(st.tanks[0].avg_mills).toBe(3333);
      // Price checks.
      for (const bad of [{ gallons: "0", price_mills: 3000 }, { gallons: "10", price_mills: 3000, total_cents: 100 }, { gallons: "10" }]) {
        expect((await pgError(delivery(s, { tank_id: w.tank, delivered_on: t, ...bad }))).code).toBe("22023");
      }
    });
  });

  it("feeds FIN1's fuel price and miles per gallon, with the source named; an entered price still wins", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = w.today;
      await s.as(w.owner);
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(t, -20), time: "06:00", gallons: "2000", price_mills: 3200 });
      await s.as(w.office);
      await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "100", odometer: 10000, filled_at: await at(s, addDays(t, -6), "07:00") });
      await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "60", filled_at: await at(s, addDays(t, -4), "07:00") });
      await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "90", odometer: 10900, filled_at: await at(s, addDays(t, -2), "07:00") });
      const status = async () => {
        await s.as(w.owner);
        return (await s.query<{ r: { price: { price_mills: number | null; source: string; receipts: number }; yard: { fills: number }; trucks: Array<{ unit_number: string; mpg: number | null; source: string; miles: number | null; gallons: number | null }> } }>("select public.fuel_cost_status() r")).rows[0].r;
      };
      let st = await status();
      // 250 gal of yard fuel at $3.200.
      expect(st.price).toMatchObject({ price_mills: 3200, source: "yard", receipts: 3 });
      expect(st.yard.fills).toBe(3);
      // 900 miles on the 60 + 90 gal pumped after the first reading = 6 mpg, from the yard tank.
      expect(st.trucks.find((x) => x.unit_number === "Y-1")).toMatchObject({ mpg: 6, source: "yard", miles: 900, gallons: 150 });
      // A receipt as well: gallons-weighted over both ($350 for 100 gal + $800 for 250 gal = $1,150 / 350 gal).
      await s.asAdmin();
      await s.query("insert into public.fuel_purchases (company_id, truck_id, purchased_on, jurisdiction, gallons, total_cents) values ($1, $2, $3, 'IN', 100, 35000)", [w.company, w.truck2, addDays(t, -1)]);
      st = await status();
      expect(st.price).toMatchObject({ price_mills: 3286, source: "receipts_yard", receipts: 4 });
      await s.query("select public.set_fuel_price(3999, $1, 'Card price')", [addDays(t, -1)]);
      expect((await status()).price).toMatchObject({ price_mills: 3999, source: "entered" });
    });
  });
});

describe("a fuel price per fuel type (owner decision 2026-11-28, Q1)", () => {
  it("diesel and gasoline each use their own receipts and yard fills; entered prices are per type; profit follows the truck", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = w.today;
      // truck2 is a gasoline pickup; a gas tank beside the diesel tank.
      await s.as(w.office);
      await s.query("update public.trucks set fuel_type = 'gasoline' where id = $1", [w.truck2]);
      const gasTank = (await s.query<{ id: string }>("select public.yard_fuel_tank_save($1::jsonb) id", [JSON.stringify({ name: "Gas tank", fuel_type: "gasoline", capacity_gallons: 500 })])).rows[0].id;
      await s.as(w.owner);
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(t, -10), time: "06:00", gallons: "1000", price_mills: 4000 });
      await delivery(s, { tank_id: gasTank, delivered_on: addDays(t, -10), time: "06:00", gallons: "200", price_mills: 3000 });
      await s.as(w.office);
      await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "100", filled_at: await at(s, addDays(t, -3), "07:00") });
      await fill(s, { tank_id: gasTank, truck_id: w.truck2, gallons: "20", filled_at: await at(s, addDays(t, -3), "07:00") });
      // A receipt counts for its truck's fuel: $70 for 20 gal of gasoline.
      await s.asAdmin();
      await s.query("insert into public.fuel_purchases (company_id, truck_id, purchased_on, jurisdiction, gallons, total_cents) values ($1, $2, $3, 'IN', 20, 7000)", [w.company, w.truck2, addDays(t, -1)]);
      type Price = { price_mills: number | null; source: string; receipts: number; trucks: number };
      const prices = async () => {
        await s.as(w.owner);
        return (await s.query<{ r: { price: Price; prices: { diesel: Price; gasoline: Price }; trucks: Array<{ unit_number: string; fuel_type: string }> } }>("select public.fuel_cost_status() r")).rows[0].r;
      };
      let st = await prices();
      expect(st.prices.diesel).toMatchObject({ price_mills: 4000, source: "yard", receipts: 1, trucks: 1 });
      // ($60 + $70) / 40 gal = $3.250 a gallon of gasoline.
      expect(st.prices.gasoline).toMatchObject({ price_mills: 3250, source: "receipts_yard", receipts: 2, trucks: 1 });
      expect(st.price).toEqual(st.prices.diesel);
      expect(st.trucks.find((x) => x.unit_number === "Y-2")?.fuel_type).toBe("gasoline");
      // An entered gasoline price leaves diesel alone.
      await s.query("select public.set_fuel_price(3500, $1, 'Pump price', 'gasoline')", [addDays(t, -1)]);
      st = await prices();
      expect(st.prices.gasoline).toMatchObject({ price_mills: 3500, source: "entered" });
      expect(st.prices.diesel).toMatchObject({ price_mills: 4000, source: "yard" });
      expect((await pgError(s.query("select public.set_fuel_price(3500, $1, '', 'propane')", [t]))).code).toBe("22023");
      // The calculation the profit report uses, per type.
      await s.asAdmin();
      const at2 = async (type: string) => (await s.query<{ price_mills: number }>("select price_mills from private.fuel_price_at($1, $2, $3)", [w.company, t, type])).rows[0].price_mills;
      expect([await at2("diesel"), await at2("gasoline")]).toEqual([4000, 3500]);
      // Trucks' fuel type: only diesel or gasoline; another role than fleet.edit cannot change it.
      expect((await pgError(s.query("update public.trucks set fuel_type = 'propane' where id = $1", [w.truck]))).code).toBe("23514");
      const dispatcher = await s.createUser("dispatcher", { companyId: w.company });
      await s.as(dispatcher);
      expect((await s.query("update public.trucks set fuel_type = 'gasoline' where id = $1", [w.truck])).rowCount).toBe(0);
    });
  });
});

describe("tanks to read (owner default Q10)", () => {
  it("counts tanks in use without a reading for 7 days, for fleet.edit or Costs and profit only", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const due = async () => (await s.query<{ n: number }>("select public.yard_fuel_checks_due() n")).rows[0].n;
      await s.as(w.office);
      expect(await due()).toBe(0); // added just now
      await s.asAdmin();
      await s.query("update public.yard_fuel_tanks set created_at = now() - interval '10 days' where id = $1", [w.tank]);
      await s.as(w.office);
      expect(await due()).toBe(1);
      await s.query("select public.yard_fuel_reading_record($1::jsonb)", [JSON.stringify({ tank_id: w.tank, gallons: "100" })]);
      expect(await due()).toBe(0);
      await s.as(await s.createUser("dispatcher", { companyId: w.company }));
      expect((await pgError(s.query("select public.yard_fuel_checks_due()"))).code).toBe("42501");
    });
  });
});

describe("who sees the dollars", () => {
  it("office, dispatcher, mechanic and driver see gallons but no dollars, in the tables and the functions", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.owner);
      const d = await delivery(s, { tank_id: w.tank, delivered_on: w.today, time: "00:01", gallons: "1000", price_mills: 3000 });
      await s.as(w.office);
      const f = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "50" });
      await s.as(w.owner);
      expect((await s.query("select 1 from public.yard_fuel_delivery_prices")).rowCount).toBe(1);
      expect((await s.query("select 1 from public.yard_fuel_fill_costs")).rowCount).toBe(1);
      await s.query("select public.yard_fuel_set_gap_threshold(50)");
      for (const role of ["office", "dispatcher", "mechanic", "driver"] as const) {
        const who = role === "office" ? w.office : await s.createUser(role, { companyId: w.company });
        await s.as(who);
        for (const t of ["yard_fuel_delivery_prices", "yard_fuel_fill_costs", "yard_fuel_check_reviews"]) {
          expect((await s.query(`select * from public.${t}`)).rowCount, `${role} ${t}`).toBe(0);
        }
        // Gallons: fleet.view reads deliveries and fills; a driver only the active tanks (and their own fills).
        expect((await s.query("select id from public.yard_fuel_tanks")).rowCount, `${role} tanks`).toBe(1);
        if (role !== "driver") {
          expect((await s.query("select gallons from public.yard_fuel_deliveries")).rows, role).toEqual([{ gallons: "1000.0" }]);
          const st = (await s.query<{ r: { costs: boolean; tanks: Array<Record<string, unknown>>; trucks: Array<Record<string, unknown>> } }>("select public.yard_fuel_status() r")).rows[0].r;
          expect(st.costs, role).toBe(false);
          expect(st.tanks[0].avg_mills, role).toBeNull();
          expect(st.trucks[0]).toMatchObject({ gallons: 50, cost_cents: null, unknown_cost_fills: null });
        } else {
          expect((await s.query("select 1 from public.yard_fuel_deliveries")).rowCount).toBe(0);
          expect((await pgError(s.query("select public.yard_fuel_status()"))).code).toBe("42501");
        }
        for (const sql of [
          "select public.yard_fuel_to_check()", "select public.yard_fuel_set_gap_threshold(10)",
          "select public.yard_fuel_delivery_void($1, 'not mine')",
        ]) expect((await pgError(s.query(sql, sql.includes("$1") ? [d] : []))).code, `${role} ${sql}`).toBe("42501");
        expect((await pgError(delivery(s, { tank_id: w.tank, delivered_on: w.today, gallons: "10", price_mills: 3000 }))).code, role).toBe("42501");
        expect((await s.query<{ p: string | null }>("select public.yard_fuel_delivery_photo_path($1) p", [d])).rows[0].p).toBeNull();
        expect((await pgError(s.query("select public.yard_fuel_delivery_photo_begin($1, 'image/jpeg', 100)", [d]))).code).toBe("42501");
        expect((await s.query("select 1 from public.audit_events where action like 'costs.yard_fuel%'")).rowCount, `${role} audit`).toBe(0);
      }
      // The owner sees the history with the dollars; the fill's own entry has gallons only.
      await s.as(w.owner);
      expect((await s.query("select 1 from public.audit_events where action = 'costs.yard_fuel.delivery'")).rowCount).toBe(1);
      expect((await s.query<{ details: object }>("select details from public.audit_events where entity_id = $1 and action = 'yard_fuel.fill'", [f.fill_id])).rows[0].details).not.toHaveProperty("cost_cents");
    });
  });
});

describe("tenancy and drivers", () => {
  it("another company can neither see nor use Top Line's tanks", async () => {
    await withSession(async (s) => {
      const tl = await world(s, "Yard Fuel A (test)");
      const other = await world(s, "Yard Fuel B (test)");
      await s.as(tl.owner);
      await delivery(s, { tank_id: tl.tank, delivered_on: tl.today, time: "00:01", gallons: "500", price_mills: 3000 });
      const r = (await s.query<{ id: string }>("select public.yard_fuel_reading_record($1::jsonb) id", [JSON.stringify({ tank_id: tl.tank, gallons: "400", time: "00:02" })])).rows[0].id;
      await s.as(other.owner);
      for (const t of ["yard_fuel_tanks", "yard_fuel_deliveries", "yard_fuel_delivery_prices", "yard_fuel_readings"]) {
        const rows = (await s.query<{ company_id: string }>(`select company_id from public.${t}`)).rows;
        expect(rows.every((x) => x.company_id === other.company), t).toBe(true);
      }
      expect((await pgError(fill(s, { tank_id: tl.tank, truck_id: other.truck, gallons: "10" }))).message).toMatch(/one of your yard tanks/);
      expect((await pgError(fill(s, { tank_id: other.tank, truck_id: tl.truck, gallons: "10" }))).code).toBe("P0002");
      expect((await pgError(delivery(s, { tank_id: tl.tank, delivered_on: tl.today, gallons: "10", price_mills: 3000 }))).message).toMatch(/one of your yard tanks/);
      expect((await pgError(s.query("select public.yard_fuel_reading_record($1::jsonb)", [JSON.stringify({ tank_id: tl.tank, gallons: "1" })]))).message).toMatch(/one of your yard tanks/);
      expect((await pgError(s.query("select public.yard_fuel_review($1, 'ok', '')", [r]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.yard_fuel_tank_save($1::jsonb)", [JSON.stringify({ id: tl.tank, name: "Mine", fuel_type: "diesel", capacity_gallons: 10 })]))).code).toBe("P0002");
    });
  });

  it("a driver fills only a truck they may fuel that day, from My Day, never backdated past two days; the office corrects", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const driverUser = await s.createUser("driver", { companyId: w.company });
      await s.asAdmin();
      await s.query("insert into public.drivers (company_id, name, user_id, primary_truck_id) values ($1, 'Yard Driver', $2, $3)", [w.company, driverUser, w.truck]);
      await s.as(driverUser);
      const mine = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "82.4", my_day: true });
      expect(mine.created).toBe(true);
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck2, gallons: "10" }))).code).toBe("42501");
      // "Office mode" is not the driver's to choose: still My Day rules (two days back at most).
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "10", my_day: false, filled_at: new Date(Date.now() - 5 * 86_400_000).toISOString() }))).message).toMatch(/up to two days later/);
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "10", filled_at: new Date(Date.now() + 3_600_000).toISOString() }))).message).toMatch(/future/);
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "84.65" }))).message).toMatch(/pump display/);
      expect((await pgError(s.query("select public.yard_fuel_fill_correct($1, $2::jsonb)", [mine.fill_id, JSON.stringify({ gallons: "1", reason: "mine" })]))).code).toBe("42501");
      expect((await pgError(s.query("select public.yard_fuel_fill_void($1, 'mine')", [mine.fill_id]))).code).toBe("42501");
      // The driver reads their own fill (with the driver recorded), the meter photo slot is theirs once.
      const own = (await s.query<{ driver_id: string; source: string; gallons: string }>("select driver_id, source, gallons from public.yard_fuel_fills")).rows;
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ source: "my_day", gallons: "82.4" });
      expect((await s.query<{ p: string }>("select public.yard_fuel_fill_photo_begin($1, 'image/jpeg', 1000) p", [mine.fill_id])).rows[0].p).toMatch(new RegExp(`^${w.company}/yard-fuel/fills/`));
      expect((await pgError(s.query("select public.yard_fuel_fill_photo_begin($1, 'image/jpeg', 1000)", [mine.fill_id]))).message).toMatch(/already has/);
      // A tank no longer in use cannot be chosen.
      await s.as(w.office);
      await s.query("select public.yard_fuel_tank_save($1::jsonb)", [JSON.stringify({ id: w.tank, name: "Diesel tank", fuel_type: "diesel", capacity_gallons: 4000, active: false })]);
      await s.as(driverUser);
      expect((await s.query("select 1 from public.yard_fuel_tanks")).rowCount).toBe(0);
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "10" }))).message).toMatch(/no longer in use/);
      // The office corrects the driver's fill (reason required, audited).
      await s.as(w.office);
      expect((await pgError(s.query("select public.yard_fuel_fill_correct($1, $2::jsonb)", [mine.fill_id, JSON.stringify({ gallons: "80" })]))).message).toMatch(/why/);
      await s.query("select public.yard_fuel_fill_correct($1, $2::jsonb)", [mine.fill_id, JSON.stringify({ gallons: "80.4", reason: "Pump display photo says 80.4" })]);
      await s.asAdmin();
      expect((await s.query("select 1 from public.audit_events where entity_id = $1 and action = 'yard_fuel.fill.correct'", [mine.fill_id])).rowCount).toBe(1);
    });
  });

  it("an offline replay with the same submission key records the fill once", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const driverUser = await s.createUser("driver", { companyId: w.company });
      await s.asAdmin();
      await s.query("insert into public.drivers (company_id, name, user_id, primary_truck_id) values ($1, 'Replay Driver', $2, $3)", [w.company, driverUser, w.truck]);
      await s.as(w.owner);
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(w.today, -3), time: "06:00", gallons: "1000", price_mills: 3100 });
      await s.as(driverUser);
      const key = randomUUID();
      const tapped = new Date(Date.now() - 3 * 3_600_000).toISOString();
      const first = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "70", submission_key: key, filled_at: tapped, my_day: true });
      const again = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "70", submission_key: key, filled_at: tapped, my_day: true });
      expect(first.created).toBe(true);
      expect(again).toEqual({ fill_id: first.fill_id, created: false });
      await s.asAdmin();
      expect((await s.query("select 1 from public.yard_fuel_fills where company_id = $1", [w.company])).rowCount).toBe(1);
      expect((await s.query("select 1 from public.audit_events where entity_id = $1", [first.fill_id])).rowCount).toBe(1);
      expect(await cost(s, first.fill_id)).toEqual({ avg_mills: 3100, cost_cents: "21700" });
      // The fill keeps the time it was tapped, not the time it reached Taviron.
      expect((await s.query<{ ok: boolean }>("select abs(extract(epoch from filled_at - $2::timestamptz)) < 1 ok from public.yard_fuel_fills where id = $1", [first.fill_id, tapped])).rows[0].ok).toBe(true);
    });
  });
});

describe("weekly tank check", () => {
  it("shows the gap always; over the threshold it is on Fuel to check until an owner marks it OK", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = w.today;
      await s.as(w.office);
      const reading = (day: string, p: Record<string, unknown>) => s.query<{ id: string }>("select public.yard_fuel_reading_record($1::jsonb) id", [JSON.stringify({ tank_id: w.tank, read_on: day, ...p })]).then((r) => r.rows[0].id);
      await reading(addDays(t, -14), { gallons: "1000", time: "07:00" });
      await s.as(w.owner);
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(t, -10), time: "07:00", gallons: "2000", price_mills: 3000 });
      await s.as(w.office);
      await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "300", filled_at: await at(s, addDays(t, -9), "08:00") });
      await fill(s, { tank_id: w.tank, truck_id: w.truck2, gallons: "200", filled_at: await at(s, addDays(t, -8), "08:00") });
      // Expected 1,000 + 2,000 - 500 = 2,500; read 50 % of 4,000 = 2,000: 500 gal less than the records.
      const r2 = await reading(addDays(t, -7), { percent: "50", time: "17:00" });
      const status = async () => (await s.query<{ r: { checks: Array<{ reading_id: string; expected: number | null; gap: number | null; over: boolean; gallons: number }> } }>("select public.yard_fuel_status() r")).rows[0].r;
      const c = (await status()).checks.find((x) => x.reading_id === r2)!;
      expect(c).toMatchObject({ gallons: 2000, expected: 2500, gap: -500, over: false });
      // No threshold set: only the number, nothing to check.
      await s.as(w.owner);
      const toCheck = async () => (await s.query<{ r: { open: number; gap_gallons: number | null; items: Array<{ reading_id: string; status: string; gap: number; tank_name: string }> } }>("select public.yard_fuel_to_check() r")).rows[0].r;
      expect(await toCheck()).toMatchObject({ open: 0, gap_gallons: null, items: [] });
      await s.query("select public.yard_fuel_set_gap_threshold(100)");
      expect(await toCheck()).toMatchObject({ open: 1, items: [{ reading_id: r2, status: "open", gap: -500, tank_name: "Diesel tank" }] });
      // A small gap (within 100 gal) is not listed.
      await s.as(w.office);
      await reading(addDays(t, -1), { gallons: "1960", time: "17:00" });
      await s.as(w.owner);
      expect((await toCheck()).open).toBe(1);
      // Follow-up needs a note and stays open; OK closes it.
      expect((await pgError(s.query("select public.yard_fuel_review($1, 'follow_up', '')", [r2]))).message).toMatch(/note/);
      await s.query("select public.yard_fuel_review($1, 'follow_up', 'Check the meter on the pump')", [r2]);
      expect(await toCheck()).toMatchObject({ open: 1, items: [{ status: "follow_up" }] });
      await s.query("select public.yard_fuel_review($1, 'ok', 'Meter was reset, readings fine')", [r2]);
      expect(await toCheck()).toMatchObject({ open: 0, items: [{ status: "ok" }] });
      // The first reading has nothing to compare with; office people cannot decide.
      const first = (await status()).checks.find((x) => x.gap === null)!;
      expect((await pgError(s.query("select public.yard_fuel_review($1, 'ok', '')", [first.reading_id]))).message).toMatch(/first reading/);
      await s.as(w.office);
      expect((await pgError(s.query("select public.yard_fuel_review($1, 'ok', '')", [r2]))).code).toBe("42501");
      expect((await pgError(reading(t, { gallons: "4001" }))).message).toMatch(/capacity/);
    });
  });
});

describe("read-only after an unpaid bill", () => {
  const path = (s: Session, p: string) => s.query("select set_config('request.path', $1, true)", [p]);
  async function makeReadOnly(s: Session, company: string) {
    await s.asAdmin();
    await s.query(`insert into private.company_billing (company_id, subscription_status, payment_failed_at) values ($1, 'unpaid', now() - interval '15 days')
                   on conflict (company_id) do update set subscription_status = 'unpaid', payment_failed_at = excluded.payment_failed_at`, [company]);
  }

  it("drivers keep recording yard fills and the meter photo; deliveries, readings and office changes are refused", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const driverUser = await s.createUser("driver", { companyId: w.company });
      await s.asAdmin();
      await s.query("insert into public.drivers (company_id, name, user_id, primary_truck_id) values ($1, 'Read Only Driver', $2, $3)", [w.company, driverUser, w.truck]);
      await s.as(w.owner);
      await delivery(s, { tank_id: w.tank, delivered_on: addDays(w.today, -2), time: "06:00", gallons: "1000", price_mills: 3000 });
      await makeReadOnly(s, w.company);
      await s.as(driverUser);
      await path(s, "/rpc/yard_fuel_fill_record");
      const f = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "55", my_day: true });
      expect(f.created).toBe(true);
      expect(await cost(s, f.fill_id)).toEqual({ avg_mills: 3000, cost_cents: "16500" });
      await s.as(driverUser);
      await path(s, "/rpc/yard_fuel_fill_photo_begin");
      expect((await s.query<{ p: string }>("select public.yard_fuel_fill_photo_begin($1, 'image/jpeg', 1000) p", [f.fill_id])).rows[0].p).toMatch(/yard-fuel\/fills/);
      // The office, which does not drive, cannot use the drivers' entry point; everything else is refused.
      await s.as(w.office);
      await path(s, "/rpc/yard_fuel_fill_record");
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck2, gallons: "10" }))).message).toMatch(/read-only/);
      await path(s, "/rpc/yard_fuel_fill_correct");
      expect((await pgError(s.query("select public.yard_fuel_fill_correct($1, $2::jsonb)", [f.fill_id, JSON.stringify({ gallons: "50", reason: "office fix" })]))).message).toMatch(/read-only/);
      await path(s, "/rpc/yard_fuel_reading_record");
      expect((await pgError(s.query("select public.yard_fuel_reading_record($1::jsonb)", [JSON.stringify({ tank_id: w.tank, gallons: "100" })]))).message).toMatch(/read-only/);
      await s.as(w.owner);
      await path(s, "/rpc/yard_fuel_delivery_record");
      expect((await pgError(delivery(s, { tank_id: w.tank, delivered_on: w.today, gallons: "10", price_mills: 3000 }))).message).toMatch(/read-only/);
      // Reads keep working.
      expect((await s.query("select 1 from public.yard_fuel_fills")).rowCount).toBe(1);
    });
  });

  it("an owner who also drives gets only the driver's rules through that entry point (security review 2026-11-29)", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const driverUser = await s.createUser("driver", { companyId: w.company });
      await s.asAdmin();
      // The owner drives too (driver.portal and an active driver record of their own).
      await s.query("insert into public.drivers (company_id, name, user_id, primary_truck_id) values ($1, 'Owner Driver', $2, $3)", [w.company, w.owner, w.truck]);
      await s.query("insert into public.drivers (company_id, name, user_id, primary_truck_id) values ($1, 'Other Driver', $2, $3)", [w.company, driverUser, w.truck2]);
      await s.as(driverUser);
      const theirs = await fill(s, { tank_id: w.tank, truck_id: w.truck2, gallons: "30", my_day: true });
      await makeReadOnly(s, w.company);
      await s.as(w.owner);
      await path(s, "/rpc/yard_fuel_fill_record");
      // No office fill while read-only: backdated past two days, or for another truck, is refused.
      expect((await pgError(fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "10", my_day: false, filled_at: new Date(Date.now() - 5 * 86_400_000).toISOString() }))).message).toMatch(/up to two days later/);
      const own = await fill(s, { tank_id: w.tank, truck_id: w.truck, gallons: "40", my_day: false });
      await s.asAdmin();
      expect((await s.query<{ source: string }>("select source from public.yard_fuel_fills where id = $1", [own.fill_id])).rows[0].source).toBe("my_day");
      // The meter photo: only of their own fill while read-only, not of someone else's.
      await s.as(w.owner);
      await path(s, "/rpc/yard_fuel_fill_photo_begin");
      expect((await pgError(s.query("select public.yard_fuel_fill_photo_begin($1, 'image/jpeg', 1000)", [theirs.fill_id]))).code).toBe("P0002");
      expect((await s.query<{ p: string }>("select public.yard_fuel_fill_photo_begin($1, 'image/jpeg', 1000) p", [own.fill_id])).rows[0].p).toMatch(/yard-fuel\/fills/);
    });
  });
});

// -----------------------------------------------------------------------------------------------------------------------
// Through the REST API, as the app reads (skipped when the local API is not running)
// -----------------------------------------------------------------------------------------------------------------------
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
function token(sub: string) {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, role: "authenticated", aud: "authenticated", aal: "aal2", iat: now, exp: now + 600 })}`;
  return `${head}.${createHmac("sha256", env.DEV_JWT_SECRET).update(head).digest("base64url")}`;
}
const rest = (sub: string) => createClient(URL_, env.DEV_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${token(sub)}` } } });

describe.skipIf(!restUp)("yard fuel through the REST API", () => {
  it("the office and dispatcher read gallons, never dollars; the owner reads both", async () => {
    const people: Record<string, string> = {};
    const client = await pool.connect();
    let tank = "";
    try {
      for (const role of ["office", "dispatcher", "owner"]) {
        const id = randomUUID();
        await client.query("insert into auth.users (id, email, aud, role) values ($1, $2, 'authenticated', 'authenticated')", [id, `yard-${role}-${id.slice(0, 8)}@test.example`]);
        await client.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, $3, true)", [TOP_LINE, id, role]);
        people[role] = id;
      }
      const o = rest(people.owner);
      const saved = await o.rpc("yard_fuel_tank_save", { p: { name: `REST test tank ${randomUUID().slice(0, 6)}`, fuel_type: "diesel", capacity_gallons: 1000 } });
      expect(saved.error).toBeNull();
      tank = saved.data as string;
      const today = (await client.query<{ d: string }>("select private.business_today($1)::text d", [TOP_LINE])).rows[0].d;
      const d = await o.rpc("yard_fuel_delivery_record", { p: { tank_id: tank, delivered_on: today, time: "00:01", gallons: "100", price_mills: 3000 } });
      expect(d.error).toBeNull();
      expect(((await o.from("yard_fuel_delivery_prices").select("id, total_cents").eq("id", d.data as string)).data ?? [])).toEqual([{ id: d.data, total_cents: 30000 }]);
      for (const role of ["office", "dispatcher"]) {
        const c = rest(people[role]);
        const g = await c.from("yard_fuel_deliveries").select("gallons").eq("id", d.data as string);
        expect(g.data, role).toEqual([{ gallons: 100 }]);
        for (const t of ["yard_fuel_delivery_prices", "yard_fuel_fill_costs", "yard_fuel_check_reviews"]) {
          const r = await c.from(t).select("*").limit(5);
          expect(r.error, `${role} ${t}`).toBeNull();
          expect(r.data ?? [], `${role} ${t}`).toEqual([]);
        }
        expect((await c.rpc("yard_fuel_to_check")).error?.code, role).toBe("42501");
        expect((await c.rpc("yard_fuel_delivery_record", { p: { tank_id: tank, delivered_on: today, gallons: "1", price_mills: 1 } })).error?.code, role).toBe("42501");
        const st = await c.rpc("yard_fuel_status", { p_days: 30 });
        const mine = ((st.data as { tanks: Array<{ id: string; avg_mills: number | null }> }).tanks).find((x) => x.id === tank);
        expect(mine?.avg_mills, role).toBeNull();
      }
    } finally {
      if (tank) {
        await client.query("delete from public.yard_fuel_fills where tank_id = $1", [tank]);
        await client.query("delete from public.yard_fuel_deliveries where tank_id = $1", [tank]);
        await client.query("delete from public.yard_fuel_tanks where id = $1", [tank]);
      }
      for (const id of Object.values(people)) await client.query("update public.company_memberships set active = false where user_id = $1", [id]);
      client.release();
    }
  });
});
