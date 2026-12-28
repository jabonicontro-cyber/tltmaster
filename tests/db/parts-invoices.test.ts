// Scan a parts invoice (PINV1, migration 20261120027640): lines into stock, on a truck or on an open work order; prices
// only from people with maintenance.costs (everyone else's wait for the price check, with a held reading's prices as
// unconfirmed suggestions); idempotent submit; one invoice per supplier and number; bases; tenant isolation; the audit
// log hides price entries without maintenance.costs; the photo only for cost holders; demo samples; the rollback.
// Fictional records only, rolled back.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { insert } from "./fixtures";
import { pgError, pool, readAsAdmin, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());
vi.setConfig({ testTimeout: 120_000 });

const migration = readFileSync(join(__dirname, "../../supabase/migrations/20261120027640_parts_invoices.sql"), "utf8");
const rollback = readFileSync(join(__dirname, "../../supabase/rollbacks/20261120027640_parts_invoices.down.sql"), "utf8")
  .replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

const tag = () => Math.random().toString(36).slice(2, 8);

type World = { owner: string; office: string; mechanic: string; truck: string; wo: string; part: string };

async function world(s: Session): Promise<World> {
  const owner = await s.createUser("owner");
  const office = await s.createUser("office");
  const mechanic = await s.createUser("mechanic");
  await s.as(owner);
  const truck = await insert(s, "trucks", { unit_number: `PI-${tag()}`, truck_type: "tri_axle_dump" });
  const wo = (await s.query<{ r: { id: string } }>("select public.maintenance_create_work_order($1::jsonb) r", [JSON.stringify({ truck_id: truck, title: `Brakes (test ${tag()})` })])).rows[0].r.id;
  const part = (await s.query<{ id: string }>("select public.part_save(null, $1::jsonb) id", [JSON.stringify({ part_number: `OF-${tag()}`, name: "Oil filter (test)", reorder_point: "0" })])).rows[0].id;
  return { owner, office, mechanic, truck, wo, part };
}

const submit = (s: Session, p: Record<string, unknown>) =>
  s.query<{ r: { invoice_id: string; status: string; lines: number; repeated: boolean } }>("select public.parts_invoice_submit($1::jsonb) r", [JSON.stringify({ submission_key: randomUUID(), ...p })]).then((r) => r.rows[0].r);

const onHand = async (s: Session, user: string, part: string) => Number((await readAsAdmin<{ n: string }>(s, user, "select on_hand n from public.parts where id = $1", [part])).rows[0].n);

describe("parts invoices", () => {
  it("a mechanic saves the lines without prices; they wait for the price check and the mechanic never reads prices", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.mechanic);
      const r = await submit(s, {
        supplier: "Sample Parts Co (test)", invoice_number: `A-${tag()}`, invoice_date: new Date().toISOString().slice(0, 10), tax_cents: 99, total_cents: 5000,
        lines: [
          { part_id: w.part, quantity: "4", unit_cost_cents: 1234 },
          { part_name: "Wiper blade (test)", part_number: `WB-${tag()}`, quantity: "2", disposition: "truck", truck_id: w.truck, unit_cost_cents: 800 },
          { part_name: "Brake chamber (test)", quantity: "1", disposition: "work_order", work_order_id: w.wo },
        ],
      });
      expect(r).toMatchObject({ status: "needs_price_check", lines: 3, repeated: false });
      // Stock: 4 in; the truck and work-order parts were received and used at once.
      expect(await onHand(s, w.mechanic, w.part)).toBe(4);
      const moves = await readAsAdmin<{ kind: string; quantity: string; unit_cost_cents: string | null; truck_id: string | null; work_order_id: string | null }>(s, w.mechanic,
        "select m.kind, m.quantity, m.unit_cost_cents, m.truck_id, m.work_order_id from public.part_movements m join public.parts_invoice_lines l on l.id = m.invoice_line_id where l.invoice_id = $1 order by l.position, m.id", [r.invoice_id]);
      expect(moves.rows.map((m) => [m.kind, Number(m.quantity), m.unit_cost_cents, m.truck_id, m.work_order_id])).toEqual([
        ["received", 4, null, null, null], ["received", 2, null, null, null], ["used", -2, null, w.truck, null], ["received", 1, null, null, null], ["used", -1, null, null, w.wo],
      ]);
      // No price was stored (the mechanic's typed prices are ignored) and no cost line was added.
      expect((await readAsAdmin(s, w.mechanic, "select 1 from public.parts_invoice_prices where invoice_id = $1", [r.invoice_id])).rowCount).toBe(0);
      expect((await readAsAdmin(s, w.mechanic, "select 1 from public.work_order_costs where work_order_id = $1", [w.wo])).rowCount).toBe(0);
      // The mechanic reads the invoice and lines, not the photo path; the office (cost holder) reads the invoice.
      expect((await s.query("select supplier, status from public.parts_invoices where id = $1", [r.invoice_id])).rows).toEqual([{ supplier: "Sample Parts Co (test)", status: "needs_price_check" }]);
      expect((await s.query("select count(*)::int n from public.parts_invoice_lines where invoice_id = $1", [r.invoice_id])).rows[0].n).toBe(3);
      expect((await pgError(s.query("select photo_path from public.parts_invoices where id = $1", [r.invoice_id]))).code).toBe("42501");
      // Office has no maintenance.manage: cannot enter an invoice.
      await s.as(w.office);
      expect((await pgError(submit(s, { supplier: "X (test)", lines: [{ part_id: w.part, quantity: "1" }] }))).code).toBe("42501");
    });
  });

  it("a cost holder's priced invoice is complete: unit costs on the movements and a cost line on the work order; a truck use cannot go back to stock", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.owner);
      const r = await submit(s, {
        supplier: "Sample Parts Co (test)", invoice_number: `B-${tag()}`, tax_cents: 150, total_cents: 6500,
        lines: [
          { part_id: w.part, quantity: "3", unit_cost_cents: 1500, line_total_cents: 4500 },
          { part_id: w.part, quantity: "1", disposition: "work_order", work_order_id: w.wo, unit_cost_cents: 1000 },
          { part_id: w.part, quantity: "1", disposition: "truck", truck_id: w.truck, unit_cost_cents: 850 },
        ],
      });
      expect(r.status).toBe("complete");
      expect(await onHand(s, w.owner, w.part)).toBe(3);
      expect((await s.query("select unit_cost_cents::int c from public.part_costs() where part_id = $1", [w.part])).rows[0].c).toBe(850);
      const cost = await s.query<{ quantity: string; unit_cost_cents: string; vendor_name: string }>("select quantity, unit_cost_cents, vendor_name from public.work_order_costs where work_order_id = $1", [w.wo]);
      expect(cost.rows.map((c) => [Number(c.quantity), Number(c.unit_cost_cents), c.vendor_name])).toEqual([[1, 1000, "Sample Parts Co (test)"]]);
      const prices = await s.query<{ n: number }>("select count(*)::int n from public.parts_invoice_prices where invoice_id = $1 and confirmed", [r.invoice_id]);
      expect(prices.rows[0].n).toBe(4); // three lines and the totals
      // The use on the truck has no work order: part_return refuses it. The use on the work order can come back.
      const uses = await readAsAdmin<{ id: string; truck_id: string | null }>(s, w.owner, "select m.id, m.truck_id from public.part_movements m join public.parts_invoice_lines l on l.id = m.invoice_line_id where l.invoice_id = $1 and m.kind = 'used' order by m.id", [r.invoice_id]);
      const truckUse = uses.rows.find((u) => u.truck_id)!.id;
      const woUse = uses.rows.find((u) => !u.truck_id)!.id;
      expect((await pgError(s.query("select public.part_return($1, 1, 'Not fitted')", [truckUse]))).message).toMatch(/Part use not found/);
      await s.query("select public.part_return($1, 1, 'Not fitted')", [woUse]);
      expect(await onHand(s, w.owner, w.part)).toBe(4);
      // A cost holder who leaves a price empty: the invoice waits for the price check.
      const partial = await submit(s, { supplier: "Sample Parts Co (test)", lines: [{ part_id: w.part, quantity: "1", unit_cost_cents: 100 }, { part_id: w.part, quantity: "1" }] });
      expect(partial.status).toBe("needs_price_check");
      // with_prices false (a role preview without cost access) narrows: no price is stored.
      const narrowed = await submit(s, { supplier: "Sample Parts Co (test)", with_prices: false, lines: [{ part_id: w.part, quantity: "1", unit_cost_cents: 100 }] });
      expect(narrowed.status).toBe("needs_price_check");
      expect((await s.query("select 1 from public.parts_invoice_prices where invoice_id = $1", [narrowed.invoice_id])).rowCount).toBe(0);
    });
  });

  it("a held reading's prices become unconfirmed suggestions for the cost holder, once, only for its own person", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      // Only the service role holds readings.
      await s.as(w.mechanic);
      expect((await pgError(s.query("select public.parts_invoice_hold_reading($1, $2, '{}'::jsonb, false)", [TOP_LINE, w.mechanic]))).code).toBe("42501");
      await s.asAdmin();
      await s.query("set local role service_role");
      const prices = { lines: [{ line: 0, unit_cost_cents: 1895, line_total_cents: 3790 }, { line: 1, unit_cost_cents: 4250 }], tax_cents: 300, total_cents: 8340 };
      const held = (await s.query<{ id: string }>("select public.parts_invoice_hold_reading($1, $2, $3::jsonb, false) id", [TOP_LINE, w.mechanic, JSON.stringify(prices)])).rows[0].id;
      // A simulated reading is for demo companies only; a non-member is refused.
      expect((await pgError(s.query("select public.parts_invoice_hold_reading($1, $2, '{}'::jsonb, true)", [TOP_LINE, w.mechanic]))).code).toBe("42501");
      const stranger = randomUUID();
      expect((await pgError(s.query("select public.parts_invoice_hold_reading($1, $2, '{}'::jsonb, false)", [TOP_LINE, stranger]))).code).toBe("42501");
      await s.query("reset role");

      // Another person cannot use the mechanic's reading.
      const other = await s.createUser("mechanic");
      await s.as(other);
      const foreign = await submit(s, { supplier: "Reader Co (test)", reading_id: held, source: "ai_reading", lines: [{ part_id: w.part, quantity: "2", reading_line: 0 }] });
      expect((await readAsAdmin(s, other, "select 1 from public.parts_invoice_prices where invoice_id = $1", [foreign.invoice_id])).rowCount).toBe(0);
      // The browser's label is ignored: without this person's own held reading the invoice is typed.
      expect((await s.query("select source from public.parts_invoices where id = $1", [foreign.invoice_id])).rows[0].source).toBe("typed");

      await s.as(w.mechanic);
      const r = await submit(s, { supplier: "Reader Co (test)", invoice_number: `R-${tag()}`, reading_id: held, source: "ai_reading", lines: [
        { part_id: w.part, quantity: "2", reading_line: 0 }, { part_name: "Fuel filter (test)", quantity: "1", reading_line: 1 }, { part_name: "Typed by hand (test)", quantity: "1" },
      ] });
      expect(r.status).toBe("needs_price_check");
      expect((await s.query("select source from public.parts_invoices where id = $1", [r.invoice_id])).rows[0].source).toBe("ai_reading");
      expect((await s.query("select 1 from public.parts_invoice_prices where invoice_id = $1", [r.invoice_id])).rowCount).toBe(0); // RLS: no rows for the mechanic
      await s.as(w.office);
      const seen = await s.query<{ position: number | null; unit_cost_cents: string | null; total_cents: string | null; source: string; confirmed: boolean }>(
        "select l.position, p.unit_cost_cents, p.total_cents, p.source, p.confirmed from public.parts_invoice_prices p left join public.parts_invoice_lines l on l.id = p.line_id where p.invoice_id = $1 order by l.position nulls last", [r.invoice_id]);
      expect(seen.rows.map((x) => [x.position, x.unit_cost_cents && Number(x.unit_cost_cents), x.total_cents && Number(x.total_cents), x.source, x.confirmed])).toEqual([
        [1, 1895, null, "ai_reading", false], [2, 4250, null, "ai_reading", false], [null, null, 8340, "ai_reading", false],
      ]);
      // Used once.
      await s.as(w.mechanic);
      const again = await submit(s, { supplier: "Reader Co (test)", reading_id: held, source: "sample_reading", lines: [{ part_id: w.part, quantity: "1", reading_line: 0 }] });
      expect((await readAsAdmin(s, w.mechanic, "select 1 from public.parts_invoice_prices where invoice_id = $1", [again.invoice_id])).rowCount).toBe(0);
      expect((await s.query("select source from public.parts_invoices where id = $1", [again.invoice_id])).rows[0].source).toBe("typed");

      // A cost holder's scan: the held reading labels the invoice; the prices saved are the ones the person entered.
      await s.asAdmin();
      await s.query("set local role service_role");
      const ownerHeld = (await s.query<{ id: string }>("select public.parts_invoice_hold_reading($1, $2, $3::jsonb, false) id", [TOP_LINE, w.owner, JSON.stringify(prices)])).rows[0].id;
      await s.query("reset role");
      await s.as(w.owner);
      const priced = await submit(s, { supplier: "Reader Co (test)", reading_id: ownerHeld, lines: [{ part_id: w.part, quantity: "2", reading_line: 0, unit_cost_cents: 1900 }] });
      expect((await s.query("select source from public.parts_invoices where id = $1", [priced.invoice_id])).rows[0].source).toBe("ai_reading");
      expect((await s.query<{ c: string; source: string }>("select unit_cost_cents c, source from public.parts_invoice_prices where invoice_id = $1 and line_id is not null", [priced.invoice_id])).rows.map((x) => [Number(x.c), x.source])).toEqual([[1900, "entered"]]);
    });
  });

  it("a cost holder confirms the prices: every line needs one; the movements and the work order get the cost; done once", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.mechanic);
      const r = await submit(s, { supplier: "Confirm Co (test)", invoice_number: `C-${tag()}`, lines: [
        { part_id: w.part, quantity: "2" }, { part_id: w.part, quantity: "1", disposition: "work_order", work_order_id: w.wo },
      ] });
      const lines = (await s.query<{ id: string; position: number }>("select id, position from public.parts_invoice_lines where invoice_id = $1 order by position", [r.invoice_id])).rows;
      const confirm = (p: Record<string, unknown>) => s.query("select public.parts_invoice_confirm_prices($1, $2::jsonb) r", [r.invoice_id, JSON.stringify(p)]);
      const full = { lines: [{ line_id: lines[0].id, unit_cost_cents: 700 }, { line_id: lines[1].id, unit_cost_cents: 2500 }], tax_cents: 0, total_cents: 3900 };
      // The mechanic may not confirm.
      expect((await pgError(confirm(full))).code).toBe("42501");
      await s.as(w.office);
      expect((await pgError(confirm({ lines: [{ line_id: lines[0].id, unit_cost_cents: 700 }] }))).message).toMatch(/unit cost on line 2/);
      await confirm(full);
      expect((await s.query("select status from public.parts_invoices where id = $1", [r.invoice_id])).rows[0].status).toBe("complete");
      const moves = await readAsAdmin<{ c: string }>(s, w.office, "select m.unit_cost_cents c from public.part_movements m join public.parts_invoice_lines l on l.id = m.invoice_line_id where l.invoice_id = $1 order by m.id", [r.invoice_id]);
      expect(moves.rows.map((m) => Number(m.c))).toEqual([700, 2500, 2500]);
      expect((await s.query<{ c: string }>("select unit_cost_cents c from public.work_order_costs where work_order_id = $1", [w.wo])).rows.map((x) => Number(x.c))).toEqual([2500]);
      expect((await pgError(confirm(full))).message).toMatch(/already checked/);
    });
  });

  it("a return made before the price check: the work order is charged the net quantity and the ledger stays consistent", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.mechanic);
      const r = await submit(s, { supplier: "Return Co (test)", invoice_number: `RT-${tag()}`, lines: [{ part_id: w.part, quantity: "4", disposition: "work_order", work_order_id: w.wo }] });
      const line = (await s.query<{ id: string }>("select id from public.parts_invoice_lines where invoice_id = $1", [r.invoice_id])).rows[0].id;
      const use = (await readAsAdmin<{ id: string }>(s, w.mechanic, "select id from public.part_movements where invoice_line_id = $1 and kind = 'used'", [line])).rows[0].id;
      // 2 of the 4 go back before anyone knows the price: no cost yet, so no credit line yet.
      const back = (await s.query<{ r: { cost_credited: boolean } }>("select public.part_return($1, 2, 'Not needed (test)') r", [use])).rows[0].r;
      expect(back.cost_credited).toBe(false);
      expect(await onHand(s, w.mechanic, w.part)).toBe(2);
      await s.as(w.office);
      await s.query("select public.parts_invoice_confirm_prices($1, $2::jsonb)", [r.invoice_id, JSON.stringify({ lines: [{ line_id: line, unit_cost_cents: 2500 }] })]);
      const costs = await s.query<{ q: string; c: string; credit: boolean }>(
        "select quantity q, unit_cost_cents c, returned_movement_id is not null credit from public.work_order_costs where work_order_id = $1 order by quantity desc", [w.wo]);
      expect(costs.rows.map((x) => [Number(x.q), Number(x.c), x.credit])).toEqual([[4, 2500, false], [-2, 2500, true]]);
      const net = await s.query<{ n: string }>("select sum(quantity * unit_cost_cents) n from public.work_order_costs where work_order_id = $1", [w.wo]);
      expect(Number(net.rows[0].n)).toBe(2 * 2500);
      // The ledger: received 4, used 4, returned 2, all at the confirmed cost; the credit points at the return.
      const moves = await readAsAdmin<{ kind: string; q: string; c: string }>(s, w.office,
        "select kind, quantity q, unit_cost_cents c from public.part_movements where invoice_line_id = $1 or returned_from = $2 order by id", [line, use]);
      expect(moves.rows.map((m) => [m.kind, Number(m.q), Number(m.c)])).toEqual([["received", 4, 2500], ["used", -4, 2500], ["returned", 2, 2500]]);
      const credit = await s.query<{ ok: boolean }>(
        "select c.returned_movement_id = m.id ok from public.work_order_costs c join public.part_movements m on m.returned_from = $2 where c.work_order_id = $1 and c.quantity < 0", [w.wo, use]);
      expect(credit.rows).toEqual([{ ok: true }]);
      // The rest can still go back, credited at the confirmed cost; never more than was used.
      await s.as(w.mechanic);
      expect((await s.query<{ r: { cost_credited: boolean } }>("select public.part_return($1, 2, 'Not needed either (test)') r", [use])).rows[0].r.cost_credited).toBe(true);
      expect((await pgError(s.query("select public.part_return($1, 1, 'Too many (test)')", [use]))).code).toBe("22023");
      await s.as(w.office);
      expect(Number((await s.query<{ n: string }>("select sum(quantity * unit_cost_cents) n from public.work_order_costs where work_order_id = $1", [w.wo])).rows[0].n)).toBe(0);
    });
  });

  it("the same submission twice saves one invoice; the same supplier and invoice number is refused", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.mechanic);
      const key = randomUUID();
      const number = `D-${tag()}`;
      const p = { submission_key: key, supplier: "Twice Co (test)", invoice_number: number, lines: [{ part_id: w.part, quantity: "5" }] };
      const first = await submit(s, p);
      const second = await submit(s, p);
      expect(second).toMatchObject({ invoice_id: first.invoice_id, repeated: true });
      expect(await onHand(s, w.mechanic, w.part)).toBe(5);
      const dup = await pgError(submit(s, { supplier: " twice co (TEST) ", invoice_number: number.toLowerCase(), lines: [{ part_id: w.part, quantity: "5" }] }));
      expect(dup.code).toBe("23505");
      expect(dup.message).toMatch(/already entered/);
      expect(await onHand(s, w.mechanic, w.part)).toBe(5);
      // Another person reusing the key is refused.
      const other = await s.createUser("mechanic");
      await s.as(other);
      expect((await pgError(submit(s, p))).code).toBe("23505");
    });
  });

  it("checks lines: quantity, an open work order, the company's own trucks", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.mechanic);
      expect((await pgError(submit(s, { supplier: "Check Co (test)", lines: [] }))).message).toMatch(/at least one/);
      expect((await pgError(submit(s, { supplier: "", lines: [{ part_id: w.part, quantity: "1" }] }))).message).toMatch(/supplier/);
      expect((await pgError(submit(s, { supplier: "Check Co (test)", lines: [{ part_id: w.part, quantity: "0" }] }))).message).toMatch(/how many/);
      expect((await pgError(submit(s, { supplier: "Check Co (test)", lines: [{ part_id: w.part, quantity: "1", disposition: "truck" }] }))).message).toMatch(/truck/);
      await s.as(w.owner);
      await s.query("select public.maintenance_set_status($1, 'canceled', 'Not needed (test)')", [w.wo]).catch(async () => {
        await s.asAdmin();
        await s.query("update public.work_orders set status = 'canceled' where id = $1", [w.wo]);
      });
      await s.as(w.mechanic);
      expect((await pgError(submit(s, { supplier: "Check Co (test)", lines: [{ part_id: w.part, quantity: "1", disposition: "work_order", work_order_id: w.wo }] }))).message).toMatch(/closed/);
      // A hired truck is not one of the company's own.
      await s.asAdmin();
      const hauler = (await s.query<{ id: string }>("insert into public.haulers (company_id, name) values ($1, $2) returning id", [TOP_LINE, `Hauler ${tag()} (test)`])).rows[0].id;
      const hired = (await s.query<{ id: string }>("insert into public.trucks (company_id, unit_number, truck_type, hauler_id) values ($1, $2, 'tri_axle_dump', $3) returning id", [TOP_LINE, `HT-${tag()}`, hauler])).rows[0].id;
      await s.as(w.mechanic);
      expect((await pgError(submit(s, { supplier: "Check Co (test)", lines: [{ part_id: w.part, quantity: "1", disposition: "truck", truck_id: hired }] }))).code).toBe("P0002");
    });
  });

  it("a person limited to one base works only with its invoices, trucks and work orders", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      // Top Line on a two-base plan (rolled back with the session).
      await s.asAdmin();
      const v = (await s.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'growth' order by version desc limit 1")).rows[0].id;
      await s.query("insert into private.company_lifecycle (company_id, plan_version_id) values ($1, $2) on conflict (company_id) do update set plan_version_id = excluded.plan_version_id", [TOP_LINE, v]);
      await s.as(w.owner);
      const north = (await s.query<{ id: string }>("insert into public.dispatch_bases (code, name, timezone) values ($1, 'North yard (test)', 'America/Chicago') returning id", [`N${tag().slice(0, 4).toUpperCase()}`])).rows[0].id;
      const south = (await s.query<{ id: string }>("select id from public.dispatch_bases where is_default")).rows[0].id;
      await s.query("update public.trucks set base_id = $1 where id = $2", [south, w.truck]);
      const northTruck = await insert(s, "trucks", { unit_number: `PN-${tag()}`, truck_type: "tri_axle_dump", base_id: north });
      await s.query("select public.set_person_bases($1, $2::uuid[])", [w.mechanic, [north]]);
      const southInvoice = await submit(s, { supplier: "South Co (test)", base_id: south, lines: [{ part_id: w.part, quantity: "1" }] });

      await s.as(w.mechanic);
      expect((await pgError(submit(s, { supplier: "Base Co (test)", base_id: south, lines: [{ part_id: w.part, quantity: "1" }] }))).code).toBe("42501");
      expect((await pgError(submit(s, { supplier: "Base Co (test)", lines: [{ part_id: w.part, quantity: "1", disposition: "truck", truck_id: w.truck }] }))).code).toBe("42501");
      expect((await pgError(submit(s, { supplier: "Base Co (test)", lines: [{ part_id: w.part, quantity: "1", disposition: "work_order", work_order_id: w.wo }] }))).code).toBe("42501");
      const ok = await submit(s, { supplier: "Base Co (test)", base_id: north, lines: [{ part_id: w.part, quantity: "1", disposition: "truck", truck_id: northTruck }] });
      expect(ok.status).toBe("needs_price_check");
      expect((await s.query("select 1 from public.parts_invoices where id = $1", [southInvoice.invoice_id])).rowCount).toBe(0);
      expect((await s.query("select 1 from public.parts_invoices where id = $1", [ok.invoice_id])).rowCount).toBe(1);
    });
  });

  it("another company sees nothing and cannot use this company's parts, trucks or work orders", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.owner);
      const r = await submit(s, { supplier: "Mine Co (test)", tax_cents: 10, total_cents: 100, lines: [{ part_id: w.part, quantity: "1", unit_cost_cents: 90 }] });
      const B = await s.createCompany("Brookside Aggregates (test)");
      const bOwner = await s.createUser("owner", { companyId: B });
      await s.as(bOwner);
      for (const t of ["parts_invoices", "parts_invoice_lines", "parts_invoice_prices"]) {
        expect((await s.query(`select count(*)::int n from public.${t}`)).rows[0].n, t).toBe(0);
      }
      expect((await s.query("select public.parts_invoice_photo_path($1) p", [r.invoice_id])).rows[0].p).toBeNull();
      expect((await pgError(submit(s, { supplier: "Theirs (test)", lines: [{ part_id: w.part, quantity: "1" }] }))).code).toBe("P0002");
      const bPart = (await s.query<{ id: string }>("select public.part_save(null, $1::jsonb) id", [JSON.stringify({ name: "B part (test)" })])).rows[0].id;
      expect((await pgError(submit(s, { supplier: "Theirs (test)", lines: [{ part_id: bPart, quantity: "1", disposition: "truck", truck_id: w.truck }] }))).code).toBe("P0002");
      expect((await pgError(submit(s, { supplier: "Theirs (test)", lines: [{ part_id: bPart, quantity: "1", disposition: "work_order", work_order_id: w.wo }] }))).code).toBe("P0002");
      expect((await pgError(s.query("select public.parts_invoice_confirm_prices($1, '{}'::jsonb)", [r.invoice_id]))).code).toBe("P0002");
    });
  });

  it("the audit log shows price entries only with maintenance.costs; the photo only to cost holders", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.asAdmin();
      await s.query("insert into public.role_permissions (company_id, role, permission) values ($1, 'mechanic', 'audit.view') on conflict do nothing", [TOP_LINE]);
      await s.as(w.owner);
      const r = await submit(s, { supplier: "Audit Co (test)", total_cents: 500, lines: [{ part_id: w.part, quantity: "1", disposition: "work_order", work_order_id: w.wo, unit_cost_cents: 500 }] });
      const actions = async () => (await s.query<{ action: string }>("select action from public.audit_events where entity_id = $1 or (entity_type = 'work_order_cost' and details ->> 'work_order_id' = $2) order by action", [r.invoice_id, w.wo])).rows.map((x) => x.action);
      expect(await actions()).toEqual(["parts_invoice.entered", "parts_invoice_price.entered", "work_order_cost.created"]);
      await s.as(w.mechanic);
      expect(await actions()).toEqual(["parts_invoice.entered"]);

      // The photo: the person who entered it adds it; only cost holders get its path.
      await s.as(w.mechanic);
      const mine = await submit(s, { supplier: "Photo Co (test)", lines: [{ part_id: w.part, quantity: "1" }] });
      expect((await pgError(s.query("select public.parts_invoice_photo_begin($1, 'image/gif', 100)", [mine.invoice_id]))).code).toBe("22023");
      const path = (await s.query<{ p: string }>("select public.parts_invoice_photo_begin($1, 'image/jpeg', 1000) p", [mine.invoice_id])).rows[0].p;
      expect(path).toMatch(new RegExp(`^${TOP_LINE}/parts-invoices/[0-9a-f-]{36}\\.jpg$`));
      expect((await pgError(s.query("select public.parts_invoice_photo_begin($1, 'image/jpeg', 1000)", [mine.invoice_id]))).message).toMatch(/already has/);
      expect((await s.query("select public.parts_invoice_photo_path($1) p", [mine.invoice_id])).rows[0].p).toBeNull();
      expect((await s.query("select has_photo from public.parts_invoices where id = $1", [mine.invoice_id])).rows[0].has_photo).toBe(true);
      // A failed upload: only the service role releases the reserved path, and only that exact path; then it can be sent again.
      expect((await pgError(s.query("select public.parts_invoice_photo_release($1, $2)", [mine.invoice_id, path]))).code).toBe("42501");
      await s.asAdmin();
      await s.query("set local role service_role");
      expect((await s.query("select public.parts_invoice_photo_release($1, $2) ok", [mine.invoice_id, `${TOP_LINE}/parts-invoices/${randomUUID()}.jpg`])).rows[0].ok).toBe(false);
      expect((await s.query("select public.parts_invoice_photo_release($1, $2) ok", [mine.invoice_id, path])).rows[0].ok).toBe(true);
      await s.query("reset role");
      await s.as(w.mechanic);
      expect((await s.query("select has_photo from public.parts_invoices where id = $1", [mine.invoice_id])).rows[0].has_photo).toBe(false);
      const retry = (await s.query<{ p: string }>("select public.parts_invoice_photo_begin($1, 'image/jpeg', 1000) p", [mine.invoice_id])).rows[0].p;
      expect(retry).toMatch(new RegExp(`^${TOP_LINE}/parts-invoices/[0-9a-f-]{36}\\.jpg$`));
      await s.as(w.office);
      expect((await s.query("select public.parts_invoice_photo_path($1) p", [mine.invoice_id])).rows[0].p).toBe(retry);
      await s.as(w.mechanic);
      // Another mechanic cannot add a photo to someone else's invoice.
      const other = await s.createUser("mechanic");
      await s.as(other);
      expect((await pgError(s.query("select public.parts_invoice_photo_begin($1, 'image/jpeg', 1000)", [r.invoice_id]))).code).toBe("P0002");
    });
  });

  it("demo samples: refused for a real company, added once in a demo (one priced, one waiting)", async () => {
    await withSession(async (s) => {
      const company = await s.createCompany(`Demo parts ${tag()}`);
      const owner = await s.createUser("owner", { companyId: company });
      await s.as(owner);
      const t = await insert(s, "trucks", { unit_number: `DP-${tag()}`, truck_type: "tri_axle_dump" });
      await s.query("select public.maintenance_create_work_order($1::jsonb)", [JSON.stringify({ truck_id: t, title: "Brakes (demo test)" })]);
      expect((await pgError(s.query("select public.demo_parts_invoice_samples()"))).code).toBe("42501");
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [company]);
      await s.as(owner);
      // Before the parts samples there is nothing to put on an invoice.
      expect((await s.query<{ n: number }>("select public.demo_parts_invoice_samples() n")).rows[0].n).toBe(0);
      await s.query("select public.demo_parts_samples()");
      expect((await s.query<{ n: number }>("select public.demo_parts_invoice_samples() n")).rows[0].n).toBe(2);
      expect((await s.query<{ n: number }>("select public.demo_parts_invoice_samples() n")).rows[0].n).toBe(0);
      const inv = await s.query<{ invoice_number: string; status: string; lines: number }>(
        "select i.invoice_number, i.status, (select count(*)::int from public.parts_invoice_lines l where l.invoice_id = i.id) lines from public.parts_invoices i order by i.invoice_number");
      expect(inv.rows).toEqual([{ invoice_number: "SPS-1042", status: "complete", lines: 2 }, { invoice_number: "STP-2207", status: "needs_price_check", lines: 3 }]);
      const kinds = (await s.query<{ disposition: string }>("select disposition from public.parts_invoice_lines l join public.parts_invoices i on i.id = l.invoice_id where i.invoice_number = 'STP-2207' order by position")).rows.map((x) => x.disposition);
      expect(kinds).toEqual(["work_order", "truck", "stock"]);
      expect((await s.query("select count(*)::int n from public.parts_invoice_prices where not confirmed")).rows[0].n).toBe(4);
      // Stock stays consistent: never below zero, and the demo's own work order can be priced by the owner.
      const waiting = (await s.query<{ id: string }>("select id from public.parts_invoices where invoice_number = 'STP-2207'")).rows[0].id;
      const lines = (await s.query<{ id: string }>("select id from public.parts_invoice_lines where invoice_id = $1 order by position", [waiting])).rows;
      await s.query("select public.parts_invoice_confirm_prices($1, $2::jsonb)", [waiting, JSON.stringify({ lines: lines.map((l) => ({ line_id: l.id, unit_cost_cents: 100 })) })]);
      expect((await s.query("select status from public.parts_invoices where id = $1", [waiting])).rows[0].status).toBe("complete");
    });
  });
});

describe("rollback", () => {
  it("the rollback removes everything and the migration applies again", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      await s.query(rollback);
      expect((await s.query("select to_regclass('public.parts_invoices') t, to_regprocedure('public.parts_invoice_submit(jsonb)') f")).rows[0]).toEqual({ t: null, f: null });
      expect((await s.query("select count(*)::int n from information_schema.columns where table_name = 'part_movements' and column_name in ('truck_id', 'invoice_line_id')")).rows[0].n).toBe(0);
      await s.query(migration);
      expect((await s.query("select to_regclass('public.parts_invoices')::text t")).rows[0].t).toBe("parts_invoices");
    });
  });
});
