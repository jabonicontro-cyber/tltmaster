// Repeat an order and standing jobs (RO1, owner decisions 2026-11-28; migration 20261120025100), in the browser:
//   * Repeat this order → a new draft for the chosen day, no PO, the old rate kept and "Price to be checked";
//   * Make this a standing job → next week's drafts prepared → "Standing jobs to confirm" on the Command Center →
//     confirmed (and one day skipped) through the normal order path;
//   * dispatcher and mechanic as for orders. Local stack only (fixtures through the app's own database functions).
import { expect, test, type Page } from "@playwright/test";
import { asUser } from "./db";
import { expectToast, signIn, unique } from "./helpers";
import { USERS } from "./users";

type Q = Parameters<Parameters<typeof asUser>[1]>[0];

/** The company's today, in its own time zone. */
async function today(q: Q): Promise<string> {
  return (await q("select (now() at time zone coalesce(timezone, 'America/Chicago'))::date::text d from public.company_settings limit 1")).rows[0].d as string;
}

/** A fresh customer (never on credit hold) and a confirmed order for it with the PO set and gravel at a rate off the price list. */
async function sourceOrder(tag: string) {
  return asUser(USERS.owner.email, async (q) => {
    const customer = (await q("insert into public.customers (name) values ($1) returning id", [`Repeat Customer ${tag}`])).rows[0].id as string;
    // Gravel #53 has a standard price-list rate (10.00 a ton for a customer without its own list).
    const mat = (await q("select id, default_unit_code unit from public.materials where code = 'GRV-53'")).rows[0] as { id: string; unit: string };
    const rate = 4321; // an odd rate no price list has: the owner set it off the list
    const o = (await q("select public.save_order_draft($1::jsonb) r", [JSON.stringify({
      customer_id: customer, site_label: `Repeat pad ${tag}`, site_line1: "40 Repeat Road", site_city: "Springfield", project_name: `Repeat project ${tag}`,
      customer_po: `PO-E2E-${tag}`, job_instructions: "Back in from the north gate.",
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mat.id, description: "Base stone (repeat test)", unit_code: mat.unit, quantity: "30", unit_rate_cents: rate, taxable: false }],
    })])).rows[0].r as { order_id: string; order_number: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
    return { id: o.order_id, number: o.order_number, rate, today: await today(q) };
  });
}

const draftOf = (orderNumber: string, page: Page) => page.getByRole("listitem", { name: orderNumber });

test("repeat an order: a new draft for the chosen day, no PO, the old rate kept and the price check shown", async ({ page }) => {
  const tag = unique();
  const src = await sourceOrder(tag);
  // A daily time window on the order copied (owner walkthrough 2026-11-30: the repeat dropped it).
  await asUser(USERS.owner.email, (q) => q("select public.update_order_schedule($1, null, $2::jsonb)", [src.id, JSON.stringify({ window_start: "07:30", window_end: "14:00" })]));
  await signIn(page, "office");
  await page.goto(`/orders/${src.id}`);
  await page.getByRole("button", { name: "Repeat this order" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/PO is left empty/)).toBeVisible();
  const day = new Date(`${src.today}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 2);
  await dialog.getByLabel("Delivery day 1").fill(day.toISOString().slice(0, 10));
  await dialog.getByRole("button", { name: "Make the draft" }).click();
  await expectToast(page, /Draft ORD-\d+ made/);
  await page.waitForURL((u) => /\/orders\/[0-9a-f-]{36}$/.test(u.pathname) && !u.pathname.endsWith(src.id));
  await expect(page.getByText("Draft: not confirmed yet")).toBeVisible();
  await expect(page.getByText(`Repeated from ${src.number}`, { exact: true })).toBeVisible();
  await expect(page.getByText("Price to be checked", { exact: true })).toBeVisible();
  await expect(page.getByText(new RegExp(`keeps the rates of ${src.number}`)).first()).toBeVisible();
  await expect(page.getByText(`PO-E2E-${tag}`)).toHaveCount(0);
  await expect(page.getByText("Back in from the north gate.").first()).toBeVisible();
  const newId = page.url().split("/").pop()!;
  const row = await asUser(USERS.office.email, async (q) => (await q("select status::text, customer_po, requested_date::text d, repeated_from_order_id, window_start::text ws, window_end::text we from public.orders where id = $1", [newId])).rows[0]);
  expect(row).toEqual({ status: "draft", customer_po: "", d: day.toISOString().slice(0, 10), repeated_from_order_id: src.id, ws: "07:30:00", we: "14:00:00" });
});

test("standing job: set up from an order, next week's drafts prepared, confirmed from the Command Center item, one day skipped", async ({ page }) => {
  test.setTimeout(180_000);
  const tag = unique();
  const src = await sourceOrder(tag);
  await signIn(page, "office");
  await page.goto(`/orders/${src.id}`);
  await page.getByRole("link", { name: "Make this a standing job" }).click();
  await expect(page.getByRole("heading", { name: "New standing job" })).toBeVisible();
  await expect(page.getByText(src.number).first()).toBeVisible();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(`Weekly stone ${tag}`);
  for (const d of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) {
    const box = page.getByRole("checkbox", { name: d, exact: true });
    if (!(await box.isChecked())) await box.check({ force: true });
  }
  await page.getByLabel("Loads a day").fill("2");
  await page.getByLabel("First load at").fill("07:00");
  await expect(page.getByText("Each day's draft says: 2 loads a day, first at 7:00 AM.")).toBeVisible();
  await page.getByRole("button", { name: "Save standing job" }).click();
  await expectToast(page, /Standing job saved\. \d+ draft orders? prepared to confirm\./);
  await page.waitForURL(/\/orders\/standing$/);
  await expect(page.getByRole("link", { name: `Weekly stone ${tag}` })).toBeVisible();

  const drafts = await asUser(USERS.office.email, async (q) =>
    (await q("select o.id, o.order_number, o.status::text from public.orders o join public.standing_jobs j on j.id = o.standing_job_id where j.name = $1 order by o.standing_job_date", [`Weekly stone ${tag}`])).rows as Array<{ id: string; order_number: string; status: string }>);
  expect(drafts.length).toBeGreaterThanOrEqual(1);
  expect(drafts.every((d) => d.status === "draft")).toBe(true);
  // Nothing on the dispatch board's waiting list before confirmation (dispatch lists confirmed orders only).
  await page.goto("/command-center");
  await page.getByRole("link", { name: /Standing jobs to confirm/ }).first().click();
  await page.waitForURL(/\/orders\/standing\/confirm$/);
  const first = draftOf(drafts[0].order_number, page);
  await expect(first).toContainText(`Weekly stone ${tag}`);
  await expect(first.getByText("Price to be checked")).toBeVisible();
  await first.getByRole("button", { name: "Confirm", exact: true }).click();
  // Confirming schedules it on its day with the pattern's loads (dispatcher walkthrough 2026-11-29).
  await expectToast(page, new RegExp(`${drafts[0].order_number} confirmed and scheduled for .+ with 2 loads\\. Assign trucks on the board\\.`));
  await expect(draftOf(drafts[0].order_number, page)).toHaveCount(0);
  if (drafts.length > 1) {
    await draftOf(drafts[1].order_number, page).getByRole("button", { name: "Skip this day" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Skip this day" }).click();
    await expectToast(page, /Day skipped/);
  }
  const after = await asUser(USERS.office.email, async (q) =>
    (await q("select o.status::text from public.orders o where o.id = any($1::uuid[]) order by o.standing_job_date", [drafts.slice(0, 2).map((d) => d.id)])).rows.map((r) => r.status));
  expect(after).toEqual(drafts.length > 1 ? ["scheduled", "canceled"] : ["scheduled"]);
  const loads = await asUser(USERS.office.email, async (q) =>
    (await q("select l.start_time::text st from public.order_loads l join public.orders o on o.id = l.order_id where o.id = $1 and l.status = 'planned' and l.load_date = o.standing_job_date", [drafts[0].id])).rows.map((r) => r.st));
  expect(loads).toEqual(["07:00:00", "07:00:00"]);

  // Leave the shared test company as it was: the confirmed order is canceled (it would wait in Needs scheduling for
  // other specs) and the pattern is paused, so later runs prepare nothing from it.
  await asUser(USERS.office.email, async (q) => {
    await q("select public.set_order_status($1, 'canceled', 'e2e cleanup')", [drafts[0].id]);
    const j = (await q("select id, edit_seq, name, source_order_id, weekdays, job_type, loads_per_day, start_times::text[] st, start_date::text sd from public.standing_jobs where name = $1", [`Weekly stone ${tag}`])).rows[0];
    await q("select public.save_standing_job($1::jsonb)", [JSON.stringify({ id: j.id, expected_edit_seq: j.edit_seq, name: j.name, source_order_id: j.source_order_id, weekdays: j.weekdays, job_type: j.job_type, loads_per_day: j.loads_per_day, start_times: j.st.map((t: string) => t.slice(0, 5)), start_date: j.sd, paused: true })]);
  });
});

test("dispatcher repeats and sets up standing jobs like orders; a mechanic cannot open them", async ({ page, browser }) => {
  const tag = unique();
  const src = await sourceOrder(tag);
  await signIn(page, "dispatcher");
  await page.goto(`/orders/${src.id}`);
  await page.getByRole("button", { name: "Repeat this order" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Make the draft" }).click();
  await expectToast(page, /Draft ORD-\d+ made/);
  await expect(page.getByText("Price to be checked", { exact: true })).toBeVisible();
  // The dispatcher cannot confirm a price (that is the office's), and may confirm their own new draft.
  await expect(page.getByRole("button", { name: "Confirm price" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Confirm order" })).toBeVisible();
  await page.goto("/orders/standing");
  await expect(page.getByRole("heading", { name: "Standing jobs" })).toBeVisible();
  await expect(page.getByRole("link", { name: "New standing job" }).first()).toBeVisible();

  const mech = await browser.newPage();
  await signIn(mech, "mechanic");
  await mech.goto("/orders/standing");
  await mech.waitForURL(/no-access|\/maintenance|\/command-center/);
  await expect(mech.getByRole("heading", { name: "Standing jobs" })).toHaveCount(0);
  await mech.close();
});
