// Dispatcher walkthrough fixes (2026-11-29; migration 20261120027100):
//   * a standing job's drafts carry the pattern's quantity: loads a day for lines per load, loads a day x the per-load
//     quantity when every load of the copied order carries the same, the copied quantity otherwise (never a price);
//   * public.move_order_to_day moves an order's schedule and its planned loads together, in one step, with the normal
//     checks (permissions, closed days, assignments), and never a load that has a delivery ticket.
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { isoWeekday, standingWeekStart } from "@/lib/orders/standing-jobs";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { TOP_LINE, pgError, pool, sampleIds, withSession, type Session } from "./helpers";

const hintOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { hint?: string }).hint ?? "";
  }
  throw new Error("Expected the query to fail, but it succeeded");
};

afterAll(() => pool.end());

const move = (s: Session, order: string, day: string, seq: number | null = null) =>
  s.query<{ r: { moved: number; changed: boolean; edit_seq: number } }>("select public.move_order_to_day($1, $2::date, $3) r", [order, day, seq]);
const loadsOf = async (s: Session, order: string) =>
  (await s.query<{ n: number; d: string }>("select load_number n, load_date::text d from public.order_loads where order_id = $1 and status = 'planned' order by load_number", [order])).rows;
const orderDates = async (s: Session, order: string) =>
  (await s.query<{ a: string; b: string | null }>("select scheduled_start::text a, scheduled_end::text b from public.orders where id = $1", [order])).rows[0];

describe("standing jobs: the draft's quantity follows the pattern", () => {
  it("sets per-load lines to the loads a day and ton lines to loads a day x the per-load tons; other jobs keep the copy", async () => {
    await withSession(async (s) => {
      const ids = await sampleIds(s);
      const haulLoad = (await s.query<{ id: string }>("select id from public.charge_items where code = 'HAUL-LOAD' and company_id = $1", [TOP_LINE])).rows[0].id;
      await s.query("update public.standing_jobs set paused = true where company_id = $1", [TOP_LINE]); // other runs' patterns (rolled back)
      await s.query("update public.closed_days set removed_at = now() where company_id = $1 and removed_at is null", [TOP_LINE]).catch(() => undefined);
      const owner = await s.createUser("owner");
      const t = await businessToday(s);
      await s.as(owner);
      const src = (await s.query<{ r: { order_id: string } }>("select public.save_order_draft($1::jsonb) r", [JSON.stringify({
        customer_id: ids.customerId, site_line1: "1 Standing Rd (test)",
        lines: [
          { kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "Gravel #53", unit_code: "ton", quantity: "40", unit_rate_cents: 1000 },
          { kind: "hauling", calc_method: "per_unit", charge_item_id: haulLoad, description: "Hauling per load", unit_code: "load", quantity: "2", unit_rate_cents: 9000 },
        ],
      })])).rows[0].r.order_id;
      await s.query("select public.set_order_status($1, 'confirmed', '')", [src]);
      await s.query("select public.update_order_schedule($1, null, $2::jsonb)", [src, JSON.stringify({ scheduled_start: t })]);
      await s.query("select public.set_order_status($1, 'scheduled', '')", [src]);
      // Two loads of 20 tons: the per-load quantity is known (20 tons).
      await planLoad(s, src, t, "07:00", "08:00", { planned_quantity: "20", unit_code: "ton" });
      await planLoad(s, src, t, "09:00", "10:00", { planned_quantity: "20", unit_code: "ton" });

      await s.asAdmin();
      await s.query("update public.company_settings set standing_jobs_weekday = $2 where company_id = $1", [TOP_LINE, isoWeekday(t)]);
      expect(isoWeekday(standingWeekStart(t, isoWeekday(t)))).toBe(1); // drafts are prepared for next week, starting Monday
      await s.as(owner);
      const loads = (await s.query<{ r: { id: string } }>("select public.save_standing_job($1::jsonb) r", [JSON.stringify({ name: "Three a day (test)", source_order_id: src, weekdays: [1], job_type: "loads", loads_per_day: 3, start_times: ["06:30"], start_date: t })])).rows[0].r.id;
      const trucks = (await s.query<{ r: { id: string } }>("select public.save_standing_job($1::jsonb) r", [JSON.stringify({ name: "Trucks (test)", source_order_id: src, weekdays: [2], job_type: "truck_day", loads_per_day: null, start_times: ["06:00", "06:00"], start_date: t })])).rows[0].r.id;
      await s.query("select public.prepare_standing_jobs()");
      const lines = async (job: string) => (await s.query<{ unit: string; q: string; cents: number }>(
        "select l.unit_code unit, l.quantity::text q, l.unit_rate_cents::int cents from public.order_lines l join public.orders o on o.id = l.order_id where o.standing_job_id = $1 order by o.standing_job_date, l.line_no limit 2", [job])).rows;
      expect(await lines(loads)).toEqual([{ unit: "ton", q: "60.000", cents: 1000 }, { unit: "load", q: "3.000", cents: 9000 }]);
      expect(await lines(trucks)).toEqual([{ unit: "ton", q: "40.000", cents: 1000 }, { unit: "load", q: "2.000", cents: 9000 }]);

      // Loads of different sizes: the per-load tons are not known, so the ton line keeps the copied quantity.
      await planLoad(s, src, t, "11:00", "12:00", { planned_quantity: "18", unit_code: "ton" });
      const mixed = (await s.query<{ r: { id: string } }>("select public.save_standing_job($1::jsonb) r", [JSON.stringify({ name: "Mixed sizes (test)", source_order_id: src, weekdays: [3], job_type: "loads", loads_per_day: 3, start_times: [], start_date: t })])).rows[0].r.id;
      await s.query("select public.prepare_standing_jobs()");
      expect(await lines(mixed)).toEqual([{ unit: "ton", q: "40.000", cents: 1000 }, { unit: "load", q: "3.000", cents: 9000 }]);
    });
  });
});

describe("move an order to another day", () => {
  it("moves the schedule and every planned load together, keeping assignments that still fit, and records it", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const t = await businessToday(s);
      const d1 = addDays(t, 2);
      const d2 = addDays(t, 5);
      const o = await scheduledOrder(s, owner, d1, addDays(d1, 1), t);
      const f = await fleet(s, owner, d2);
      await s.as(owner);
      const l1 = await planLoad(s, o.id, d1, "07:00", "08:00");
      await planLoad(s, o.id, addDays(d1, 1), "09:00", "10:00");
      await assign(s, l1.load_id, f.t1, null, f.d1);
      const seq = (await s.query<{ edit_seq: number }>("select edit_seq from public.orders where id = $1", [o.id])).rows[0].edit_seq;
      // A stale screen is refused.
      expect((await pgError(move(s, o.id, d2, seq - 1))).message).toMatch(/changed by someone else/);
      const r = (await move(s, o.id, d2, seq)).rows[0].r;
      expect(r).toMatchObject({ moved: 2, changed: true });
      expect(await orderDates(s, o.id)).toEqual({ a: d2, b: addDays(d2, 1) });
      expect((await loadsOf(s, o.id)).map((x) => x.d)).toEqual([d2, addDays(d2, 1)]);
      await s.asAdmin();
      const a = (await s.query<{ d: string }>("select (starts_at at time zone private.business_timezone(company_id))::date::text d from public.dispatch_assignments where load_id = $1 and status = 'active'", [l1.load_id])).rows[0];
      expect(a.d).toBe(d2);
      await s.asAdmin();
      expect((await s.query("select 1 from public.audit_events where entity_id = $1 and action = 'order.moved_day'", [o.id])).rowCount).toBe(1);
      // The same day again changes nothing.
      await s.as(owner);
      expect((await move(s, o.id, d2)).rows[0].r).toMatchObject({ moved: 0, changed: false });
    });
  });

  it("refuses a past day, an unscheduled order, a load with a ticket, and people who cannot plan loads", async () => {
    await withSession(async (s) => {
      const owner = await s.createUser("owner");
      const mechanic = await s.createUser("mechanic");
      const t = await businessToday(s);
      const o = await scheduledOrder(s, owner, t, addDays(t, 2), t);
      await s.as(owner);
      expect((await pgError(move(s, o.id, addDays(t, -1)))).message).toMatch(/today or a later day/);
      await s.as(mechanic);
      expect((await pgError(move(s, o.id, addDays(t, 4)))).code).toBe("42501");
      // A load with a delivery ticket stays on its day: the whole move is refused and nothing changes.
      const f = await fleet(s, owner, t);
      await s.as(owner);
      const l = await planLoad(s, o.id, t, "00:00", "00:30");
      await assign(s, l.load_id, f.t1, null, f.d1);
      await s.query("select public.submit_delivery_ticket($1::jsonb)", [JSON.stringify({
        load_id: l.load_id, order_line_id: o.materialLine, delivered_date: t, delivered_time: "00:20", quantity: "20", unit_code: "ton", external_reference: `MV-${l.load_id.slice(0, 8)}`,
      })]);
      expect((await pgError(move(s, o.id, addDays(t, 4)))).message).toMatch(/load 1 already has a delivery ticket/);
      expect((await loadsOf(s, o.id)).map((x) => x.d)).toEqual([t]);
      expect(await orderDates(s, o.id)).toEqual({ a: t, b: addDays(t, 2) });
      // An order without a scheduled day.
      const ids = await sampleIds(s);
      await s.as(owner);
      const draft = (await s.query<{ r: { order_id: string } }>("select public.save_order_draft($1::jsonb) r", [JSON.stringify({ customer_id: ids.customerId, site_line1: "2 Unscheduled (test)",
        lines: [{ kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "Gravel #53", unit_code: "ton", quantity: "10", unit_rate_cents: 1000 }] })])).rows[0].r;
      expect((await pgError(move(s, draft.order_id, addDays(t, 4)))).message).toMatch(/no scheduled day yet/);
    });
  });

  it("is refused on a closed day, and goes ahead once the day is kept with a reason", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      await s.query("update public.closed_days set removed_at = now() where company_id = $1 and removed_at is null", [TOP_LINE]);
      const owner = await s.createUser("owner");
      const t = await businessToday(s);
      const d1 = addDays(t, 2);
      const closed = addDays(t, 6);
      const o = await scheduledOrder(s, owner, d1, null, t);
      await s.as(owner);
      await planLoad(s, o.id, d1, "07:00", "08:00");
      await s.query("select public.closed_days_add($1::jsonb, null)", [JSON.stringify([{ day: closed, name: "Closed (test)" }])]);
      expect(await hintOf(move(s, o.id, closed))).toBe("closed_day");
      expect((await loadsOf(s, o.id)).map((x) => x.d)).toEqual([d1]); // nothing moved
      await s.query("select public.keep_closed_day($1, $2::date, 'Customer pour (test)')", [o.id, closed]);
      expect((await move(s, o.id, closed)).rows[0].r).toMatchObject({ moved: 1 });
      expect((await loadsOf(s, o.id)).map((x) => x.d)).toEqual([closed]);
    });
  });
});
