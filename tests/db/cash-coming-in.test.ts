// Cash coming in (CASH1, 20261120026700): each customer's paying habit (median days late of invoices paid in full in the
// last year, unknown under 3), the cash figures in one JSON value (never cut at 1000 rows), reminder drafts by the
// company's schedule, sending only by a person with billing.manage (held once per step, recorded as sent only with the
// server's proof), "Don't remind" respected, demo companies only simulating, money hidden without billing.view through
// the tables and the functions, other companies refused, and the rollback.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pgError, pool, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const migration = readFileSync(join(__dirname, "../../supabase/migrations/20261120026700_cash_coming_in.sql"), "utf8");
const rollback = readFileSync(join(__dirname, "../../supabase/rollbacks/20261120026700_cash_coming_in.down.sql"), "utf8")
  .replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

type World = { company: string; today: string; owner: string; office: string; dispatcher: string; customers: string[] };

/** A fresh company with an owner, office, dispatcher and three customers (fixtures written directly, rolled back). */
async function world(s: Session, opts: { demo?: boolean } = {}): Promise<World> {
  const company = await s.createCompany(`Cash Co ${randomUUID().slice(0, 6)} (test)`);
  const owner = await s.createUser("owner", { companyId: company });
  const office = await s.createUser("office", { companyId: company });
  const dispatcher = await s.createUser("dispatcher", { companyId: company });
  await s.asAdmin();
  if (opts.demo) await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [company]);
  const today = (await s.query<{ d: string }>("select private.company_today($1)::text d", [company])).rows[0].d;
  const customers: string[] = [];
  for (const name of ["Alder Paving (test)", "Birch Builders (test)", "Cedar Concrete (test)"]) {
    customers.push((await s.query<{ id: string }>("insert into public.customers (company_id, customer_number, name) values ($1, $2, $3) returning id", [company, `C-${randomUUID().slice(0, 6)}`, name])).rows[0].id);
  }
  await s.query("insert into public.invoicing_settings (company_id, issuer) values ($1, 'taviron') on conflict (company_id) do update set issuer = 'taviron'", [company]);
  return { company, today, owner, office, dispatcher, customers };
}

let seq = 0;
/** An issued invoice (fixture: written directly with the foreign-key triggers off), with optional payments. */
async function invoice(s: Session, w: World, customer: string, dueOffset: number, total: number, payments: Array<{ cents: number; offsetFromDue: number; voided?: boolean }> = []) {
  await s.asAdmin();
  await s.query("set local session_replication_role = replica");
  const id = randomUUID();
  const name = (await s.query<{ name: string }>("select name from public.customers where id = $1", [customer])).rows[0].name;
  await s.query(
    `insert into public.invoices (id, company_id, number, status, handoff_order_id, order_id, customer_id, order_number, bill_to, lines, subtotal_cents, total_cents, terms_days, issue_date, due_date)
     values ($1, $2, $3, 'issued', gen_random_uuid(), gen_random_uuid(), $4, 'ORD-T', jsonb_build_object('name', $5::text), '[]', $6, $6, 30, $7::date + $8::int - 30, $7::date + $8::int)`,
    [id, w.company, `INV-T${++seq}`, customer, name, total, w.today, dueOffset]);
  for (const p of payments) {
    await s.query(
      `insert into public.invoice_payments (company_id, invoice_id, amount_cents, received_on, method, voided_at, void_reason)
       values ($1, $2, $3, $4::date + $5::int + $6::int, 'check', $7, $8)`,
      [w.company, id, p.cents, w.today, dueOffset, p.offsetFromDue, p.voided ? new Date().toISOString() : null, p.voided ? "Bounced" : ""]);
  }
  await s.query("set local session_replication_role = origin");
  return id;
}

async function billingContact(s: Session, w: World, customer: string, email: string) {
  await s.asAdmin();
  await s.query("insert into public.customer_contacts (company_id, customer_id, name, email, is_billing) values ($1, $2, 'Accounts payable', $3, true)", [w.company, customer, email]);
}

/** The server's proof that the email service took the reminder (issued by the service role, inside this test's transaction). */
const proof = async (s: Session, company: string, reminder: string, user: string) => {
  await s.asAdmin();
  await s.query("set local role service_role");
  const { rows } = await s.query<{ id: string }>("select public.delivery_proof_issue($1, 'reminder.sent', $2) as id", [company, reminder]);
  await s.as(user);
  await s.query("select set_config('request.headers', $1, true)", [JSON.stringify({ "x-taviron-delivery-proof": rows[0].id })]);
};

describe("paying habits", () => {
  it("takes the median days late of invoices paid in full in the last year, unknown under three", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const [a, b, c] = w.customers;
      // A: paid 10, 12 and 20 days late (the last in two payments: the day the last one came counts) → 12.
      await invoice(s, w, a, -100, 10000, [{ cents: 10000, offsetFromDue: 10 }]);
      await invoice(s, w, a, -80, 10000, [{ cents: 4000, offsetFromDue: 3 }, { cents: 6000, offsetFromDue: 12 }]);
      await invoice(s, w, a, -60, 10000, [{ cents: 10000, offsetFromDue: 20 }]);
      // Not counted: part paid, a voided payment, paid more than a year ago.
      await invoice(s, w, a, -40, 10000, [{ cents: 5000, offsetFromDue: 1 }]);
      await invoice(s, w, a, -30, 10000, [{ cents: 10000, offsetFromDue: 90, voided: true }]);
      await invoice(s, w, a, -500, 10000, [{ cents: 10000, offsetFromDue: 100 }]);
      // B: only two paid → unknown. C: early payers (−2, −1, 0) → −1.
      await invoice(s, w, b, -50, 5000, [{ cents: 5000, offsetFromDue: 30 }]);
      await invoice(s, w, b, -40, 5000, [{ cents: 5000, offsetFromDue: 2 }]);
      for (const [due, late] of [[-70, -2], [-50, -1], [-20, 0]]) await invoice(s, w, c, due, 7000, [{ cents: 7000, offsetFromDue: late }]);

      await s.as(w.office);
      const habits = (await s.query<{ customer_id: string; paid_count: number; typical_days_late: number | null; earliest_days_late: number; latest_days_late: number }>(
        "select * from public.customer_paying_habits()")).rows;
      const by = new Map(habits.map((h) => [h.customer_id, h]));
      expect(by.get(a)).toMatchObject({ paid_count: 3, typical_days_late: 12, earliest_days_late: 10, latest_days_late: 20 });
      expect(by.get(b)).toMatchObject({ paid_count: 2, typical_days_late: null });
      expect(by.get(c)).toMatchObject({ paid_count: 3, typical_days_late: -1, earliest_days_late: -2, latest_days_late: 0 });

      // The cash figures: open balances (part paid counts what is left), overdue by customer, the habits.
      const cash = (await s.query<{ r: Record<string, unknown> & { open: unknown[]; open_count: number; overdue_count: number; overdue_by_customer: unknown[]; habits: unknown[]; not_invoiced: unknown; issuer: string; open_cents: string; overdue_cents: string } }>("select public.cash_coming_in() r")).rows[0].r;
      expect(cash.issuer).toBe("taviron");
      expect(cash.open_count).toBe(2); // the part-paid one and the one whose payment was voided
      expect(Number(cash.open_cents)).toBe(5000 + 10000);
      expect(Number(cash.overdue_cents)).toBe(15000);
      expect(cash.overdue_by_customer).toEqual([expect.objectContaining({ customer_id: a, count: 2 })]);
      expect(cash.habits).toHaveLength(3);
      expect(cash.not_invoiced).toMatchObject({ handed_off_cents: 0, in_review_count: 0 });
    });
  });

  it("counts every invoice past 1000 rows: the figures are one value, never a page", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.asAdmin();
      await s.query("set local session_replication_role = replica");
      // 1,105 open invoices, 1,005 of them overdue, and 1,200 paid invoices (paid 5 days late) for the habit.
      await s.query(
        `insert into public.invoices (company_id, number, status, handoff_order_id, order_id, customer_id, order_number, bill_to, lines, subtotal_cents, total_cents, terms_days, issue_date, due_date)
         select $1, 'INV-O' || g, 'issued', gen_random_uuid(), gen_random_uuid(), $2, 'ORD-T', '{"name":"Alder Paving (test)"}', '[]', 100, 100, 30, $3::date - 40, $3::date - case when g <= 1005 then 10 else -10 end
           from generate_series(1, 1105) g`, [w.company, w.customers[0], w.today]);
      await s.query(
        `with i as (insert into public.invoices (company_id, number, status, handoff_order_id, order_id, customer_id, order_number, bill_to, lines, subtotal_cents, total_cents, terms_days, issue_date, due_date)
                    select $1, 'INV-P' || g, 'issued', gen_random_uuid(), gen_random_uuid(), $2, 'ORD-T', '{"name":"Birch Builders (test)"}', '[]', 200, 200, 30, $3::date - 100, $3::date - 70
                      from generate_series(1, 1200) g returning id)
         insert into public.invoice_payments (company_id, invoice_id, amount_cents, received_on, method) select $1, i.id, 200, $3::date - 65, 'ach' from i`,
        [w.company, w.customers[1], w.today]);
      await s.query("set local session_replication_role = origin");
      await s.as(w.owner);
      const cash = (await s.query<{ r: Record<string, unknown> & { open: unknown[]; open_count: number; overdue_count: number; overdue_by_customer: unknown[]; habits: unknown[]; not_invoiced: unknown; issuer: string; open_cents: string; overdue_cents: string } }>("select public.cash_coming_in() r")).rows[0].r;
      expect(cash.open).toHaveLength(1105);
      expect(cash.open_count).toBe(1105);
      expect(Number(cash.open_cents)).toBe(110500);
      expect(cash.overdue_count).toBe(1005);
      expect(Number(cash.overdue_cents)).toBe(100500);
      const birch = (cash.habits as Array<{ customer_id: string; paid_count: number; typical_days_late: number }>).find((h) => h.customer_id === w.customers[1]);
      expect(birch).toMatchObject({ paid_count: 1200, typical_days_late: 5 });
      // Every overdue invoice is a reminder draft (30 days schedule step not reached: 10 days late → step 7).
      const drafts = (await s.query<{ n: number }>("select count(*)::int n from public.payment_reminder_drafts() where stage = 7")).rows[0].n;
      expect(drafts).toBe(1005);
    });
  });
});

describe("reminder drafts and sending", () => {
  it("drafts the latest step reached, sends only through a person, once per step, recorded with the proof", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const [a, b] = w.customers;
      const soon = await invoice(s, w, a, 2, 30000);       // due in 2 days → 3 days before
      const week = await invoice(s, w, a, -8, 40000);      // 8 days late → 7
      const month = await invoice(s, w, b, -45, 50000);    // 45 days late → 30 (not 7 or 15)
      await invoice(s, w, a, 10, 60000);                   // due in 10 days → nothing yet
      await invoice(s, w, a, -20, 70000, [{ cents: 70000, offsetFromDue: 1 }]); // paid → nothing
      await billingContact(s, w, a, "AP@Alder.example");
      await s.as(w.office);
      type D = { invoice_id: string; stage: number; to_emails: string[]; dont_remind: boolean; balance_cents: string };
      const drafts = async () => new Map((await s.query<D>("select * from public.payment_reminder_drafts()")).rows.map((d) => [d.invoice_id, d]));
      let d = await drafts();
      expect([...d.keys()].sort()).toEqual([soon, week, month].sort());
      expect(d.get(soon)!.stage).toBe(-3);
      expect(d.get(week)!.stage).toBe(7);
      expect(d.get(month)!.stage).toBe(30);
      expect(d.get(week)!.to_emails).toEqual(["ap@alder.example"]);
      expect(d.get(month)!.to_emails).toEqual([]); // no billing contact: shown, not sendable
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 30, 'live')", [month]))).message).toMatch(/no billing email/);
      // A stale step (the page was open while the invoice moved on) is refused.
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 15, 'live')", [week]))).code).toBe("PT409");

      // Live send: the step is held; a second begin is refused; finishing as sent needs the server's proof.
      const begun = (await s.query<{ r: { id: string; status: string; to: string[] } }>("select public.payment_reminder_begin($1, 7, 'live') r", [week])).rows[0].r;
      expect(begun).toMatchObject({ status: "sending", to: ["ap@alder.example"] });
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 7, 'live')", [week]))).code).toBe("PT409");
      expect((await pgError(s.query("select public.payment_reminder_finish($1, true, 'msg_1', '')", [begun.id]))).message).toMatch(/not confirmed by the email/);
      // Only the person who began it finishes it.
      await s.as(w.owner);
      expect((await pgError(s.query("select public.payment_reminder_finish($1, true, 'msg_1', '')", [begun.id]))).message).toMatch(/not being sent by you/);
      await s.as(w.office);
      await proof(s, w.company, begun.id, w.office);
      expect((await s.query<{ r: string }>("select public.payment_reminder_finish($1, true, 'msg_1', '') r", [begun.id])).rows[0].r).toBe("sent");
      await s.query("select set_config('request.headers', '', true)");
      const row = (await s.query("select status, mode, to_emails, sent_by, provider_message_id, finished_at from public.payment_reminders where id = $1", [begun.id])).rows[0];
      expect(row).toMatchObject({ status: "sent", mode: "live", to_emails: ["ap@alder.example"], sent_by: w.office, provider_message_id: "msg_1" });
      expect(row.finished_at).not.toBeNull();
      d = await drafts();
      expect(d.has(week)).toBe(false); // reminded at this step
      await s.asAdmin();
      expect((await s.query("select 1 from public.audit_events where entity_id = $1 and action = 'invoice.reminder_sent' and actor_id = $2", [week, w.office])).rowCount).toBe(1);
      await s.as(w.office);

      // Test mode and previews never count as reminded; a failed send frees the step.
      const t = (await s.query<{ r: { id: string } }>("select public.payment_reminder_begin($1, -3, 'test') r", [soon])).rows[0].r;
      await proof(s, w.company, t.id, w.office);
      expect((await s.query<{ r: string }>("select public.payment_reminder_finish($1, true, '', '') r", [t.id])).rows[0].r).toBe("test_sent");
      await s.query("select set_config('request.headers', '', true)");
      expect((await s.query<{ r: { status: string } }>("select public.payment_reminder_begin($1, -3, 'preview') r", [soon])).rows[0].r.status).toBe("preview");
      const f = (await s.query<{ r: { id: string } }>("select public.payment_reminder_begin($1, -3, 'live') r", [soon])).rows[0].r;
      expect((await s.query<{ r: string }>("select public.payment_reminder_finish($1, false, '', 'Email service rejected the message (422).') r", [f.id])).rows[0].r).toBe("failed");
      expect((await drafts()).has(soon)).toBe(true);
      // A real company never records a simulated demo send.
      expect((await pgError(s.query("select public.payment_reminder_begin($1, -3, 'demo')", [soon]))).code).toBe("42501");
      // Nobody writes the records directly.
      expect((await pgError(s.query("insert into public.payment_reminders (company_id, invoice_id, customer_id, stage, mode, status, to_emails, balance_cents, sent_by, finished_at) values ($1, $2, $3, -3, 'live', 'sent', '{x@y.example}', 1, $4, now())", [w.company, soon, a, w.office]))).code).toBe("42501");
      expect((await pgError(s.query("update public.payment_reminders set status = 'sent' where id = $1", [f.id]))).code).toBe("42501");
    });
  });

  it("never sends without a signed-in person", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const inv = await invoice(s, w, w.customers[0], -8, 1000);
      await billingContact(s, w, w.customers[0], "ap@alder.example");
      // The server's own account (no person): refused, so no job or schedule can send.
      await s.asAdmin();
      await s.query("set local role service_role");
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 7, 'live')", [inv]))).code).not.toBe("");
      await s.asAdmin();
      expect((await s.query("select 1 from public.payment_reminders where invoice_id = $1", [inv])).rowCount).toBe(0);
      // Signed out: no access at all.
      await s.as(null);
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 7, 'live')", [inv]))).code).toBe("42501");
      expect((await pgError(s.query("select public.cash_coming_in()"))).code).toBe("42501");
      // Nothing in the database sends on a schedule: no cron job names reminders.
      await s.asAdmin();
      const cron = await s.query("select 1 from pg_namespace where nspname = 'cron'");
      if (cron.rowCount) expect((await s.query("select 1 from cron.job where command ilike '%reminder%'")).rowCount).toBe(0);
    });
  });

  it("respects Don't remind and the company's schedule", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const [a] = w.customers;
      const inv = await invoice(s, w, a, -8, 1000);
      await billingContact(s, w, a, "ap@alder.example");
      await s.as(w.dispatcher);
      expect((await pgError(s.query("select public.payment_reminder_set_customer($1, true, '')", [a]))).code).toBe("42501");
      expect((await pgError(s.query("select public.payment_reminder_save_schedule('{5}')"))).code).toBe("42501");
      await s.as(w.office);
      await s.query("select public.payment_reminder_set_customer($1, true, 'Pays by contract only')", [a]);
      const d = (await s.query<{ dont_remind: boolean }>("select dont_remind from public.payment_reminder_drafts() where invoice_id = $1", [inv])).rows[0];
      expect(d.dont_remind).toBe(true);
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 7, 'live')", [inv]))).message).toMatch(/Don't remind/);
      await s.query("select public.payment_reminder_set_customer($1, false, '')", [a]);
      expect((await s.query<{ r: { status: string } }>("select public.payment_reminder_begin($1, 7, 'preview') r", [inv])).rows[0].r.status).toBe("preview");

      // Schedule: validated, sorted, distinct; empty turns drafts off; a later step drafts again.
      expect((await pgError(s.query("select public.payment_reminder_save_schedule('{200}')"))).message).toMatch(/120 days/);
      expect((await pgError(s.query("select public.payment_reminder_save_schedule('{1,2,3,4,5,6,7}')"))).message).toMatch(/at most 6/);
      expect((await s.query<{ r: number[] }>("select public.payment_reminder_save_schedule('{10,-5,5,5}') r")).rows[0].r).toEqual([-5, 5, 10]);
      expect((await s.query<{ stage: number }>("select stage from public.payment_reminder_drafts() where invoice_id = $1", [inv])).rows[0].stage).toBe(5);
      await s.query("select public.payment_reminder_save_schedule('{}')");
      expect((await s.query("select 1 from public.payment_reminder_drafts()")).rowCount).toBe(0);
    });
  });

  it("a demo company only simulates, and never sends", async () => {
    await withSession(async (s) => {
      const w = await world(s, { demo: true });
      const inv = await invoice(s, w, w.customers[0], -16, 1000);
      await billingContact(s, w, w.customers[0], "ap@alder.example");
      await s.as(w.office);
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 15, 'live')", [inv]))).message).toMatch(/demo company never sends/);
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 15, 'test')", [inv]))).message).toMatch(/demo company never sends/);
      const r = (await s.query<{ r: { id: string; status: string } }>("select public.payment_reminder_begin($1, 15, 'demo') r", [inv])).rows[0].r;
      expect(r.status).toBe("demo_simulated");
      expect((await s.query("select 1 from public.payment_reminder_drafts() where invoice_id = $1", [inv])).rowCount).toBe(0);
      expect((await pgError(s.query("select public.payment_reminder_finish($1, true, '', '')", [r.id]))).message).toMatch(/not being sent by you/);
    });
  });
});

describe("who sees the money", () => {
  it("money is hidden without billing.view, through the tables and the functions; other companies are refused", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const [a] = w.customers;
      const inv = await invoice(s, w, a, -8, 1000);
      await billingContact(s, w, a, "ap@alder.example");
      await s.as(w.office);
      await s.query("select public.payment_reminder_set_customer($1, true, '')", [a]);
      await s.query("select public.payment_reminder_set_customer($1, false, '')", [a]);
      await s.query("select public.payment_reminder_save_schedule('{-3,7}')");
      await s.query("select public.payment_reminder_begin($1, 7, 'preview')", [inv]);

      await s.as(w.dispatcher);
      for (const t of ["payment_reminders", "payment_reminder_settings", "customer_reminder_settings", "invoices"]) {
        expect((await s.query(`select 1 from public.${t}`)).rowCount, t).toBe(0);
      }
      for (const fn of ["cash_coming_in()", "customer_paying_habits()", "payment_reminder_drafts()"]) {
        expect((await pgError(s.query(`select * from public.${fn}`))).code, fn).toBe("42501");
      }
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 7, 'live')", [inv]))).code).toBe("42501");

      // Another company's owner: sees nothing of this company and cannot act on its invoices or customers.
      const other = await s.createCompany("Other Cash Co (test)");
      const otherOwner = await s.createUser("owner", { companyId: other });
      await s.as(otherOwner);
      for (const t of ["payment_reminders", "payment_reminder_settings", "customer_reminder_settings"]) {
        expect((await s.query(`select 1 from public.${t} where company_id = $1`, [w.company])).rowCount, t).toBe(0);
      }
      const cash = (await s.query<{ r: { open_count: number; habits: unknown[] } }>("select public.cash_coming_in() r")).rows[0].r;
      expect(cash.open_count).toBe(0);
      expect((await s.query("select 1 from public.payment_reminder_drafts()")).rowCount).toBe(0);
      expect((await pgError(s.query("select public.payment_reminder_begin($1, 7, 'live')", [inv]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.payment_reminder_set_customer($1, true, '')", [a]))).code).toBe("P0002");
    });
  });
});

describe("rollback", () => {
  it("the rollback removes everything and the migration applies again", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      await s.query(rollback);
      expect((await s.query("select to_regclass('public.payment_reminders') t")).rows[0].t).toBeNull();
      expect((await s.query("select count(*)::int n from pg_proc where proname in ('cash_coming_in', 'customer_paying_habits') or proname like 'payment_reminder%'")).rows[0].n).toBe(0);
      await s.query(migration);
      expect((await s.query("select to_regclass('public.payment_reminders') t")).rows[0].t).toBe("payment_reminders");
    });
  });
});
