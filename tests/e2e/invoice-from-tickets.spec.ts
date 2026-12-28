import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { asUser } from "./db";
import { signIn, unique } from "./helpers";
import { USERS } from "./users";

// Make an invoice from picked tickets (TKINV1): in Billing → Tickets ready to invoice the office ticks accepted tickets of
// one customer from two of its orders and presses Make invoice; the draft opens on the normal invoice page with one line
// per ticket. Ticking a ticket of another customer is not offered, and a forged mix is refused by the server. Taviron
// issues Top Line's invoices for this spec only (restored afterwards); the draft is discarded at the end.

const TOP_LINE = "00000000-0000-4000-8000-000000000001";
const SHOTS = process.env.TKINV1_SHOTS ?? "";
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

/** A customer with `orders` orders, each with one load delivered yesterday and its ticket accepted. */
async function customerWithTickets(name: string, site: string, orders: number) {
  return asUser(USERS.office.email, async (q: Q) => {
    const tag = unique() + randomUUID().slice(0, 4);
    const one = async (text: string, params: unknown[] = []) => (await q(text, params)).rows[0];
    const ins = async (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      return (await one(`insert into public.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row))).id as string;
    };
    const today = (await one("select (now() at time zone coalesce((select timezone from public.company_settings limit 1), 'America/Chicago'))::date::text as d")).d as string;
    const yesterday = (await one("select ($1::date - 1)::text as d", [today])).d as string;
    const customer = await ins("customers", { name });
    const material = (await one("select id from public.materials where code = 'GRV-53' and company_id = $1", [TOP_LINE])).id as string;
    const far = new Date(Date.now() + 600 * 86400000).toISOString().slice(0, 10);
    const driver = await ins("drivers", { name: `Ticket Driver ${tag}` });
    await ins("driver_qualifications", { driver_id: driver, kind: "cdl", cdl_class: "A", expires_on: far, verified_at: new Date().toISOString() });
    await ins("driver_qualifications", { driver_id: driver, kind: "medical_card", expires_on: far, verified_at: new Date().toISOString() });
    const truck = await ins("trucks", { unit_number: `TKI-${tag}`, truck_type: "tri_axle_dump" });
    const tickets: string[] = [];
    for (let i = 0; i < orders; i++) {
      const o = (await one("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
        customer_id: customer, site_label: site, site_line1: `${tag} Quarry Rd (e2e)`, order_date: yesterday, project_name: `Tickets e2e ${tag} ${i + 1}`,
        lines: [{ kind: "material", calc_method: "per_unit", material_id: material, description: "Gravel #53", unit_code: "ton", quantity: "40", unit_rate_cents: 1000 }],
      })])).r as { order_id: string };
      await q("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
      await q("select public.update_order_schedule($1, null, $2::jsonb)", [o.order_id, JSON.stringify({ scheduled_start: yesterday, scheduled_end: today })]);
      await q("select public.set_order_status($1, 'scheduled', '')", [o.order_id]);
      const line = (await one("select id from public.order_lines where order_id = $1 order by line_no limit 1", [o.order_id])).id as string;
      const h = 6 + i * 2;
      const load = ((await one("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: o.order_id, load_date: yesterday, start_time: `0${h}:00`.slice(-5), end_time: `0${h + 1}:00`.slice(-5), planned_quantity: "20", unit_code: "ton" })])).r as { load_id: string }).load_id;
      await q("select public.assign_load($1, $2, null, $3, '', null)", [load, truck, driver]);
      const t = (await one("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
        load_id: load, order_line_id: line, delivered_date: yesterday, delivered_time: `0${h}:40`.slice(-5), quantity: "20", unit_code: "ton", external_reference: `TK-${tag}-${i + 1}`,
      })])).r as { ticket_id: string };
      await q("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
      tickets.push((await one("select ticket_number from public.delivery_tickets where id = $1", [t.ticket_id])).ticket_number as string);
    }
    return { customer, tickets };
  });
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

test.use({ deviceScaleFactor: SHOTS ? 2 : 1 });

test("the office picks tickets of one customer from two orders and gets a draft with one line per ticket", async ({ page }) => {
  test.slow();
  const tag = unique();
  const site = `Ridge site ${tag}`;
  const a = await customerWithTickets(`Ridgeview Builders ${tag} (e2e)`, site, 2);
  const b = await customerWithTickets(`Other Paving ${tag} (e2e)`, site, 1);
  const [before] = await sql<{ issuer: string }>("select issuer from public.invoicing_settings where company_id = $1", [TOP_LINE]);
  await sql("insert into public.invoicing_settings (company_id, issuer) values ($1, 'taviron') on conflict (company_id) do update set issuer = 'taviron'", [TOP_LINE]);
  let invoiceId: string | null = null;
  try {
    await signIn(page, "office");
    await page.goto("/billing");
    await page.getByRole("link", { name: "Tickets ready to invoice" }).click();
    await expect(page.getByRole("heading", { name: "Tickets ready to invoice" })).toBeVisible();
    await page.goto(`/billing/tickets?q=${encodeURIComponent(site)}`);
    const sectionA = page.getByRole("region", { name: `Ridgeview Builders ${tag} (e2e)` });
    const sectionB = page.getByRole("region", { name: `Other Paving ${tag} (e2e)` });
    await expect(sectionA.getByTestId("ticket-row")).toHaveCount(2);
    await expect(sectionB.getByTestId("ticket-row")).toHaveCount(1);
    const make = page.getByRole("button", { name: "Make invoice" });
    await expect(make).toBeDisabled();

    // One ticket of the first customer: the other customer's ticket waits, with the reason where the person looks.
    await sectionA.getByLabel(`Ticket ${a.tickets[0]}`).check();
    await expect(page.getByTestId("selection-summary")).toContainText("1 ticket from 1 order");
    await expect(page.getByTestId("selection-summary")).toContainText("$200.00");
    await expect(sectionB.getByLabel(`Ticket ${b.tickets[0]}`)).toBeDisabled();
    await expect(sectionB.getByTestId("other-customer-note")).toContainText("One invoice bills one customer.");
    await shot(page, "02-mixing-customers-not-offered");

    // A forged mix (the box enabled by hand) is refused by the server, in plain words, and nothing is made.
    await sectionB.getByLabel(`Ticket ${b.tickets[0]}`).evaluate((el) => (el as HTMLInputElement).removeAttribute("disabled"));
    await sectionB.getByLabel(`Ticket ${b.tickets[0]}`).check();
    await make.click();
    await expect(page.getByRole("alert").filter({ hasText: "One invoice bills one customer. Choose tickets of the same customer." })).toBeVisible();
    await expect(page).toHaveURL(/\/billing\/tickets\?/);
    await shot(page, "03-mixing-customers-refused");
    expect((await sql("select 1 from public.invoices where customer_id = any ($1)", [[a.customer, b.customer]])).length).toBe(0);

    // Select all of the first customer: both tickets, from two orders, with the running total.
    await sectionA.getByLabel(`Select all tickets of Ridgeview Builders ${tag} (e2e)`).check();
    await expect(page.getByTestId("selection-summary")).toContainText("2 tickets from 2 orders");
    await expect(page.getByTestId("selection-summary")).toContainText("$400.00");
    await shot(page, "01-ticket-picker-selection");
    await make.click();

    // The draft opens on the normal invoice page: one line per ticket, both orders named.
    await expect(page).toHaveURL(/\/billing\/invoices\/[0-9a-f-]{36}\?saved=created_tickets/);
    invoiceId = page.url().match(/invoices\/([0-9a-f-]{36})/)![1];
    await expect(page.getByText("Draft invoice made from the tickets you picked. Check it, then issue it. Nothing was sent.")).toBeVisible();
    const lines = page.getByRole("table", { name: "Invoice lines" });
    await expect(lines.getByRole("row")).toHaveCount(3); // header + one line per ticket
    for (const t of a.tickets) await expect(lines.getByRole("row").filter({ hasText: t })).toHaveCount(1);
    await expect(lines.getByText(site).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "2 orders on this invoice" })).toBeVisible();
    await expect(page.getByLabel("Totals")).toContainText("$400.00");
    await shot(page, "04-draft-from-tickets");

    // The tickets are no longer offered; the other customer's still is.
    await page.goto(`/billing/tickets?q=${encodeURIComponent(site)}`);
    await expect(sectionA).toHaveCount(0);
    await expect(sectionB.getByTestId("ticket-row")).toHaveCount(1);
  } finally {
    if (invoiceId) await asUser(USERS.office.email, async (q) => { await q("select public.invoice_void($1, 'e2e: discarded')", [invoiceId]); });
    if (before) await sql("update public.invoicing_settings set issuer = $2 where company_id = $1", [TOP_LINE, before.issuer]);
    else await sql("delete from public.invoicing_settings where company_id = $1", [TOP_LINE]);
  }
});

test("someone without billing cannot open Tickets ready to invoice", async ({ page }) => {
  await signIn(page, "dispatcher");
  await page.goto("/billing/tickets");
  await expect(page).toHaveURL(/\/no-access/);
});
