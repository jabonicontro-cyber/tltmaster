// Pit ticket matching (PT1, owner decisions 2026-11-28; migrations 20261120025500 and 20261120025510): uploads are
// idempotent and remember the pit's layout; a match is the pit's ticket number on a ticket's paper number; suggestions
// are never applied on their own; every decision is audited; a difference goes to ticket review without changing the
// ticket; a ticket created from a pit row goes through the normal entry; prices only through the costs check (FIN1
// hook); other companies, people without tickets.review and real companies (demo samples) are refused.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { PIT_SUGGEST_TOLERANCE, pitKey, pitTruckKey } from "@/lib/tickets/pit";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { pgError, pool, readAsAdmin, TOP_LINE, withoutPermission, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

type Row = Record<string, unknown>;
interface ListRow { id: string; ticket_number: string; state: string; matched_by: string | null; ticket: { id: string; ticket_number: string } | null; candidates: Array<{ id: string; reason: string }>; price_per_unit_cents: number | null }
interface List { counts: Record<string, number>; total: number; prices_shown: boolean; rows: ListRow[] }

/** Audit lines of a record (people who review tickets do not read the audit log; the test reads it as the database). */
const audited = async (s: Session, user: string, entity: string, action?: string) =>
  (await readAsAdmin<{ action: string }>(s, user, "select action from public.audit_events where entity_id = $1 and ($2::text is null or action = $2)", [entity, action ?? null])).rows.map((r) => r.action).sort();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const COLUMNS = { "Ticket No": "ticket_number", Truck: "truck", Net: "quantity", UOM: "unit", Date: "date", Time: "time", Product: "material" };

async function world(s: Session) {
  const today = await businessToday(s);
  const yesterday = addDays(today, -1);
  const office = await s.createUser("office");
  const f = await fleet(s, office, yesterday);
  const order = await scheduledOrder(s, office, addDays(today, -2), addDays(today, 2), addDays(today, -2));
  const loads = [];
  for (const [start, end] of [["06:00", "07:00"], ["08:00", "09:00"], ["10:00", "11:00"], ["12:00", "13:00"]]) {
    const l = await planLoad(s, order.id, yesterday, start, end, { planned_quantity: "22", unit_code: "ton" });
    loads.push(l.load_id);
  }
  await assign(s, loads[0], f.t1, null, f.d1);
  await assign(s, loads[1], f.t2, null, f.d2);
  await assign(s, loads[2], f.t1, null, f.d1);
  await assign(s, loads[3], f.t2, null, f.d3);
  await s.asAdmin();
  const pit = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name) values ($1, 'quarry', $2) returning id", [TOP_LINE, `North Pit ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
  const units = (await s.query<{ unit_number: string; id: string }>("select id, unit_number from public.trucks where id = any ($1::uuid[])", [[f.t1, f.t2]])).rows;
  const unit = (id: string) => units.find((u) => u.id === id)!.unit_number;
  await s.as(office);
  const ticket = async (load: string, truck: string, driver: string, qty: string, ref: string, time = "08:30") =>
    (await s.query<{ r: { ticket_id: string; ticket_number: string } }>("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
      load_id: load, order_line_id: order.materialLine, delivered_date: yesterday, delivered_time: time, quantity: qty, unit_code: "ton",
      external_reference: ref, notes: "", truck_id: truck, trailer_id: null, driver_id: driver, submission_key: randomUUID(), confirm_duplicate: true,
    })])).rows[0].r;
  return { today, yesterday, office, f, order, loads, pit, unit, ticket };
}

const upload = (s: Session, p: Row) => s.query<{ r: Row }>("select public.pit_ticket_upload($1::jsonb) as r", [JSON.stringify(p)]).then((x) => x.rows[0].r);
const list = (s: Session, p: Row = {}) => s.query<{ r: List }>("select public.pit_ticket_list($1::jsonb) as r", [JSON.stringify(p)]).then((x) => x.rows[0].r);
const stateOf = async (s: Session, pit: string, number: string) => (await list(s, { location_id: pit })).rows.find((r) => r.ticket_number === number);
const row = (n: number, number: string, truck: string, qty: string, date: string, extra: Row = {}) => ({ row_number: n, ticket_number: number, ticket_date: date, ticket_time: "08:20", truck, quantity: qty, unit: "Tons", material: "#57 stone", ...extra });

describe("pit ticket uploads (PT1)", () => {
  it("are idempotent per file and per pit + number + date, remember the layout, and are audited", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.office);
      const rows = [row(2, "P-1001", "x", "22.4", w.yesterday), row(3, "P-1002", "x", "20", w.yesterday)];
      const first = await upload(s, { location_id: w.pit, file_name: "north.csv", file_sha256: sha("a"), columns: COLUMNS, rows });
      expect(first).toMatchObject({ created: true, row_count: 2, new_rows: 2, already_rows: 0, changed_rows: 0 });
      // The same file again: the first upload, nothing added.
      expect(await upload(s, { location_id: w.pit, file_name: "north.csv", file_sha256: sha("a"), columns: COLUMNS, rows })).toMatchObject({ upload_id: first.upload_id, created: false, new_rows: 0 });
      // An overlapping report: the known pit ticket is kept as first uploaded (counted, and counted as different).
      const second = await upload(s, { location_id: w.pit, file_name: "north-2.csv", file_sha256: sha("b"), columns: COLUMNS,
        rows: [row(2, "p 1001", "x", "23", w.yesterday), row(3, "P-1003", "x", "18", w.yesterday)] });
      expect(second).toMatchObject({ created: true, new_rows: 1, already_rows: 1, changed_rows: 1 });
      const stored = (await s.query<{ ticket_number: string; quantity: string; unit_code: string | null }>("select ticket_number, quantity::text, unit_code from public.pit_tickets where location_id = $1 order by ticket_number", [w.pit])).rows;
      expect(stored).toEqual([
        { ticket_number: "P-1001", quantity: "22.400", unit_code: "ton" },
        { ticket_number: "P-1002", quantity: "20.000", unit_code: "ton" },
        { ticket_number: "P-1003", quantity: "18.000", unit_code: "ton" },
      ]);
      // The layout is remembered for this pit.
      const pits = (await s.query<{ r: Array<{ id: string; columns: Row }> }>("select public.pit_ticket_locations() as r")).rows[0].r;
      expect(pits.find((p) => p.id === w.pit)?.columns).toEqual(COLUMNS);
      expect(await audited(s, w.office, w.pit, "pit_tickets.uploaded")).toHaveLength(2);
      // Rows are checked again: a future date, a bad quantity, a missing column, an unknown pit; no direct writes.
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha("c"), columns: COLUMNS, rows: [row(2, "P-9", "x", "1", addDays(w.today, 3))] }))).code).toBe("22023");
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha("d"), columns: COLUMNS, rows: [row(2, "P-9", "x", "-1", w.yesterday)] }))).code).toBe("22023");
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha("e"), columns: { Ticket: "ticket_number" }, rows: [row(2, "P-9", "x", "1", w.yesterday)] }))).code).toBe("22023");
      expect((await pgError(upload(s, { location_id: randomUUID(), file_sha256: sha("f"), columns: COLUMNS, rows: [row(2, "P-9", "x", "1", w.yesterday)] }))).code).toBe("22023");
      expect((await pgError(s.query("insert into public.pit_tickets (company_id, location_id, upload_id, row_number, ticket_number, ticket_key, ticket_date, quantity) values ($1, $2, $3, 1, 'X', 'X', current_date, 1)", [TOP_LINE, w.pit, first.upload_id]))).code).toBe("42501");
      expect((await pgError(s.query("update public.pit_tickets set quantity = 1"))).code).toBe("42501");
    });
  });

  it("match on the normalized ticket number; a difference goes to review and never changes the ticket", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const a = await w.ticket(w.loads[0], w.f.t1, w.f.d1, "21.4", `sc-${randomUUID().slice(0, 4)} 77`);
      const b = await w.ticket(w.loads[1], w.f.t2, w.f.d2, "20", `SC${randomUUID().slice(0, 5)}`);
      const refs = (await s.query<{ id: string; external_reference: string }>("select id, external_reference from public.delivery_tickets where id = any ($1::uuid[])", [[a.ticket_id, b.ticket_id]])).rows;
      const ref = (id: string) => refs.find((r) => r.id === id)!.external_reference;
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [
        // Capitals, spaces and dashes do not matter.
        row(2, ref(a.ticket_id).toUpperCase().replace(/[- ]/g, ""), w.unit(w.f.t1), "22.4", w.yesterday),
        row(3, ` ${ref(b.ticket_id).toLowerCase()} `, w.unit(w.f.t2), "20", w.yesterday),
      ] });
      const all = await list(s, { location_id: w.pit });
      expect(all.counts).toEqual({ difference: 1, matched: 1 });
      const diff = all.rows.find((r) => r.state === "difference")!;
      expect(diff).toMatchObject({ matched_by: "number", ticket: { id: a.ticket_id, ticket_number: a.ticket_number } });
      // In the office's review, all of them and on the ticket itself.
      const review = (await s.query<{ r: Array<{ id: string }> }>("select public.pit_ticket_differences(null) as r")).rows[0].r;
      expect(review.map((r) => r.id)).toContain(diff.id);
      expect((await s.query<{ r: unknown[] }>("select public.pit_ticket_differences($1) as r", [a.ticket_number])).rows[0].r).toHaveLength(1);
      expect((await s.query<{ r: unknown[] }>("select public.pit_ticket_differences($1) as r", [b.ticket_number])).rows[0].r).toHaveLength(0);
      // Nothing changed on the ticket.
      expect((await s.query("select status, quantity::text, revision from public.delivery_tickets where id = $1", [a.ticket_id])).rows[0]).toEqual({ status: "submitted", quantity: "21.400", revision: 1 });
      // Keep the ticket's figure: a note is required; audited; a later correction to another figure shows it again.
      expect((await pgError(s.query("select public.pit_ticket_keep_difference($1, '')", [diff.id]))).code).toBe("22023");
      await s.query("select public.pit_ticket_keep_difference($1, 'Checked the scale ticket (test)')", [diff.id]);
      expect((await stateOf(s, w.pit, diff.ticket_number))?.state).toBe("matched");
      expect(await audited(s, w.office, diff.id)).toEqual(["pit_ticket.difference_kept"]);
      const correct = (qty: string, ticketId: string) => s.query<{ r: { ticket_id: string } }>("select public.correct_delivery_ticket($1, $2::jsonb, 'Pit report (test)') as r", [ticketId, JSON.stringify({
        load_id: w.loads[0], order_line_id: w.order.materialLine, delivered_date: w.yesterday, delivered_time: "08:30", quantity: qty, unit_code: "ton",
        external_reference: ref(a.ticket_id), notes: "", truck_id: w.f.t1, trailer_id: null, driver_id: w.f.d1, submission_key: randomUUID(),
      })]).then((x) => x.rows[0].r.ticket_id);
      const rev2 = await correct("21.9", a.ticket_id);
      expect((await stateOf(s, w.pit, diff.ticket_number))?.state).toBe("difference");
      // The usual correction to the pit's figure ends the difference by itself (the match follows the new revision).
      const rev3 = await correct("22.4", rev2);
      expect(await stateOf(s, w.pit, diff.ticket_number)).toMatchObject({ state: "matched", ticket: { id: rev3 } });
    });
  });

  it("suggests (same truck, day, unit, close quantity) but never pairs on its own; confirm and reject are audited", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      // The driver typed the paper number wrong.
      const t = await w.ticket(w.loads[0], w.f.t1, w.f.d1, "21.5", "TYPO-1");
      const other = await w.ticket(w.loads[2], w.f.t1, w.f.d1, "22", "TYPO-2", "10:30");
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [
        row(2, "P-5001", ` ${w.unit(w.f.t1).toLowerCase().replace("-", " ")} `, "22.4", w.yesterday),
        // Same truck and day, but far more than the tolerance from every ticket: not suggested.
        row(3, "P-5002", w.unit(w.f.t1), "27.2", w.yesterday),
      ] });
      const sug = (await stateOf(s, w.pit, "P-5001"))!;
      expect(sug.state).toBe("suggested");
      expect(sug.candidates.map((c) => c.id).sort()).toEqual([t.ticket_id, other.ticket_id].sort());
      expect(sug.candidates.every((c) => c.reason === "same_truck_day")).toBe(true);
      expect((await stateOf(s, w.pit, "P-5002"))?.state).toBe("not_ticketed");
      // Nothing was paired: no confirmed ticket, no change to either ticket.
      expect((await s.query("select confirmed_ticket_number from public.pit_tickets where id = $1", [sug.id])).rows[0]).toEqual({ confirmed_ticket_number: null });
      expect((await s.query("select count(*)::int n from public.delivery_tickets where id = any ($1::uuid[]) and revision = 1 and status = 'submitted'", [[t.ticket_id, other.ticket_id]])).rows[0]).toEqual({ n: 2 });
      // A person rejects one and confirms the other.
      await s.query("select public.pit_ticket_reject($1, $2)", [sug.id, other.ticket_id]);
      expect((await stateOf(s, w.pit, "P-5001"))!.candidates.map((c) => c.id)).toEqual([t.ticket_id]);
      await s.query("select public.pit_ticket_confirm($1, $2)", [sug.id, t.ticket_id]);
      expect(await stateOf(s, w.pit, "P-5001")).toMatchObject({ state: "difference", matched_by: "confirmed", ticket: { id: t.ticket_id } });
      expect(await audited(s, w.office, sug.id)).toEqual(["pit_ticket.match_confirmed", "pit_ticket.suggestion_rejected"]);
      // A ticket matched to one pit ticket cannot be confirmed for another; a matched pit ticket is not "not ours".
      const p2 = (await stateOf(s, w.pit, "P-5002"))!;
      expect((await pgError(s.query("select public.pit_ticket_confirm($1, $2)", [p2.id, t.ticket_id]))).code).toBe("22023");
      expect((await pgError(s.query("select public.pit_ticket_not_ours($1, 'Not ours (test)')", [sug.id]))).code).toBe("22023");
      // "Not the same load" on the confirmed pair undoes it (audited).
      expect((await s.query<{ r: Row }>("select public.pit_ticket_reject($1, $2) as r", [sug.id, t.ticket_id])).rows[0].r).toMatchObject({ match_undone: true });
      expect((await stateOf(s, w.pit, "P-5001"))?.state).toBe("not_ticketed");
      expect(await audited(s, w.office, sug.id, "pit_ticket.match_undone")).toHaveLength(1);
      // Not ours needs a reason, is audited and can be undone.
      expect((await pgError(s.query("select public.pit_ticket_not_ours($1, ' ')", [p2.id]))).code).toBe("22023");
      await s.query("select public.pit_ticket_not_ours($1, 'Another hauler (test)')", [p2.id]);
      expect((await stateOf(s, w.pit, "P-5002"))?.state).toBe("not_ours");
      await s.query("select public.pit_ticket_not_ours_undo($1)", [p2.id]);
      expect((await stateOf(s, w.pit, "P-5002"))?.state).toBe("not_ticketed");
      expect(await audited(s, w.office, p2.id)).toEqual(["pit_ticket.not_ours", "pit_ticket.not_ours_undone"]);
      // Two live tickets with the pit's number: a person picks (suggested, never matched).
      await w.ticket(w.loads[1], w.f.t2, w.f.d2, "20", "DUP-77");
      await w.ticket(w.loads[3], w.f.t2, w.f.d3, "20", "dup 77", "12:30");
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "DUP77", w.unit(w.f.t2), "20", w.yesterday)] });
      const dup = (await stateOf(s, w.pit, "DUP77"))!;
      expect(dup.state).toBe("suggested");
      expect(dup.candidates.map((c) => c.reason)).toEqual(["same_number_many", "same_number_many"]);
    });
  });

  it("Create ticket from a pit row goes through the normal ticket entry, which then matches it by number", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-7001", w.unit(w.f.t2), "19.8", w.yesterday)] });
      const p = (await stateOf(s, w.pit, "P-7001"))!;
      expect(p.state).toBe("not_ticketed");
      const entry = (await s.query<{ r: { state: string; loads: Array<{ load_id: string; truck_matches: boolean; has_ticket: boolean }> } }>("select public.pit_ticket_for_entry($1) as r", [p.id])).rows[0].r;
      expect(entry.state).toBe("not_ticketed");
      expect(entry.loads.filter((l) => l.truck_matches).map((l) => l.load_id).sort()).toEqual([w.loads[1], w.loads[3]].sort());
      expect(entry.loads[0]).toMatchObject({ truck_matches: true, has_ticket: false });
      // The office enters it with the normal entry (submit_delivery_ticket), the pit's number as the paper number.
      const t = await w.ticket(entry.loads[0].load_id, w.f.t2, w.f.d2, "19.8", "P-7001");
      expect(await stateOf(s, w.pit, "P-7001")).toMatchObject({ state: "matched", matched_by: "number", ticket: { id: t.ticket_id } });
      // Someone who cannot enter tickets does not get the entry.
      await withoutPermission(s, "office", "tickets.edit");
      await s.as(w.office);
      expect((await pgError(s.query("select public.pit_ticket_for_entry($1)", [p.id]))).code).toBe("42501");
    });
  });

  it("prices only with the costs check (FIN1's costs.view, 20261120026000); recorded only by someone who passes it", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      // Office has billing.view but not Costs and profit by default: without costs.view no price at all.
      await s.as(w.office);
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: { ...COLUMNS, "Price/t": "price" }, rows: [row(2, "P-8000", "x", "22", w.yesterday, { price_per_unit_cents: 1175 })] }))).code).toBe("42501");
      await s.asAdmin();
      await s.query("insert into public.role_permissions (company_id, role, permission) values ($1, 'office', 'costs.view') on conflict do nothing", [TOP_LINE]);
      await s.as(w.office);
      const up = await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: { ...COLUMNS, "Price/t": "price" }, rows: [row(2, "P-8001", "x", "22", w.yesterday, { price_per_unit_cents: 1175 })] });
      expect(up).toMatchObject({ new_rows: 1, prices: 1 });
      expect((await list(s, { location_id: w.pit })).rows[0].price_per_unit_cents).toBe(1175);
      expect((await s.query("select price_per_unit_cents from public.pit_ticket_prices")).rows).toEqual([{ price_per_unit_cents: "1175" }]);
      expect(await audited(s, w.office, w.pit, "pit_tickets.prices_recorded")).toHaveLength(1);
      // Without the costs check: no price in the list or the table, and a price is refused on upload.
      await withoutPermission(s, "office", "costs.view");
      await s.as(w.office);
      const l = await list(s, { location_id: w.pit });
      expect(l.prices_shown).toBe(false);
      expect(l.rows[0].price_per_unit_cents).toBeNull();
      expect((await s.query("select 1 from public.pit_ticket_prices")).rowCount).toBe(0);
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: { ...COLUMNS, "Price/t": "price" }, rows: [row(2, "P-8002", "x", "22", w.yesterday)] }))).code).toBe("42501");
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-8003", "x", "22", w.yesterday, { price_per_unit_cents: 900 })] }))).code).toBe("42501");
      // Without a price column the same person uploads fine.
      expect(await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-8004", "x", "22", w.yesterday)] })).toMatchObject({ new_rows: 1 });
    });
  });

  it("is refused to people who do not review tickets, to other companies, and demo samples to real companies", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.office);
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-9001", "x", "22", w.yesterday)] });
      const p = (await stateOf(s, w.pit, "P-9001"))!;
      // A dispatcher (tickets.view and tickets.edit, not tickets.review).
      await s.as(await s.createUser("dispatcher"));
      expect((await pgError(list(s))).code).toBe("42501");
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-9", "x", "1", w.yesterday)] }))).code).toBe("42501");
      expect((await pgError(s.query("select public.pit_ticket_not_ours($1, 'x')", [p.id]))).code).toBe("42501");
      expect((await s.query("select 1 from public.pit_tickets")).rowCount).toBe(0);
      expect((await s.query("select public.pit_ticket_differences(null)").catch((e) => e)).code).toBe("42501");
      // Another company's office: nothing of it, its own pit list empty, and our pit and rows refused.
      const other = await s.createCompany(`Pit Other ${randomUUID().slice(0, 6)} (test)`);
      await s.as(await s.createUser("office", { companyId: other }));
      expect((await s.query("select 1 from public.pit_tickets where id = $1", [p.id])).rowCount).toBe(0);
      expect((await s.query("select 1 from public.pit_file_layouts")).rowCount).toBe(0);
      expect((await list(s)).rows).toEqual([]);
      expect((await pgError(s.query("select public.pit_ticket_not_ours($1, 'x')", [p.id]))).code).toBe("P0002");
      expect((await pgError(s.query("select public.pit_ticket_for_entry($1)", [p.id]))).code).toBe("P0002");
      expect((await pgError(upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-9", "x", "1", w.yesterday)] }))).code).toBe("22023");
      // Demo samples only in a demo company, by its owner.
      await s.as(w.office);
      expect((await pgError(s.query("select public.demo_pit_ticket_samples()"))).code).toBe("42501");
    });
  });

  it("the Command Center lists hauled but not ticketed per pit, for reviewers only", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "P-6001", "zz", "22", w.yesterday), row(3, "P-6002", "zz", "21", w.yesterday)] });
      const page = (await s.query<{ r: { items: Array<{ exception_key: string; kind: string; priority: number; details: Row }> } }>("select public.command_center_exceptions('pit_not_ticketed', false, 50, 0) as r")).rows[0].r;
      const item = page.items.find((i) => i.exception_key === `pit_not_ticketed:${w.pit}`);
      expect(item).toMatchObject({ kind: "pit_not_ticketed", priority: 3, details: { count: 2, location_id: w.pit } });
      // A dispatcher does not see the kind.
      await s.as(await s.createUser("dispatcher"));
      const summary = (await s.query<{ r: { by_kind: Row } }>("select public.command_center_summary() as r")).rows[0].r;
      expect(summary.by_kind.pit_not_ticketed).toBeUndefined();
      // Marked not ours: the item goes.
      await s.as(w.office);
      for (const n of ["P-6001", "P-6002"]) await s.query("select public.pit_ticket_not_ours($1, 'Not ours (test)')", [(await stateOf(s, w.pit, n))!.id]);
      const after = (await s.query<{ r: { items: Array<{ exception_key: string }> } }>("select public.command_center_exceptions('pit_not_ticketed', false, 50, 0) as r")).rows[0].r;
      expect(after.items.some((i) => i.exception_key === `pit_not_ticketed:${w.pit}`)).toBe(false);
    });
  });

  it("a match by number needs the same load: two pits with the same number never cross-match (security review)", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.asAdmin();
      const pitB = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name) values ($1, 'quarry', $2) returning id", [TOP_LINE, `South Pit ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
      // The order loads at pit A.
      await s.query("update public.orders set pickup_location_id = $2 where id = $1", [w.order.id, w.pit]);
      await s.as(w.office);
      const t = await w.ticket(w.loads[0], w.f.t1, w.f.d1, "22", "X-1001");
      // Pit B's own ticket 1001 the same day: not this load (the order loads at pit A), so only a suggestion.
      await upload(s, { location_id: pitB, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "X1001", "zz", "22", w.yesterday)] });
      const b = (await stateOf(s, pitB, "X1001"))!;
      expect(b).toMatchObject({ state: "suggested", ticket: null, matched_by: null });
      expect(b.candidates).toEqual([expect.objectContaining({ id: t.ticket_id, reason: "same_number_other_pit", pickup_name: expect.stringContaining("North Pit") })]);
      // Pit A's report: the match. Pit B then has nothing suggested (the ticket is pit A's) and cannot take it.
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "X-1001", "zz", "22", w.yesterday)] });
      expect(await stateOf(s, w.pit, "X-1001")).toMatchObject({ state: "matched", matched_by: "number", ticket: { id: t.ticket_id } });
      expect(await stateOf(s, pitB, "X1001")).toMatchObject({ state: "not_ticketed", candidates: [] });
      expect((await pgError(s.query("select public.pit_ticket_confirm($1, $2)", [b.id, t.ticket_id]))).code).toBe("22023");
    });
  });

  it("a match by number needs the same day (within a day): the same number a year earlier is only a suggestion", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = await w.ticket(w.loads[0], w.f.t1, w.f.d1, "22", "Y-77");
      const yearAgo = addDays(w.yesterday, -365);
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "Y77", "zz", "22", yearAgo)] });
      const old = (await list(s, { location_id: w.pit })).rows.find((r) => r.ticket_number === "Y77")!;
      expect(old).toMatchObject({ state: "suggested", ticket: null });
      expect(old.candidates).toEqual([expect.objectContaining({ id: t.ticket_id, reason: "same_number_other_day" })]);
      // A day apart (weighed late, delivered after midnight) still matches.
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "Y-77", "zz", "22", addDays(w.yesterday, -1))] });
      expect((await list(s, { location_id: w.pit })).rows.find((r) => r.ticket_number === "Y-77")).toMatchObject({ state: "matched", matched_by: "number", ticket: { id: t.ticket_id } });
      // The year-old pit ticket no longer suggests it (the matching pit ticket has it).
      expect((await list(s, { location_id: w.pit })).rows.find((r) => r.ticket_number === "Y77")).toMatchObject({ state: "not_ticketed" });
    });
  });

  it("the same number on the same truck that day matches even when the order loads elsewhere, unless another pit ticket fits too (walkthrough 2026-11-29)", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.asAdmin();
      const plant = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name) values ($1, 'plant', $2) returning id", [TOP_LINE, `Plant ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
      const pitB = (await s.query<{ id: string }>("insert into public.company_locations (company_id, kind, name) values ($1, 'quarry', $2) returning id", [TOP_LINE, `South Pit ${randomUUID().slice(0, 6)} (test)`])).rows[0].id;
      // The order says it loads at a plant; the pit's report has the ticket's number on the same truck that day.
      await s.query("update public.orders set pickup_location_id = $2 where id = $1", [w.order.id, plant]);
      await s.as(w.office);
      const t = await w.ticket(w.loads[0], w.f.t1, w.f.d1, "21", "TD-501");
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "TD-501", w.unit(w.f.t1), "22", w.yesterday)] });
      expect(await stateOf(s, w.pit, "TD-501")).toMatchObject({ state: "difference", matched_by: "number", ticket: { id: t.ticket_id } });
      // A second pit reports the same number on the same truck and day: neither is certain any more, both are suggestions
      // with the honest reason, and each ticket is offered once (never twice for "same number" and "same truck").
      await upload(s, { location_id: pitB, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [row(2, "TD501", w.unit(w.f.t1), "22", w.yesterday)] });
      for (const [pit, number] of [[w.pit, "TD-501"], [pitB, "TD501"]] as const) {
        const st = (await stateOf(s, pit, number))!;
        expect(st).toMatchObject({ state: "suggested", ticket: null });
        expect(st.candidates.filter((c) => c.id === t.ticket_id)).toEqual([expect.objectContaining({ reason: "same_number_other_pit" })]);
        expect(new Set(st.candidates.map((c) => c.id)).size).toBe(st.candidates.length);
      }
      // A person links one (audited); the other then no longer offers that ticket.
      await s.query("select public.pit_ticket_confirm($1, $2)", [(await stateOf(s, w.pit, "TD-501"))!.id, t.ticket_id]);
      expect(await stateOf(s, w.pit, "TD-501")).toMatchObject({ state: "difference", matched_by: "confirmed" });
      expect((await stateOf(s, pitB, "TD501"))!.candidates.some((c) => c.id === t.ticket_id)).toBe(false);
    });
  });

  it("flags trucks that are not the company's, and Create ticket offers the load's tickets to link and any truck's load still waiting", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const t = await w.ticket(w.loads[0], w.f.t1, w.f.d1, "22", `LK-${randomUUID().slice(0, 4)}`);
      await upload(s, { location_id: w.pit, file_sha256: sha(randomUUID()), columns: COLUMNS, rows: [
        row(2, "NOT-OURS-1", `ZZ-${randomUUID().slice(0, 6)}`, "22", w.yesterday),
        row(3, "LINK-1", w.unit(w.f.t1), "30", w.yesterday),
      ] });
      const all = await list(s, { location_id: w.pit });
      const stranger = all.rows.find((r) => r.ticket_number === "NOT-OURS-1") as ListRow & { our_truck: boolean | null };
      const ours = all.rows.find((r) => r.ticket_number === "LINK-1") as ListRow & { our_truck: boolean | null };
      expect(stranger.our_truck).toBe(false);
      expect(ours.our_truck).toBe(true);
      // A truck that is not ours: every load of that day still waiting for a ticket is offered, of any truck.
      const entry = (await s.query<{ r: { loads: Array<{ load_id: string; has_ticket: boolean; tickets: Array<{ id: string }>; materials: string[] }> } }>("select public.pit_ticket_for_entry($1) as r", [stranger.id])).rows[0].r;
      // (Other tests' loads of the shared test company may be listed too; at most 30.)
      const waiting = entry.loads.filter((l) => !l.has_ticket).map((l) => l.load_id);
      expect(entry.loads.length).toBeLessThanOrEqual(30);
      expect(entry.loads.some((l) => l.load_id === w.loads[0])).toBe(false);
      if (entry.loads.length < 30) expect(waiting).toEqual(expect.arrayContaining([w.loads[1], w.loads[2], w.loads[3]]));
      expect(entry.loads.every((l) => Array.isArray(l.materials) && l.materials.length > 0)).toBe(true);
      // The pit's truck: its load that already has a ticket lists that ticket, so the office can link instead of entering.
      const mine = (await s.query<{ r: { loads: Array<{ load_id: string; has_ticket: boolean; tickets: Array<{ id: string }> }> } }>("select public.pit_ticket_for_entry($1) as r", [ours.id])).rows[0].r;
      expect(mine.loads.find((l) => l.load_id === w.loads[0])).toMatchObject({ has_ticket: true, tickets: [expect.objectContaining({ id: t.ticket_id })] });
      await s.query("select public.pit_ticket_confirm($1, $2)", [ours.id, t.ticket_id]);
      expect(await stateOf(s, w.pit, "LINK-1")).toMatchObject({ state: "difference", matched_by: "confirmed", ticket: { id: t.ticket_id } });
      expect(await audited(s, w.office, ours.id)).toEqual(["pit_ticket.match_confirmed"]);
    });
  });

  it("normalization, units and the suggestion tolerance agree with the app", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      for (const v of ["sc-123 ", "T 12", "#57/a", "ÄB-1", ""]) {
        const r = (await s.query<{ k: string; t: string }>("select private.pit_key($1) k, private.pit_truck_key($1) t", [v])).rows[0];
        expect(r).toEqual({ k: pitKey(v), t: pitTruckKey(v) });
      }
      expect(Number((await s.query<{ t: string }>("select private.pit_suggest_tolerance()::text t")).rows[0].t)).toBe(PIT_SUGGEST_TOLERANCE);
      const unit = async (t: string) => (await s.query<{ u: string | null }>("select private.pit_unit_code($1, $2) u", [TOP_LINE, t])).rows[0].u;
      expect(await unit("Tons")).toBe("ton");
      expect(await unit("TN")).toBe("ton");
      expect(await unit("cu. yd.")).toBe("cu_yd");
      expect(await unit("Loads")).toBe("load");
      expect(await unit("pallets")).toBeNull();
    });
  });
});
