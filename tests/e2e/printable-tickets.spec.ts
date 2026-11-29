import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeDemoWelcomeIfShown, signIn, unique } from "./helpers";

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
