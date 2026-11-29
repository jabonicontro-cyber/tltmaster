import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { signIn, unique } from "./helpers";

// Cash coming in (CASH1, migration 20261120026700): the owner sees the 30-day estimate by week (labelled), the overdue
// customer and a reminder draft with the email it would send; Send goes through the server with email in preview mode
// (EMAIL_PROVIDER unset: nothing is sent, recorded as such); the office puts the customer on "Don't remind" and takes
// them off again; a dispatcher is refused. Fixture: one fictional customer with a billing contact and one invoice 8 days
// late, written directly and removed afterwards.

const TOP_LINE = "00000000-0000-4000-8000-000000000001";
const id = unique();
const CUSTOMER = `Cash Reminder Test ${id} (fictional)`;
const NUMBER = `INV-E2E-${id}`;
const EMAIL = `ap-${id}@billing.example`;
let customerId = "";

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

test.beforeAll(async () => {
  customerId = randomUUID();
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    await c.query("begin");
    await c.query("set local session_replication_role = replica");
    const today = (await c.query<{ d: string }>("select private.company_today($1)::text d", [TOP_LINE])).rows[0].d;
    await c.query("insert into public.customers (id, company_id, customer_number, name) values ($1, $2, $3, $4)", [customerId, TOP_LINE, `CUS-E2E-${id}`, CUSTOMER]);
    await c.query("insert into public.customer_contacts (company_id, customer_id, name, email, is_billing) values ($1, $2, 'Accounts payable', $3, true)", [TOP_LINE, customerId, EMAIL]);
    await c.query(
      `insert into public.invoices (company_id, number, status, handoff_order_id, order_id, customer_id, order_number, bill_to, lines, subtotal_cents, total_cents, terms_days, issue_date, due_date, sent_at)
       values ($1, $2, 'issued', gen_random_uuid(), gen_random_uuid(), $3, 'ORD-E2E', jsonb_build_object('name', $4::text), '[]', 123400, 123400, 30, $5::date - 38, $5::date - 8, now())`,
      [TOP_LINE, NUMBER, customerId, CUSTOMER, today]);
    await c.query("commit");
  } finally {
    await c.end();
  }
});

test.afterAll(async () => {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    await c.query("begin");
    await c.query("set local session_replication_role = replica");
    await c.query("delete from public.payment_reminders where customer_id = $1", [customerId]);
    await c.query("delete from public.customer_reminder_settings where customer_id = $1", [customerId]);
    await c.query("delete from public.invoices where customer_id = $1", [customerId]);
    await c.query("delete from public.customer_contacts where customer_id = $1", [customerId]);
    await c.query("delete from public.customers where id = $1", [customerId]);
    await c.query("commit");
  } finally {
    await c.end();
  }
});

test("the owner sees the estimate and the reminder, and Send records that nothing was sent without email set up", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/billing/cash");
  await expect(page.getByRole("heading", { name: "Cash coming in" })).toBeVisible();
  await expect(page.getByText("Next 30 days by week")).toBeVisible();
  await expect(page.getByText("Estimate", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("table", { name: "Overdue by customer" }).getByText(CUSTOMER)).toBeVisible();
  const draft = page.getByRole("listitem", { name: `Reminder for ${NUMBER}` });
  await expect(draft).toContainText("7 days late");
  await expect(draft).toContainText(`To ${EMAIL}`);
  await draft.getByText("See the email").click();
  await expect(draft).toContainText(`Invoice ${NUMBER}`);
  await expect(draft).toContainText("Balance due: $1,234.00");
  // Without EMAIL_PROVIDER the server previews only: nothing leaves, the page says so, and the draft stays.
  await expect(page.getByTestId("email-mode")).toContainText(/Nothing will be sent|Test mode/);
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForURL(/\/billing\/cash\?/);
  await expect(page.getByRole("status")).toContainText(/not sent: email is not set up|sent to the test inbox/);
  const rows = await sql<{ status: string; sent_by: string | null }>("select status, sent_by::text from public.payment_reminders where customer_id = $1", [customerId]);
  expect(rows.length).toBe(1);
  expect(["preview", "test_sent"]).toContain(rows[0].status);
  expect(rows[0].sent_by).toBeTruthy();
  await expect(page.getByRole("list", { name: "Reminders sent" })).toContainText(NUMBER);
  // The Command Center lists the reminders ready for people who send them.
  await page.goto("/command-center");
  await expect(page.getByText("Payment reminders ready")).toBeVisible();
});

test("the office puts the customer on Don't remind and back; a dispatcher cannot open the page", async ({ page }) => {
  await signIn(page, "office");
  await page.goto("/billing/cash");
  const draft = page.getByRole("listitem", { name: `Reminder for ${NUMBER}` });
  await draft.getByRole("button", { name: "Don't remind this customer" }).click();
  await page.waitForURL(/saved=dont_remind/);
  await expect(page.getByRole("listitem", { name: `Reminder for ${NUMBER}` })).toContainText("Not sent: this customer is on");
  await expect(page.getByRole("listitem", { name: `Reminder for ${NUMBER}` }).getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
  const dont = page.getByRole("list", { name: "Customers not reminded" });
  await expect(dont).toContainText(CUSTOMER);
  await dont.getByRole("listitem").filter({ hasText: CUSTOMER }).getByRole("button", { name: "Remind again" }).click();
  await page.waitForURL(/saved=remind_again/);
  await expect(page.getByRole("listitem", { name: `Reminder for ${NUMBER}` }).getByRole("button", { name: "Send", exact: true })).toBeVisible();

  await page.context().clearCookies();
  await signIn(page, "dispatcher");
  await page.goto("/billing/cash");
  await page.waitForURL(/\/no-access/);
  await expect(page.getByText(CUSTOMER)).toHaveCount(0);
});
