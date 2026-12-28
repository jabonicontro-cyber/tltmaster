// Demo feature parity (CLAUDE.md, docs/DEMO_TENANTS.md §3): the shared samples (src/server/demo/samples.ts) give a
// demo company data for every released feature, existing demos receive them through Refresh, a second run adds
// nothing and keeps every demo user, and a real company is refused. Runs the real seed and Refresh against the
// local stack with real signed user tokens (PostgREST + RLS); skipped when the local stack is not running.
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planningSpeed, reviewPace, billingReadySpeed } from "@/lib/command-center/speed";
import { addDays, todayIn } from "@/lib/dates";
import { CUSTOMERS as PL_CUSTOMERS, DRIVERS as PL_DRIVERS, STAFF as PL_STAFF, seedPrairieLantern } from "@/server/demo/prairie-lantern";
import { removeDuplicateSamples } from "@/server/demo/duplicates";
import { refreshPrairieLantern } from "@/server/demo/prairie-lantern-refresh";
import { DEMO_CREDIT_REASON, demoAssign } from "@/server/demo/assign";
import { CASH_DONT_REMIND_NOTE, CASH_SAMPLE_NOTE, closeOutSample, DEMO_CREDIT_LIMIT_CENTS, ensureFeatureSamples, OWN_DRAFT_PROJECT, PORTAL_NOT_OPENED, PRICE_CHECK_PROJECT, SAMPLE_MATERIAL, SAMPLE_MATERIAL_NOTE, STANDING_JOB_SAMPLE, TICKET_INVOICE_NOTES } from "@/server/demo/samples";

const env: Record<string, string> = { ...(process.env as Record<string, string>) };
if (existsSync(".dev-stack/keys.env")) {
  for (const line of readFileSync(".dev-stack/keys.env", "utf8").split("\n")) {
    const m = line.match(/^(\w+)=(.*)$/);
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
}
const URL_ = env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";
const DB = env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:54322/postgres";
const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(URL_) && /127\.0\.0\.1|localhost/.test(DB);
const available = local && Boolean(env.DEV_JWT_SECRET && env.DEV_ANON_KEY && env.DEV_SERVICE_ROLE_KEY) &&
  (await fetch(`${URL_}/rest/v1/`, { headers: { apikey: env.DEV_ANON_KEY ?? "" } }).then((r) => r.status < 500).catch(() => false));
if (!available) console.warn("Local Supabase is not running: demo sample tests are skipped (scripts/dev-stack/stack.sh up).");

const TOP_LINE = "00000000-0000-4000-8000-000000000001";
const TZ = "America/Chicago";

function token(sub: string) {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, role: "authenticated", aud: "authenticated", aal: "aal2", iat: now, exp: now + 1800 })}`;
  return `${head}.${createHmac("sha256", env.DEV_JWT_SECRET).update(head).digest("base64url")}`;
}
// A verified two-step session (aal2), as tests/db/helpers.ts acts: real-company owners need it since 20261120018000
// (money access); the rule itself is tested in tests/db/money-two-step.test.ts.
const as = (sub: string): SupabaseClient =>
  createClient(URL_, env.DEV_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${token(sub)}` } } });

const pool = new pg.Pool({ connectionString: DB, max: 2 });
const q = <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) => pool.query<T>(sql, params);
const w: { company: string; owner: string; realOwner: string } = { company: "", owner: "", realOwner: "" };

async function newUser(label: string) {
  const admin = createClient(URL_, env.DEV_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await admin.auth.admin.createUser({ email: `${label}-${randomUUID().slice(0, 8)}@demosamples.example`, password: `Pw-${randomUUID()}`, email_confirm: true });
  if (error) throw error;
  return data.user.id;
}
async function counts(company: string) {
  const one = async (sql: string) => Number((await q<{ n: string }>(sql, [company])).rows[0].n);
  return {
    workOrders: await one("select count(*) n from public.work_orders where company_id = $1"),
    schedules: await one("select count(*) n from public.maintenance_schedules where company_id = $1"),
    documents: await one("select count(*) n from public.vehicle_documents where company_id = $1"),
    timeOff: await one("select count(*) n from public.time_off_requests where company_id = $1"),
    ptoEntries: await one("select count(*) n from public.pto_ledger where company_id = $1"),
    quotes: await one("select count(*) n from public.quotes where company_id = $1"),
    workspaces: await one("select count(*) n from public.operation_workspaces where company_id = $1"),
    loads: await one("select count(*) n from public.order_loads where company_id = $1"),
    drivers: await one("select count(*) n from public.drivers where company_id = $1"),
    employees: await one("select count(*) n from public.employees where company_id = $1"),
    handoffs: await one("select count(*) n from public.billing_handoffs where company_id = $1"),
    memberships: (await q<{ user_id: string; role: string; active: boolean }>("select user_id, role, active from public.company_memberships where company_id = $1 order by user_id", [company])).rows,
  };
}

/** FIN1 demo cost samples of a company (20261120025420). */
async function costSamples(company: string) {
  const r = (await q<Record<string, string>>(
    `select (select count(*) from public.markup_entries where company_id = $1 and material_id is null and customer_id is null) defaults,
            (select count(*) from public.fuel_price_entries where company_id = $1) fuel,
            (select count(*) from public.truck_mpg_entries where company_id = $1) mpg,
            (select count(*) from public.trucks where company_id = $1 and active and hauler_id is null) trucks,
            (select count(*) from public.material_costs where company_id = $1) material_costs,
            (select count(distinct l.material_id) from public.order_lines l join public.materials m on m.id = l.material_id and m.active
              where l.company_id = $1 and l.unit_code = m.default_unit_code and l.calc_method = 'per_unit' and l.unit_rate_cents > 0) priced`, [company])).rows[0];
  return { defaults: Number(r.defaults), fuel: Number(r.fuel), mpg: Number(r.mpg), trucks: Number(r.trucks), materialCosts: Number(r.material_costs), pricedMaterials: Number(r.priced) };
}

/** FUEL3 demo yard fuel samples of a company (20261120026500). */
async function yardSamples(company: string) {
  const r = (await q<Record<string, string>>(
    `select (select count(*) from public.yard_fuel_tanks where company_id = $1) tanks,
            (select count(*) from public.yard_fuel_deliveries where company_id = $1) deliveries,
            (select count(*) from public.yard_fuel_fills where company_id = $1) fills,
            (select count(*) from public.yard_fuel_fills f join public.yard_fuel_fill_costs c on c.id = f.id where f.company_id = $1 and c.cost_cents is null) unpriced,
            (select count(*) from public.yard_fuel_readings where company_id = $1) readings`, [company])).rows[0];
  return { tanks: Number(r.tanks), deliveries: Number(r.deliveries), fills: Number(r.fills), unpriced: Number(r.unpriced), readings: Number(r.readings) };
}

/** A copy of one row (stored columns only), with some values replaced by SQL expressions over the original `o`. */
async function copyRow(table: string, where: string, params: unknown[], set: Record<string, string>): Promise<string[]> {
  const cols = (await q<{ attname: string }>(
    "select attname from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped and attgenerated = '' order by attnum", [`public.${table}`])).rows.map((r) => r.attname);
  const exprs = cols.map((c) => (c in set ? set[c] : `o.${c}`));
  return (await q<{ id: string }>(`insert into public.${table} (${cols.join(", ")}) select ${exprs.join(", ")} from public.${table} o where ${where} returning id`, params)).rows.map((r) => r.id);
}

/**
 * Exact copies, made a few seconds after the originals (as the first-fill race did): a customer with copies of its job
 * sites, a second customer, and a person. Returns the ids of the copies and of the originals.
 */
async function duplicate(company: string, plain: string, used: string, person: string) {
  const later = "o.created_at + interval '3 seconds'";
  const copyCustomer = async (name: string) => {
    const original = (await q<{ id: string }>("select id from public.customers where company_id = $1 and name = $2 order by created_at, id limit 1", [company, name])).rows[0].id;
    const [copy] = await copyRow("customers", "o.id = $1", [original], { id: "gen_random_uuid()", customer_number: "o.customer_number || '-copy'", created_at: later });
    const sites = await copyRow("customer_sites", "o.customer_id = $1", [original, copy], { id: "gen_random_uuid()", customer_id: "$2::uuid", created_at: later });
    return { original, copy, sites };
  };
  const a = await copyCustomer(plain);
  const b = await copyCustomer(used);
  const personOriginal = (await q<{ id: string }>("select id from public.employees where company_id = $1 and full_name = $2 order by created_at, id limit 1", [company, person])).rows[0].id;
  await copyRow("employees", "o.id = $1", [personOriginal], { id: "gen_random_uuid()", created_at: later });
  return { plainOriginal: a.original, sites: a.sites, usedOriginal: b.original, used: b.copy, personOriginal };
}

describe.skipIf(!available)("demo feature samples", () => {
  beforeAll(async () => {
    w.company = (await q<{ id: string }>("select private.create_company($1, $2) as id", [`Samples Demo ${randomUUID().slice(0, 6)}`, `prospect-samples-${randomUUID().slice(0, 6)}`])).rows[0].id;
    await q("update public.companies set is_demo = true, demo_kind = 'prospect', timezone = $2 where id = $1", [w.company, TZ]).catch(() => q("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [w.company]));
    // Hired trucks is the platform owner's switch (B83); switched on here as the console would.
    await q("insert into private.hired_trucks_entitlements (company_id, entitled) values ($1, true) on conflict do nothing", [w.company]).catch(() => undefined);
    w.owner = await newUser("demo-owner");
    await q("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [w.company, w.owner]);
    await q("update public.profiles set active_company_id = $1 where id = $2", [w.company, w.owner]);
    w.realOwner = await newUser("real-owner");
    await q("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [TOP_LINE, w.realOwner]);
    await q("update public.profiles set active_company_id = $1 where id = $2", [TOP_LINE, w.realOwner]);
  }, 60_000);
  afterAll(async () => {
    if (w.company) await q("update public.companies set active = false where id = $1", [w.company]);
    if (w.realOwner) await q("update public.company_memberships set active = false where company_id = $1 and user_id = $2", [TOP_LINE, w.realOwner]);
    await pool.end();
  });

  it("a new demo has sample data for every released feature", async () => {
    await seedPrairieLantern(as(w.owner), TZ);
    const c = await counts(w.company);
    expect(c.workOrders).toBeGreaterThanOrEqual(3);
    expect(c.schedules).toBeGreaterThan(0);
    expect(c.documents).toBeGreaterThan(0);
    expect(c.timeOff).toBe(5); // two earlier samples and three on the Schedule (approved, pending, denied)
    expect(c.quotes).toBeGreaterThanOrEqual(1);
    expect(c.workspaces).toBe(1);
    // Fleet and People are one list (owner 2026-11-09, migration 20261120010000): each of the demo's own drivers has
    // exactly one People record with its job title; hired-truck drivers (the hauler's) have none.
    const people = await q<{ own: string; listed: string; untitled: string; hired: string }>(
      `select count(*) filter (where d.hauler_id is null) own,
              count(*) filter (where d.hauler_id is null and (select count(*) from public.employees e where e.driver_id = d.id) = 1) listed,
              count(*) filter (where d.hauler_id is null and exists (select 1 from public.employees e where e.driver_id = d.id and e.job_title = '')) untitled,
              count(*) filter (where d.hauler_id is not null and exists (select 1 from public.employees e where e.driver_id = d.id)) hired
         from public.drivers d where d.company_id = $1`, [w.company]);
    expect(Number(people.rows[0].own)).toBeGreaterThan(0);
    expect(people.rows[0]).toMatchObject({ listed: people.rows[0].own, untitled: "0", hired: "0" });
    // Plan the day has open loads to plan tomorrow (docs/OPTIMIZATION.md §4).
    const open = await q<{ n: string }>(
      "select count(*) n from public.order_loads l where l.company_id = $1 and l.load_date = ($2::date + 1) and l.status = 'planned' and not exists (select 1 from public.dispatch_assignments a where a.load_id = l.id and a.status = 'active')",
      [w.company, todayIn(TZ)],
    );
    expect(Number(open.rows[0].n)).toBeGreaterThanOrEqual(4);
    // Copy the previous crew (B85): at least one of tomorrow's open loads belongs to an order a crew worked earlier.
    const copyable = await q<{ n: string }>(
      `select count(*) n from public.order_loads l
        where l.company_id = $1 and l.load_date = ($2::date + 1) and l.status = 'planned'
          and not exists (select 1 from public.dispatch_assignments a where a.load_id = l.id and a.status = 'active')
          and exists (select 1 from public.order_loads e join public.dispatch_assignments a on a.load_id = e.id and a.status = 'active'
                       where e.order_id = l.order_id and e.load_date < l.load_date and e.load_date >= l.load_date - 14)`,
      [w.company, todayIn(TZ)],
    );
    expect(Number(copyable.rows[0].n)).toBeGreaterThanOrEqual(1);
    // Time-off balances (20261112000100): one Paid time off bank and an opening grant (demo data) per current employee.
    const banks = await q<{ name: string }>("select name from public.pto_banks where company_id = $1 and active", [w.company]);
    expect(banks.rows.map((r) => r.name)).toEqual(["Paid time off"]);
    const grants = await q<{ n: string; note: string }>("select count(*) n, min(note) note from public.pto_ledger where company_id = $1 and kind = 'grant'", [w.company]);
    expect(Number(grants.rows[0].n)).toBeGreaterThanOrEqual(3);
    expect(grants.rows[0].note).toMatch(/^Demo:/);
    const accrued = await q<{ n: string }>("select count(*) n from public.pto_ledger where company_id = $1 and kind = 'accrual'", [w.company]);
    expect(Number(accrued.rows[0].n)).toBeGreaterThan(0); // the demo policy's pay periods so far
    // Billing shows every state: an order delivered exactly as ordered (ready) and one handed off (internal batch).
    const readiness = ((await as(w.owner).from("billing_order_status").select("readiness")).data ?? []).map((r) => (r as { readiness: string }).readiness);
    expect(readiness).toContain("ready");
    expect(readiness).toContain("handed_off");
    expect(c.handoffs).toBeGreaterThanOrEqual(1); // the billing sample's batch (and the invoice sample's, when it hands off more)
    // Trailer work orders (20261115000100): one scheduled trailer inspection, nothing taken out of service.
    const trailerWo = await q<{ n: string; down: string }>(
      "select count(*) n, count(*) filter (where t.service_status = 'out_of_service') down from public.work_orders w join public.trailers t on t.id = w.trailer_id where w.company_id = $1", [w.company]);
    expect([Number(trailerWo.rows[0].n), Number(trailerWo.rows[0].down)]).toEqual([1, 0]);
    // Site directions verification (20261115000200): a flagged critical site, a verified critical site (audited),
    // and a standard unverified one.
    const sites = await q<{ risk: string; verified: boolean }>(
      "select directions_risk risk, directions_verified_at is not null verified from public.customer_sites where company_id = $1 and coalesce(directions, '') <> '' order by 1, 2", [w.company]);
    expect(sites.rows).toEqual([{ risk: "safety_access", verified: false }, { risk: "safety_access", verified: true }, { risk: "standard", verified: false }]);
    const verifiedAudit = await q<{ n: string }>("select count(*) n from public.audit_events where company_id = $1 and action = 'site_directions_verified'", [w.company]);
    expect(Number(verifiedAudit.rows[0].n)).toBe(1);
    // Upcoming orders at the sample sites are linked to them (normal order edit), so dispatch and My Day show the status.
    const linkedOrders = await q<{ n: string }>(
      "select count(*) n from public.orders o join public.customer_sites cs on cs.id = o.site_id where o.company_id = $1 and coalesce(cs.directions, '') <> ''", [w.company]);
    expect(Number(linkedOrders.rows[0].n)).toBeGreaterThan(0);
    // Quotes show an issued, locked version: one quote marked handed over outside Taviron (nothing sent); the quote waiting
    // for its PO (BL1, checked below) is counted apart.
    const sent = await q<{ n: string }>("select count(*) n from public.quotes q join public.quote_versions v on v.id = q.current_version_id where q.company_id = $1 and q.status = 'sent' and v.sent_at is not null and v.project_name <> 'PO needed on acceptance (demo)'", [w.company]);
    expect(Number(sent.rows[0].n)).toBe(1);
    const delivered = await q<{ n: string }>("select count(*) n from public.email_deliveries d join public.quotes q on q.id = d.quote_id where q.company_id = $1 and d.channel <> 'manual'", [w.company]);
    expect(Number(delivered.rows[0].n)).toBe(0); // no email was recorded as sent
    // The Command Center's "Assigned to you" has one item for the person viewing the demo.
    const mine = await q<{ n: string }>("select count(*) n from public.exception_assignments where company_id = $1 and assigned_to = $2 and ended_at is null", [w.company, w.owner]);
    expect(Number(mine.rows[0].n)).toBe(1);
    // Dispatch's "Needs scheduling" queue has a confirmed order without a date.
    const waiting = await q<{ n: string }>("select count(*) n from public.orders where company_id = $1 and status = 'confirmed' and scheduled_start is null", [w.company]);
    expect(Number(waiting.rows[0].n)).toBeGreaterThanOrEqual(1);
    // Payroll (owner 2026-11-04, docs/DEMO_TENANTS.md "Driver pay statements"): the demo's one period over the last two
    // weeks is calculated with the clearly labelled fictional sample rule (the only rule; no real formula is invented)
    // and approved, so statements exist. The seed runs outside a request: the calculation must not need cookies (WK1,
    // "cookies() inside after()"); before that fix this sample was silently skipped here and in the automatic refresh.
    const periods = await q<{ status: string }>("select status from public.payroll_periods where company_id = $1", [w.company]);
    expect(periods.rows).toEqual([{ status: "approved" }]);
    const rules = await q<{ name: string }>("select name from public.pay_rules where company_id = $1", [w.company]);
    expect(rules.rows).toEqual([{ name: "Sample pay rule (demo, fictional)" }]);
    const paid = await q<{ n: string }>("select count(*) n from public.payroll_entries e join public.payroll_periods p on p.id = e.period_id where p.company_id = $1 and e.status = 'calculated'", [w.company]);
    expect(Number(paid.rows[0].n)).toBeGreaterThan(0);
    // CRM: two opportunities (one valued from the customer's own latest order, one without a value) and an overdue
    // follow-up; all on real demo customers.
    const opps = await q<{ stage: string; valued: boolean }>("select stage, value_cents is not null valued from public.crm_opportunities where company_id = $1 order by stage", [w.company]);
    expect(opps.rows).toEqual([{ stage: "negotiation", valued: false }, { stage: "quoting", valued: true }]);
    // Standing jobs (RO1, 20261120025100): one weekly pattern with the coming week's drafts (drafts only, never confirmed
    // for the demo), copied from one of the demo's own orders, with a day skipped when the week has another day left.
    const standing = await q<{ name: string; skipped: number; drafts: string; others: string; source_ok: boolean }>(
      `select j.name, cardinality(j.skipped_dates) skipped,
              (select count(*) from public.orders o where o.standing_job_id = j.id and o.status = 'draft') drafts,
              (select count(*) from public.orders o where o.standing_job_id = j.id and o.status <> 'draft') others,
              exists (select 1 from public.orders s where s.id = j.source_order_id and s.company_id = j.company_id) source_ok
         from public.standing_jobs j where j.company_id = $1`, [w.company]);
    expect(standing.rows).toHaveLength(1);
    expect(standing.rows[0]).toMatchObject({ name: STANDING_JOB_SAMPLE, others: "0", source_ok: true });
    expect(Number(standing.rows[0].drafts)).toBeGreaterThanOrEqual(1);
    expect(Number(standing.rows[0].drafts) + standing.rows[0].skipped).toBeGreaterThanOrEqual(2);
    // Mistake on my ticket (TM1, 20261120024720): one open report on a demo driver's ticket, in the office's review.
    const mistakes = await q<{ n: string }>("select count(*) n from public.ticket_mistake_reports where company_id = $1 and status = 'open'", [w.company]);
    expect(Number(mistakes.rows[0].n)).toBe(1);
    // Pit tickets (PT1, 20261120025500): one sample pit file at the demo's main pickup with every case the Pit tickets
    // page shows: matches by number, a difference for ticket review, a suggestion, hauled but not ticketed, not ours.
    const pit = await q<{ state: string; n: string }>("select state, count(*) n from private.pit_ticket_states($1, null, null, null, null) group by state", [w.company]);
    const pitStates = Object.fromEntries(pit.rows.map((r) => [r.state, Number(r.n)]));
    expect(pitStates).toMatchObject({ difference: 1, suggested: 1, not_ours: 1 });
    expect(pitStates.matched).toBeGreaterThanOrEqual(1);
    expect(pitStates.not_ticketed).toBeGreaterThanOrEqual(1);
    expect((await q<{ n: string }>("select count(*) n from public.pit_ticket_uploads where company_id = $1 and is_sample", [w.company])).rows[0].n).toBe("1");
    // PO on acceptance (BL1): a sent quote without a PO for a customer marked PO required, when the demo has one.
    const poCustomers = Number((await q<{ n: string }>("select count(*) n from public.customers where company_id = $1 and po_required and active", [w.company])).rows[0].n);
    const poQuotes = await q<{ customer_po: string; status: string }>(
      "select v.customer_po, q.status from public.quote_versions v join public.quotes q on q.id = v.quote_id where v.company_id = $1 and v.project_name = 'PO needed on acceptance (demo)'", [w.company]);
    expect(poQuotes.rows).toEqual(poCustomers ? [{ customer_po: "", status: "sent" }] : []);
    const overdue = await q<{ n: string }>("select count(*) n from public.customer_tasks where company_id = $1 and status = 'open' and due_on < current_date", [w.company]);
    expect(Number(overdue.rows[0].n)).toBe(1);
    // Customer portal (20261120000700): three published sample help articles. The entitlement is the platform owner's
    // decision, so a demo owner alone does not get a portal turned on (the owner's Refresh entitles demo portals).
    const help = await q<{ n: string }>("select count(*) n from public.portal_help_articles where company_id = $1 and status = 'published'", [w.company]);
    expect(Number(help.rows[0].n)).toBe(3);
    const portal = await q<{ n: string }>("select count(*) n from public.portal_settings where company_id = $1 and enabled", [w.company]);
    expect(Number(portal.rows[0].n)).toBe(0);
    // Route Planner (20261120002600): one fictional place of each kind around the demo yard, addressed to the demo's
    // town, and one not located yet; two trucks with routing dimensions; two saved routes; and some of today's loads
    // assigned (through assign_load) so today's routes are not empty.
    const places = await q<{ kind: string; located: boolean; city: string }>("select kind, latitude is not null located, city from public.company_locations where company_id = $1 order by kind, name", [w.company]);
    expect(places.rows.map((r) => r.kind)).toEqual(["other", "pickup", "plant", "quarry", "quarry", "terminal", "yard"]);
    expect(places.rows.filter((r) => !r.located).map((r) => r.kind)).toEqual(["other"]);
    expect(places.rows.every((r) => r.city !== "")).toBe(true);
    const sized = await q<{ n: string }>("select count(*) n from public.trucks where company_id = $1 and height_cm is not null", [w.company]);
    expect(Number(sized.rows[0].n)).toBe(2);
    const routes = await q<{ name: string; stops: string; truck: boolean }>("select r.name, count(s.id) stops, r.truck_id is not null truck from public.saved_routes r join public.saved_route_stops s on s.route_id = r.id where r.company_id = $1 group by r.id order by r.name", [w.company]);
    expect(routes.rows.map((r) => [Number(r.stops), r.truck])).toEqual([[5, true], [4, false]]);
    const routed = await q<{ n: string }>("select count(*) n from public.dispatch_assignments a join public.order_loads l on l.id = a.load_id where a.company_id = $1 and a.status = 'active' and l.load_date = (now() at time zone $2)::date", [w.company, TZ]);
    expect(Number(routed.rows[0].n)).toBeGreaterThanOrEqual(1);
    // The Maintenance board's later columns (2026-10-26): in progress, awaiting parts, awaiting inspection.
    const board = await q<{ status: string }>("select distinct status::text as status from public.work_orders where company_id = $1 and status in ('in_progress', 'awaiting_parts', 'awaiting_inspection') order by 1", [w.company]);
    expect(board.rows.map((r) => r.status)).toEqual(["awaiting_inspection", "awaiting_parts", "in_progress"]);
    // Spreadsheet import (B106): one customer file waiting for review, with ready, duplicate and needs-fixing rows.
    const imports = await q<{ status: string }>("select r.status from private.import_rows r join private.import_batches b on b.id = r.batch_id where b.company_id = $1 and b.source = 'company' order by r.row_number", [w.company]);
    expect(imports.rows.map((r) => r.status)).toEqual(["valid", "valid", "duplicate", "error"]);
    // Shift offers (B102): an open driver shift two days out, asked for by one qualified driver.
    const shiftOffers = await q<{ status: string; answers: string }>("select o.status, count(r.id) answers from public.shift_offers o left join public.shift_offer_responses r on r.offer_id = o.id and r.status = 'requested' where o.company_id = $1 group by o.id", [w.company]);
    expect(shiftOffers.rows.map((r) => [r.status, Number(r.answers)])).toEqual([["open", 1]]);
    // Invoicing (B99): Taviron issues the demo's invoices; issued invoices with at least one past due and one payment.
    const invoices = await q<{ status: string; overdue: boolean; paid: string; orders: string }>("select i.status, i.due_date < (now() at time zone $2)::date overdue, coalesce((select sum(amount_cents) from public.invoice_payments p where p.invoice_id = i.id and p.voided_at is null), 0) paid, (select count(*) from public.invoice_orders o where o.invoice_id = i.id) orders from public.invoices i where i.company_id = $1", [w.company, TZ]);
    expect(invoices.rows.length).toBeGreaterThanOrEqual(1);
    // One invoice for several orders (UX10): a draft that bills two orders of one customer; every other one is issued.
    expect(invoices.rows.filter((r) => Number(r.orders) === 1).every((r) => r.status === "issued")).toBe(true);
    // Only when some customer had two orders to bill (it depends on the hour the seed ran); never invented otherwise.
    const combined = invoices.rows.filter((r) => Number(r.orders) > 1).map((r) => [r.status, Number(r.orders)]);
    const twoReady = await q("select o.customer_id from public.billing_order_status s join public.orders o on o.id = s.order_id where s.company_id = $1 and s.readiness = 'ready' group by 1 having count(*) >= 2", [w.company]);
    if (combined.length === 0) expect(twoReady.rows.length).toBe(0);
    else expect(combined).toEqual([["draft", 2]]);
    expect(invoices.rows.some((r) => r.overdue && Number(r.paid) === 0)).toBe(true);
    // Honest dates (owner 2026-11-09): every invoice is issued on or after its orders' last delivery (the past-due one
    // bills an order delivered about six weeks ago), payments fall on or after their invoice, and the invoice is from
    // the demo company's own business.
    const dated = await q<{ number: string; issued: string; delivered: string | null; first_paid: string | null; from_name: string; company: string }>(
      `select i.number, i.issue_date::text issued,
              (select max((t.delivered_at at time zone $2)::date) from public.delivery_tickets t join public.invoice_orders io on io.order_id = t.order_id
                where io.invoice_id = i.id and t.status = 'accepted')::text delivered,
              (select min(p.received_on) from public.invoice_payments p where p.invoice_id = i.id and p.voided_at is null)::text first_paid,
              i.issued_by_entity ->> 'name' from_name, c.name company
         from public.invoices i join public.companies c on c.id = i.company_id
        where i.company_id = $1 and i.status = 'issued' order by i.number`, [w.company, TZ]);
    expect(dated.rows.length).toBeGreaterThanOrEqual(1);
    for (const r of dated.rows) {
      expect(r.delivered, `${r.number} bills delivered work`).not.toBeNull();
      expect(r.issued >= (r.delivered as string), `${r.number} issued ${r.issued}, delivered ${r.delivered}`).toBe(true);
      if (r.first_paid) expect(r.first_paid >= r.issued, `${r.number} paid before it was issued`).toBe(true);
      expect(r.from_name).toBe(`${r.company} (demo)`);
    }
    // Quotes are never sent after they expired; the decided history was sent on its quote date.
    const quoteDates = await q<{ late: string; off: string }>(
      `select count(*) filter (where (v.sent_at at time zone $2)::date > v.valid_until) late,
              count(*) filter (where v.project_name ~ '^(Quote|Pricing) history \\(demo\\)' and (v.sent_at at time zone $2)::date <> v.quote_date) off
         from public.quotes q join public.quote_versions v on v.id = q.current_version_id where q.company_id = $1 and v.sent_at is not null`, [w.company, TZ]);
    expect(quoteDates.rows[0]).toEqual({ late: "0", off: "0" });
    // Order history: no order was created, confirmed or scheduled after it had already delivered.
    const lateHistory = await q<{ n: string }>(
      `select count(*) n from public.order_status_events e
        where e.company_id = $1 and e.to_status in ('draft', 'confirmed', 'scheduled')
          and e.occurred_at > (select min(t.delivered_at) from public.delivery_tickets t where t.order_id = e.order_id and t.status = 'accepted')`, [w.company]);
    expect(Number(lateHistory.rows[0].n)).toBe(0);
    // Vehicle documents mostly valid with one lapsed registration, on equipment with no work booked (so the crews'
    // tractors and trailers are still proposed), and the annual inspection due soon.
    const docs = await q<{ expired: string; valid: string; soon: string; lapsed_idle: string }>(
      `select count(*) filter (where d.expires_on < (now() at time zone $2)::date) expired,
              count(*) filter (where d.expires_on >= (now() at time zone $2)::date + 30) valid,
              count(*) filter (where d.expires_on between (now() at time zone $2)::date and (now() at time zone $2)::date + 29) soon,
              count(*) filter (where d.expires_on < (now() at time zone $2)::date and d.kind = 'registration' and not exists (
                select 1 from public.dispatch_assignments a join public.order_loads l on l.id = a.load_id
                 where a.status = 'active' and l.load_date >= (now() at time zone $2)::date and (a.truck_id = d.truck_id or a.trailer_id = d.trailer_id))) lapsed_idle
         from public.vehicle_documents d where d.company_id = $1 and d.archived_at is null`, [w.company, TZ]);
    expect(docs.rows[0]).toMatchObject({ expired: "1", lapsed_idle: "1" });
    expect(Number(docs.rows[0].valid)).toBeGreaterThanOrEqual(10);
    expect(Number(docs.rows[0].soon)).toBeGreaterThanOrEqual(1);
    // Support (owner 2026-11-09): the sample late-delivery case already has the office's first reply; nothing is overdue.
    const unanswered = await q<{ n: string }>("select count(*) n from public.portal_support_requests where company_id = $1 and first_reply_at is null and status = 'open'", [w.company]);
    expect(Number(unanswered.rows[0].n)).toBe(0);
    // Payments by ticket (TP1): one check on a partly paid invoice's tickets, one ticket paid in part, $25 kept as credit;
    // the invoice it paid follows (an invoice payment linked to it).
    const tp = await q<{ amount: string; apps: string; applied: string; linked: string }>("select p.amount_cents amount, (select count(*) from public.ticket_payment_applications a where a.payment_id = p.id) apps, (select coalesce(sum(a.amount_cents), 0) from public.ticket_payment_applications a where a.payment_id = p.id) applied, (select count(*) from public.invoice_payments ip where ip.customer_payment_id = p.id and ip.voided_at is null) linked from public.customer_payments p where p.company_id = $1", [w.company]);
    expect(tp.rows).toHaveLength(1);
    expect(Number(tp.rows[0].apps)).toBeGreaterThanOrEqual(1);
    expect(Number(tp.rows[0].amount) - Number(tp.rows[0].applied)).toBe(2500);
    expect(Number(tp.rows[0].linked)).toBe(1);
    // GPS and hours (B101): hand entry turned on, current positions plus one stale truck, hours with one under an hour.
    const gps = await q<{ current: string; stale: string; low: string; source: string }>("select (select count(*) from public.vehicle_positions where company_id = $1 and recorded_at > now() - interval '30 minutes') current, (select count(*) from public.vehicle_positions where company_id = $1 and recorded_at <= now() - interval '30 minutes') stale, (select count(*) from public.driver_hours where company_id = $1 and drive_minutes_left < 60) low, (select source from public.telematics_settings where company_id = $1) source", [w.company]);
    expect(gps.rows[0].source).toBe("manual");
    expect(Number(gps.rows[0].current)).toBeGreaterThanOrEqual(1);
    expect(Number(gps.rows[0].stale)).toBeGreaterThanOrEqual(1);
    expect(Number(gps.rows[0].low)).toBeGreaterThanOrEqual(1);
    // Wait times (B111): finished stops at pickups and sites, some over the demo's 45 free minutes.
    const waits = await q<{ n: string; long: string; free: number }>("select count(*) n, count(*) filter (where departed_at - arrived_at > interval '45 minutes') long, (select free_minutes from public.wait_time_settings where company_id = $1) free from public.load_stop_times where company_id = $1 and departed_at is not null", [w.company]);
    expect(Number(waits.rows[0].n)).toBeGreaterThanOrEqual(2);
    expect(Number(waits.rows[0].long)).toBeGreaterThanOrEqual(1);
    expect(waits.rows[0].free).toBe(45);
    // Learned maintenance estimates (B91): completed jobs with recorded labor and an estimate, in several kinds of job.
    const history = await q<{ n: string; kinds: string }>("select count(distinct w.id) n, count(distinct w.category) kinds from public.work_orders w join public.work_order_time_entries t on t.work_order_id = w.id and t.voided_at is null where w.company_id = $1 and w.status = 'completed' and w.estimated_hours is not null", [w.company]);
    expect(Number(history.rows[0].n)).toBeGreaterThanOrEqual(12);
    expect(Number(history.rows[0].kinds)).toBe(4);
    // Time off on the Schedule (2026-10-26): approved, pending and denied requests, all three states.
    const offStates = await q<{ status: string }>("select distinct status from public.time_off_requests where company_id = $1 and reason = 'Demo: shows on the Schedule.' order by status", [w.company]);
    expect(offStates.rows.map((r) => r.status)).toEqual(["approved", "denied", "pending"]);
    // One truck delivers twice today, so its second drive starts where the first delivery left it (2026-10-26).
    const twice = await q<{ n: string }>("select count(*) n from (select a.truck_id from public.dispatch_assignments a join public.order_loads l on l.id = a.load_id where a.company_id = $1 and a.status = 'active' and l.load_date = (now() at time zone $2)::date group by a.truck_id having count(*) >= 2) t", [w.company, TZ]);
    expect(Number(twice.rows[0].n)).toBeGreaterThanOrEqual(1);
    // Maintenance crews (20261120002900): a half-done checklist and logged labor that counts toward labor hours.
    const checklist = await q<{ status: string; n: string }>("select status, count(*) n from public.work_order_tasks where company_id = $1 group by status order by status", [w.company]);
    expect(checklist.rows.map((r) => [r.status, Number(r.n)])).toEqual([["done", 2], ["open", 2]]);
    const labor = await q<{ entries: string; running: string; hours: string }>("select count(*) entries, count(*) filter (where ended_at is null) running, (select sum(labor_hours) from public.work_orders where company_id = $1) hours from public.work_order_time_entries where company_id = $1 and voided_at is null", [w.company]);
    expect(Number(labor.rows[0].entries)).toBeGreaterThanOrEqual(1);
    expect(Number(labor.rows[0].running)).toBe(0);
    expect(Number(labor.rows[0].hours)).toBeGreaterThan(0);
    // Shop capacity (20261120003000): a configured shop, estimates on all but one open work order, and recorded skills.
    const shop = await q<{ bays: number }>("select bays from public.maintenance_shop_settings where company_id = $1", [w.company]);
    expect(shop.rows).toEqual([{ bays: 2 }]);
    const est = await q<{ estimated: string; unestimated: string }>("select count(*) filter (where estimated_hours is not null) estimated, count(*) filter (where estimated_hours is null) unestimated from public.work_orders where company_id = $1 and status not in ('completed', 'closed', 'canceled')", [w.company]);
    expect(Number(est.rows[0].estimated)).toBeGreaterThan(0);
    expect(Number(est.rows[0].unestimated)).toBe(1);
    // Shop decisions (MD1, 20261120015500): a part on order for a job not started, a correct reading the feed did not use,
    // a certificate the shop recorded and nobody checked yet, and a truck (or trailer) parked by hand whose shop work is all done.
    const md1 = await q<{ waiting: string; ignored: string; unchecked: string; parked: string }>(`select
        (select count(*) from public.work_orders where company_id = $1 and status = 'awaiting_parts' and work_started_at is null and not safety_critical) waiting,
        (select count(*) from public.audit_events where company_id = $1 and action = 'truck.reading_ignored') ignored,
        (select count(*) from public.vehicle_documents where company_id = $1 and work_order_id is not null and verified_at is null and archived_at is null) unchecked,
        (select count(*) from public.trucks t where t.company_id = $1 and t.service_status = 'out_of_service'
           and not exists (select 1 from public.work_orders o where o.truck_id = t.id and o.status not in ('completed', 'closed', 'canceled'))
           and exists (select 1 from public.work_orders o where o.truck_id = t.id and o.status in ('completed', 'closed') and o.completed_at >= t.out_of_service_since))
        -- A trailer when no truck is free (20261120019500: in the morning the demo's free trucks are booked for the day).
        + (select count(*) from public.trailers t where t.company_id = $1 and t.service_status = 'out_of_service'
           and not exists (select 1 from public.work_orders o where o.trailer_id = t.id and o.status not in ('completed', 'closed', 'canceled'))
           and exists (select 1 from public.work_orders o where o.trailer_id = t.id and o.status in ('completed', 'closed') and o.completed_at >= t.out_of_service_since)) parked`, [w.company]);
    // The parked unit needs a truck or trailer with nothing booked from now on (the sample never parks booked equipment):
    // when every unit is booked (the prospect demo, early in the day) there is none, and it is added at a later Refresh.
    const free = await q<{ n: string }>(`select
        (select count(*) from public.trucks t where t.company_id = $1 and t.active and t.hauler_id is null
           and not exists (select 1 from public.work_orders o where o.truck_id = t.id and o.status not in ('completed', 'closed', 'canceled'))
           and not exists (select 1 from public.dispatch_assignments a where a.truck_id = t.id and a.status = 'active' and a.ends_at > now()))
      + (select count(*) from public.trailers t where t.company_id = $1 and t.active
           and not exists (select 1 from public.work_orders o where o.trailer_id = t.id and o.status not in ('completed', 'closed', 'canceled'))
           and not exists (select 1 from public.dispatch_assignments a where a.trailer_id = t.id and a.status = 'active' and a.ends_at > now())) n`, [w.company]);
    const parkedExpected = Number(md1.rows[0].parked) === 1 || Number(free.rows[0].n) > 0 ? 1 : 0;
    expect(md1.rows.map((r) => [Number(r.waiting), Number(r.ignored) >= 1, Number(r.unchecked), Number(r.parked)])).toEqual([[1, true, 1, parkedExpected]]);
    // Planned work in the next two weeks, with one day holding more jobs than the shop has bays.
    const plan = await q<{ d: string; n: string }>("select scheduled_for::text as d, count(*) as n from public.work_orders where company_id = $1 and estimated_hours is not null and status not in ('completed', 'closed', 'canceled') and scheduled_for between current_date and current_date + 14 group by 1", [w.company]);
    expect(plan.rows.length).toBeGreaterThan(0);
    expect(Math.max(...plan.rows.map((r) => Number(r.n)))).toBeGreaterThan(2);
    // Shift schedules (20261120003300): a day crew, a night rotation, the shop, two one-day changes, one driver without.
    const kinds = await q<{ kind: string; n: string }>("select kind, count(*) as n from public.shift_patterns where company_id = $1 group by kind order by kind", [w.company]);
    expect(kinds.rows.map((r) => r.kind)).toEqual(["rotation", "weekly"]);
    const changes = await q<{ kind: string }>("select kind from public.shift_changes where company_id = $1 order by kind", [w.company]);
    expect(changes.rows.map((r) => r.kind)).toEqual(["off", "shift"]);
    // Fictional VINs in the VIN format on all trucks but one (the missing case), and on trailers.
    const vins = await q<{ with_vin: string; no_vin: string }>("select count(*) filter (where vin <> '') as with_vin, count(*) filter (where vin = '') as no_vin from public.trucks where company_id = $1 and active and hauler_id is null", [w.company]);
    expect(Number(vins.rows[0].with_vin)).toBeGreaterThan(0);
    expect(Number(vins.rows[0].no_vin)).toBe(1);
    // Triage (20261120003100): suggestions from the rules waiting for a person's review; nothing accepted for them.
    const tri = await q<{ source: string; status: string }>("select source, status from public.work_order_triage where company_id = $1", [w.company]);
    expect(tri.rows.length).toBeGreaterThan(0);
    expect(tri.rows.every((r) => r.source === "rules" && r.status === "suggested")).toBe(true);
    // Speed (B86, 20261120003600): past planning and review times are realistic, so every figure has measurements.
    const plans = await q<{ starts_at: Date; created_at: Date }>("select starts_at, created_at from public.dispatch_assignments where company_id = $1", [w.company]);
    const local = (d: Date) => todayIn(TZ, d);
    expect(planningSpeed(plans.rows.map((r) => ({ loadDate: local(r.starts_at), createdAt: r.created_at.toISOString() })), TZ)).not.toBeNull();
    const reviewed = await q<{ status: string; delivered_at: Date; reviewed_at: Date; reviewed_by: string }>("select status, delivered_at, reviewed_at, reviewed_by from public.delivery_tickets where company_id = $1 and reviewed_at is not null", [w.company]);
    expect(reviewPace(reviewed.rows.map((r) => ({ reviewer: r.reviewed_by, reviewedAt: r.reviewed_at.toISOString() })))).not.toBeNull();
    const ready = billingReadySpeed(reviewed.rows.filter((r) => r.status === "accepted").map((r) => ({ deliveredAt: r.delivered_at.toISOString(), reviewedAt: r.reviewed_at.toISOString() })));
    expect(ready!.medianHours).toBeLessThan(120); // twice-weekly review sittings: days, not the seed's week or more
    // History entries follow the moved times; a second run moves nothing.
    const order = await q<{ n: string }>("select count(*) n from public.delivery_tickets t join public.delivery_ticket_events e on e.ticket_id = t.id and e.action = 'accepted' where t.company_id = $1 and e.occurred_at <> t.reviewed_at and t.created_at < t.delivered_at + interval '1 day'", [w.company]);
    expect(Number(order.rows[0].n)).toBe(0);
    const { data: rerun } = await as(w.owner).rpc("demo_speed_history");
    expect(rerun).toEqual({ assignments: 0, tickets: 0 });
    // Real companies are refused, and outside the function the records stay unchangeable.
    const refused = await as(w.realOwner).rpc("demo_speed_history");
    expect(refused.error?.message).toMatch(/only added to a demo company/);
    const oneAssignment = (await q<{ id: string }>("select id from public.dispatch_assignments where company_id = $1 and status = 'active' limit 1", [w.company])).rows[0].id;
    await expect(q("update public.dispatch_assignments set created_at = created_at - interval '1 day' where id = $1", [oneAssignment])).rejects.toThrow(/cannot be edited/);
    const oneEvent = (await q<{ id: string }>("select id from public.delivery_ticket_events where company_id = $1 limit 1", [w.company])).rows[0].id;
    await expect(q("update public.delivery_ticket_events set occurred_at = occurred_at - interval '1 day' where id = $1", [oneEvent])).rejects.toThrow(/append-only/);
    // Even with the time-only switch on, anything other than the time is still refused.
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('tlt.demo_timing', 'on', true)");
      await expect(client.query("update public.dispatch_assignments set note = 'changed', created_at = created_at - interval '1 day' where id = $1", [oneAssignment])).rejects.toThrow(/cannot be edited/);
    } finally {
      await client.query("rollback");
      client.release();
    }

    // Hired trucks (B83): a ready hauler and one with expired insurance; an open offer and a confirmed one, assigned.
    const haulers = await q<{ n: string }>("select count(*) n from public.haulers where company_id = $1", [w.company]);
    expect(Number(haulers.rows[0].n)).toBe(2);
    // Upcoming offers (the settlement sample's past jobs aside): one open, one confirmed and assigned.
    const offerStates = await q<{ status: string }>("select o.status from public.hauler_offers o join public.order_loads l on l.id = o.load_id where o.company_id = $1 and l.load_date > private.company_today($1) order by o.status", [w.company]);
    expect(offerStates.rows.map((r) => r.status)).toEqual(["confirmed", "offered"]);
    const hiredAssigned = await q<{ n: string }>("select count(*) n from public.dispatch_assignments a join public.trucks t on t.id = a.truck_id join public.order_loads l on l.id = a.load_id where a.company_id = $1 and a.status = 'active' and t.hauler_id is not null and l.load_date > private.company_today($1)", [w.company]);
    expect(Number(hiredAssigned.rows[0].n)).toBe(1);
    // Hauler settlements (B129): a draft for two delivered hired jobs, 10 % commission, a $75 fuel advance.
    const settlement = await q<{ status: string; gross_cents: string; commission_cents: string; deductions_cents: string; net_cents: string; jobs: string }>(
      "select s.status, s.gross_cents, s.commission_cents, s.deductions_cents, s.net_cents, (select count(*) from public.hauler_settlement_jobs j where j.settlement_id = s.id) jobs from public.hauler_settlements s where s.company_id = $1", [w.company]);
    expect(settlement.rows).toHaveLength(1);
    const st = settlement.rows[0];
    const gross = Number(st.gross_cents);
    expect([st.status, st.jobs, st.deductions_cents]).toEqual(["draft", "2", "7500"]);
    expect(gross).toBeGreaterThan(0);
    expect(Number(st.commission_cents)).toBe(Math.round(gross / 10));
    expect(Number(st.net_cents)).toBe(gross - Math.round(gross / 10) - 7500);

    // Quote history (B95): eight decided quotes — three won, three declined with a reason, two expired.
    const decided = await q<{ status: string; n: string }>("select q.status, count(*) n from public.quotes q join public.quote_versions v on v.id = q.current_version_id where q.company_id = $1 and v.project_name like 'Quote history (demo)%' group by q.status order by q.status", [w.company]);
    expect(decided.rows.map((r) => [r.status, Number(r.n)])).toEqual([["accepted", 3], ["declined", 3], ["expired", 2]]);
    // Pricing help (B114): four more decided quotes on the open draft's item (three won, one lost); their orders are closed.
    const pricing = await q<{ status: string; n: string }>("select q.status, count(*) n from public.quotes q join public.quote_versions v on v.id = q.current_version_id where q.company_id = $1 and v.project_name like 'Pricing history (demo)%' group by q.status order by q.status", [w.company]);
    expect(pricing.rows.map((r) => [r.status, Number(r.n)])).toEqual([["accepted", 3], ["declined", 1]]);
    const pricingOpen = await q<{ n: string }>("select count(*) n from public.orders where company_id = $1 and project_name like 'Pricing history (demo)%' and status <> 'canceled'", [w.company]);
    expect(Number(pricingOpen.rows[0].n)).toBe(0);
    // Customer booking (B115): switched on, eight weekdays opened (one full), one pending and one approved request.
    const booking = await q<{ enabled: boolean; days: string; pending: string; approved: string }>(
      `select (select enabled from public.booking_settings where company_id = $1) enabled,
              (select count(*) from public.booking_capacity where company_id = $1) days,
              (select count(*) from public.booking_requests where company_id = $1 and status = 'pending') pending,
              (select count(*) from public.booking_requests where company_id = $1 and status = 'approved') approved`, [w.company]);
    expect(booking.rows[0]).toEqual({ enabled: true, days: "8", pending: "1", approved: "1" });
    // Fuel and IFTA (B130): trip sheets for two trucks, some in a second state, and fuel purchases.
    const fuel = await q<{ trucks: string; sheets: string; states: string; buys: string }>(
      `select (select count(distinct truck_id) from public.trip_sheets where company_id = $1) trucks, (select count(*) from public.trip_sheets where company_id = $1) sheets,
              (select count(distinct e ->> 'jurisdiction') from public.trip_sheets t, jsonb_array_elements(t.legs) e where t.company_id = $1) states,
              (select count(*) from public.fuel_purchases where company_id = $1) buys`, [w.company]);
    expect(Number(fuel.rows[0].trucks)).toBe(2);
    expect(Number(fuel.rows[0].sheets)).toBeGreaterThan(20);
    expect(Number(fuel.rows[0].states)).toBe(2);
    expect(Number(fuel.rows[0].buys)).toBeGreaterThan(5);
    // Costs, markup and profit (FIN1, 20261120025420): a company default markup, an entered fuel price, typed miles per
    // gallon for every own truck but one, and material costs when the demo sells priced materials.
    const costs = await costSamples(w.company);
    expect(costs.defaults).toBe(1);
    // FUEL3 (20261120026500) adds "back to receipts and yard tank" after FIN1's sample price, so yard fills feed the price.
    expect(costs.fuel).toBe(2);
    expect(costs.mpg).toBe(Math.max(0, costs.trucks - 1));
    expect(costs.materialCosts > 0).toBe(costs.pricedMaterials > 0);
    // Yard fuel tanks (FUEL3): a sample diesel tank (and a gas tank only when the demo has a gasoline truck), priced deliveries, fills on the last weekdays charged at the tank's
    // average cost, weekly readings and exactly one gap on Fuel to check (the owner sees it; the price uses the yard).
    const yard = await yardSamples(w.company);
    const gasTrucks = Number((await q<{ n: string }>("select count(*) n from public.trucks where company_id = $1 and active and fuel_type = 'gasoline'", [w.company])).rows[0].n);
    expect(yard.tanks).toBe(gasTrucks > 0 ? 2 : 1);
    // Diesel fills go only to diesel trucks.
    expect((await q("select 1 from public.yard_fuel_fills f join public.yard_fuel_tanks k on k.id = f.tank_id join public.trucks t on t.id = f.truck_id where f.company_id = $1 and k.fuel_type <> t.fuel_type", [w.company])).rowCount).toBe(0);
    expect(yard.deliveries).toBeGreaterThanOrEqual(2);
    expect(yard.fills).toBeGreaterThan(10);
    expect(yard.unpriced).toBe(0);
    expect(yard.readings).toBeGreaterThanOrEqual(2);
    const toCheck = (await as(w.owner).rpc("yard_fuel_to_check")).data as { open: number; items: Array<{ gap: number }> };
    expect(toCheck.open).toBe(1);
    expect(toCheck.items[0].gap).toBeLessThan(-100);
    const fuelNow = (await as(w.owner).rpc("fuel_cost_status", {})).data as { price: { source: string; price_mills: number | null } };
    expect(["yard", "receipts_yard"]).toContain(fuelNow.price.source);
    // Inspections (B132): pre-trips on past weekdays, none today, one minor defect with its inspection work order.
    const insp = await q<{ n: string; today: string; defects: string; wo: string }>(
      `select count(*) n, count(*) filter (where inspected_on = (now() at time zone coalesce((select timezone from public.company_settings where company_id = $1), 'America/Chicago'))::date) today,
              count(*) filter (where defect_count > 0) defects,
              (select count(*) from public.work_orders where company_id = $1 and source = 'inspection') wo
       from public.vehicle_inspections where company_id = $1`, [w.company]);
    expect(Number(insp.rows[0].n)).toBeGreaterThan(5);
    expect([insp.rows[0].today, insp.rows[0].defects, insp.rows[0].wo]).toEqual(["0", "1", "1"]);
    // Credit holds (B128): one customer on a manual hold, not the priority customer.
    const held = await q<{ n: string; priority: string }>("select count(*) n, count(*) filter (where is_priority) priority from public.customers where company_id = $1 and credit_hold", [w.company]);
    expect([Number(held.rows[0].n), Number(held.rows[0].priority)]).toEqual([1, 0]);
    // Any sample load that went ahead for a customer on hold carries the demo's recorded reason (20261120016300); the
    // path itself is exercised in the next test.
    const overrides = await q<{ reason: string; created_by: string }>("select reason, created_by from public.credit_hold_overrides where company_id = $1", [w.company]);
    expect(overrides.rows.every((r) => r.reason === DEMO_CREDIT_REASON && r.created_by === w.owner)).toBe(true);
    // The inspection certificate the shop recorded and nobody checked raises the office's alert (20261120015700).
    const certAlert = await q<{ status: string; doc_unchecked: boolean }>(
      `select a.status, exists (select 1 from public.vehicle_documents d where d.id::text = a.source_key and d.verified_at is null and d.work_order_id is not null) doc_unchecked
         from public.alerts a where a.company_id = $1 and a.event_type = 'documents.certificate_check'`, [w.company]);
    expect(certAlert.rows).toEqual([{ status: "open", doc_unchecked: true }]);
    // Price to be checked (M1, 20261120016100): the phoned-in order is marked while a draft, then confirmed and
    // scheduled; the typed hauling line names who typed it (the demo owner: the test demo has no dispatcher login).
    const priceCheck = await q<{ id: string; status: string; requested_by: string | null; checked: boolean; typed: string; quote: boolean }>(
      `select o.id, o.status, o.price_check_requested_by requested_by, o.price_checked_at is not null checked, o.source_quote_id is not null quote,
              (select count(*) from public.order_lines l where l.order_id = o.id and l.price_entered_by is not null) typed
         from public.orders o where o.company_id = $1 and o.project_name = $2`, [w.company, PRICE_CHECK_PROJECT]);
    expect(priceCheck.rows).toEqual([{ id: expect.any(String), status: "scheduled", requested_by: w.owner, checked: false, quote: false, typed: expect.any(String) }]);
    expect(Number(priceCheck.rows[0].typed)).toBeGreaterThanOrEqual(1);
    const pending = ((await as(w.owner).from("billing_order_status").select("price_check_pending").eq("order_id", priceCheck.rows[0].id)).data ?? []) as Array<{ price_check_pending: boolean }>;
    expect(pending.map((r) => r.price_check_pending)).toEqual([true]);
    // Own-order actions (MD1, 20261120016000): a direct draft the demo owner started, for a customer not on hold.
    const ownDraft = await q<{ status: string; created_by: string; quote: boolean; held: boolean; lines: string }>(
      `select o.status, o.created_by, o.source_quote_id is not null quote, c.credit_hold held, (select count(*) from public.order_lines l where l.order_id = o.id) lines
         from public.orders o join public.customers c on c.id = o.customer_id where o.company_id = $1 and o.project_name = $2`, [w.company, OWN_DRAFT_PROJECT]);
    expect(ownDraft.rows).toEqual([{ status: "draft", created_by: w.owner, quote: false, held: false, lines: "1" }]);
    // Customer money fields (L1, 20261120016200): a fictional credit limit on one customer, which puts nobody on hold.
    const limits = await q<{ cents: string; held: boolean }>("select credit_limit_cents cents, credit_hold held from public.customers where company_id = $1 and credit_limit_cents is not null", [w.company]);
    expect(limits.rows).toEqual([{ cents: String(DEMO_CREDIT_LIMIT_CENTS), held: false }]);
    const limitHolds = ((await as(w.owner).rpc("customer_credit_holds", { p_customers: null })).data ?? []) as Array<{ reasons: string[] }>;
    expect(limitHolds.some((h) => h.reasons.includes("over_limit"))).toBe(false);

    // Proof of delivery (B98): confirmed tickets at a located job site get a position (up to five).
    const pod = await q<{ located: string; placed: string }>(
      `select (select count(*) from public.delivery_tickets t join public.orders o on o.id = t.order_id join public.customer_sites cs on cs.id = o.site_id
                where t.company_id = $1 and t.status = 'accepted' and cs.latitude is not null) located,
              (select count(*) from public.ticket_locations where company_id = $1) placed`, [w.company]);
    expect(Number(pod.rows[0].placed)).toBe(Math.min(5, Number(pod.rows[0].located)));

    // Sample ticket photos (UX13, 20261120020900): one stamped photo on each demo customer's latest confirmed ticket, at
    // most 8, attached and stored in the private bucket, readable by the customer's portal function only for their own.
    type Photo = { ticket_id: string; customer_id: string; path: string; stored: boolean; size: number; bytes: string | null };
    const samplePhotos = async () => (await q<Photo>(
      `select a.ticket_id, o.customer_id, a.object_path path, a.size_bytes size,
              exists (select 1 from storage.objects so where so.bucket_id = 'ticket-photos' and so.name = a.object_path) stored,
              (select so.metadata ->> 'size' from storage.objects so where so.bucket_id = 'ticket-photos' and so.name = a.object_path) bytes
         from public.ticket_attachments a join public.delivery_tickets t on t.id = a.ticket_id join public.orders o on o.id = t.order_id
        where a.company_id = $1 and a.status = 'attached' and a.upload_key = md5('demo-ticket-photo:' || a.ticket_id::text)::uuid`, [w.company])).rows;
    const photos = await samplePhotos();
    const confirmedCustomers = Number((await q<{ n: string }>(
      "select count(distinct o.customer_id) n from public.delivery_tickets t join public.orders o on o.id = t.order_id where t.company_id = $1 and t.status = 'accepted'", [w.company])).rows[0].n);
    expect(photos.length).toBe(Math.min(8, confirmedCustomers));
    expect(photos.length).toBeGreaterThan(0);
    expect(new Set(photos.map((p) => p.customer_id)).size).toBe(photos.length); // one per customer
    expect(photos.every((p) => p.stored && Number(p.bytes) === p.size && p.path.startsWith(`${w.company}/ticket-photos/`))).toBe(true);
    // The real file in local storage is the fictional JPEG (the owner's own session reads attached photos).
    const file = await as(w.owner).storage.from("ticket-photos").download(photos[0].path);
    expect(file.error).toBeNull();
    const head = new Uint8Array(await file.data!.arrayBuffer()).slice(0, 3);
    expect([...head]).toEqual([0xff, 0xd8, 0xff]);

    // Site notes from customers (B94): one pending note for the office.
    const notes = await q<{ n: string }>("select count(*) n from public.site_info_submissions where company_id = $1 and status = 'pending'", [w.company]);
    expect(Number(notes.rows[0].n)).toBe(1);

    // Parts used per job (UX20): the brake shoe kit used from stock has its part cost line, at the received cost.
    const partCost = await q<{ n: string; cents: string }>("select count(*) n, coalesce(sum(round(quantity * unit_cost_cents)), 0) cents from public.work_order_costs where company_id = $1 and kind = 'part'", [w.company]);
    expect([Number(partCost.rows[0].n), Number(partCost.rows[0].cents)]).toEqual([1, 12800]);

    // Driver reports (DP1, 20261120020000): four reports from fictional drivers on their own recent loads, one of each
    // state and the edge case, visible to the owner through the app's own read (RLS), the breakdown raising its alert.
    type Report = { kind: string; status: string; equipment: string; fictional: boolean; own_load: boolean; recent: boolean; acked: boolean; note: string };
    const sampleReports = async () => (await q<Report>(
      `select r.kind, r.status, r.equipment, d.user_id is null and d.hauler_id is null fictional,
              a.driver_id = r.driver_id and a.load_id = r.load_id own_load, l.load_date >= (now() at time zone $2)::date - 2 recent,
              r.acknowledged_at is not null acked, r.acknowledge_note || r.resolution_note note
         from public.field_reports r join public.drivers d on d.id = r.driver_id join public.dispatch_assignments a on a.id = r.assignment_id
         join public.order_loads l on l.id = r.load_id
        where r.company_id = $1 and r.snapshot ? 'sample' order by r.kind`, [w.company, TZ])).rows;
    const reports = await sampleReports();
    expect(reports.map((r) => [r.kind, r.status, r.equipment === "" ? "" : "unit", r.acked])).toEqual([
      ["breakdown", "open", "unit", false],
      ["cannot_complete", "open", "", false],
      ["delay", "acknowledged", "", true],
      ["equipment_issue", "resolved", "unit", true],
    ]);
    expect(reports.find((r) => r.kind === "breakdown")?.equipment).toBe("truck");
    expect(reports.every((r) => r.fictional && r.own_load && r.recent)).toBe(true);
    expect(reports.filter((r) => r.status !== "open").every((r) => r.note.length > 0)).toBe(true);
    const visible = ((await as(w.owner).from("field_reports").select("id, status")).data ?? []) as Array<{ status: string }>;
    expect(visible.filter((r) => r.status !== "resolved").length).toBeGreaterThanOrEqual(3); // "Not resolved" has data
    const breakdownAlert = await q<{ n: string }>("select count(*) n from public.alerts where company_id = $1 and event_type = 'dispatch.breakdown_report' and status = 'open'", [w.company]);
    expect(Number(breakdownAlert.rows[0].n)).toBeGreaterThanOrEqual(1);

    // A second run adds no places or routes.
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    expect(await sampleReports()).toHaveLength(4); // and no second set of driver reports
    expect((await samplePhotos()).map((p) => p.path).sort()).toEqual(photos.map((p) => p.path).sort()); // no second photo
    const costsBefore = await costSamples(w.company);
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    expect(await costSamples(w.company)).toEqual(costsBefore); // FIN1 cost samples: added once
    expect(await yardSamples(w.company)).toEqual(yard); // FUEL3: a repeat the same day adds nothing
    const partCostAgain = await q<{ n: string }>("select count(*) n from public.work_order_costs where company_id = $1 and kind = 'part'", [w.company]);
    expect(Number(partCostAgain.rows[0].n)).toBe(1);
    const onceEach = await q<{ price: string; drafts: string; limits: string }>(
      `select (select count(*) from public.orders where company_id = $1 and project_name = $2) price,
              (select count(*) from public.orders where company_id = $1 and project_name = $3) drafts,
              (select count(*) from public.customers where company_id = $1 and credit_limit_cents is not null) limits`, [w.company, PRICE_CHECK_PROJECT, OWN_DRAFT_PROJECT]);
    expect(onceEach.rows[0]).toEqual({ price: "1", drafts: "1", limits: "1" });
    // Compliance calendar (CC1): one sample credential and one sample permit, coming due (never overdue), added once.
    const cal = await q<{ creds: string; permits: string; soonest: string }>(
      `select (select count(*) from public.driver_qualifications where company_id = $1 and description = 'Safety training refresher (sample)') creds,
              (select count(*) from public.vehicle_documents where company_id = $1 and title = 'Overweight permit (sample)') permits,
              least((select min(expires_on) from public.driver_qualifications where company_id = $1 and description = 'Safety training refresher (sample)'),
                    (select min(expires_on) from public.vehicle_documents where company_id = $1 and title = 'Overweight permit (sample)'))::text soonest`, [w.company]);
    expect([Number(cal.rows[0].creds), Number(cal.rows[0].permits)]).toEqual([1, 1]);
    expect(cal.rows[0].soonest > todayIn(TZ)).toBe(true);
    // Stops (MK2): one of today's assigned orders loads at its pickup and makes its deliveries, added once.
    const stops = await q<{ order_id: string; kinds: string[] }>("select order_id, array_agg(kind order by seq) kinds from public.order_stops where company_id = $1 and removed_at is null group by order_id", [w.company]);
    expect(stops.rows).toHaveLength(1);
    expect(stops.rows[0].kinds[0]).toBe("pickup");
    expect(stops.rows[0].kinds.slice(1).every((k) => k === "delivery") && stops.rows[0].kinds.length >= 2).toBe(true);
    // WK3 (owner 2026-11-16/17): a job scheduled before its part arrives, added once; and with the sample repairs spread
    // over months, only one or two demo trucks read At risk (same rule as src/lib/fleet/health.ts, default 3).
    const arrival = await q<{ n: string }>("select count(*) n from public.work_orders where company_id = $1 and title = 'Replace wiper motor (demo)' and status = 'scheduled'", [w.company]);
    expect(Number(arrival.rows[0].n)).toBe(1);
    const atRisk = await q<{ unit_number: string }>(
      `select t.unit_number from public.trucks t
        where t.company_id = $1 and t.active and t.hauler_id is null
          and (t.service_status = 'out_of_service'
               or exists (select 1 from public.work_orders w where w.truck_id = t.id and w.status in ('reported', 'triaged', 'scheduled', 'in_progress', 'awaiting_parts', 'awaiting_inspection') and (w.safety_critical or w.restricted_truck))
               or (select count(*) from public.work_orders w where w.truck_id = t.id and w.created_at >= ($2::date - 90)::timestamptz and w.status <> 'canceled'
                     and w.category not in ('preventive', 'inspection') and w.source <> 'preventive')
                  >= (select (s.truck_health_rules ->> 'at_risk_repairs')::int from public.company_settings s where s.company_id = $1))`, [w.company, todayIn(TZ)]);
    expect(atRisk.rows.length).toBeGreaterThanOrEqual(1);
    expect(atRisk.rows.length).toBeLessThanOrEqual(2);
    const again = await q<{ l: string; r: string }>("select (select count(*) from public.company_locations where company_id = $1) l, (select count(*) from public.saved_routes where company_id = $1) r", [w.company]);
    expect([Number(again.rows[0].l), Number(again.rows[0].r)]).toEqual([7, 2]);
    const decidedAgain = await q<{ n: string }>("select count(*) n from public.quote_versions v join public.quotes q on q.id = v.quote_id where q.company_id = $1 and v.project_name like 'Quote history (demo)%'", [w.company]);
    expect(Number(decidedAgain.rows[0].n)).toBe(8);
    const pricingAgain = await q<{ n: string }>("select count(*) n from public.quote_versions v join public.quotes q on q.id = v.quote_id where q.company_id = $1 and v.project_name like 'Pricing history (demo)%'", [w.company]);
    expect(Number(pricingAgain.rows[0].n)).toBe(4);
    // A demo shown as Growth gets a yard for its second dispatch base, tied to that base.
    await q("update public.companies set demo_plan = 'growth' where id = $1", [w.company]);
    const base = (await q<{ id: string }>("insert into public.dispatch_bases (company_id, code, name, timezone) values ($1, 'EAST', 'East Yard', $2) returning id", [w.company, TZ])).rows[0].id;
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    const baseYard = await q<{ base_id: string; located: boolean }>("select base_id, latitude is not null located from public.company_locations where company_id = $1 and name = 'East Yard yard (demo)'", [w.company]);
    expect(baseYard.rows).toEqual([{ base_id: base, located: true }]);
  }, 180_000);

  // Cash coming in (CASH1, 20261120026700): paid history for two customers with different habits, open invoices that
  // reach reminder days, one customer on "Don't remind"; through the real paths, nothing sent; Refresh adds nothing more.
  it("gives Cash coming in paying habits, reminder drafts and a Don't remind customer, once", async () => {
    const samples = async () => (await q<{ note: string; customer_id: string }>("select job_instructions note, customer_id from public.orders where company_id = $1 and job_instructions like 'Demo: cash coming in sample (%'", [w.company])).rows;
    const first = await samples();
    expect(first.length).toBe(9);
    const habits = (((await as(w.owner).rpc("cash_coming_in")).data as { habits: Array<{ customer_id: string; paid_count: number; typical_days_late: number | null }> }).habits);
    const byNote = (k: string) => first.find((r) => r.note === CASH_SAMPLE_NOTE(k))!.customer_id;
    expect(habits.find((h) => h.customer_id === byNote("late-1"))).toMatchObject({ paid_count: 3, typical_days_late: 12 });
    expect(habits.find((h) => h.customer_id === byNote("steady-1"))).toMatchObject({ paid_count: 3, typical_days_late: 0 });
    type Draft = { customer_id: string; stage: number; to_emails: string[]; dont_remind: boolean };
    const drafts = ((await as(w.owner).rpc("payment_reminder_drafts")).data ?? []) as Draft[];
    expect(drafts.find((d) => d.customer_id === byNote("late-open"))).toMatchObject({ stage: 7, to_emails: ["ap-late@billing.example"], dont_remind: false });
    expect(drafts.find((d) => d.customer_id === byNote("steady-open"))).toMatchObject({ stage: -3, dont_remind: false });
    expect(drafts.find((d) => d.customer_id === byNote("contract-open"))).toMatchObject({ stage: 15, dont_remind: true });
    const note = await q<{ note: string }>("select note from public.customer_reminder_settings where company_id = $1 and dont_remind", [w.company]);
    expect(note.rows).toEqual([{ note: CASH_DONT_REMIND_NOTE }]);
    // Nothing was sent: no reminder record at all.
    expect((await q("select 1 from public.payment_reminders where company_id = $1", [w.company])).rowCount).toBe(0);
    // Refresh adds nothing more.
    const invoices = async () => Number((await q<{ n: string }>("select count(*) n from public.invoices where company_id = $1", [w.company])).rows[0].n);
    const before = await invoices();
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    expect((await samples()).length).toBe(9);
    expect(await invoices()).toBe(before);
    expect((await q("select 1 from public.customer_contacts where company_id = $1 and name = 'Accounts payable (demo)'", [w.company])).rowCount).toBe(2);
    // A dispatcher in the demo sees no money: the database refuses the figures and the drafts.
    const dispatcher = await newUser("demo-dispatcher");
    await q("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'dispatcher', true)", [w.company, dispatcher]);
    await q("update public.profiles set active_company_id = $1 where id = $2", [w.company, dispatcher]);
    expect((await as(dispatcher).rpc("cash_coming_in")).error?.code).toBe("42501");
    expect((await as(dispatcher).rpc("payment_reminder_drafts")).error?.code).toBe("42501");
    expect((await as(dispatcher).from("payment_reminders").select("id")).data).toEqual([]);
  }, 180_000);
  // Invoice from picked tickets (TKINV1, 20261120027900): two jobs of one customer with accepted tickets to pick, and one
  // with a fuel surcharge whose tickets say why they cannot be picked; nothing invoiced; Refresh adds nothing more.
  it("gives Tickets ready to invoice two jobs of one customer to pick from and one ticket that says why not, once", async () => {
    const orders = async () => (await q<{ id: string; note: string; customer_id: string }>(
      "select id, job_instructions note, customer_id from public.orders where company_id = $1 and job_instructions = any ($2)", [w.company, Object.values(TICKET_INVOICE_NOTES)])).rows;
    const first = await orders();
    expect(first.map((o) => o.note).sort()).toEqual(Object.values(TICKET_INVOICE_NOTES).sort());
    expect(new Set(first.map((o) => o.customer_id)).size).toBe(1);
    type Row = { ticket_id: string; order_id: string; pickable: boolean; reason: string | null; ticket_cents: number | null };
    const rows = ((await as(w.owner).rpc("ticket_invoice_candidates", { p_customer: first[0].customer_id })).data ?? []) as Row[];
    const of = (note: string) => rows.filter((r) => r.order_id === first.find((o) => o.note === note)!.id);
    for (const k of ["first", "second"] as const) {
      expect(of(TICKET_INVOICE_NOTES[k]).length).toBe(2);
      expect(of(TICKET_INVOICE_NOTES[k]).every((r) => r.pickable && Number(r.ticket_cents) > 0)).toBe(true);
    }
    const blocked = of(TICKET_INVOICE_NOTES.surcharge);
    expect(blocked.length).toBe(2);
    expect(blocked.every((r) => !r.pickable && /also charges Fuel surcharge, which is not billed per ticket/.test(r.reason ?? ""))).toBe(true);
    // Neither job is ready to bill as a whole (each still under way), and the sample invoices nothing.
    const status = ((await as(w.owner).from("billing_order_status").select("order_id, readiness").in("order_id", first.map((o) => o.id))).data ?? []) as Array<{ readiness: string }>;
    expect(status.some((r) => r.readiness === "ready" || r.readiness === "handed_off")).toBe(false);
    expect((await q("select 1 from public.invoice_tickets where company_id = $1", [w.company])).rowCount).toBe(0);
    // The office makes the invoice in the demo as anywhere: one draft, one line per ticket from both jobs.
    const pick = [...of(TICKET_INVOICE_NOTES.first), ...of(TICKET_INVOICE_NOTES.second)].map((r) => r.ticket_id);
    const made = await as(w.owner).rpc("invoice_create_from_tickets", { p_tickets: pick });
    expect(made.error).toBeNull();
    const inv = await q<{ status: string; n: number }>("select status, jsonb_array_length(lines) n from public.invoices where id = $1", [made.data]);
    expect(inv.rows[0].status).toBe("draft");
    expect(inv.rows[0].n).toBeGreaterThanOrEqual(4);
    // Refresh adds no more sample jobs.
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    expect((await orders()).length).toBe(3);
    // Discarding the draft frees the tickets again.
    expect((await as(w.owner).rpc("invoice_void", { p_invoice: made.data, p_reason: "Demo test: discarded" })).error).toBeNull();
    expect(((await as(w.owner).rpc("ticket_invoice_candidates", { p_customer: first[0].customer_id })).data as Row[]).filter((r) => pick.includes(r.ticket_id)).length).toBe(4);
  }, 180_000);

  it("a hauling demo gets sample materials with costs at its pits, a markup, a cost increase and profit by material, once", async () => {
    const db = as(w.owner);
    const mats = await q<{ id: string; name: string; is_sample: boolean }>("select id, name, is_sample from public.materials where company_id = $1 and name like '%(sample)' order by name", [w.company]);
    expect(mats.rows.map((m) => m.name)).toEqual(expect.arrayContaining([SAMPLE_MATERIAL, "Washed concrete sand (sample)", "Pea gravel 3/8 in (sample)"]));
    expect(mats.rows.every((m) => m.is_sample)).toBe(true);
    const lime = mats.rows.find((m) => m.name === SAMPLE_MATERIAL)!.id;
    // Costs at the demo's own quarries and plants (one went up two days ago), and a markup on the limestone.
    const costs = await q<{ location_id: string | null; kind: string | null; note: string }>(
      "select c.location_id, l.kind, c.note from public.material_costs c left join public.company_locations l on l.id = c.location_id where c.company_id = $1 and c.material_id = $2", [w.company, lime]);
    expect(costs.rows.length).toBeGreaterThanOrEqual(2);
    expect(costs.rows.every((c) => c.kind === null || ["quarry", "plant"].includes(c.kind))).toBe(true);
    expect(costs.rows.some((c) => c.note === "Sample cost increase (fictional)")).toBe(true);
    expect((await q("select 1 from public.markup_entries where company_id = $1 and material_id = $2", [w.company, lime])).rowCount).toBe(1);
    // An open order priced before the increase is on the list; the delivered one shows on Profit by material.
    const below = (await db.rpc("orders_below_markup", { p_limit: 50 })).data as { items: Array<{ description: string }> };
    expect(below.items.some((i) => i.description === SAMPLE_MATERIAL)).toBe(true);
    const today = todayIn(TZ);
    const loads = ((await db.rpc("profit_loads", { p_from: addDays(today, -30), p_to: today })).data ?? []) as Array<{ materials: string | null; material_cost_cents: number | null }>;
    expect(loads.some((l) => l.materials === SAMPLE_MATERIAL && Number(l.material_cost_cents) > 0)).toBe(true);
    // Once: a Refresh adds no material, cost, markup or order twice.
    const sizes = async () => (await q<{ m: string; c: string; k: string; o: string }>(
      "select (select count(*) from public.materials where company_id = $1) m, (select count(*) from public.material_costs where company_id = $1) c, (select count(*) from public.markup_entries where company_id = $1) k, (select count(*) from public.orders where company_id = $1 and job_instructions = $2) o",
      [w.company, SAMPLE_MATERIAL_NOTE])).rows[0];
    const before = await sizes();
    expect(Number(before.o)).toBe(2);
    expect((await db.rpc("demo_material_samples")).data).toBe(0);
    await ensureFeatureSamples(db, today);
    expect(await sizes()).toEqual(before);
    // A real company is refused and left untouched.
    const real = await q<{ n: string }>("select count(*) n from public.materials where company_id = $1", [TOP_LINE]);
    expect((await as(w.realOwner).rpc("demo_material_samples")).error?.code).toBe("42501");
    expect((await q<{ n: string }>("select count(*) n from public.materials where company_id = $1", [TOP_LINE])).rows[0].n).toBe(real.rows[0].n);
  }, 180_000);
  it("a demo day has open close-out items (a load delivered without a ticket, a ticket waiting, a truck not released) for the owner, dispatcher and office; a repeat adds none", async () => {
    const db = as(w.owner);
    const today = todayIn(TZ);
    type St = { items: Array<{ kind: string; key: string }>; now_local: string; base: { id: string } };
    const read = async (client: SupabaseClient) => {
      const r = await client.rpc("close_out_state", { p_day: today, p_base: null });
      expect(r.error).toBeNull();
      return r.data as St;
    };
    const st = await read(db);
    const kinds = new Set(st.items.map((i) => i.kind));
    // Right after midnight no load can have ended yet today; otherwise the sample made sure of one.
    if (st.now_local >= "00:40") expect(kinds.has("no_ticket")).toBe(true);
    expect(kinds.has("ticket_review")).toBe(true);
    expect(kinds.has("not_released")).toBe(true);
    // The sample loads come from the records (real loads, assignments and tickets), at the demo's default base.
    const keys = st.items.filter((i) => i.kind === "not_released").map((i) => i.key.split(":")[1]);
    const slots = await q<{ released_at: string | null; job_type: string; base_id: string }>(
      "select l.released_at, o.job_type, o.base_id from public.order_loads l join public.orders o on o.id = l.order_id where l.id = any($1::uuid[])", [keys]);
    expect(slots.rows.every((r) => r.released_at === null && r.job_type === "truck_day" && r.base_id === st.base.id)).toBe(true);
    // A second run adds nothing.
    const loadsBefore = (await counts(w.company)).loads;
    expect(await closeOutSample(db, today)).toBe(0);
    expect((await counts(w.company)).loads).toBe(loadsBefore);
    // The same list for a dispatcher and an office person of the demo (the Dispatcher and Office modes' roles).
    for (const role of ["dispatcher", "office"]) {
      const person = await newUser(`demo-${role}`);
      await q("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, $3, true)", [w.company, person, role]);
      await q("update public.profiles set active_company_id = $1 where id = $2", [w.company, person]);
      expect((await read(as(person))).items.map((i) => i.key).sort()).toEqual(st.items.map((i) => i.key).sort());
    }
  }, 120_000);

  it("a sample load for a customer on credit hold goes ahead with the demo's reason, which is recorded", async () => {
    // Whether a sample load of the held customer gets assigned depends on the hour the seed runs (since 20261120014200
    // the hold avoids the coming days' planned loads), so the path the samples use (demoAssign) is exercised directly:
    // one of tomorrow's open loads (the latest first: the fewest bookings overlap it), its customer put on hold by billing
    // for the test and released afterwards.
    const db = as(w.owner);
    const loads = (await q<{ id: string; customer_id: string }>(
      `select l.id, o.customer_id from public.order_loads l join public.orders o on o.id = l.order_id
          join public.customers c on c.id = o.customer_id and not c.credit_hold
        where l.company_id = $1 and l.status = 'planned' and l.load_date = $2::date + 1
          and not exists (select 1 from public.dispatch_assignments a where a.load_id = l.id and a.status = 'active')
        order by l.starts_at desc`, [w.company, todayIn(TZ)])).rows;
    expect(loads.length).toBeGreaterThan(0);
    const trucks = ((await db.from("trucks").select("id").eq("active", true).eq("service_status", "in_service").is("hauler_id", null).order("unit_number")).data ?? []) as Array<{ id: string }>;
    const drivers = ((await db.from("drivers").select("id").eq("active", true).is("hauler_id", null).order("name")).data ?? []) as Array<{ id: string }>;
    const trailers = [null, ...(((await db.from("trailers").select("id").eq("active", true).eq("service_status", "in_service").order("unit_number")).data ?? []) as Array<{ id: string }>).map((x) => x.id)];
    let held: string | null = null;
    try {
      for (const load of loads) {
        expect((await db.rpc("set_customer_credit_hold", { p_customer: load.customer_id, p_hold: true, p_reason: "Test hold (demo test)" })).error).toBeNull();
        held = load.customer_id;
        for (const trailer of trailers) {
          for (const tr of trucks) {
            for (const d of drivers) {
              if (!(await demoAssign(db, { p_load_id: load.id, p_truck_id: tr.id, p_trailer_id: trailer, p_driver_id: d.id, p_note: "" })).error) {
                const overrides = await q<{ context: string; reason: string; created_by: string; hold_reasons: string[] }>(
                  "select context, reason, created_by, hold_reasons from public.credit_hold_overrides where company_id = $1 and customer_id = $2", [w.company, load.customer_id]);
                expect(overrides.rows).toEqual([{ context: "assignment", reason: DEMO_CREDIT_REASON, created_by: w.owner, hold_reasons: expect.arrayContaining(["manual"]) }]);
                return;
              }
            }
          }
        }
        await db.rpc("set_customer_credit_hold", { p_customer: load.customer_id, p_hold: false, p_reason: "" });
        held = null;
      }
      expect.fail("no truck and driver could take any of tomorrow's open loads");
    } finally {
      if (held) await db.rpc("set_customer_credit_hold", { p_customer: held, p_hold: false, p_reason: "" });
    }
  }, 300_000);

  it("a demo with the first, unmarked price-check sample gets a marked one at its next Refresh, once", async () => {
    // As an existing demo has it: the first version's order ("Rush job phoned in (sample)") confirmed and scheduled
    // without the mark (marking a confirmed order was refused by the order guard).
    const first = (await q<{ id: string }>("select id from public.orders where company_id = $1 and project_name = $2", [w.company, PRICE_CHECK_PROJECT])).rows[0].id;
    await q(`update public.orders set project_name = 'Rush job phoned in (sample)', price_check_requested_at = null, price_check_requested_by = null,
               price_check_fingerprint = null where id = $1`, [first]);
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    const marked = await q<{ id: string; status: string; requested: boolean }>(
      "select id, status, price_check_requested_at is not null requested from public.orders where company_id = $1 and project_name = $2", [w.company, PRICE_CHECK_PROJECT]);
    expect(marked.rows).toEqual([{ id: expect.any(String), status: "scheduled", requested: true }]);
    expect(marked.rows[0].id).not.toBe(first);
    // The earlier order is left as it is (an ordinary scheduled order), and another run adds nothing.
    expect((await q("select 1 from public.orders where id = $1 and price_check_requested_at is null and status = 'scheduled'", [first])).rowCount).toBe(1);
    await ensureFeatureSamples(as(w.owner), todayIn(TZ));
    expect((await q("select 1 from public.orders where company_id = $1 and project_name = $2", [w.company, PRICE_CHECK_PROJECT])).rowCount).toBe(1);
  }, 180_000);

  it("the owner's driver day appears once their employee record is linked, and every repeat adds nothing", async () => {
    await q("update public.employees set user_id = $2 where company_id = $1 and job_title = 'Owner' and user_id is null", [w.company, w.owner]);
    const today = todayIn(TZ);
    const first = await ensureFeatureSamples(as(w.owner), today);
    expect(first.features).toContain("driver day for the demo owner");
    const driver = (await q<{ id: string }>("select id from public.drivers where company_id = $1 and user_id = $2", [w.company, w.owner])).rows;
    expect(driver).toHaveLength(1);
    const linked = (await q("select 1 from public.employees where company_id = $1 and user_id = $2 and driver_id = $3", [w.company, w.owner, driver[0].id])).rowCount;
    expect(linked).toBe(1);
    // The owner's own driver report (DP1, demo_field_report_samples), so My reports has it in the driver modes; once.
    expect(first.features).toContain("driver reports");
    const own = await q<{ kind: string; status: string; equipment: string; sample: boolean }>(
      "select kind, status, equipment, snapshot ? 'sample' sample from public.field_reports where company_id = $1 and driver_id = $2", [w.company, driver[0].id]);
    expect(own.rows).toEqual([{ kind: "equipment_issue", status: "open", equipment: "truck", sample: true }]);
    const myReports = ((await as(w.owner).rpc("driver_portal_home")).data as { reports?: Array<{ kind: string }> } | null)?.reports ?? [];
    expect(myReports.map((r) => r.kind)).toEqual(["equipment_issue"]);
    // The owner's relief day has one earlier load still waiting for its ticket (owner 2026-11-09), never more.
    const toEnter = await q<{ n: string }>("select count(*) n from public.dispatch_assignments a join public.order_loads l on l.id = a.load_id join public.drivers d on d.id = a.driver_id where a.company_id = $1 and a.status = 'active' and d.user_id is not null and l.load_date < (now() at time zone $2)::date and not exists (select 1 from public.delivery_tickets t where t.load_id = l.id)", [w.company, TZ]);
    expect(Number(toEnter.rows[0].n)).toBe(1);
    expect(first.features).toContain("ticket to enter for the demo owner");
    // The Command Center names the viewer by their demo employee record, never their account name (20261111000200).
    const persona = (await q<{ full_name: string }>("select full_name from public.employees where company_id = $1 and user_id = $2", [w.company, w.owner])).rows[0].full_name;
    const open = (await as(w.owner).rpc("command_center_exceptions", { p_kind: null, p_mine: false, p_limit: 1, p_offset: 0, p_hidden: false })).data as { items: Array<{ exception_key: string }> };
    const assigned = await as(w.owner).rpc("assign_exception", { p_key: open.items[0].exception_key, p_user_id: w.owner, p_note: "" });
    if (!assigned.error) expect((assigned.data as { assignee: string }).assignee).toBe(persona); // (already mine is fine)
    const mineNow = (await as(w.owner).rpc("command_center_exceptions", { p_kind: null, p_mine: true, p_limit: 5, p_offset: 0, p_hidden: false })).data as { items: Array<{ assignee_name: string | null }> };
    expect(mineNow.items.length).toBeGreaterThan(0);
    expect(mineNow.items.every((x) => x.assignee_name === persona)).toBe(true);
    const options = (await as(w.owner).rpc("exception_assignee_options")).data as Array<{ user_id: string; name: string }>;
    expect(options.find((o) => o.user_id === w.owner)?.name).toBe(persona);
    // History lines ("by …") name people through user_directory: the persona in a demo company (20261111000300) …
    const dir = (await as(w.owner).rpc("user_directory")).data as Array<{ id: string; full_name: string }>;
    expect(dir.find((u) => u.id === w.owner)?.full_name).toBe(persona);
    // … and the account's own name, unchanged, in a real company.
    const real = (await as(w.realOwner).rpc("user_directory")).data as Array<{ id: string; full_name: string }>;
    const profile = (await q<{ full_name: string }>("select full_name from public.profiles where id = $1", [w.realOwner])).rows[0].full_name;
    expect(real.find((u) => u.id === w.realOwner)?.full_name).toBe(profile);
    // My Day names the demo owner's driver record by the persona too.
    const home = (await as(w.owner).rpc("driver_portal_home")).data as { driver?: { name: string } } | null;
    if (home?.driver) expect(home.driver.name).toBe(persona);

    const before = await counts(w.company);
    expect((await ensureFeatureSamples(as(w.owner), today)).added).toBe(0);
    const r1 = await refreshPrairieLantern(as(w.owner), TZ);
    const afterFirstRefresh = await counts(w.company);
    const r2 = await refreshPrairieLantern(as(w.owner), TZ);
    expect({ added: r2.added, loads: r2.loads }).toEqual({ added: 0, loads: 0 }); // a second Refresh adds nothing
    // The portal step the demo owner may not take is reported, never skipped silently.
    expect(r2.notes).toContain(PORTAL_NOT_OPENED);
    const after = await counts(w.company);
    expect(after).toEqual(afterFirstRefresh);
    // Refresh never removes or changes demo users, and never re-adds the shared samples.
    expect(after.memberships).toEqual(before.memberships);
    expect(after.drivers).toBe(before.drivers);
    expect(after.employees).toBe(before.employees); // no second People record for any driver
    expect(Number((await q<{ n: string }>("select count(*) n from public.dispatch_assignments a join public.order_loads l on l.id = a.load_id join public.drivers d on d.id = a.driver_id where a.company_id = $1 and a.status = 'active' and d.user_id is not null and l.load_date < (now() at time zone $2)::date and not exists (select 1 from public.delivery_tickets t where t.load_id = l.id)", [w.company, TZ])).rows[0].n)).toBe(1);
    expect({ ...after, loads: 0 }).toMatchObject({ workOrders: before.workOrders, quotes: before.quotes, workspaces: before.workspaces, timeOff: before.timeOff });
    // Standing jobs (RO1): Refresh keeps the one pattern and never prepares a day twice.
    const standing = await q<{ jobs: string; days: string; drafts: string }>(
      "select (select count(*) from public.standing_jobs where company_id = $1) jobs, (select count(distinct (standing_job_id, standing_job_date)) from public.orders where company_id = $1 and standing_job_id is not null) days, (select count(*) from public.orders where company_id = $1 and standing_job_id is not null) drafts", [w.company]);
    expect(standing.rows[0].jobs).toBe("1");
    expect(standing.rows[0].drafts).toBe(standing.rows[0].days);
    expect(r1.added).toBeGreaterThanOrEqual(0);
  }, 240_000);

  // Owner 2026-11-28 (iPhone, 7:16 PM): the Driver preview's My Day read "Loads today 0". Every driver who signs in has,
  // at any hour, a load under way (left the pickup), one still to come, and one delivered today without its ticket; the
  // relief day used to be given once, at fixed clock times. A repeat adds none.
  it("drivers who sign in have a day under way at any hour: a load now, one to come, one delivered awaiting its ticket", async () => {
    const today = todayIn(TZ);
    await ensureFeatureSamples(as(w.owner), today);
    const nowMin = (await q<{ m: number }>("select (extract(hour from now() at time zone $1) * 60 + extract(minute from now() at time zone $1))::int m", [TZ])).rows[0].m;
    const loads = (await q<{ starts_at: Date; ends_at: Date; load_date: string; ticketed: boolean; left_pickup: boolean }>(
      `select l.starts_at, l.ends_at, l.load_date::text, exists (select 1 from public.delivery_tickets t where t.load_id = l.id) ticketed,
              exists (select 1 from public.load_stop_times s where s.load_id = l.id and s.stop = 'pickup' and s.departed_at is not null) left_pickup
         from public.dispatch_assignments a join public.order_loads l on l.id = a.load_id join public.drivers d on d.id = a.driver_id
        where a.company_id = $1 and a.status = 'active' and d.user_id = $2 and l.status <> 'canceled' and l.load_date >= $3::date`, [w.company, w.owner, today])).rows;
    const now = Date.now();
    const todays = loads.filter((l) => l.load_date === today);
    if (nowMin >= 20 && nowMin <= 1430) {
      const under = todays.filter((l) => l.starts_at.getTime() <= now && now < l.ends_at.getTime());
      expect(under.length, "a load under way now").toBeGreaterThan(0);
      if (nowMin >= 60) expect(under.some((l) => l.left_pickup), "left the pickup").toBe(true);
    }
    expect(loads.some((l) => l.starts_at.getTime() > now), "a load still to come (today, or tomorrow morning late at night)").toBe(true);
    if (nowMin >= 120) expect(todays.some((l) => l.ends_at.getTime() <= now && !l.ticketed), "delivered today, ticket not entered").toBe(true);
    // My Day itself (the driver's own view) lists today's loads.
    const home = (await as(w.owner).rpc("driver_portal_home")).data as { assignments?: Array<{ load: { date: string } }> } | null;
    expect((home?.assignments ?? []).filter((a) => a.load?.date === today).length).toBeGreaterThan(0);
    // A repeat adds nothing.
    expect((await ensureFeatureSamples(as(w.owner), today)).features).not.toContain("today's loads for drivers who sign in");
  }, 240_000);

  // Late in the day the seed's own same-day orders are delivered and become ready by themselves; the Handed off example
  // must still be added (it was skipped whenever any order was ready). Recreated here on this fictional demo company by
  // removing its handoff (fixture only: the guard triggers are bypassed inside this one transaction).
  it("adds the Handed off example when an order is already ready, and only once", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      // The demo's sample invoices hang off its handoffs (B99): they go too, or they would point at nothing.
      // Payments by ticket (TP1) hang off the handoffs too.
      await client.query("delete from public.ticket_payment_applications where company_id = $1", [w.company]);
      await client.query("delete from public.invoice_payments where company_id = $1", [w.company]);
      await client.query("delete from public.customer_payments where company_id = $1", [w.company]);
      await client.query("delete from public.invoice_orders where company_id = $1", [w.company]);
      await client.query("delete from public.invoices where company_id = $1", [w.company]);
      await client.query("delete from public.billing_handoff_orders where handoff_id in (select id from public.billing_handoffs where company_id = $1)", [w.company]);
      await client.query("delete from public.billing_handoffs where company_id = $1", [w.company]);
      await client.query("commit");
    } finally {
      client.release();
    }
    const states = async () => ((await as(w.owner).from("billing_order_status").select("readiness")).data ?? []).map((r) => (r as { readiness: string }).readiness);
    expect(await states()).toContain("ready");
    expect(await states()).not.toContain("handed_off");
    const today = todayIn(TZ);
    const first = await ensureFeatureSamples(as(w.owner), today);
    expect(first.features).toContain("billing: ready and handed off");
    expect(await states()).toContain("handed_off");
    // The billing sample's handoff, plus any the invoice sample (B99) hands off for its invoices.
    const handoffs = (await counts(w.company)).handoffs;
    expect(handoffs).toBeGreaterThanOrEqual(1);
    await ensureFeatureSamples(as(w.owner), today);
    expect((await counts(w.company)).handoffs).toBe(handoffs); // a second run adds nothing
  }, 180_000);

  it("remembers the demo welcome per person in a demo company only", async () => {
    const seen = () => as(w.owner).from("user_preferences").select("key").eq("key", "demo_welcome").maybeSingle();
    expect((await seen()).data).toBeNull();
    expect((await as(w.owner).rpc("dismiss_demo_welcome")).error).toBeNull();
    expect((await as(w.owner).rpc("dismiss_demo_welcome")).error).toBeNull(); // idempotent
    expect((await seen()).data).toEqual({ key: "demo_welcome" });
    const rows = await q("select user_id from public.user_preferences where company_id = $1 and key = 'demo_welcome'", [w.company]);
    expect(rows.rows).toEqual([{ user_id: w.owner }]);
    // A real company has no demo welcome, and nothing is written there.
    const real = await as(w.realOwner).rpc("dismiss_demo_welcome");
    expect(real.error?.message).toMatch(/Only demo companies/);
    expect((await q("select 1 from public.user_preferences where company_id = $1 and key = 'demo_welcome'", [TOP_LINE])).rowCount).toBe(0);
  }, 60_000);

  it("a demo set to haul general freight gets shipper-to-receiver stops on a few orders, and a repeat adds none", async () => {
    await q("update public.company_settings set industry = 'freight' where company_id = $1", [w.company]);
    try {
      const today = todayIn(TZ);
      await ensureFeatureSamples(as(w.owner), today);
      const orders = async () => (await q<{ order_id: string; kinds: string[]; refs: string[] }>(
        "select order_id, array_agg(kind order by seq) kinds, array_agg(reference order by seq) refs from public.order_stops where company_id = $1 and removed_at is null group by order_id", [w.company])).rows;
      const first = await orders();
      expect(first.length).toBeGreaterThanOrEqual(2);
      expect(first.length).toBeLessThanOrEqual(3);
      expect(first.every((o) => o.kinds[0] === "pickup" && o.kinds[o.kinds.length - 1] === "delivery")).toBe(true);
      expect(first.some((o) => o.refs[0].startsWith("PU-"))).toBe(true);
      // Brokers (MK2): one customer books loads as a freight broker, with a fictional MC number; added once.
      const brokers = async () => (await q<{ mc_number: string }>("select mc_number from public.customers where company_id = $1 and is_broker", [w.company])).rows;
      expect((await brokers()).map((b) => b.mc_number)).toEqual(["0000123"]);
      await ensureFeatureSamples(as(w.owner), today);
      expect((await orders()).length).toBe(first.length);
      expect(await brokers()).toHaveLength(1);
    } finally {
      await q("update public.company_settings set industry = 'aggregate' where company_id = $1", [w.company]);
    }
  }, 180_000);

  it("each demo owner gets one draft order of their own, so Dispatcher mode can cancel it", async () => {
    // A prospect owner added beside the operator (as platform_prospect_demo_add_owner does).
    const prospect = await newUser("prospect-owner");
    await q("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [w.company, prospect]);
    await q("update public.profiles set active_company_id = $1 where id = $2", [w.company, prospect]);
    const r = await ensureFeatureSamples(as(prospect), todayIn(TZ));
    expect(r.features).toContain("own draft order");
    const drafts = async () => (await q<{ created_by: string }>(
      "select created_by from public.orders where company_id = $1 and project_name = $2 and status = 'draft' and source_quote_id is null order by created_by", [w.company, OWN_DRAFT_PROJECT])).rows.map((x) => x.created_by);
    expect(await drafts()).toEqual([w.owner, prospect].sort());
    expect((await ensureFeatureSamples(as(prospect), todayIn(TZ))).features).not.toContain("own draft order");
    await q("update public.company_memberships set active = false where company_id = $1 and user_id = $2", [w.company, prospect]);
  }, 180_000);

  it("removes exact duplicate sample customers and people in a demo, keeping the older row; a copy with records stays; a repeat removes nothing", async () => {
    const admin = createClient(URL_, env.DEV_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const [plain, used] = [PL_CUSTOMERS[0].name, PL_CUSTOMERS[1].name];
    const person = PL_STAFF[0].full_name;
    const copies = await duplicate(w.company, plain, used, person);
    // The copy of the second customer has a contact of its own: it is left as it is (nothing is merged).
    await q("insert into public.customer_contacts (company_id, customer_id, name, email) values ($1, $2, 'Copy Contact', 'copy@contact.example')", [w.company, copies.used]);
    const names = { customers: PL_CUSTOMERS.map((c) => c.name), people: [...PL_STAFF.map((s) => s.full_name), ...PL_DRIVERS] };

    const r = await removeDuplicateSamples(as(w.owner), names, admin);
    expect(r.removed).toBe(2);
    expect(r.kept).toEqual([{ kind: "customer", name: used, id: copies.used }]);
    const left = async (table: string, col: string, name: string) =>
      (await q<{ id: string }>(`select id from public.${table} where company_id = $1 and ${col} = $2 order by created_at, id`, [w.company, name])).rows.map((x) => x.id);
    expect(await left("customers", "name", plain)).toEqual([copies.plainOriginal]);
    expect(await left("employees", "full_name", person)).toEqual([copies.personOriginal]);
    expect(await left("customers", "name", used)).toEqual([copies.usedOriginal, copies.used]);
    // The copy's own job site went with it; the older customer keeps its sites.
    expect(Number((await q<{ n: string }>("select count(*) n from public.customer_sites where id = any($1)", [copies.sites])).rows[0].n)).toBe(0);
    expect(Number((await q<{ n: string }>("select count(*) n from public.customer_sites where customer_id = $1", [copies.plainOriginal])).rows[0].n)).toBeGreaterThan(0);

    // Idempotent: nothing more to remove; the copy with records is still reported, still kept.
    const again = await removeDuplicateSamples(as(w.owner), names, admin);
    expect(again.removed).toBe(0);
    expect(await left("customers", "name", used)).toEqual([copies.usedOriginal, copies.used]);
    // Refresh demo data runs the same step without failing.
    await refreshPrairieLantern(as(w.owner), TZ);
    expect(await left("employees", "full_name", person)).toEqual([copies.personOriginal]);

    // A real company: refused by the database, its rows untouched (even an exact copy).
    const real = (await q<{ name: string }>("select name from public.customers where company_id = $1 order by created_at limit 1", [TOP_LINE])).rows[0].name;
    const [realCopy] = await copyRow("customers", "o.company_id = $1 and o.name = $2 and o.id = (select id from public.customers where company_id = $1 and name = $2 order by created_at limit 1)", [TOP_LINE, real],
      { id: "gen_random_uuid()", customer_number: "o.customer_number || '-copy'", created_at: "o.created_at + interval '3 seconds'" });
    try {
      await expect(removeDuplicateSamples(as(w.realOwner), { customers: [real], people: [] }, admin)).rejects.toThrow(/Only the owner of a demo company/);
      expect((await q("select 1 from public.customers where id = $1", [realCopy])).rowCount).toBe(1);
    } finally {
      await q("delete from public.customers where id = $1", [realCopy]);
    }
  }, 120_000);

  it("a demo gets one sample closed day more than three weeks ahead with one sample order booked on it (the Command Center item); a repeat adds none; one the work nears moves", async () => {
    const db = as(w.owner);
    const active = async () => (await q<{ id: string; day: string; name: string; holiday_key: string }>(
      "select id, day::text, name, holiday_key from public.closed_days where company_id = $1 and is_sample and removed_at is null", [w.company])).rows;
    if (!(await active()).length) expect((await db.rpc("demo_closed_day_sample")).error).toBeNull();
    const rows = await active();
    expect(rows).toHaveLength(1);
    const t = (await q<{ d: string }>("select private.business_today($1)::text d", [w.company])).rows[0].d;
    expect(rows[0].day > addDays(t, 21)).toBe(true);
    expect(rows[0].holiday_key).toMatch(/^[a-z_]+$/);
    // The only work on it is the sample order booked "before the closure": scheduled that day with one planned load,
    // not kept, so "Scheduled on a closed day" lists it (owner 2026-11-28, demo parity).
    const sampleWork = async (day: string) => (await q<{ id: string; status: string; loads: number; kept: number }>(
      `select o.id, o.status::text status,
              (select count(*)::int from public.order_loads l where l.order_id = o.id and l.status = 'planned' and l.load_date = $2) loads,
              (select count(*)::int from public.closed_day_keeps k where k.order_id = o.id) kept
         from public.orders o where o.company_id = $1 and o.project_name = 'Booked before the closed day (sample)' and o.scheduled_start = $2`, [w.company, day])).rows;
    expect(await sampleWork(rows[0].day)).toEqual([{ id: expect.any(String), status: "scheduled", loads: 1, kept: 0 }]);
    const work = await q<{ n: number }>("select count(*)::int n from public.order_loads where company_id = $1 and status = 'planned' and load_date = $2", [w.company, rows[0].day]);
    expect(work.rows[0].n).toBe(1);
    const items = await q<{ order_id: string; name: string }>("select order_id, name from private.closed_day_work($1)", [w.company]);
    expect(items.rows).toEqual([{ order_id: (await sampleWork(rows[0].day))[0].id, name: rows[0].name }]);
    // A repeat adds nothing.
    expect((await db.rpc("demo_closed_day_sample")).data).toBe(0);
    expect(await active()).toHaveLength(1);
    // A closure someone added in the demo is never touched; when the sample work nears the sample, it moves.
    const own = (await db.rpc("closed_days_add", { p_items: [{ day: addDays(t, 9), name: "Demo picnic (test)" }], p_base: null })).data as { added: Array<{ id: string }> };
    const oldWork = (await sampleWork(rows[0].day))[0].id;
    await q("update public.closed_days set day = $2 where id = $1", [rows[0].id, addDays(t, 10)]);
    expect((await db.rpc("demo_closed_day_sample")).data).toBe(2); // the new closure and its sample order
    const moved = await active();
    expect(moved).toHaveLength(1);
    expect(moved[0].day > addDays(t, 21)).toBe(true);
    // The old sample order went with it (canceled); the new day has its own.
    expect((await q<{ status: string }>("select status::text status from public.orders where id = $1", [oldWork])).rows[0].status).toBe("canceled");
    expect((await sampleWork(moved[0].day)).filter((o) => o.status !== "canceled")).toEqual([{ id: expect.any(String), status: "scheduled", loads: 1, kept: 0 }]);
    expect((await q<{ removed: boolean }>("select removed_at is not null removed from public.closed_days where id = $1", [own.added[0].id])).rows[0].removed).toBe(false);
    await q("update public.closed_days set removed_at = now() where id = $1", [own.added[0].id]);
  }, 60_000);

  it("is refused for a real company, which is left untouched", async () => {
    const before = await counts(TOP_LINE);
    await expect(ensureFeatureSamples(as(w.realOwner), todayIn(TZ))).rejects.toThrow(/only added to demo companies/);
    const after = await counts(TOP_LINE);
    expect(after.workOrders).toBe(before.workOrders);
    expect(after.quotes).toBe(before.quotes);
    // Driver report samples (DP1): the database refuses a real company too, and adds nothing there.
    const reports = async () => Number((await q<{ n: string }>("select count(*) n from public.field_reports where company_id = $1", [TOP_LINE])).rows[0].n);
    const n = await reports();
    const refused = await as(w.realOwner).rpc("demo_field_report_samples");
    expect(refused.error?.code).toBe("42501");
    expect(await reports()).toBe(n);
    // Sample ticket photos (UX13): every step is refused for a real company's owner, even for its own confirmed ticket.
    const photoCount = async () => Number((await q<{ n: string }>("select count(*) n from public.ticket_attachments where company_id = $1", [TOP_LINE])).rows[0].n);
    const photosBefore = await photoCount();
    const realTicket = (await q<{ id: string }>("select id from public.delivery_tickets where company_id = $1 and status = 'accepted' limit 1", [TOP_LINE])).rows[0]?.id ?? randomUUID();
    expect((await as(w.realOwner).rpc("demo_ticket_photo_targets")).error?.code).toBe("42501");
    expect((await as(w.realOwner).rpc("demo_ticket_photo_begin", { p_ticket: realTicket, p_mime: "image/jpeg", p_size: 100, p_sha256: "a".repeat(64) })).error?.code).toBe("42501");
    expect((await as(w.realOwner).rpc("demo_ticket_photo_attach", { p_attachment: randomUUID() })).error?.code).toBe("42501");
    expect(await photoCount()).toBe(photosBefore);
    // Pit ticket samples (PT1): refused for a real company, which gets no pit file.
    const pits = async () => Number((await q<{ n: string }>("select count(*) n from public.pit_ticket_uploads where company_id = $1", [TOP_LINE])).rows[0].n);
    const pitsBefore = await pits();
    expect((await as(w.realOwner).rpc("demo_pit_ticket_samples")).error?.code).toBe("42501");
    expect(await pits()).toBe(pitsBefore);
    // Closed day sample (CD1): refused for a real company, which gets no sample closure.
    expect((await as(w.realOwner).rpc("demo_closed_day_sample")).error?.code).toBe("42501");
    expect((await q("select 1 from public.closed_days where company_id = $1 and is_sample", [TOP_LINE])).rowCount).toBe(0);
    // Yard fuel samples (FUEL3): refused for a real company, which gets no sample tank.
    expect((await as(w.realOwner).rpc("demo_yard_fuel_samples")).error?.code).toBe("42501");
    expect((await q("select 1 from public.yard_fuel_tanks where company_id = $1 and name like '%(sample)'", [TOP_LINE])).rowCount).toBe(0);
    // Cash coming in samples (CASH1): none in a real company.
    expect((await q("select 1 from public.orders where company_id = $1 and job_instructions like 'Demo: cash coming in sample (%'", [TOP_LINE])).rowCount).toBe(0);
    expect((await q("select 1 from public.customer_reminder_settings where company_id = $1", [TOP_LINE])).rowCount).toBe(0);
    // Close-out sample day (EOD1): refused for a real company, which gets no sample loads.
    const loads = (await counts(TOP_LINE)).loads;
    await expect(closeOutSample(as(w.realOwner), todayIn(TZ))).rejects.toThrow(/only added to demo companies/);
    expect((await counts(TOP_LINE)).loads).toBe(loads);
  }, 60_000);
});
