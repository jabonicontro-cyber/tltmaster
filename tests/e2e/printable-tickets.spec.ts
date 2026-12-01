import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { asUser } from "./db";
import { closeDemoWelcomeIfShown, signIn, unique } from "./helpers";
import { USERS } from "./users";

// Printable delivery tickets (TKP1, owner 2026-11-28): the office prints a blank pad (numbers reserved, two per page,
// continuing from the last print), prints a copy of a ticket in Taviron (no money on it), a mechanic cannot print pads,
// and a demo company's pad says SAMPLE. Top Line's shared e2e users plus a throwaway demo company.

const TOP_LINE = "00000000-0000-4000-8000-000000000001";

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

async function printPad(page: Page, count: string) {
  await page.goto("/tickets/pads");
  await page.getByLabel(/Or type a number/).fill(count);
  await page.getByRole("button", { name: "Reserve numbers and open the sheet" }).click();
  await page.waitForURL(/\/tickets\/pads\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("pad-sheet")).toBeVisible();
  return (await page.getByTestId("ticket-number").allTextContents()).map(Number);
}

test("the office prints blank tickets two per page, numbered on from the last print", async ({ page }) => {
  await signIn(page, "office");
  await page.goto("/tickets");
  await page.getByRole("link", { name: "Print blank tickets" }).click();
  await expect(page.getByRole("heading", { name: "Print blank tickets" })).toBeVisible();
  await page.getByRole("button", { name: "10", exact: true }).click();
  await expect(page.getByText(/10 tickets, numbered from \d+ to \d+, on 5 letter pages/)).toBeVisible();
  await page.getByRole("button", { name: "Reserve numbers and open the sheet" }).click();
  await page.waitForURL(/\/tickets\/pads\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("pad-page")).toHaveCount(5);
  const first = (await page.getByTestId("ticket-number").allTextContents()).map(Number);
  expect(first).toHaveLength(10);
  for (let i = 1; i < first.length; i++) expect(first[i]).toBe(first[i - 1] + 1);
  const ticket = page.getByTestId("printed-ticket").first();
  for (const label of ["Date", "Truck", "Driver", "Customer", "Job site", "Material", "Quantity", "Time in", "Time out", "Received by (signature)", "Printed name"]) {
    await expect(ticket.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(ticket).toContainText("tons");
  await expect(ticket).toContainText("Photograph this ticket in the Taviron app");
  await expect(ticket).not.toContainText("SAMPLE");
  await expect(page.getByTestId("pad-sheet")).toHaveClass(/force-light/);
  // The next print continues after the last number; opening a sheet again reprints the same numbers.
  const sheet = page.url();
  const second = await printPad(page, "3");
  expect(second).toEqual([first[9] + 1, first[9] + 2, first[9] + 3]);
  await page.goto(sheet);
  expect((await page.getByTestId("ticket-number").allTextContents()).map(Number)).toEqual(first);
  await page.goto("/tickets/pads");
  await expect(page.getByRole("link", { name: `${first[0]} to ${first[9]}` })).toBeVisible();
});

test("a ticket in Taviron prints as a copy with its load details and no money", async ({ page }) => {
  const [t] = await sql<{ id: string; ticket_number: string; status: string }>(
    "select id, ticket_number, status from public.delivery_tickets where company_id = $1 and status = 'accepted' order by delivered_at desc limit 1", [TOP_LINE]);
  test.skip(!t, "needs an accepted ticket in the seed data");
  await signIn(page, "office");
  await page.goto(`/tickets/${t.id}`);
  await page.getByRole("link", { name: "Print", exact: true }).click();
  await page.waitForURL(new RegExp(`/tickets/${t.id}/print$`));
  const copy = page.getByTestId("ticket-copy");
  await expect(copy).toHaveClass(/force-light/);
  await expect(copy.getByTestId("ticket-number")).toHaveText(t.ticket_number);
  for (const label of ["Date", "Truck", "Driver", "Customer", "Job site", "Material", "Quantity", "Order", "Pit ticket", "Arrived", "Left"]) {
    await expect(copy.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(copy).toContainText("Checked by office");
  await expect(copy).toContainText("Printed from Taviron");
  await expect(copy).not.toContainText("$");
  await expect(copy).not.toContainText("SAMPLE");
});

test("a mechanic cannot print blank tickets", async ({ page }) => {
  await signIn(page, "mechanic");
  await page.goto("/tickets/pads");
  await expect(page).toHaveURL(/\/no-access/);
});

test("a demo company's blank tickets say SAMPLE", async ({ page }) => {
  const tag = unique();
  const [{ id: companyId }] = await sql<{ id: string }>("select private.create_company($1, $2) as id", [`Pads Demo ${tag}`, `prospect-pads${tag}`]);
  await sql("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [companyId]);
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const email = `e2e-pads-${tag}@demotest.example`;
  const password = `Pw-${randomUUID()}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: "Pads Owner" } });
  if (error) throw error;
  await sql("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [companyId, data.user.id]);
  await sql("update public.profiles set active_company_id = $1 where id = $2", [companyId, data.user.id]);

  await page.goto("/login");
  await page.getByLabel("Email or username").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await closeDemoWelcomeIfShown(page);
  const numbers = await printPad(page, "2");
  expect(numbers).toEqual([1001, 1002]);
  await expect(page.getByText("Sample tickets")).toBeVisible();
  await expect(page.getByTestId("printed-ticket").first()).toContainText("SAMPLE");
});

/** A truck, a driver and yesterday's load on a new order, with a ticket entered against it (as the office). */
async function ticketFixture(padNumber: string) {
  const id = randomUUID().slice(0, 6).toUpperCase();
  return asUser(USERS.office.email, async (q) => {
    const ins = async (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      return (await q(`insert into public.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row))).rows[0].id as string;
    };
    const today = (await q("select (now() at time zone coalesce((select timezone from public.company_settings where company_id = $1), 'America/Chicago'))::date::text as d", [TOP_LINE])).rows[0].d as string;
    const yesterday = (await q("select ($1::date - 1)::text as d", [today])).rows[0].d as string;
    const far = (await q("select (current_date + 600)::text as d")).rows[0].d as string;
    const truck = await ins("trucks", { unit_number: `PAD-${id}`, truck_type: "tri_axle_dump" });
    const driver = await ins("drivers", { name: `Pat Pad ${id}` });
    const verified = new Date().toISOString();
    await ins("driver_qualifications", { driver_id: driver, kind: "cdl", cdl_class: "A", expires_on: far, verified_at: verified });
    await ins("driver_qualifications", { driver_id: driver, kind: "medical_card", expires_on: far, verified_at: verified });
    const cust = (await q("select id from public.customers where name = 'Prairie View Landscaping' and company_id = $1", [TOP_LINE])).rows[0].id;
    const mat = (await q("select id from public.materials where code = 'GRV-53' and company_id = $1", [TOP_LINE])).rows[0].id;
    const order = (await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      site_line1: "100 Pad Site Rd (test)", customer_id: cust, order_date: yesterday, project_name: `Pad e2e ${id}`,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mat, description: "Gravel #53 limestone", unit_code: "ton", quantity: "22", unit_rate_cents: 1000 }],
    })])).rows[0].r as { order_id: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [order.order_id]);
    await q("select public.update_order_schedule($1, null, $2::jsonb)", [order.order_id, JSON.stringify({ scheduled_start: yesterday, scheduled_end: today })]);
    await q("select public.set_order_status($1, 'scheduled', '')", [order.order_id]);
    const line = (await q("select id from public.order_lines where order_id = $1", [order.order_id])).rows[0].id;
    const l = (await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: order.order_id, load_date: yesterday, start_time: "08:00", end_time: "09:30", planned_quantity: "22", unit_code: "ton" })])).rows[0].r as { load_id: string };
    await q("select public.assign_load($1, $2, null, $3, '', null)", [l.load_id, truck, driver]);
    return (await q("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
      load_id: l.load_id, order_line_id: line, delivered_date: yesterday, delivered_time: "08:40", quantity: "22", unit_code: "ton",
      external_reference: `SC-${id}`, pad_number: padNumber, notes: "", truck_id: truck, trailer_id: null, driver_id: driver, submission_key: randomUUID(),
    })])).rows[0].r as { ticket_id: string; ticket_number: string };
  });
}

test("a ticket keeps the pad ticket number beside the scale number: an unprinted one is flagged, corrected to a printed one", async ({ page }) => {
  await signIn(page, "office");
  const printed = await printPad(page, "2");
  const t = await ticketFixture("999999001");
  await page.goto(`/tickets/${t.ticket_id}`);
  await expect(page.getByText("Pad ticket #").first()).toBeVisible();
  await expect(page.getByLabel("Review reasons")).toContainText("not one of the blank tickets this company printed");
  await page.goto(`/tickets/${t.ticket_id}/correct`);
  await expect(page.getByLabel("Pad ticket #")).toHaveValue("999999001");
  await expect(page.getByLabel(/Paper \/ scale ticket #/)).toHaveValue(/^SC-/);
  await page.getByLabel("Pad ticket #").fill(String(printed[0]));
  await page.getByLabel("Reason for the correction").fill("Pad number typed wrong (e2e)");
  await page.getByRole("button", { name: "Save correction", exact: true }).click();
  await page.waitForURL((u) => /\/tickets\/[0-9a-f-]{36}$/.test(u.pathname) && !u.pathname.includes(t.ticket_id));
  await expect(page.getByRole("main")).toContainText(String(printed[0]));
  await expect(page.getByLabel("Review reasons")).toHaveCount(0);
  await page.getByRole("link", { name: "Print", exact: true }).click();
  const copy = page.getByTestId("ticket-copy");
  await expect(copy.getByText("Pad ticket", { exact: true })).toBeVisible();
  await expect(copy.getByText("Paper / scale ticket", { exact: true })).toBeVisible();
  await expect(copy).toContainText(String(printed[0]));
});
