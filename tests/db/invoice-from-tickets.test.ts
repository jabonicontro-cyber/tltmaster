// Make an invoice draft from the delivery tickets you pick (TKINV1, owner decisions 2026-12-28; migration
// 20261120027900). One customer, tickets from several of its orders; one line per ticket (a hauling line that follows
// the material and the load's delivery per mile are their own lines tied to the ticket, delivery once per load); a
// ticket is on one active invoice only; only accepted, billable tickets; billing businesses never merged; billing.view
// reads, billing.manage makes, never during a support visit; each company sees only its own; reversible.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, readAsAdmin, sampleIds, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const MIGRATION = "20261120027900_invoice_from_tickets";
const sql = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8").replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

type Candidate = {
  ticket_id: string; ticket_number: string; order_id: string; order_number: string; customer_id: string; pickable: boolean; reason: string | null;
  note: string; ticket_cents: string | null; delivery_cents: string | null; delivery_load_id: string | null; entity_ids: string[]; quantity: string;
  lines: Array<{ description: string; amount_cents: number; ticket_number: string }>;
};
type Line = { line_no: number; kind: string; description: string; quantity: number; unit_rate_cents: number; amount_cents: number; taxable: boolean; ticket_number: string; billed_from: string; order_number: string; job_site: string; material: string; delivered_on: string };
type Inv = { source: string; status: string; handoff_order_id: string | null; order_number: string; subtotal_cents: string; discount_cents: string; tax_cents: string; total_cents: string; lines: Line[]; customer_id: string };

const candidates = async (s: Session, filters: Record<string, string | null> = {}) =>
  (await s.query<Candidate>("select * from public.ticket_invoice_candidates($1, $2::date, $3::date, $4, $5)",
    [filters.customer ?? null, filters.from ?? null, filters.to ?? null, filters.order ?? null, filters.site ?? null])).rows;
const make = async (s: Session, tickets: string[]) => (await s.query<{ id: string }>("select public.invoice_create_from_tickets($1::uuid[]) as id", [tickets])).rows[0].id;
const invoice = async (s: Session, id: string) =>
  (await s.query<Inv>("select source, status, handoff_order_id, order_number, subtotal_cents, discount_cents, tax_cents, total_cents, lines, customer_id from public.invoices where id = $1", [id])).rows[0];

/** One hour per load, so the test fleet is never booked twice (reset per test). */
let slot = 0;
const nextHour = () => String(5 + (slot++ % 18)).padStart(2, "0");

/** Accepted tickets on new loads of an order delivered yesterday (gravel line), one per quantity. */
async function deliver(s: Session, office: string, order: { id: string; materialLine: string }, quantities: string[], f: Awaited<ReturnType<typeof fleet>>, yesterday: string) {
  const out: Array<{ ticket: string; load: string }> = [];
  for (const q of quantities) {
    const h = nextHour();
    await s.as(office);
    const load = await planLoad(s, order.id, yesterday, `${h}:00`, `${h}:50`, { planned_quantity: q, unit_code: "ton" });
    await assign(s, load.load_id, slot % 2 ? f.t2 : f.t1, null, [f.d1, f.d2, f.d3][slot % 3]);
    await s.as(office);
    const t = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
      load_id: load.load_id, order_line_id: order.materialLine, delivered_date: yesterday, delivered_time: `${h}:30`,
      quantity: q, unit_code: "ton", external_reference: `SC-${randomUUID().slice(0, 8)}`,
    })])).rows[0].r;
    await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
    out.push({ ticket: t.ticket_id, load: load.load_id });
  }
  return out;
}

/** The company issues from Taviron, without delivery per mile (browser runs on the shared database may leave it). */
async function setUp(s: Session) {
  slot = 0;
  const owner = await s.createUser("owner");
  const office = await s.createUser("office");
  await s.asAdmin();
  await s.query("delete from public.price_list_entries where charge_item_id in (select id from public.charge_items where company_id = $1 and code = 'DELIVERY_MILE')", [TOP_LINE]);
  await s.query("update public.charge_items set active = false where company_id = $1 and code = 'DELIVERY_MILE'", [TOP_LINE]);
  await s.query("delete from public.billing_entity_rules where company_id = $1", [TOP_LINE]);
  await s.as(owner);
  await s.query("select public.invoicing_save_settings('taviron', 30, '')");
  const today = await businessToday(s);
  const yesterday = addDays(today, -1);
  const f = await fleet(s, office, yesterday);
  return { owner, office, today, yesterday, f };
}

describe("invoice draft from picked tickets", () => {
  it("one customer, tickets from two orders, one line per ticket, never billed twice", async () => {
    await withSession(async (s) => {
      const { owner, office, today, yesterday, f } = await setUp(s);
      const dispatcher = await s.createUser("dispatcher");
      const accountant = await s.createUser("office");
      await s.asAdmin();
      await s.query("update public.company_memberships set role = 'accountant', access_ends_at = now() + interval '7 days' where user_id = $1", [accountant]);
      const a = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const b = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const ta = await deliver(s, office, a, ["20", "18.5"], f, yesterday);
      const tb = await deliver(s, office, b, ["15"], f, yesterday);
      const picked = [...ta, ...tb].map((x) => x.ticket);

      // Billing reads the list; dispatch does not.
      await s.as(dispatcher);
      expect((await pgError(candidates(s))).code).toBe("42501");
      await s.as(office);
      const list = (await candidates(s, { customer: null })).filter((c) => picked.includes(c.ticket_id));
      expect(list).toHaveLength(3);
      for (const c of list) {
        expect(c.pickable).toBe(true);
        // Gravel $10.00 / t and hauling $5.00 / t that follows the material: the ticket's quantity x both rates.
        expect(Number(c.ticket_cents)).toBe(Math.round(Number(c.quantity) * 1500));
        expect(c.lines.map((l) => l.description)).toEqual([expect.stringContaining(`Ticket ${c.ticket_number}`), `Hauling for ticket ${c.ticket_number}`]);
      }
      // Filters: the order, and the job site text.
      expect((await candidates(s, { order: b.id })).map((c) => c.ticket_id)).toEqual([tb[0].ticket]);
      expect((await candidates(s, { order: a.id, site: "test site rd" })).length).toBe(2);
      expect((await candidates(s, { order: a.id, site: "nowhere at all" })).length).toBe(0);
      expect((await candidates(s, { order: a.id, from: today })).length).toBe(0);

      // Making it is billing.manage: dispatch and the accountant (billing.view only) cannot.
      await s.as(dispatcher);
      expect((await pgError(make(s, picked))).code).toBe("42501");
      await s.as(accountant);
      expect((await pgError(make(s, picked))).code).toBe("42501");
      await s.as(office);
      expect((await pgError(make(s, []))).message).toMatch(/at least one ticket/);
      const id = await make(s, picked);
      const inv = await invoice(s, id);
      expect(inv).toMatchObject({ source: "tickets", status: "draft", handoff_order_id: null });
      expect(inv.order_number.split(", ").sort()).toEqual([a.number, b.number].sort());
      // One line per ticket, each followed by its hauling line, numbered in sequence; the ticket's details are on it.
      expect(inv.lines.map((l) => l.line_no)).toEqual([1, 2, 3, 4, 5, 6]);
      const own = inv.lines.filter((l) => l.billed_from === "ticket");
      expect(own).toHaveLength(3);
      for (const l of own) {
        expect(l).toMatchObject({ material: "Gravel #53", unit_rate_cents: 1000, delivered_on: yesterday });
        expect(l.job_site).toContain("100 Test Site Rd");
        expect(l.amount_cents).toBe(Math.round(Number(l.quantity) * 1000));
      }
      expect(inv.lines.filter((l) => l.billed_from === "follows_material").map((l) => l.description).sort())
        .toEqual(own.map((l) => `Hauling for ticket ${l.ticket_number}`).sort());
      // Totals add up (tax at each order's rate on its taxable lines).
      const sum = inv.lines.reduce((t, l) => t + l.amount_cents, 0);
      expect(Number(inv.subtotal_cents)).toBe(sum);
      expect(Number(inv.discount_cents)).toBe(0);
      const rate = Number((await s.query<{ r: number }>("select tax_rate_bp r from public.orders where id = $1", [a.id])).rows[0].r);
      const taxable = (n: string) => inv.lines.filter((l) => l.order_number === n && l.taxable).reduce((t, l) => t + l.amount_cents, 0);
      expect(Number(inv.tax_cents)).toBe(Math.round((taxable(a.number) * rate) / 10000) + Math.round((taxable(b.number) * rate) / 10000));
      expect(Number(inv.total_cents)).toBe(sum + Number(inv.tax_cents));
      const orders = (await s.query<{ order_id: string; total_cents: string; handoff_order_id: string | null }>("select order_id, total_cents, handoff_order_id from public.invoice_orders where invoice_id = $1 order by position", [id])).rows;
      expect(orders.map((o) => o.order_id).sort()).toEqual([a.id, b.id].sort());
      expect(orders.reduce((t, o) => t + Number(o.total_cents), 0)).toBe(Number(inv.total_cents));
      expect((await s.query("select 1 from public.invoice_tickets where invoice_id = $1 and active", [id])).rowCount).toBe(3);
      // In the history, and each ticket row is audited.
      expect((await readAsAdmin(s, office, "select summary from public.audit_events where action = 'invoice.created' and entity_id = $1", [id])).rows[0].summary).toMatch(/^Draft invoice from 3 tickets \(2 orders: /);
      expect((await readAsAdmin(s, office, "select 1 from public.audit_events where action = 'invoice_ticket.created' and company_id = $1 and entity_id in (select id from public.invoice_tickets where invoice_id = $2)", [TOP_LINE, id])).rowCount).toBe(3);

      // Never twice: not listed any more, refused again (alone or with others).
      expect((await candidates(s)).filter((c) => picked.includes(c.ticket_id))).toEqual([]);
      expect(await pgError(make(s, [ta[0].ticket]))).toMatchObject({ code: "PT409", message: expect.stringMatching(/is already on an invoice/) });
      // The database itself refuses a second active row for the same ticket (two people at once: the second waits on the
      // locks, then this index refuses it).
      await s.asAdmin();
      const row = (await s.query<{ ticket_number: string; order_id: string; load_id: string }>("select ticket_number, order_id, load_id from public.invoice_tickets where ticket_id = $1", [ta[0].ticket])).rows[0];
      const other = (await s.query<{ id: string }>("select id from public.invoices where id <> $1 and company_id = $2 limit 1", [id, TOP_LINE])).rows[0];
      if (other) {
        expect((await pgError(s.query("insert into public.invoice_tickets (company_id, invoice_id, ticket_id, ticket_number, order_id, load_id, position, amount_cents) values ($1, $2, $3, $4, $5, $6, 1, 0)",
          [TOP_LINE, other.id, ta[0].ticket, row.ticket_number, row.order_id, row.load_id]))).code).toBe("23505");
      }

      // The whole-order path stays consistent: the order, completed and checked, cannot be handed off as a whole.
      await s.as(office);
      await s.query("select public.set_order_status($1, 'in_progress', '')", [a.id]);
      await s.query("select public.set_order_status($1, 'completed', '')", [a.id]);
      const st = (await s.query<{ exceptions_fingerprint: string | null }>("select exceptions_fingerprint from public.billing_order_status where order_id = $1", [a.id])).rows[0];
      if (st?.exceptions_fingerprint) await s.query("select public.acknowledge_billing_exceptions($1, $2, 'Test')", [a.id, st.exceptions_fingerprint]);
      expect((await s.query<{ readiness: string }>("select readiness from public.billing_order_status where order_id = $1", [a.id])).rows[0].readiness).toBe("ready");
      expect((await pgError(s.query("select public.hand_off_orders($1::uuid[], '', '', $2)", [[a.id], randomUUID()]))).message)
        .toMatch(/Some tickets of order .* are already on an invoice made from tickets/);
      // And an invoiced ticket cannot be sent back to review, corrected or voided.
      await s.asAdmin();
      expect((await pgError(s.query("update public.delivery_tickets set status = 'needs_review' where id = $1", [ta[0].ticket]))).message).toMatch(/is on invoice draft/);

      // Issuing works as for any draft (the amounts check passes).
      await s.as(office);
      await s.query("select public.invoice_issue($1, null)", [id]);
      expect((await invoice(s, id)).status).toBe("issued");
      // Voiding frees the tickets: listed again and invoiced again.
      await s.query("select public.invoice_void($1, 'Wrong customer contact')", [id]);
      expect((await s.query("select 1 from public.invoice_tickets where invoice_id = $1 and active", [id])).rowCount).toBe(0);
      expect((await candidates(s)).filter((c) => picked.includes(c.ticket_id)).length).toBe(3);
      const again = await make(s, [tb[0].ticket]);
      expect((await invoice(s, again)).lines.length).toBe(2);
      // The owner sees it too.
      await s.as(owner);
      expect((await s.query("select 1 from public.invoice_tickets where invoice_id = $1", [again])).rowCount).toBe(1);
    });
  });

  it("refuses other customers, tickets that are not billable and two billing businesses, and says why", async () => {
    await withSession(async (s) => {
      const { office, owner, today, yesterday, f } = await setUp(s);
      const ids = await sampleIds(s);
      const a = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const ta = await deliver(s, office, a, ["10"], f, yesterday);

      // Another customer's order.
      await s.asAdmin();
      const rivera = (await s.query<{ id: string }>("select id from public.customers where company_id = $1 and name = 'Jordan & Casey Rivera'", [TOP_LINE])).rows[0].id;
      const c = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      await s.asAdmin();
      await s.query("set local session_replication_role = replica");
      await s.query("update public.orders set customer_id = $1 where id = $2", [rivera, c.id]);
      await s.query("set local session_replication_role = origin");
      const tc = await deliver(s, office, c, ["10"], f, yesterday);
      await s.as(office);
      expect((await pgError(make(s, [ta[0].ticket, tc[0].ticket]))).message).toMatch(/One invoice bills one customer/);
      expect((await candidates(s, { customer: rivera })).map((x) => x.ticket_id)).toContain(tc[0].ticket);
      expect((await candidates(s, { customer: rivera })).map((x) => x.ticket_id)).not.toContain(ta[0].ticket);

      // A ticket not reviewed yet is not listed and is refused.
      const h = nextHour();
      const load = await planLoad(s, a.id, yesterday, `${h}:00`, `${h}:50`, { planned_quantity: "5", unit_code: "ton" });
      await assign(s, load.load_id, f.t1, null, f.d1);
      await s.as(office);
      const pending = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load.load_id, order_line_id: a.materialLine, delivered_date: yesterday, delivered_time: `${h}:30`, quantity: "5", unit_code: "ton", external_reference: `SC-${randomUUID().slice(0, 8)}`,
      })])).rows[0].r.ticket_id;
      expect((await candidates(s)).map((x) => x.ticket_id)).not.toContain(pending);
      expect((await pgError(make(s, [pending]))).message).toMatch(/not accepted yet/);

      // An order with a fuel surcharge (a percentage, not billed per ticket) is billed as a whole: shown with the reason.
      const fuel = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      await s.asAdmin();
      await s.query("set local session_replication_role = replica");
      await s.query("insert into public.order_lines (company_id, order_id, line_no, kind, calc_method, charge_item_id, description, percent_bp, amount_cents, taxable, price_source) values ($1, $2, 9, 'surcharge', 'percent_of_subtotal', $3, 'Fuel surcharge', 500, 300, false, 'standard')", [TOP_LINE, fuel.id, ids.fuelId]);
      await s.query("set local session_replication_role = origin");
      const tf = await deliver(s, office, fuel, ["10"], f, yesterday);
      const row = (await candidates(s, { order: fuel.id }))[0];
      expect(row).toMatchObject({ ticket_id: tf[0].ticket, pickable: false });
      expect(row.reason).toMatch(/also charges Fuel surcharge, which is not billed per ticket/);
      expect((await pgError(make(s, [tf[0].ticket]))).message).toMatch(/cannot be invoiced: The order also charges/);

      // No price on the order: shown as missing, never an invented amount.
      const free = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      await s.asAdmin();
      await s.query("set local session_replication_role = replica");
      await s.query("update public.order_lines set unit_rate_cents = 0, amount_cents = 0 where order_id = $1", [free.id]);
      await s.query("set local session_replication_role = origin");
      const tfree = await deliver(s, office, free, ["10"], f, yesterday);
      const freeRow = (await candidates(s, { order: free.id }))[0];
      expect(freeRow).toMatchObject({ ticket_id: tfree[0].ticket, pickable: false, ticket_cents: null });
      expect(freeRow.reason).toMatch(/No price for Gravel #53/);

      // A handed-off order's tickets are billed with the order: not listed, refused here.
      await s.asAdmin();
      const handed = (await s.query<{ id: string; order_id: string }>(
        "select t.id, t.order_id from public.delivery_tickets t join public.billing_handoff_orders h on h.order_id = t.order_id and h.reverted_at is null where t.company_id = $1 and t.status = 'accepted' limit 1", [TOP_LINE])).rows[0];
      await s.as(office);
      if (handed) {
        expect((await candidates(s)).map((x) => x.ticket_id)).not.toContain(handed.id);
        expect((await pgError(make(s, [handed.id]))).message).toMatch(/handed off for billing as a whole/);
      }

      // Two billing businesses (B89): material from one, hauling from the other. Never merged.
      await s.as(owner);
      const save = async (name: string) => (await s.query<{ id: string }>("select public.billing_entity_save(null, $1::jsonb) as id", [JSON.stringify({ name })])).rows[0].id;
      const stone = await save(`Stone ${randomUUID().slice(0, 4)} (test)`);
      const trucking = await save(`Trucking ${randomUUID().slice(0, 4)} (test)`);
      await s.query("select public.billing_entity_rules_save($1::jsonb)", [JSON.stringify({ material: stone, hauling: trucking })]);
      await s.as(office);
      // A ticket whose material and following hauling would split: not pickable, with the reason.
      const split = (await candidates(s, { order: a.id })).find((x) => x.ticket_id === ta[0].ticket)!;
      expect([...split.entity_ids].sort()).toEqual([stone, trucking].sort());
      expect(split).toMatchObject({ pickable: false, ticket_cents: null });
      expect(split.reason).toMatch(/charges bill from two businesses \(Stone .* and Trucking .*\)\. One invoice bills from one business/);
      expect((await pgError(make(s, [ta[0].ticket]))).message).toMatch(/cannot be invoiced: This ticket's charges bill from two businesses/);
      // Tickets each from one business (a ticket on the hauling line itself, so the hauling no longer follows the
      // material): each pickable alone, refused together.
      const hh = nextHour();
      const hl = await planLoad(s, a.id, yesterday, `${hh}:00`, `${hh}:50`, { planned_quantity: "10", unit_code: "ton" });
      await assign(s, hl.load_id, f.t2, null, f.d2);
      await s.as(office);
      const haul = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: hl.load_id, order_line_id: a.haulingLine, delivered_date: yesterday, delivered_time: `${hh}:30`, quantity: "10", unit_code: "ton", external_reference: `SC-${randomUUID().slice(0, 8)}`,
      })])).rows[0].r.ticket_id;
      await s.query("select public.review_delivery_ticket($1, 'accept', '')", [haul]);
      const rows = await candidates(s, { order: a.id });
      expect(rows.find((x) => x.ticket_id === ta[0].ticket)).toMatchObject({ pickable: true, entity_ids: [stone] });
      expect(rows.find((x) => x.ticket_id === haul)).toMatchObject({ pickable: true, entity_ids: [trucking] });
      expect((await pgError(make(s, [ta[0].ticket, haul]))).message).toBe("These tickets bill from two businesses; make one invoice per business.");
      // One business: the draft comes from it.
      const one = await make(s, [haul]);
      expect((await s.query<{ n: string }>("select issued_by_entity->>'name' n from public.invoices where id = $1", [one])).rows[0].n).toMatch(/^Trucking/);
    });
  });

  it("an invoiced handoff cannot be undone, and its tickets never go on a second invoice (security review)", async () => {
    await withSession(async (s) => {
      const { office, today, yesterday, f } = await setUp(s);
      /** A delivered order, completed, checked, handed off and invoiced as a whole (a draft). */
      const invoiced = async () => {
        const o = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
        const t = await deliver(s, office, o, ["20", "18.5"], f, yesterday);
        await s.as(office);
        await s.query("select public.set_order_status($1, 'in_progress', '')", [o.id]);
        await s.query("select public.set_order_status($1, 'completed', '')", [o.id]);
        const st = (await s.query<{ exceptions_fingerprint: string | null }>("select exceptions_fingerprint from public.billing_order_status where order_id = $1", [o.id])).rows[0];
        if (st?.exceptions_fingerprint) await s.query("select public.acknowledge_billing_exceptions($1, $2, 'Test')", [o.id, st.exceptions_fingerprint]);
        await s.query("select public.hand_off_orders($1::uuid[], '', '', $2)", [[o.id], randomUUID()]);
        const handoff = (await s.query<{ id: string }>("select id from public.billing_handoff_orders where order_id = $1 and reverted_at is null", [o.id])).rows[0].id;
        const inv = (await s.query<{ id: string }>("select public.invoice_create($1) as id", [handoff])).rows[0].id;
        return { order: o, tickets: t, handoff, inv };
      };
      const a = await invoiced();

      // Undo is refused while the invoice is active, in plain words; nothing changes.
      expect(await pgError(s.query("select public.revert_billing_handoff($1, 'Wrong order')", [a.handoff])))
        .toMatchObject({ code: "22023", message: "This order is already on an invoice. Void the invoice first, then undo the handoff." });
      expect((await s.query("select 1 from public.billing_handoff_orders where id = $1 and reverted_at is null", [a.handoff])).rowCount).toBe(1);

      // A real QuickBooks send also blocks Undo, even with the invoice voided; a simulated (demo) send does not.
      await s.query("select public.invoice_void($1, 'Test: wrong price')", [a.inv]);
      await s.asAdmin();
      const send = (await s.query<{ id: string }>("insert into public.accounting_invoice_sends (company_id, handoff_order_id, status, simulated) values ($1, $2, 'sent', false) returning id", [TOP_LINE, a.handoff])).rows[0].id;
      await s.as(office);
      expect((await pgError(s.query("select public.revert_billing_handoff($1, 'Wrong order')", [a.handoff]))).message).toMatch(/^This order was sent to QuickBooks as an invoice/);
      await s.asAdmin();
      await s.query("update public.accounting_invoice_sends set simulated = true where id = $1", [send]);

      // Voided, no real send: Undo works, and the tickets can then be picked.
      await s.as(office);
      await s.query("select public.revert_billing_handoff($1, 'Wrong order')", [a.handoff]);
      expect((await candidates(s, { order: a.order.id })).map((c) => c.pickable)).toEqual([true, true]);

      // Defence in depth: with the handoff marked undone some other way while its invoice is active, the order's
      // tickets are not offered and a ticket invoice is refused.
      const b = await invoiced();
      await s.asAdmin();
      await s.query("update public.billing_handoff_orders set reverted_at = now(), revert_reason = 'test: forced' where id = $1", [b.handoff]);
      await s.as(office);
      expect((await candidates(s, { order: b.order.id })).length).toBe(0);
      expect((await pgError(make(s, [b.tickets[0].ticket]))).message).toMatch(/cannot be invoiced: This order is already on an invoice as a whole/);
    });
  });

  it("delivery per mile: its own line per load, once, and never charged again on the order", async () => {
    await withSession(async (s) => {
      const { office, today, yesterday, f } = await setUp(s);
      const a = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const ta = await deliver(s, office, a, ["20", "20"], f, yesterday);
      await s.as(office);
      const item = (await s.query<{ id: string }>("select public.delivery_setup() as id")).rows[0].id;
      const std = (await s.query<{ id: string }>("select id from public.price_lists where is_standard")).rows[0].id;
      await s.query("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 400, current_date - 60)", [std, item]);
      // No miles yet: pickable, with the next step named, no delivery charge.
      let rows = await candidates(s, { order: a.id });
      expect(rows[0]).toMatchObject({ pickable: true, delivery_cents: null });
      expect(rows[0].note).toMatch(/^No delivery charge: Type the one-way miles/);
      // 18 miles typed for the order: $72.00 per load, on each ticket of its load.
      await s.query("select public.order_set_delivery_miles($1, 18, '')", [a.id]);
      rows = await candidates(s, { order: a.id });
      for (const r of rows) expect(Number(r.delivery_cents)).toBe(7200);

      // One ticket: its line, its hauling and its load's delivery. The other load stays to charge.
      const first = await make(s, [ta[0].ticket]);
      const lines = (await invoice(s, first)).lines;
      expect(lines.map((l) => l.billed_from)).toEqual(["ticket", "follows_material", "delivery"]);
      expect(lines[2]).toMatchObject({ description: `Delivery for ticket ${lines[0].ticket_number}: 18 mi`, quantity: 18, unit_rate_cents: 400, amount_cents: 7200 });
      const facts = async () => (await s.query<{ f: { loads_charged: number; loads_to_charge: number; charge_cents: number } }>("select public.order_delivery($1) as f", [a.id])).rows[0].f;
      expect(await facts()).toMatchObject({ loads_charged: 1, loads_to_charge: 1, charge_cents: 7200 });

      // Billing adds the delivery for the other load to the order (DLV1); the invoiced load is not charged again.
      const line = (await s.query<{ id: string }>("select public.delivery_apply($1, 7200) as id", [a.id])).rows[0].id;
      expect((await s.query<{ load_id: string }>("select load_id from public.delivery_load_charges where order_line_id = $1", [line])).rows.map((r) => r.load_id)).toEqual([ta[1].load]);
      expect(await facts()).toMatchObject({ loads_to_charge: 0 });
      // That order line is billed per load, so the second ticket is still pickable and bills that load's share of it.
      rows = await candidates(s, { order: a.id });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ticket_id: ta[1].ticket, pickable: true, delivery_load_id: ta[1].load });
      expect(Number(rows[0].delivery_cents)).toBe(7200);
      const second = await make(s, [ta[1].ticket]);
      expect((await invoice(s, second)).lines.filter((l) => l.billed_from === "delivery").map((l) => l.amount_cents)).toEqual([7200]);
      // Both loads' delivery now on invoices, each once.
      expect((await s.query("select delivery_load_id from public.invoice_tickets where order_id = $1 and active and delivery_load_id is not null", [a.id])).rowCount).toBe(2);
      // Voiding the first frees its load: the order's delivery can be added for it again (once).
      await s.query("select public.invoice_void($1, 'Redo')", [first]);
      expect(await facts()).toMatchObject({ loads_to_charge: 1 });
    });
  });

  it("several tickets of one load carry its delivery once", async () => {
    await withSession(async (s) => {
      const { office, today, yesterday, f } = await setUp(s);
      const a = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const [t1] = await deliver(s, office, a, ["10"], f, yesterday);
      await s.as(office);
      const t2 = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: t1.load, order_line_id: a.materialLine, delivered_date: yesterday, delivered_time: "05:40", quantity: "4", unit_code: "ton", confirm_duplicate: true, external_reference: `SC-${randomUUID().slice(0, 8)}`,
      })])).rows[0].r.ticket_id;
      await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t2]);
      const item = (await s.query<{ id: string }>("select public.delivery_setup() as id")).rows[0].id;
      const std = (await s.query<{ id: string }>("select id from public.price_lists where is_standard")).rows[0].id;
      await s.query("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 400, current_date - 60)", [std, item]);
      await s.query("select public.order_set_delivery_miles($1, 10, '')", [a.id]);
      const id = await make(s, [t1.ticket, t2]);
      const inv = await invoice(s, id);
      expect(inv.lines.filter((l) => l.billed_from === "ticket")).toHaveLength(2);
      expect(inv.lines.filter((l) => l.billed_from === "delivery").map((l) => l.amount_cents)).toEqual([4000]);
      expect((await s.query("select 1 from public.invoice_tickets where invoice_id = $1 and delivery_load_id is not null", [id])).rowCount).toBe(1);
    });
  });

  it("support visits, other companies and signed-out requests get nothing", async () => {
    await withSession(async (s) => {
      const { office, today, yesterday, f } = await setUp(s);
      const a = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const ta = await deliver(s, office, a, ["10"], f, yesterday);
      await s.as(office);
      const id = await make(s, [ta[0].ticket]);

      // Another company: none of the rows, none of the tickets, cannot invoice them.
      const otherCompany = await s.createCompany("Other hauling (test)");
      const other = await s.createUser("owner", { companyId: otherCompany });
      await s.as(other);
      await s.query("select public.invoicing_save_settings('taviron', 30, '')");
      expect((await s.query("select * from public.invoice_tickets")).rows).toEqual([]);
      expect(await candidates(s)).toEqual([]);
      expect((await pgError(make(s, [ta[0].ticket]))).message).toMatch(/Ticket not found/);
      expect((await s.query("select 1 from public.invoices where id = $1", [id])).rowCount).toBe(0);
      // Signed out: no rights at all.
      await s.as(null);
      expect((await pgError(s.query("select * from public.invoice_tickets"))).code).toBe("42501");
      expect((await pgError(candidates(s))).code).toBe("42501");

      // A Taviron support visit can look but never make an invoice.
      await s.as(office);
      await s.query("select public.invoice_void($1, 'Test')", [id]);
      const staffId = await s.createUser(null, { membership: false });
      await s.asAdmin();
      const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [staffId])).rows[0].email;
      await s.query("set local role service_role");
      await s.query("select public.platform_admin_grant($1, 'test')", [email]);
      await s.asAdmin();
      await s.query("update private.platform_admins set level = 'support' where user_id = $1", [staffId]);
      await s.as(await s.createUser("owner"));
      await s.query("select public.support_access_grant(3)");
      await s.as(staffId);
      await s.query("select public.platform_support_enter($1, '')", [TOP_LINE]);
      expect((await candidates(s, { order: a.id })).length).toBe(1);
      expect(await pgError(make(s, [ta[0].ticket]))).toEqual({ code: "42501", message: "Taviron support cannot make invoices. Ask someone at the company who manages billing." });
    });
  });

  it("the rollback refuses while invoices made from tickets exist, otherwise removes the feature, and the migration applies again", async () => {
    await withSession(async (s) => {
      const { office, today, yesterday, f } = await setUp(s);
      const a = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 5), addDays(today, -2));
      const ta = await deliver(s, office, a, ["10"], f, yesterday);
      await s.as(office);
      await make(s, [ta[0].ticket]);
      await s.asAdmin();
      expect((await pgError(s.query(sql(`supabase/rollbacks/${MIGRATION}.down.sql`)))).message).toMatch(/Invoices made from tickets exist/);
      // Without them (removed here inside the test transaction only), the rollback runs and the migration applies again.
      await s.query("set local session_replication_role = replica");
      await s.query("delete from public.invoice_tickets");
      await s.query("delete from public.invoice_orders where invoice_id in (select id from public.invoices where source = 'tickets')");
      await s.query("delete from public.invoices where source = 'tickets'");
      await s.query("set local session_replication_role = origin");
      await s.query(sql(`supabase/rollbacks/${MIGRATION}.down.sql`));
      expect((await s.query("select 1 from pg_class where relname = 'invoice_tickets'")).rowCount).toBe(0);
      expect((await s.query("select is_nullable from information_schema.columns where table_name = 'invoices' and column_name = 'handoff_order_id'")).rows[0].is_nullable).toBe("NO");
      // Undo handoff is restored as it was (no invoice check).
      expect((await s.query<{ g: boolean }>("select position('Void the invoice first' in prosrc) > 0 g from pg_proc where proname = 'revert_billing_handoff'")).rows[0].g).toBe(false);
      await s.query(sql(`supabase/migrations/${MIGRATION}.sql`));
      expect((await s.query("select 1 from pg_class where relname = 'invoice_tickets'")).rowCount).toBe(1);
      expect((await s.query<{ g: boolean }>("select position('Void the invoice first' in prosrc) > 0 g from pg_proc where proname = 'revert_billing_handoff'")).rows[0].g).toBe(true);
    });
  });
});
