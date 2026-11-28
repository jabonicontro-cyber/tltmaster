import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { asUser } from "./db";
import { signIn } from "./helpers";
import { USERS } from "./users";

// Pit ticket matching (PT1, owner decisions 2026-11-28): the office uploads a pit's CSV, maps its columns, and sees the
// matches, the difference (in the pit list and in ticket review), the load hauled but not ticketed and a suggestion;
// creates the missing ticket through the normal entry and confirms the suggestion. Top Line's shared e2e users; every
// record is new and named with this run's id.

const TOP_LINE = "00000000-0000-4000-8000-000000000001";
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** A pit, one truck, a scheduled order with three of yesterday's loads on that truck, and tickets on two of them. */
async function fixture() {
  const id = randomUUID().slice(0, 6).toUpperCase();
  const [pit] = await sql<{ id: string }>("insert into public.company_locations (company_id, kind, name, city) values ($1, 'quarry', $2, 'Testville') returning id", [TOP_LINE, `Pit ${id} (e2e)`]);
  return asUser(USERS.office.email, async (raw) => {
    const q = raw as unknown as Q;
    const ins = async (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      return (await q(`insert into public.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row))).rows[0].id as string;
    };
    const today = (await q("select (now() at time zone coalesce((select timezone from public.company_settings where company_id = $1), 'America/Chicago'))::date::text as d", [TOP_LINE])).rows[0].d as string;
    const yesterday = (await q("select ($1::date - 1)::text as d", [today])).rows[0].d as string;
    const far = (await q("select (current_date + 600)::text as d")).rows[0].d as string;
    const unit = `PT-${id}`;
    const truck = await ins("trucks", { unit_number: unit, truck_type: "tri_axle_dump" });
    const driver = await ins("drivers", { name: `Pat Driver ${id}` });
    const verified = new Date().toISOString();
    await ins("driver_qualifications", { driver_id: driver, kind: "cdl", cdl_class: "A", expires_on: far, verified_at: verified });
    await ins("driver_qualifications", { driver_id: driver, kind: "medical_card", expires_on: far, verified_at: verified });
    const cust = (await q("select id from public.customers where name = 'Prairie View Landscaping' and company_id = $1", [TOP_LINE])).rows[0].id;
    const mat = (await q("select id from public.materials where code = 'GRV-53' and company_id = $1", [TOP_LINE])).rows[0].id;
    const order = (await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      site_line1: "100 Test Site Rd (test)", customer_id: cust, order_date: yesterday, project_name: `Pit e2e ${id}`,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mat, description: "Gravel #53 limestone", unit_code: "ton", quantity: "66", unit_rate_cents: 1000 }],
    })])).rows[0].r as { order_id: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [order.order_id]);
    await q("select public.update_order_schedule($1, null, $2::jsonb)", [order.order_id, JSON.stringify({ scheduled_start: yesterday, scheduled_end: today })]);
    await q("select public.set_order_status($1, 'scheduled', '')", [order.order_id]);
    const line = (await q("select id from public.order_lines where order_id = $1", [order.order_id])).rows[0].id;
    const loads: string[] = [];
    for (const [start, end] of [["06:00", "07:30"], ["08:00", "09:30"], ["10:00", "11:30"]]) {
      const l = (await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: order.order_id, load_date: yesterday, start_time: start, end_time: end, planned_quantity: "22", unit_code: "ton" })])).rows[0].r as { load_id: string };
      await q("select public.assign_load($1, $2, null, $3, '', null)", [l.load_id, truck, driver]);
      loads.push(l.load_id);
    }
    const ticket = async (load: string, qty: string, ref: string, time: string) =>
      (await q("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load, order_line_id: line, delivered_date: yesterday, delivered_time: time, quantity: qty, unit_code: "ton",
        external_reference: ref, notes: "", truck_id: truck, trailer_id: null, driver_id: driver, submission_key: randomUUID(),
      })])).rows[0].r as { ticket_id: string; ticket_number: string };
    // The first ticket's weight differs from the pit's; the second's paper number was typed wrong.
    const diff = await ticket(loads[0], "21.4", `P${id}A`, "07:10");
    const typo = await ticket(loads[1], "22", `P${id}X`, "09:10");
    const [y, m, d] = yesterday.split("-").map(Number);
    return { id, pit: pit.id, pitName: `Pit ${id} (e2e)`, unit, yesterday, usDate: `${m}/${d}/${y}`, diff, typo, thirdLoad: loads[2] };
  });
}

test.describe.configure({ mode: "serial" });

test("PT1: upload a pit CSV, map its columns, see matches, differences and not-ticketed loads; create the ticket and confirm a suggestion", async ({ page }) => {
  test.setTimeout(180_000);
  const f = await fixture();
  const csv = [
    `North pit ticket report ${f.usDate}`,
    "",
    "Ticket No,Truck No,Net Tons,UOM,Ship Date,Time Out",
    `P${f.id}A,${f.unit},22.4,t,${f.usDate},7:05 AM`,
    `P${f.id}B,${f.unit.replace("-", " ")},22,TN,${f.usDate},9:02 AM`,
    `P${f.id}C,${f.unit},20.5,tons,${f.usDate},11:00 AM`,
    `P${f.id}D,${f.unit},,t,${f.usDate},`,
  ].join("\n");

  await signIn(page, "office");
  await page.goto("/tickets");
  await page.getByRole("link", { name: "Pit tickets" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Pit tickets" })).toBeVisible();
  await page.getByRole("link", { name: "Upload a pit file" }).first().click();

  // 1. The pit and the file; 2. the columns (guessed from the names); 3. the preview with the row left out.
  await page.getByLabel("Which pit is it from?").selectOption({ label: `${f.pitName} · Testville` });
  await page.getByLabel("The pit's file").setInputFiles({ name: `pit-${f.id}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(page.getByRole("heading", { name: "2. Which column is which" })).toBeVisible();
  await expect(page.getByLabel("Ticket number")).toHaveValue("0");
  await expect(page.getByLabel("Quantity")).toHaveValue("2");
  await expect(page.getByText(/Skipped the title above the column names/)).toBeVisible();
  await expect(page.getByText("3 of 4 rows")).toBeVisible();
  await expect(page.getByText(/Row 7:.*quantity is missing/)).toBeVisible();
  await page.getByRole("button", { name: "Save 3 pit tickets" }).click();
  await page.waitForURL(/\/tickets\/pit\?upload=/);
  await expect(page.getByText("Pit file saved")).toBeVisible();
  await expect(page.getByText(/3 new pit tickets saved/)).toBeVisible();

  // The difference, pit's figure first, with the existing correction.
  await page.getByRole("link", { name: /^Differences/ }).click();
  const diff = page.getByTestId("pit-row").filter({ hasText: `Pit ticket P${f.id}A` });
  await expect(diff).toContainText("Pit says 22.4 t, ticket says 21.4 t");
  await expect(diff.getByRole("link", { name: "Correct the ticket" })).toBeVisible();

  // The suggestion (same truck, same day, same weight; the paper number was mistyped): a person confirms it.
  await page.getByRole("link", { name: /^Suggested matches/ }).click();
  const sug = page.getByTestId("pit-row").filter({ hasText: `Pit ticket P${f.id}B` });
  await expect(sug).toContainText(`Ticket ${f.typo.ticket_number}`);
  await expect(sug).toContainText("Suggestion only");
  await sug.getByRole("button", { name: `Confirm: this is ticket ${f.typo.ticket_number}` }).click();
  await expect(page.getByText("Matched. The pit ticket now counts as ticketed.")).toBeVisible();
  await page.getByRole("link", { name: /^Matched/ }).click();
  await expect(page.getByTestId("pit-row").filter({ hasText: `Pit ticket P${f.id}B` })).toContainText(/Matched by/);

  // Hauled but not ticketed: Create ticket opens the normal entry for the load, filled in from the pit.
  await page.getByRole("link", { name: /^Hauled but not ticketed/ }).click();
  const missing = page.getByTestId("pit-row").filter({ hasText: `Pit ticket P${f.id}C` });
  await missing.getByRole("link", { name: "Create ticket" }).click();
  await expect(page.getByRole("heading", { level: 1, name: `Create a ticket for pit ticket P${f.id}C` })).toBeVisible();
  const loadRow = page.getByRole("list", { name: "Loads on that day" }).getByRole("listitem").filter({ hasText: "Same truck" }).filter({ hasNotText: "Already has a ticket" });
  await loadRow.first().getByRole("link", { name: "Enter the ticket" }).click();
  await expect(page.getByText(`Filled in from pit ticket P${f.id}C`)).toBeVisible();
  await expect(page.getByLabel("Delivered quantity")).toHaveValue("20.5");
  await expect(page.getByLabel(/Paper \/ scale ticket #/)).toHaveValue(`P${f.id}C`);
  await expect(page.getByLabel("Delivery time")).toHaveValue("11:00");
  await page.getByRole("button", { name: "Submit ticket" }).click();
  await page.waitForURL(/\/tickets\/[0-9a-f-]{36}/);
  await expect(page.getByText(/submitted/i).first()).toBeVisible();

  // It now matches the pit ticket by its number; the difference also waits in ticket review.
  await page.goto(`/tickets/pit?pit=${f.pit}&state=matched`);
  await expect(page.getByTestId("pit-row").filter({ hasText: `Pit ticket P${f.id}C` })).toContainText("Same ticket number.");
  await page.goto(`/tickets/${f.diff.ticket_id}`);
  await expect(page.getByTestId("pit-differences")).toContainText("Pit says 22.4 t, ticket says 21.4 t");
  await page.goto("/tickets?view=check");
  await expect(page.getByTestId("pit-differences")).toContainText(`Pit ticket P${f.id}A`);
});

test("PT1: a dispatcher (no ticket review) has no pit tickets", async ({ page }) => {
  await signIn(page, "dispatcher");
  await page.goto("/tickets");
  await expect(page.getByRole("link", { name: "Pit tickets" })).toHaveCount(0);
  await page.goto("/tickets/pit");
  await expect(page).toHaveURL(/no-access/);
});
