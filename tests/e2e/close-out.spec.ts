import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { asUser, realMaterial } from "./db";
import { closeDemoWelcome, expectToast, unique } from "./helpers";
import { PREVIEW_COOKIE } from "@/lib/platform/preview";

// End-of-day close-out (EOD1, owner decisions 2026-11-28), end to end in a throwaway demo company (fictional data):
// yesterday has a load delivered without a ticket and today an order with no truck; the page lists both with their fix
// buttons; Close is disabled until both are carried over with a note; closing records who closed it; today lists the
// carried-over load first; the Owner, Dispatcher and Office modes open the page, the Mechanic mode does not; the Command
// Center shows "Close today" from the set hour. Screenshots go to EOD1_SHOTS when set (2x).

test.use({ deviceScaleFactor: 2 });
const SHOTS = process.env.EOD1_SHOTS;
const shot = (page: Page, name: string, fullPage = false) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }) : Promise.resolve());

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** A demo company with its owner, one customer, one truck and driver, and an order: yesterday's load ran with no ticket; today's has no truck. */
async function demoDay() {
  const tag = unique();
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const email = `e2e-closeout-${tag}-${randomUUID().slice(0, 4)}@demotest.example`;
  const password = `Pw-${randomUUID()}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: "Robin Close (sample)" } });
  if (error) throw error;
  const [{ id: companyId }] = await sql<{ id: string }>("select private.create_company($1, $2) as id", [`Close-out Demo ${tag}`, `prospect-closeout${tag}`]);
  await sql("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [companyId]);
  await sql("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [companyId, data.user.id]);
  await sql("update public.profiles set active_company_id = $1, full_name = 'Robin Close (sample)' where id = $2", [companyId, data.user.id]);
  const [{ today }] = await sql<{ today: string }>("select private.business_today($1)::text today", [companyId]);
  const [{ yesterday }] = await sql<{ yesterday: string }>("select (private.business_today($1) - 1)::text yesterday", [companyId]);
  const fixture = await asUser(email, async (q) => {
    const customer = (await q("insert into public.customers (name) values ('Prairie View Landscaping (sample)') returning id")).rows[0].id as string;
    const mat = await realMaterial(q);
    const r = await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      site_line1: "100 Sample Site Rd", customer_id: customer, order_date: yesterday, project_name: "Close-out sample",
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mat.id, description: "Base material", unit_code: mat.unit, quantity: "40", unit_rate_cents: 1000 }],
    })]);
    const order = r.rows[0].r as { order_id: string; order_number: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [order.order_id]);
    await q("select public.update_order_schedule($1, null, $2::jsonb)", [order.order_id, JSON.stringify({ scheduled_start: yesterday, scheduled_end: today })]);
    await q("select public.set_order_status($1, 'scheduled', '')", [order.order_id]);
    const truck = (await q("insert into public.trucks (unit_number, truck_type) values ('T-21', 'tri_axle_dump') returning id")).rows[0].id;
    const driver = (await q("insert into public.drivers (name) values ('Sam Ortiz (sample)') returning id")).rows[0].id;
    const verified = new Date().toISOString();
    await q("insert into public.driver_qualifications (driver_id, kind, cdl_class, expires_on, verified_at) values ($1, 'cdl', 'A', current_date + 600, $2)", [driver, verified]);
    await q("insert into public.driver_qualifications (driver_id, kind, expires_on, verified_at) values ($1, 'medical_card', current_date + 300, $2)", [driver, verified]);
    const ran = (await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: order.order_id, load_date: yesterday, start_time: "07:00", end_time: "09:00" })])).rows[0].r as { load_id: string; load_number: number };
    await q("select public.assign_load($1, $2, null, $3, '', null)", [ran.load_id, truck, driver]);
    const open = (await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: order.order_id, load_date: today, start_time: "23:00", end_time: "23:30" })])).rows[0].r as { load_id: string; load_number: number };
    return { order, ran, open };
  });
  return { email, password, companyId, today, yesterday, ...fixture };
}

async function signInAs(page: Page, who: { email: string; password: string }) {
  await page.goto("/login");
  await page.getByLabel("Email or username").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await closeDemoWelcome(page);
}

/** Carry one line over with a note, once the page is interactive. */
async function carry(page: Page, title: RegExp, note: string) {
  const line = page.getByRole("listitem", { name: title });
  await expect(async () => {
    await line.getByRole("button", { name: "Carry over" }).click({ timeout: 2_000 });
    await expect(line.getByLabel("Why does it wait, and who picks it up?")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await line.getByLabel("Why does it wait, and who picks it up?").fill(note);
  await line.getByRole("button", { name: "Carry over" }).click();
  await expectToast(page, "Carried over to tomorrow, with your note.");
  await expect(line.getByText(`“${note}”`)).toBeVisible();
}

test("close the day: open items listed with fixes, carried over with a note, closed; carried items first the next day; every mode", async ({ page, context }) => {
  test.setTimeout(240_000);
  const d = await demoDay();
  await signInAs(page, d);

  // Yesterday: both open items, Close disabled until they are carried over.
  await page.goto(`/close-out?day=${d.yesterday}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Close \w+, \w+ \d+$/);
  await expect(page.getByText("Fix or carry over the 2 open items, then close the day.")).toBeVisible();
  const close = page.getByRole("button", { name: /^Close \w+, \w+ \d+$/ });
  await expect(close).toBeDisabled();
  const delivered = page.getByRole("listitem", { name: `${d.order.order_number}, load ${d.ran.load_number}: planned to have ended, no ticket yet` });
  await expect(delivered.getByRole("link", { name: "Enter the ticket" })).toHaveAttribute("href", new RegExp(`^/tickets/new\\?load=${d.ran.load_id}&back=%2Fclose-out`));
  const noTruck = page.getByRole("listitem", { name: `${d.order.order_number} tomorrow: 1 load with no truck` });
  await expect(noTruck.getByRole("link", { name: "Assign a truck" })).toHaveAttribute("href", new RegExp(`^/dispatch\\?date=${d.today}&load=${d.open.load_id}&back=%2Fclose-out`));
  await expect(page.getByText(/Nothing open: tickets waiting for review, trucks not released, open breakdowns\./)).toBeVisible();
  await shot(page, "close-out-open", true);

  // A note is required; then both are carried over and the day closes.
  const line = delivered;
  await expect(async () => {
    await line.getByRole("button", { name: "Carry over" }).click({ timeout: 2_000 });
    await expect(line.getByLabel("Why does it wait, and who picks it up?")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await line.getByRole("button", { name: "Carry over" }).click();
  await expect(line.getByText("Add a short note: why it waits, and who picks it up.")).toBeVisible();
  await line.getByRole("button", { name: "Cancel" }).click();
  await carry(page, /planned to have ended, no ticket yet$/, "Driver brings the paper ticket at 7 AM");
  await carry(page, /tomorrow: 1 load with no truck$/, "Office calls a hired truck first thing");
  await shot(page, "close-out-carried", true);
  await expect(page.getByText("Everything left is carried over. Close the day to finish.")).toBeVisible();
  await expect(close).toBeEnabled();
  await close.click();
  await expectToast(page, "Day closed. Thank you.");
  await expect(page.getByText(/^Closed by Robin Close \(sample\), /)).toBeVisible();
  await shot(page, "close-out-closed", true);
  const rows = await sql<{ carried: number; closed_by: string }>("select carried, closed_by from public.close_outs where company_id = $1 and day = $2", [d.companyId, d.yesterday]);
  expect(rows).toHaveLength(1);
  expect(rows[0].carried).toBe(2);

  // Today: the load still without a ticket is listed first, as carried over from yesterday, with the note.
  await page.goto("/close-out");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Close today");
  const carriedSection = page.getByRole("region", { name: /^Carried over from / });
  await expect(carriedSection.getByText("Driver brings the paper ticket at 7 AM")).toBeVisible();
  await shot(page, "close-out-next-day", true);

  // The Command Center shows "Close today" from the set hour (here from midnight, for the test).
  await sql("insert into public.close_out_settings (company_id, remind_at, show_from) values ($1, '23:59', '00:00') on conflict (company_id) do update set show_from = '00:00', remind_at = '23:59'", [d.companyId]);
  await page.goto("/command-center");
  const row = page.getByRole("listitem", { name: "Close today" });
  await expect(row).toBeVisible();
  await expect(row.getByRole("link")).toHaveAttribute("href", "/close-out");
  await row.scrollIntoViewIfNeeded();
  await shot(page, "command-center-close-today");

  // Settings → Company → End of day: the owner's times.
  await page.goto("/settings?tab=company#close-out");
  const settings = page.getByRole("region", { name: "End of day" });
  await expect(settings.getByLabel("Close the day by")).toHaveValue("23:59");
  await settings.scrollIntoViewIfNeeded();
  await settings.screenshot({ path: SHOTS ? `${SHOTS}/settings-end-of-day.png` : undefined });

  // Every mode that can close: Dispatcher and Office see the same list; the Mechanic mode has no close-out.
  for (const role of ["dispatcher", "office"]) {
    await context.addCookies([{ name: PREVIEW_COOKIE, value: role, url: new URL("/", page.url()).href }]);
    await page.goto(`/close-out?day=${d.yesterday}`);
    await expect(page.getByText(/^Closed by Robin Close \(sample\), /), role).toBeVisible();
    await page.goto("/close-out");
    await expect(page.getByRole("region", { name: /^Carried over from / }).getByText("Driver brings the paper ticket at 7 AM"), role).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Sidebar" }).getByRole("link", { name: "Close the day" }), role).toBeVisible();
    if (role === "office") await shot(page, "close-out-office-mode");
  }
  await context.addCookies([{ name: PREVIEW_COOKIE, value: "mechanic", url: new URL("/", page.url()).href }]);
  await page.goto("/close-out");
  await expect(page).toHaveURL(/\/no-access|\/maintenance|\/driver/);
  await context.clearCookies({ name: PREVIEW_COOKIE });
});
