import { expect, test } from "@playwright/test";
import pg from "pg";
import { asUser } from "./db";
import { expectToast, signIn, unique } from "./helpers";
import { USERS } from "./users";

// Closed days for dispatch (CD1, owner decisions 2026-11-28), end to end: the owner adds a closed day in Settings →
// Company over an order already scheduled on it; Settings lists that work and nothing is moved; the Command Center shows
// "Scheduled on a closed day"; the board says the day is closed and the date field says so; adding a load there is
// refused until the owner gives a reason, which keeps the day; the Command Center item then goes. Fictional data only.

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

const NAME = `Yard cleanup ${unique()}`;

test.afterEach(async () => {
  await sql("update public.closed_days set removed_at = now() where company_id = $1 and name like 'Yard cleanup %' and removed_at is null", [TOP_LINE]);
});

test("a closed day over scheduled work: listed, flagged, refused until kept with a reason", async ({ page }) => {
  test.setTimeout(240_000);
  // A day five to eight weeks out with no closure yet (other runs' closures are removed above).
  const day = (await sql<{ d: string }>(
    `select d::date::text d from generate_series(private.business_today($1) + 35, private.business_today($1) + 60, interval '1 day') d
      where extract(isodow from d) between 1 and 5
        and not exists (select 1 from public.closed_days c where c.company_id = $1 and c.day = d::date and c.removed_at is null)
      order by random() limit 1`, [TOP_LINE]))[0].d;
  const today = (await sql<{ d: string }>("select private.business_today($1)::text d", [TOP_LINE]))[0].d;
  const project = `Closed day e2e ${unique()}`;
  const order = await asUser(USERS.owner.email, async (q) => {
    const cust = await q("select id from public.customers where name = 'Prairie View Landscaping' and company_id = $1", [TOP_LINE]);
    const mats = await q("select id from public.materials where code = 'GRV-53' and company_id = $1", [TOP_LINE]);
    const r = await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      site_line1: "100 Test Site Rd (test)", customer_id: cust.rows[0].id, order_date: today,
      project_name: project,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mats.rows[0].id, description: "Gravel #53 limestone", unit_code: "ton", quantity: "20", unit_rate_cents: 1000 }],
    })]);
    const o = r.rows[0].r as { order_id: string; order_number: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
    await q("select public.update_order_schedule($1, null, $2::jsonb)", [o.order_id, JSON.stringify({ scheduled_start: day, scheduled_end: day })]);
    await q("select public.set_order_status($1, 'scheduled', '')", [o.order_id]);
    return o;
  });

  // Settings → Company → Closed days: add the day; the order already on it is listed, nothing is moved.
  await signIn(page, "owner");
  await page.goto("/settings?tab=company#closed-days");
  const section = page.getByRole("region", { name: "Closed days" });
  await expect(section.getByText("Common holidays")).toBeVisible();
  // The six main holidays start ticked (owner 2026-11-28); the others do not; nothing is added until Add is clicked.
  await expect(section.getByRole("checkbox", { name: /Christmas Day/ })).toBeChecked();
  await expect(section.getByRole("checkbox", { name: /Christmas Eve/ })).not.toBeChecked();
  // Filled once the form is interactive (a fill before hydration is lost).
  await expect(async () => {
    await section.getByLabel("Another closed day").fill(day);
    await section.getByLabel("Name").fill(NAME);
    await expect(section.getByRole("button", { name: "Add closed day", exact: true })).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await section.getByRole("button", { name: "Add closed day", exact: true }).click();
  await expectToast(page, /1 closed day added\. 1 order has work on it/);
  await expect(section.getByText(order.order_number)).toBeVisible();
  await expect(section.getByText("Nothing was moved or canceled, and no customer was told.")).toBeVisible();
  await expect(section.getByRole("list", { name: "Closed days coming up" }).getByText(NAME)).toBeVisible();
  await page.screenshot({ path: process.env.CD1_SHOTS ? `${process.env.CD1_SHOTS}/settings-closed-days.png` : undefined, fullPage: false });

  // The Command Center lists it.
  await page.goto("/command-center?kind=closed_day_work");
  await expect(page.getByText(`${order.order_number} (Prairie View Landscaping) is scheduled on ${NAME}`).first()).toBeVisible();

  // The board says the day is closed; the load's date field says so; adding the load asks for a reason.
  await page.goto(`/dispatch?date=${day}`);
  const banner = page.getByRole("status", { name: "Closed day" });
  await expect(banner).toContainText(`Closed: ${NAME}`);
  const card = page.locator("article, li, section").filter({ hasText: order.order_number }).filter({ has: page.getByRole("button", { name: /Add load/ }) }).first();
  await card.getByRole("button", { name: /Add load/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(`Closed: ${NAME}`)).toBeVisible();
  await dialog.getByRole("button", { name: "Add load" }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: /^.*Closed: / })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Schedule anyway" })).toBeDisabled();
  await dialog.getByLabel("Reason for working on the closed day").fill("Customer pour that cannot move (e2e)");
  await page.screenshot({ path: process.env.CD1_SHOTS ? `${process.env.CD1_SHOTS}/dispatch-closed-day-reason.png` : undefined });
  await dialog.getByRole("button", { name: "Schedule anyway" }).click();
  await expectToast(page, "Load 1 added.");

  // Kept: the decision is in the order's history and the Command Center item is gone.
  const kept = await sql<{ reason: string }>("select reason from public.closed_day_keeps where order_id = $1 and day = $2", [order.order_id, day]);
  expect(kept).toEqual([{ reason: "Customer pour that cannot move (e2e)" }]);
  await page.goto("/command-center?kind=closed_day_work");
  await expect(page.getByText(`${order.order_number} (Prairie View Landscaping) is scheduled on ${NAME}`)).toHaveCount(0);
});

test("a dispatcher cannot keep a closed day and is told who can", async ({ page }) => {
  test.setTimeout(180_000);
  const day = (await sql<{ d: string }>(
    `select d::date::text d from generate_series(private.business_today($1) + 61, private.business_today($1) + 90, interval '1 day') d
      where extract(isodow from d) between 1 and 5
        and not exists (select 1 from public.closed_days c where c.company_id = $1 and c.day = d::date and c.removed_at is null)
      order by random() limit 1`, [TOP_LINE]))[0].d;
  const today = (await sql<{ d: string }>("select private.business_today($1)::text d", [TOP_LINE]))[0].d;
  await asUser(USERS.owner.email, (q) => q("select public.closed_days_add($1::jsonb, null)", [JSON.stringify([{ day, name: NAME }])]));
  const order = await asUser(USERS.owner.email, async (q) => {
    const cust = await q("select id from public.customers where name = 'Prairie View Landscaping' and company_id = $1", [TOP_LINE]);
    const mats = await q("select id from public.materials where code = 'GRV-53' and company_id = $1", [TOP_LINE]);
    const r = await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      site_line1: "100 Test Site Rd (test)", customer_id: cust.rows[0].id, order_date: today,
      project_name: `Closed day e2e ${unique()}`,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mats.rows[0].id, description: "Gravel #53 limestone", unit_code: "ton", quantity: "20", unit_rate_cents: 1000 }],
    })]);
    const o = r.rows[0].r as { order_id: string; order_number: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
    return o;
  });
  await signIn(page, "dispatcher");
  await page.goto(`/orders/${order.order_id}`);
  await page.getByRole("button", { name: /Mark scheduled|Schedule/ }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Delivery date").fill(day);
  await expect(dialog.getByText(`Closed: ${NAME}`)).toBeVisible();
  await dialog.getByRole("button", { name: /Save/ }).click();
  await expect(dialog.getByText(/People with the .* can still schedule it, with a reason\./)).toBeVisible();
  await expect(dialog.getByLabel("Reason for working on the closed day")).toHaveCount(0);
  expect((await sql<{ s: string | null }>("select scheduled_start::text s from public.orders where id = $1", [order.order_id]))[0].s).toBeNull();
});
