// Bill what was delivered (BILL1, owner decision 2026-11-30; migration 20261120027300). The walkthrough case INV-1012:
// material 220 t @ $14.50 and hauling 220 t @ $6.00 on separate per-unit lines, 22.4 t delivered on one accepted ticket.
// The preview, the handoff snapshot, the invoice (lines, totals, issue), the handoff file, the QuickBooks payload, the
// ticket shares (pay by ticket) and the Profit report all show 22.4 t: $324.80 + $134.40 = $459.20. A ticket-billed line
// with nothing delivered is billed $0 with its exception, never the ordered quantity; issuing refuses a line whose amount
// is not its quantity times its rate, and a draft or handoff from before the rule; the rollback is tested.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildQboInvoice } from "@/lib/accounting/qbo";
import { buildInvoiceDraft, type DraftCharge, type DraftOrderLine, type DraftTicket } from "@/lib/billing/invoice-draft";
import { HANDOFF_CSV_COLUMNS, handoffCsv, type HandoffSnapshot } from "@/lib/billing/rules";
import { addDays } from "@/lib/dates";
import { parseCsv } from "@/lib/platform/imports";
import { assign, businessToday, fleet, planLoad } from "./fixtures";
import { pgError, pool, sampleIds, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

type Row = Record<string, unknown>;
const MIGRATION = "20261120027300_bill_delivered_quantity";
const sql = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8").replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

/**
 * A completed order like INV-1012: "#53 limestone base" 220 t @ $14.50 and "Hauling, pit to job site" 220 t @ $6.00
 * (or `haulUnit`), one accepted ticket per entry of `tons` on the material line, not handed off yet.
 */
async function inv1012(s: Session, office: string, tons: string[], haulUnit = "ton") {
  const ids = await sampleIds(s);
  const today = await businessToday(s);
  const yesterday = addDays(today, -1);
  const f = await fleet(s, office, yesterday);
  // The prices are the order's own (not the price list), so someone who sets prices writes the order.
  await s.as(await s.createUser("owner"));
  const r = (await s.query<{ r: { order_id: string; order_number: string } }>("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
    customer_id: ids.customerId, site_line1: "12 Quarry Road (test)", order_date: addDays(today, -2),
    lines: [
      { kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "#53 limestone base", unit_code: "ton", quantity: "220", unit_rate_cents: 1450 },
      { kind: "hauling", calc_method: "per_unit", charge_item_id: ids.haulTonId, description: "Hauling, pit to job site", unit_code: haulUnit, quantity: haulUnit === "ton" ? "220" : "10", unit_rate_cents: 600 },
    ],
  })])).rows[0].r;
  const id = r.order_id;
  await s.as(office);
  await s.query("select public.set_order_status($1, 'confirmed', '')", [id]);
  await s.query("select public.update_order_schedule($1, null, $2::jsonb)", [id, JSON.stringify({ scheduled_start: addDays(today, -2), scheduled_end: addDays(today, 2) })]);
  await s.query("select public.set_order_status($1, 'scheduled', '')", [id]);
  const lines = (await s.query<{ id: string }>("select id from public.order_lines where order_id = $1 order by line_no", [id])).rows;
  const tickets: string[] = [];
  for (const [i, q] of tons.entries()) {
    const load = await planLoad(s, id, yesterday, `0${7 + 2 * i}:00`, `0${8 + 2 * i}:00`, { planned_quantity: q, unit_code: "ton" });
    await assign(s, load.load_id, f.t1, null, f.d1);
    await s.as(office);
    const t = (await s.query<{ r: { ticket_id: string; ticket_number: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
      load_id: load.load_id, order_line_id: lines[0].id, delivered_date: yesterday, delivered_time: `0${7 + 2 * i}:30`, quantity: q, unit_code: "ton",
      external_reference: `SC-${randomUUID().slice(0, 8)}`,
    })])).rows[0].r;
    await s.query("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
    tickets.push(t.ticket_number);
  }
  await s.query("select public.set_order_status($1, 'in_progress', '')", [id]);
  await s.query("select public.set_order_status($1, 'completed', '')", [id]);
  const customer = (await s.query<{ c: string }>("select customer_id c from public.orders where id = $1", [id])).rows[0].c;
  return { id, number: r.order_number, material: lines[0].id, hauling: lines[1].id, tickets, customer, yesterday };
}

async function acknowledgeAndHandOff(s: Session, orderId: string) {
  const st = (await s.query<{ exceptions_fingerprint: string; exceptions_count: number }>("select exceptions_fingerprint, exceptions_count from public.billing_order_status where order_id = $1", [orderId])).rows[0];
  if (st.exceptions_count > 0) await s.query("select public.acknowledge_billing_exceptions($1, $2, 'Bill what was delivered (test)')", [orderId, st.exceptions_fingerprint]);
  await s.query("select public.hand_off_orders($1::uuid[], '', '', $2)", [[orderId], randomUUID()]);
  return (await s.query<{ id: string; snapshot: HandoffSnapshot }>("select id, snapshot from public.billing_handoff_orders where order_id = $1 and reverted_at is null", [orderId])).rows[0];
}

const charges = async (s: Session, orderId: string) =>
  (await s.query<Row>("select line_id, basis, follows_line_id, billed_quantity::text as billed_quantity, amount_cents::int as amount_cents from public.billing_charges(array[$1::uuid]) order by amount_cents desc", [orderId])).rows as unknown as DraftCharge[];

describe("BILL1: the invoice charges what was delivered", () => {
  it("INV-1012: preview, handoff, invoice, file, QuickBooks, ticket payment and profit all bill 22.4 t ($459.20)", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const owner = await s.createUser("owner");
      const o = await inv1012(s, office, ["22.4"]);

      // The hauling line follows the material line, so only the material's short delivery is an exception.
      const kinds = (await s.query<{ kind: string; line_id: string | null }>("select kind, line_id from public.billing_exceptions where order_id = $1", [o.id])).rows;
      expect(kinds).toEqual([{ kind: "line_quantity", line_id: o.material }]);

      // The preview (billing page) reads the same rule the handoff uses.
      const c = await charges(s, o.id);
      expect(c).toEqual([
        { line_id: o.material, basis: "delivered", follows_line_id: null, billed_quantity: "22.400", amount_cents: 32480 },
        { line_id: o.hauling, basis: "follows_material", follows_line_id: o.material, billed_quantity: "22.400", amount_cents: 13440 },
      ]);
      const lines = (await s.query<Row>("select l.id, l.line_no, l.kind, l.calc_method, l.description, l.unit_code, l.quantity::text as quantity, l.unit_rate_cents::int as unit_rate_cents, l.percent_bp, l.taxable, a.amount_cents::int as amount_cents from public.order_lines l join public.order_line_amounts(array[$1::uuid]) a on a.line_id = l.id where l.order_id = $1", [o.id])).rows as unknown as DraftOrderLine[];
      const tickets = (await s.query<Row>("select order_line_id, status, quantity::text as quantity, unit_code from public.delivery_tickets where order_id = $1", [o.id])).rows as unknown as DraftTicket[];
      const draft = buildInvoiceDraft({ lines, tickets, charges: c, taxRateBp: 0, orderTotalCents: 451000, readiness: "blocked" })!;
      expect(draft.lines.map((l) => [l.quantity, l.amountCents])).toEqual([[22.4, 32480], [22.4, 13440]]);
      expect(draft.totalCents).toBe(45920);

      // The handoff snapshot: the quantity charged, the order's own figures beside it.
      const h = await acknowledgeAndHandOff(s, o.id);
      const snap = h.snapshot as HandoffSnapshot & { order: { ordered_total_cents: number } };
      expect(snap.billing_rule).toBe("delivered");
      expect(snap.order).toMatchObject({ subtotal_cents: 45920, discount_cents: 0, tax_cents: 0, total_cents: 45920, ordered_total_cents: 451000 });
      expect(snap.lines.map((l) => [Number(l.quantity), l.amount_cents, l.billed_from, Number(l.ordered_quantity), l.ordered_amount_cents])).toEqual([
        [22.4, 32480, "delivered", 220, 319000],
        [22.4, 13440, "follows_material", 220, 132000],
      ]);
      expect(snap.order.total_cents).toBe(draft.totalCents);

      // The handoff file and the QuickBooks invoice show the same quantity and amount.
      const csv = parseCsv(handoffCsv({ batch_number: "B-1", reference: "" }, [snap])).slice(1);
      const col = (r: string[], n: (typeof HANDOFF_CSV_COLUMNS)[number]) => r[HANDOFF_CSV_COLUMNS.indexOf(n)];
      expect(csv.map((r) => [col(r, "billed_quantity"), col(r, "line_amount")])).toEqual([["22.4", "324.80"], ["22.4", "134.40"]]);
      const qbo = buildQboInvoice(snap, { customerId: "1", itemId: "2" }, "B-1");
      expect(qbo.Line.map((l) => [l.Amount, l.SalesItemLineDetail?.Qty, l.SalesItemLineDetail?.UnitPrice])).toEqual([[324.8, 22.4, 14.5], [134.4, 22.4, 6]]);

      // Pay by ticket (QuickBooks invoicing): the ticket owes 22.4 t × ($14.50 + $6.00) = $459.20, the billed total.
      type Bal = { tickets: Array<{ handoff_order_id: string; ticket_number: string; billed_cents: number; open_cents: number }> };
      const bal = async () => (await s.query<{ r: Bal }>("select public.customer_ticket_balances($1) r", [o.customer])).rows[0].r.tickets.filter((t) => t.handoff_order_id === h.id);
      expect((await bal()).map((t) => [t.ticket_number, t.billed_cents])).toEqual([[o.tickets[0], 45920]]);

      // The Taviron invoice: the same lines and totals; issuing passes the arithmetic check.
      await s.query("select public.invoicing_save_settings('taviron', 30, '')");
      const inv = (await s.query<{ r: string }>("select public.invoice_create($1) r", [h.id])).rows[0].r;
      const stored = (await s.query<{ lines: Array<{ quantity: number; amount_cents: number }>; subtotal_cents: string; total_cents: string }>("select lines, subtotal_cents, total_cents from public.invoices where id = $1", [inv])).rows[0];
      expect(stored.lines.map((l) => [Number(l.quantity), l.amount_cents])).toEqual([[22.4, 32480], [22.4, 13440]]);
      expect([Number(stored.subtotal_cents), Number(stored.total_cents)]).toEqual([45920, 45920]);
      await s.query("select public.invoice_issue($1, null)", [inv]);
      // Paid by ticket: the ticket's share pays the whole invoice; ticket and invoice agree.
      const today = await businessToday(s);
      await s.as(office);
      await s.query("select public.customer_payment_record($1::jsonb)", [JSON.stringify({ customer_id: o.customer, amount_cents: 45920, received_on: today, method: "check", reference: "1012", note: "",
        tickets: [{ handoff_order_id: h.id, ticket_number: o.tickets[0], amount_cents: 45920 }] })]);
      expect((await bal())[0].open_cents).toBe(0);
      await s.asAdmin();
      expect(Number((await s.query<{ b: string }>("select private.invoice_balance($1) b", [inv])).rows[0].b)).toBe(0);

      // Profit counts the same revenue for the ticket.
      await s.as(owner);
      const rev = (await s.query<{ revenue_cents: string }>("select revenue_cents from public.profit_loads($1, $1) where order_id = $2", [o.yesterday, o.id])).rows;
      expect(rev.map((r) => Number(r.revenue_cents))).toEqual([45920]);
    });
  });

  it("two tickets: each owes its tons × both rates, and the tickets add up to the invoice", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const o = await inv1012(s, office, ["12", "10.4"]);
      const h = await acknowledgeAndHandOff(s, o.id);
      expect(h.snapshot.order.total_cents).toBe(45920);
      type Bal = { tickets: Array<{ handoff_order_id: string; ticket_number: string; billed_cents: number }> };
      const t = (await s.query<{ r: Bal }>("select public.customer_ticket_balances($1) r", [o.customer])).rows[0].r.tickets.filter((x) => x.handoff_order_id === h.id);
      const by = new Map(t.map((x) => [x.ticket_number, x.billed_cents]));
      expect(by.get(o.tickets[0])).toBe(12 * 2050);
      expect(by.get(o.tickets[1])).toBe(Math.round(10.4 * 2050));
      expect(t.reduce((n, x) => n + x.billed_cents, 0)).toBe(45920);
    });
  });

  it("a ticket-billed line with nothing delivered is billed $0 with its exception, never the ordered quantity", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      // Hauling per load cannot follow tons of material: no tickets of its own, so nothing delivered.
      const o = await inv1012(s, office, ["22.4"], "load");
      const kinds = (await s.query<{ kind: string; line_id: string | null }>("select kind, line_id from public.billing_exceptions where order_id = $1 order by kind", [o.id])).rows;
      expect(kinds).toEqual([{ kind: "line_no_tickets", line_id: o.hauling }, { kind: "line_quantity", line_id: o.material }]);
      expect((await s.query<{ readiness: string }>("select readiness from public.billing_order_status where order_id = $1", [o.id])).rows[0].readiness).toBe("blocked");
      expect((await charges(s, o.id)).find((c) => c.line_id === o.hauling)).toMatchObject({ basis: "not_delivered", billed_quantity: "0", amount_cents: 0 });
      const h = await acknowledgeAndHandOff(s, o.id);
      expect(h.snapshot.lines.map((l) => [l.billed_from, Number(l.quantity), l.amount_cents])).toEqual([["delivered", 22.4, 32480], ["not_delivered", 0, 0]]);
      expect(h.snapshot.order.total_cents).toBe(32480);
    });
  });

  it("issuing refuses a line whose amount is not quantity × rate, and a draft or handoff that charges the ordered quantity", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const o = await inv1012(s, office, ["22.4"]);
      const h = await acknowledgeAndHandOff(s, o.id);
      await s.query("select public.invoicing_save_settings('taviron', 30, '')");
      const inv = (await s.query<{ r: string }>("select public.invoice_create($1) r", [h.id])).rows[0].r;

      // Tampered: the material line claims $3,190 for 22.4 t (totals changed to match).
      await s.asAdmin();
      await s.query("update public.invoices set lines = jsonb_set(lines, '{0,amount_cents}', '319000'), subtotal_cents = 332440, total_cents = 332440 where id = $1", [inv]);
      await s.as(office);
      expect((await pgError(s.query("select public.invoice_issue($1, null)", [inv]))).message).toBe("The amount of #53 limestone base is not its quantity times its rate. The invoice was not issued.");
      // Lines right, totals not.
      await s.asAdmin();
      await s.query("update public.invoices set lines = jsonb_set(lines, '{0,amount_cents}', '32480') where id = $1", [inv]);
      await s.as(office);
      expect((await pgError(s.query("select public.invoice_issue($1, null)", [inv]))).message).toMatch(/do not add up to its totals/);

      // The shape of a draft made before the rule: ordered 220 t charged while 22.4 t was delivered.
      await s.asAdmin();
      await s.query(`update public.invoices set lines = (select jsonb_agg((l - 'billed_from') || jsonb_build_object('quantity', l -> 'ordered_quantity', 'amount_cents', l -> 'ordered_amount_cents') order by (l ->> 'line_no')::int)
                       from jsonb_array_elements(lines) l), subtotal_cents = 451000, total_cents = 451000 where id = $1`, [inv]);
      await s.as(office);
      expect((await pgError(s.query("select public.invoice_issue($1, null)", [inv]))).message).toMatch(/charges the ordered quantity, not what was delivered/);

      // A handoff of that shape is not invoiced, combined or sent to QuickBooks.
      await s.query("select public.invoice_void($1, 'Test')", [inv]);
      await s.asAdmin();
      await s.query("set local session_replication_role = replica");
      await s.query(`update public.billing_handoff_orders set snapshot = (snapshot - 'billing_rule') || jsonb_build_object('lines', (select jsonb_agg((l - 'billed_from') || jsonb_build_object('quantity', l -> 'ordered_quantity', 'amount_cents', l -> 'ordered_amount_cents') order by (l ->> 'line_no')::int)
                       from jsonb_array_elements(snapshot -> 'lines') l)) where id = $1`, [h.id]);
      await s.query("set local session_replication_role = origin");
      await s.as(office);
      expect((await pgError(s.query("select public.invoice_create($1)", [h.id]))).message).toMatch(/Undo the handoff and hand the order off again/);
      expect((await s.query("select 1 from public.invoice_combine_candidates() where handoff_order_id = $1", [h.id])).rowCount).toBe(0);
      expect((await pgError(s.query("select public.accounting_begin_send($1, null, false)", [h.id]))).message).toMatch(/Undo the handoff and hand the order off again/);
    });
  });

  it("an acknowledgment of a line without tickets made before the rule (billed as ordered) no longer approves the order", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const o = await inv1012(s, office, ["22.4"], "load");
      type St = { readiness: string; exceptions_fingerprint: string; company_id: string };
      const status = async () => (await s.query<St>("select readiness, exceptions_fingerprint, company_id from public.billing_order_status where order_id = $1", [o.id])).rows[0];
      const keys = (await s.query<{ key: string; kind: string }>("select key, kind from public.billing_exceptions where order_id = $1 order by key", [o.id])).rows;
      expect(keys.find((k) => k.kind === "line_no_tickets")!.key).toContain(":line_no_tickets:billed-delivered:");
      expect(keys.find((k) => k.kind === "line_quantity")!.key).not.toContain("billed-delivered");
      // The acknowledgment as it was recorded before 20261120027300: the same exceptions under the older key.
      const oldKeys = keys.map((k) => k.key.replace(":line_no_tickets:billed-delivered:", ":line_no_tickets:")).sort();
      await s.asAdmin();
      const oldFingerprint = (await s.query<{ f: string }>("select md5(string_agg(k, ',' order by k)) f from unnest($1::text[]) k", [oldKeys])).rows[0].f;
      const st = await status();
      expect(oldFingerprint).not.toBe(st.exceptions_fingerprint);
      await s.query("insert into public.billing_reviews (company_id, order_id, fingerprint, exceptions, reason, decided_by) values ($1, $2, $3, '[]', 'Bill the hauling as ordered (old meaning)', $4)",
        [st.company_id, o.id, oldFingerprint, office]);
      await s.as(office);
      expect((await status()).readiness).toBe("blocked");
      expect((await pgError(s.query("select public.hand_off_orders($1::uuid[], '', '', $2)", [[o.id], randomUUID()]))).message).toMatch(/Only orders that are ready to bill/);
      // Confirmed again under the new meaning ($0 for the hauling line): ready.
      await s.query("select public.acknowledge_billing_exceptions($1, $2, 'Hauling not delivered: billed $0 (test)')", [o.id, st.exceptions_fingerprint]);
      expect((await status()).readiness).toBe("ready");
    });
  });

  it("hand_off_orders refuses an order of another dispatch base; owners and people without a base list are not limited", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const o = await inv1012(s, office, ["22.4"]);
      const owner = await s.createUser("owner");
      await s.asAdmin();
      const v = (await s.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'growth' order by version desc limit 1")).rows[0].id;
      await s.query("insert into private.company_lifecycle (company_id, plan_version_id) values ($1, $2) on conflict (company_id) do update set plan_version_id = excluded.plan_version_id", [TOP_LINE, v]);
      await s.as(owner);
      const north = (await s.query<{ id: string }>("insert into public.dispatch_bases (code, name, timezone) values ($1, 'North (test)', 'America/Chicago') returning id", [`N${randomUUID().slice(0, 5)}`])).rows[0].id;
      await s.query("select public.set_order_base($1, $2)", [o.id, north]);
      const st = (await s.query<{ exceptions_fingerprint: string }>("select exceptions_fingerprint from public.billing_order_status where order_id = $1", [o.id])).rows[0];
      await s.query("select public.acknowledge_billing_exceptions($1, $2, 'Bill what was delivered (test)')", [o.id, st.exceptions_fingerprint]);
      const main = (await s.query<{ id: string }>("select id from public.dispatch_bases where is_default")).rows[0].id;
      const limited = await s.createUser("office");
      await s.query("select public.set_person_bases($1, $2::uuid[])", [limited, [main]]);
      await s.as(limited);
      expect((await pgError(s.query("select public.hand_off_orders($1::uuid[], '', '', $2)", [[o.id], randomUUID()]))).message).toBe("Order not found.");
      // Someone without a base list (and the owner) hands it off.
      await s.as(office);
      await s.query("select public.hand_off_orders($1::uuid[], '', '', $2)", [[o.id], randomUUID()]);
      expect((await s.query<{ readiness: string }>("select readiness from public.billing_order_status where order_id = $1", [o.id])).rows[0].readiness).toBe("handed_off");
    });
  });

  it("billing_charges: billing viewers of the company only", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const o = await inv1012(s, office, ["22.4"]);
      await s.as(await s.createUser("dispatcher"));
      expect((await pgError(s.query("select * from public.billing_charges(array[$1::uuid])", [o.id]))).code).toBe("42501");
      const other = await s.createCompany(`Other ${randomUUID().slice(0, 6)}`);
      await s.as(await s.createUser("owner", { companyId: other }));
      expect((await s.query("select * from public.billing_charges(array[$1::uuid])", [o.id])).rowCount).toBe(0);
      await s.asAdmin();
      for (const fn of ["private.billing_line_charges(uuid)", "private.billing_order_totals(uuid)"]) {
        expect((await s.query<{ ok: boolean }>("select has_function_privilege('authenticated', $1, 'execute') ok", [fn])).rows[0].ok, fn).toBe(false);
      }
    });
  });

  it("rolls back and re-applies cleanly", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const has = async () => (await s.query<{ n: number }>("select count(*)::int n from pg_proc where proname in ('billing_line_charges', 'billing_charges', 'invoice_lines_check', 'lines_bill_ordered', 'billing_order_totals')")).rows[0].n;
      expect(await has()).toBe(5);
      await s.query(sql(`supabase/rollbacks/${MIGRATION}.down.sql`));
      expect(await has()).toBe(0);
      const def = async () => (await s.query<{ d: string }>("select pg_get_functiondef('public.hand_off_orders'::regproc) d")).rows[0].d;
      expect(await def()).not.toMatch(/billing_line_charges/);
      expect((await s.query("select 1 from pg_trigger where tgname = 'invoice_lines_check'")).rowCount).toBe(0);
      await s.query(sql(`supabase/migrations/${MIGRATION}.sql`));
      expect(await has()).toBe(5);
      expect(await def()).toMatch(/billing_line_charges/);
    });
  });
});
