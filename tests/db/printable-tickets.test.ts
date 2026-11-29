// Printable delivery tickets (TKP1, owner 2026-11-28; migration 20261120026100): blank ticket pads reserve the
// company's next numbers in one locked step, so ranges never overlap (also under simultaneous prints, which this test
// commits on real connections, then removes its ranges and restores the counter; its three office sign-ins are fixed
// test users kept between runs with their membership switched off, because their history lines are append-only); a request sent twice prints one range; the starting number is
// set once, before the first print; numbers never look like Taviron's own ticket numbers; other companies, roles
// without tickets.edit and people without settings.manage are refused; a demo's ranges are marked sample and stay in
// the demo. The printed copy's extras: the matched pit ticket for reviewers only, and the sample label.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { PAD_DEFAULT_FIRST, PAD_MAX_COUNT } from "@/lib/tickets/pads";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, readAsAdmin, TOP_LINE, withoutPermission, withSession, type Session } from "./helpers";

interface Range { id: string; first_number: number; last_number: number; count: number; sample: boolean; already: boolean }

// Fixed test users for the committed test (history lines name them, so they are kept and only switched off afterwards).
const CONCURRENT_USERS = ["7c3b1e2a-0001-4a11-9d00-7ad5000000a1", "7c3b1e2a-0001-4a11-9d00-7ad5000000a2", "7c3b1e2a-0001-4a11-9d00-7ad5000000a3"];
let usersUsed = false;
const committedKeys: string[] = [];
let counterBefore: { next_number: string; start_set_by: string | null; start_set_at: string | null } | null | undefined;

afterAll(async () => {
  // The simultaneous-print test commits: remove its ranges and put Top Line's counter back as it was.
  if (counterBefore !== undefined) {
    await pool.query("delete from public.ticket_pad_ranges where company_id = $1 and request_key = any($2::uuid[])", [TOP_LINE, committedKeys]);
    if (counterBefore === null) await pool.query("delete from public.ticket_pad_counters where company_id = $1", [TOP_LINE]);
    else await pool.query("update public.ticket_pad_counters set next_number = $2, start_set_by = $3, start_set_at = $4 where company_id = $1", [TOP_LINE, counterBefore.next_number, counterBefore.start_set_by, counterBefore.start_set_at]);
  }
  if (usersUsed) await pool.query("update public.company_memberships set active = false where company_id = $1 and user_id = any($2::uuid[])", [TOP_LINE, CONCURRENT_USERS]);
  await pool.end();
});

const reserve = (s: Session, count: number, key: string = randomUUID()) =>
  s.query<{ r: Range }>("select public.ticket_pad_reserve($1, $2) as r", [count, key]).then((x) => x.rows[0].r);

describe("blank ticket pads (TKP1)", () => {
  it("continue from the last range, never overlap, are idempotent per request and are recorded with who and when", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      await s.as(office);
      const a = await reserve(s, 10);
      const b = await reserve(s, 4);
      expect(b.first_number).toBe(a.last_number + 1);
      expect(b.last_number - b.first_number + 1).toBe(4);
      expect(a.sample).toBe(false);
      // The same request again: the same range, nothing new.
      const key = randomUUID();
      const c = await reserve(s, 6, key);
      expect(await reserve(s, 6, key)).toMatchObject({ id: c.id, first_number: c.first_number, already: true });
      expect((await s.query<{ next_number: string }>("select next_number::text from public.ticket_pad_counters")).rows[0].next_number).toBe(String(c.last_number + 1));
      const row = (await s.query("select printed_by, ticket_count from public.ticket_pad_ranges where id = $1", [c.id])).rows[0];
      expect(row).toEqual({ printed_by: office, ticket_count: 6 });
      const audit = await readAsAdmin<{ action: string }>(s, office, "select action from public.audit_events where entity_id = $1", [c.id]);
      expect(audit.rows.map((r) => r.action)).toEqual(["ticket_pads.printed"]);
      // Limits, and no direct writes (the database itself also refuses an overlapping range).
      expect((await pgError(reserve(s, 0))).code).toBe("22023");
      expect((await pgError(reserve(s, PAD_MAX_COUNT + 1))).code).toBe("22023");
      expect((await pgError(s.query("insert into public.ticket_pad_ranges (company_id, first_number, last_number, request_key) values ($1, 1, 2, $2)", [TOP_LINE, randomUUID()]))).code).toBe("42501");
      expect((await pgError(s.query("update public.ticket_pad_counters set next_number = 1"))).code).toBe("42501");
      await s.asAdmin();
      expect((await pgError(s.query("insert into public.ticket_pad_ranges (company_id, first_number, last_number, request_key) values ($1, $2, $3, $4)", [TOP_LINE, a.first_number + 2, a.first_number + 3, randomUUID()]))).code).toBe("23P01");
    });
  });

  it("start at the default first number, or at a starting number set once before the first print", async () => {
    await withSession(async (s) => {
      const company = await s.createCompany(`Pads Start ${randomUUID().slice(0, 6)} (test)`);
      const owner = await s.createUser("owner", { companyId: company });
      const office = await s.createUser("office", { companyId: company });
      await s.as(office);
      // settings.manage only (owner by default).
      expect((await pgError(s.query("select public.ticket_pad_set_start(5000)"))).code).toBe("42501");
      await s.as(owner);
      expect((await pgError(s.query("select public.ticket_pad_set_start(0)"))).code).toBe("22023");
      await s.query("select public.ticket_pad_set_start(48201)");
      expect((await pgError(s.query("select public.ticket_pad_set_start(60000)"))).code).toBe("22023");
      await s.as(office);
      expect((await reserve(s, 2)).first_number).toBe(48201);
      // A company that never set it starts at the default; after a print the start can no longer be set.
      const other = await s.createCompany(`Pads Default ${randomUUID().slice(0, 6)} (test)`);
      const otherOwner = await s.createUser("owner", { companyId: other });
      await s.as(otherOwner);
      expect((await reserve(s, 2)).first_number).toBe(PAD_DEFAULT_FIRST);
      expect((await pgError(s.query("select public.ticket_pad_set_start(70000)"))).code).toBe("22023");
    });
  });

  it("never look like Taviron's own ticket numbers", async () => {
    await withSession(async (s) => {
      const company = await s.createCompany(`Pads Prefix ${randomUUID().slice(0, 6)} (test)`);
      const owner = await s.createUser("owner", { companyId: company });
      await s.as(owner);
      // A ticket prefix without letters: printing is refused until a letter is added.
      await s.query("update public.document_sequences set prefix = '' where key = 'ticket'");
      expect((await pgError(reserve(s, 2))).message).toMatch(/no letters/);
      await s.query("update public.document_sequences set prefix = 'TKT-' where key = 'ticket'");
      const first = await reserve(s, 2);
      expect(first.first_number).toBe(PAD_DEFAULT_FIRST);
      // Once pads exist, the ticket prefix keeps a letter.
      expect((await pgError(s.query("update public.document_sequences set prefix = '9-' where key = 'ticket'"))).code).toBe("22023");
      await s.query("update public.document_sequences set prefix = 'DT-' where key = 'ticket'");
    });
  });

  it("skip past an older digits-only Taviron ticket number", async () => {
    await withSession(async (s) => {
      const today = await businessToday(s);
      const office = await s.createUser("office");
      const f = await fleet(s, office, today);
      const order = await scheduledOrder(s, office, today, addDays(today, 1), today);
      const load = await planLoad(s, order.id, today, "08:00", "09:00");
      await assign(s, load.load_id, f.t1, null, f.d1);
      await s.as(office);
      // A ticket numbered like a pad number (as if the prefix had no letters back then), inside the next range.
      await s.asAdmin();
      const v = Number((await s.query<{ v: string }>("select next_value::text as v from public.document_sequences where company_id = $1 and key = 'ticket'", [TOP_LINE])).rows[0].v);
      // Pads printed in this database by other runs would (rightly) keep the prefix from losing its letters: none here.
      await s.query("delete from public.ticket_pad_ranges where company_id = $1", [TOP_LINE]);
      await s.query("insert into public.ticket_pad_counters (company_id, next_number) values ($1, $2) on conflict (company_id) do update set next_number = excluded.next_number", [TOP_LINE, v - 1]);
      await s.query("update public.document_sequences set prefix = '', include_year = false, pad = $2 where company_id = $1 and key = 'ticket'", [TOP_LINE, String(v).length]);
      await s.as(office);
      const t = (await s.query<{ r: { ticket_number: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load.load_id, order_line_id: order.materialLine, delivered_date: today, delivered_time: "08:30", quantity: "10", unit_code: "ton",
        external_reference: "", notes: "", truck_id: f.t1, trailer_id: null, driver_id: f.d1, submission_key: randomUUID(), confirm_duplicate: true,
      })])).rows[0].r;
      expect(t.ticket_number).toBe(String(v));
      await s.asAdmin();
      await s.query("update public.document_sequences set prefix = 'TKT-', pad = 4 where company_id = $1 and key = 'ticket'", [TOP_LINE]);
      await s.as(office);
      const r = await reserve(s, 5);
      // v - 1 .. v + 3 would hold the ticket's number: the range starts after it.
      expect(r.first_number).toBe(v + 1);
    });
  });

  it("are refused for another company's ranges and for roles without tickets.edit", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      await s.as(office);
      const mine = await reserve(s, 3);
      // A mechanic and a driver have no ticket entry.
      await s.as(await s.createUser("mechanic"));
      expect((await pgError(reserve(s, 3))).code).toBe("42501");
      expect((await s.query("select 1 from public.ticket_pad_ranges")).rowCount).toBe(0);
      await s.as(await s.createUser("driver"));
      expect((await pgError(reserve(s, 3))).code).toBe("42501");
      // An office whose role lost tickets.edit (tickets.review still reads the ranges).
      await withoutPermission(s, "office", "tickets.edit");
      await s.as(office);
      expect((await pgError(reserve(s, 3))).code).toBe("42501");
      expect((await s.query("select 1 from public.ticket_pad_ranges where id = $1", [mine.id])).rowCount).toBe(1);
      // Another company: none of ours, and its own numbers start on their own.
      const other = await s.createCompany(`Pads Other ${randomUUID().slice(0, 6)} (test)`);
      await s.as(await s.createUser("office", { companyId: other }));
      expect((await s.query("select 1 from public.ticket_pad_ranges where id = $1", [mine.id])).rowCount).toBe(0);
      expect((await s.query("select 1 from public.ticket_pad_counters where company_id = $1", [TOP_LINE])).rowCount).toBe(0);
      expect((await reserve(s, 2)).first_number).toBe(PAD_DEFAULT_FIRST);
      // Anonymous: nothing.
      await s.as(null);
      expect((await pgError(reserve(s, 2))).code).toBe("42501");
    });
  });

  it("in a demo company are marked sample and numbered in the demo only", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany(`Pads Demo ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const dispatcher = await s.createUser("dispatcher", { companyId: demo });
      await s.as(dispatcher);
      const r = await reserve(s, 4);
      expect(r).toMatchObject({ sample: true, first_number: PAD_DEFAULT_FIRST });
      await s.asAdmin();
      expect((await s.query("select is_sample, company_id from public.ticket_pad_ranges where id = $1", [r.id])).rows[0]).toEqual({ is_sample: true, company_id: demo });
      // Top Line's numbering is untouched by the demo's print.
      const office = await s.createUser("office");
      await s.as(office);
      const before = (await s.query<{ n: string }>("select next_number::text as n from public.ticket_pad_counters")).rows[0]?.n;
      expect(before === undefined || Number(before) >= PAD_DEFAULT_FIRST).toBe(true);
      expect((await reserve(s, 1)).sample).toBe(false);
    });
  });
});

describe("blank ticket pads printed at the same time (committed)", () => {
  it("twelve simultaneous prints get twelve ranges that never overlap and leave no gap", async () => {
    const before = await pool.query("select next_number::text, start_set_by, start_set_at from public.ticket_pad_counters where company_id = $1", [TOP_LINE]);
    counterBefore = before.rows[0] ?? null;
    const users = CONCURRENT_USERS;
    usersUsed = true;
    for (const id of users) {
      await pool.query("insert into auth.users (id, email, aud, role) values ($1, $2, 'authenticated', 'authenticated') on conflict (id) do nothing", [id, `pads-concurrent-${id.slice(-2)}@test.example`]);
      await pool.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'office', true) on conflict (company_id, user_id) do update set active = true, role = 'office'", [TOP_LINE, id]);
    }
    const one = async (user: string, count: number): Promise<Range> => {
      const key = randomUUID();
      committedKeys.push(key);
      const c = await pool.connect();
      try {
        await c.query("begin");
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: "authenticated", aal: "aal2" })]);
        const r = await c.query<{ r: Range }>("select public.ticket_pad_reserve($1, $2) as r", [count, key]);
        // Hold the lock a moment so the others really wait.
        await c.query("select pg_sleep(0.02)");
        await c.query("commit");
        return r.rows[0].r;
      } catch (e) {
        await c.query("rollback");
        throw e;
      } finally {
        c.release();
      }
    };
    const counts = Array.from({ length: 12 }, (_, i) => 5 + (i % 4) * 10);
    const ranges = (await Promise.all(counts.map((n, i) => one(users[i % users.length], n)))).sort((x, y) => x.first_number - y.first_number);
    for (let i = 1; i < ranges.length; i++) expect(ranges[i].first_number).toBe(ranges[i - 1].last_number + 1);
    expect(ranges.reduce((sum, r) => sum + r.count, 0)).toBe(counts.reduce((a, b) => a + b, 0));
    const next = (await pool.query<{ n: string }>("select next_number::text as n from public.ticket_pad_counters where company_id = $1", [TOP_LINE])).rows[0].n;
    expect(Number(next)).toBe(ranges[ranges.length - 1].last_number + 1);
  });
});

describe("printed copy of a ticket (TKP1)", () => {
  const sha = (x: string) => createHash("sha256").update(x).digest("hex");

  it("shows the matched pit ticket to reviewers only, the sample label in a demo, and refuses other companies", async () => {
    await withSession(async (s) => {
      const today = await businessToday(s);
      const yesterday = addDays(today, -1);
      const office = await s.createUser("office");
      const f = await fleet(s, office, yesterday);
      const order = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 2), addDays(today, -2));
      const load = await planLoad(s, order.id, yesterday, "08:00", "09:00", { planned_quantity: "22", unit_code: "ton" });
      await assign(s, load.load_id, f.t1, null, f.d1);
      await s.asAdmin();
      const pit = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name) values ($1, 'quarry', $2) returning id", [TOP_LINE, `Print Pit ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
      await s.as(office);
      const ref = `PR${randomUUID().slice(0, 6).toUpperCase()}`;
      const t = (await s.query<{ r: { ticket_id: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load.load_id, order_line_id: order.materialLine, delivered_date: yesterday, delivered_time: "08:30", quantity: "22", unit_code: "ton",
        external_reference: ref, notes: "", truck_id: f.t1, trailer_id: null, driver_id: f.d1, submission_key: randomUUID(), confirm_duplicate: true,
      })])).rows[0].r;
      const details = () => s.query<{ r: { sample: boolean; pit_shown: boolean; pit_ticket_number: string | null } }>("select public.ticket_print_details($1) as r", [t.ticket_id]).then((x) => x.rows[0].r);
      expect(await details()).toEqual({ sample: false, pit_shown: true, pit_ticket_number: null });
      await s.query("select public.pit_ticket_upload($1::jsonb)", [JSON.stringify({ location_id: pit, file_name: "print.csv", file_sha256: sha(randomUUID()),
        columns: { "Ticket No": "ticket_number", Truck: "truck", Net: "quantity", UOM: "unit", Date: "date" },
        rows: [{ row_number: 2, ticket_number: ref.toLowerCase(), ticket_date: yesterday, truck: "x", quantity: "22", unit: "Tons" }] })]);
      expect(await details()).toEqual({ sample: false, pit_shown: true, pit_ticket_number: ref.toLowerCase() });
      // A dispatcher reads the ticket but not pit tickets.
      await s.as(await s.createUser("dispatcher"));
      expect(await details()).toEqual({ sample: false, pit_shown: false, pit_ticket_number: null });
      // A mechanic has no tickets.view; another company does not find it.
      await s.as(await s.createUser("mechanic"));
      expect((await pgError(details())).code).toBe("42501");
      const other = await s.createCompany(`Print Other ${randomUUID().slice(0, 6)} (test)`);
      await s.as(await s.createUser("office", { companyId: other }));
      expect((await pgError(details())).code).toBe("P0002");
      // The same company as a demo: the copy says sample.
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [TOP_LINE]);
      await s.as(office);
      expect((await details()).sample).toBe(true);
    });
  });
});

describe("the pad ticket number on a delivery ticket (owner decision 2026-11-28: separate fields)", () => {
  type T = { id: string; ticket_number: string; status: string; pad_number: string | null; external_reference: string; review_reasons: string[] };
  const row = (s: Session, id: string) => s.query<T>("select id, ticket_number, status, pad_number::text, external_reference, review_reasons from public.delivery_tickets where id = $1", [id]).then((x) => x.rows[0]);

  async function world(s: Session) {
    const today = await businessToday(s);
    const yesterday = addDays(today, -1);
    const office = await s.createUser("office");
    const f = await fleet(s, office, yesterday);
    const order = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 2), addDays(today, -2));
    const loads: string[] = [];
    const assignments: string[] = [];
    for (const [start, end] of [["06:00", "07:00"], ["08:00", "09:00"], ["10:00", "11:00"]]) {
      const l = await planLoad(s, order.id, yesterday, start, end, { planned_quantity: "22", unit_code: "ton" });
      loads.push(l.load_id);
      assignments.push(await assign(s, l.load_id, f.t1, null, f.d1));
    }
    // Only this test's pads (other runs' ranges are removed inside this rolled-back transaction).
    await s.asAdmin();
    await s.query("delete from public.ticket_pad_ranges where company_id = $1", [TOP_LINE]);
    await s.as(office);
    const pad = await reserve(s, 10);
    const submit = (load: string, extra: Record<string, unknown> = {}) =>
      s.query<{ r: { ticket_id: string; status: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load, order_line_id: order.materialLine, delivered_date: yesterday, delivered_time: "08:30", quantity: "22", unit_code: "ton",
        external_reference: `SC-${randomUUID().slice(0, 6)}`, notes: "", truck_id: f.t1, trailer_id: null, driver_id: f.d1, submission_key: randomUUID(), confirm_duplicate: true, ...extra,
      })]).then((x) => x.rows[0].r);
    return { today, yesterday, office, f, order, loads, assignments, pad, submit };
  }

  it("is kept beside the scale ticket number; a printed, unused number raises nothing", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = await w.submit(w.loads[0], { pad_number: String(w.pad.first_number), external_reference: "SC-77001" });
      expect(await row(s, t.ticket_id)).toMatchObject({ status: "submitted", pad_number: String(w.pad.first_number), external_reference: "SC-77001", review_reasons: [] });
      // Without a pad number nothing changes from before.
      const plain = await w.submit(w.loads[1]);
      expect((await row(s, plain.ticket_id)).pad_number).toBeNull();
      // Only digits.
      expect((await pgError(w.submit(w.loads[2], { pad_number: "A12" }))).code).toBe("22023");
      // Printed numbers have no zeros in front: "01001" is refused, never stored as 1001 (20261120027000).
      const zero = await pgError(w.submit(w.loads[2], { pad_number: `0${w.pad.first_number}` }));
      expect(zero.code).toBe("22023");
      expect(zero.message).toMatch(/no zeros in front/);
    });
  });

  it("warns, never blocks, when the number was not printed or is already on another live ticket", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const unprinted = await w.submit(w.loads[0], { pad_number: String(w.pad.last_number + 500) });
      expect(await row(s, unprinted.ticket_id)).toMatchObject({ status: "needs_review", review_reasons: ["pad_number_not_printed"] });
      const first = await w.submit(w.loads[1], { pad_number: String(w.pad.first_number + 1) });
      expect((await row(s, first.ticket_id)).status).toBe("submitted");
      const dup = await w.submit(w.loads[2], { pad_number: String(w.pad.first_number + 1) });
      expect(await row(s, dup.ticket_id)).toMatchObject({ status: "needs_review", review_reasons: ["duplicate_pad_number"] });
      // A voided ticket no longer counts as the other one.
      await s.query("select public.review_delivery_ticket($1, 'void', 'Entered twice (test)')", [first.ticket_id]);
      await s.query("select public.review_delivery_ticket($1, 'void', 'Entered twice (test)')", [dup.ticket_id]);
      const again = await w.submit(w.loads[2], { pad_number: String(w.pad.first_number + 1) });
      expect((await row(s, again.ticket_id)).review_reasons).not.toContain("duplicate_pad_number");
    });
  });

  it("follows corrections: kept when not sent, changed or cleared when sent", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = await w.submit(w.loads[0], { pad_number: String(w.pad.first_number + 2) });
      const base = { load_id: w.loads[0], order_line_id: w.order.materialLine, delivered_date: w.yesterday, delivered_time: "08:30", quantity: "21", unit_code: "ton", external_reference: "SC-1", notes: "", truck_id: w.f.t1, trailer_id: null, driver_id: w.f.d1, confirm_duplicate: true };
      const correct = (id: string, p: Record<string, unknown>) => s.query<{ r: { ticket_id: string } }>("select public.correct_delivery_ticket($1, $2::jsonb, 'Pad test') as r", [id, JSON.stringify({ ...base, ...p })]).then((x) => x.rows[0].r.ticket_id);
      const kept = await correct(t.ticket_id, {});
      expect((await row(s, kept)).pad_number).toBe(String(w.pad.first_number + 2));
      const changed = await correct(kept, { pad_number: String(w.pad.first_number + 3) });
      expect(await row(s, changed)).toMatchObject({ pad_number: String(w.pad.first_number + 3) });
      expect((await row(s, changed)).review_reasons).not.toContain("duplicate_pad_number"); // its own earlier revisions do not count
      const cleared = await correct(changed, { pad_number: "" });
      expect((await row(s, cleared)).pad_number).toBeNull();
      // The setting does not leak into a later insert in the same transaction.
      const later = await w.submit(w.loads[1]);
      expect((await row(s, later.ticket_id)).pad_number).toBeNull();
    });
  });

  it("is entered by the driver too, and leaves pit matching on the scale ticket number", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const driver = await s.createUser("driver");
      await s.query("update public.drivers set user_id = $2 where id = $1", [w.f.d1, driver]);
      await s.as(driver);
      const t = (await s.query<{ r: { ticket_id: string } }>("select public.driver_submit_ticket($1::jsonb) as r", [JSON.stringify({
        assignment_id: w.assignments[0], order_line_id: w.order.materialLine, delivered_date: w.yesterday, delivered_time: "08:30",
        quantity: "22", unit_code: "ton", external_reference: "SC-55123", pad_number: String(w.pad.first_number + 4), notes: "", submission_key: randomUUID(),
      })])).rows[0].r;
      await s.as(w.office);
      expect(await row(s, t.ticket_id)).toMatchObject({ pad_number: String(w.pad.first_number + 4), external_reference: "SC-55123", status: "submitted" });
      // A pit ticket numbered like the pad number does not match; the scale number does.
      await s.asAdmin();
      const pit = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name) values ($1, 'quarry', $2) returning id", [TOP_LINE, `Pad Pit ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
      await s.as(w.office);
      await s.query("select public.pit_ticket_upload($1::jsonb)", [JSON.stringify({ location_id: pit, file_name: "pad.csv", file_sha256: createHash("sha256").update(randomUUID()).digest("hex"),
        columns: { "Ticket No": "ticket_number", Truck: "truck", Net: "quantity", UOM: "unit", Date: "date" },
        rows: [
          { row_number: 2, ticket_number: String(w.pad.first_number + 4), ticket_date: w.yesterday, truck: "x", quantity: "22", unit: "Tons" },
          { row_number: 3, ticket_number: "SC-55123", ticket_date: w.yesterday, truck: "x", quantity: "22", unit: "Tons" },
        ] })]);
      const list = (await s.query<{ r: { rows: Array<{ ticket_number: string; state: string; ticket: { id: string } | null }> } }>("select public.pit_ticket_list($1::jsonb) as r", [JSON.stringify({ location_id: pit })])).rows[0].r;
      const byNumber = Object.fromEntries(list.rows.map((r) => [r.ticket_number, r]));
      expect(byNumber["SC-55123"].ticket?.id).toBe(t.ticket_id);
      expect(byNumber[String(w.pad.first_number + 4)].ticket).toBeNull();
    });
  });
});
