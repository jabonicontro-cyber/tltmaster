import { expect, test } from "@playwright/test";
import { addDays, todayIn } from "@/lib/dates";
import { asUser } from "./db";
import { expectToast, signIn, unique } from "./helpers";
import { USERS } from "./users";

// Costs, markup and profit (FIN1, owner decisions 2026-11-28). The owner enters a material cost and a markup; a quote
// fills cost + markup as the price; the office making a quote and a dispatcher entering an order get the same price
// with no cost or markup; the editor warns when a rate set before a cost increase is now below the markup; the Profit
// page groups loads; Today shows "Profit this week" to the owner only. Local stack only (fixtures through pg).

const TZ = "America/Chicago";

test("costs and markup fill a calculated price; only the owner sees what is behind it", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const tag = unique();
  const name = `Calc stone ${tag} (test)`;
  const today = todayIn(TZ);
  // A material without a price-list rate, so the calculated price fills (a price-list rate always comes first).
  const material = await asUser(USERS.owner.email, async (q) =>
    (await q("insert into public.materials (name, default_unit_code) values ($1, 'ton') returning id", [name])).rows[0].id as string);

  // The owner enters the cost (Settings → Material costs) and a markup for this material only (Settings → Markups).
  await signIn(page, "owner");
  await page.goto("/settings?tab=material-costs");
  await expect(page.getByRole("heading", { name: "Material costs" })).toBeVisible();
  const form = page.getByRole("form", { name: "Add a material cost" });
  await form.getByLabel("Material").selectOption({ label: name });
  await form.getByLabel("Cost per unit ($)").fill("10.00");
  await form.getByRole("button", { name: "Save cost" }).click();
  await expectToast(page, /Material cost saved/);
  await expect(page.getByRole("table", { name: "Material costs in effect today" }).getByRole("row").filter({ hasText: name })).toContainText("$10.00 / ton");

  await page.goto("/settings?tab=markups");
  const row = page.getByRole("list", { name: "Markups by material" }).getByRole("listitem").filter({ hasText: name });
  await row.getByLabel("Markup (%)").fill("25");
  await row.getByRole("button", { name: "Save" }).click();
  await expectToast(page, /Markup saved/);
  await expect(page.getByRole("list", { name: "Markup history" })).toContainText(`${name}: 25%`);

  // A new quote fills $12.50 (cost $10.00 + 25%), marked as calculated, with the cost behind it for the owner.
  await page.goto("/quotes/new");
  await page.getByRole("combobox", { name: "Customer" }).click();
  await page.keyboard.type("Lakeshore");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Add material" }).click();
  const line = page.getByRole("listitem", { name: "Line 1" });
  await line.getByLabel("Material").selectOption({ label: name });
  await line.getByLabel("Quantity").fill("20");
  await expect(line.getByLabel(/Rate/)).toHaveValue("12.50");
  await expect(line.getByTestId("calculated-price")).toHaveText("Calculated price: cost $10.00 for every pickup location + 25% markup");
  // Below the markup: the owner is told by how much; the line still saves.
  await line.getByLabel(/Rate/).fill("11.00");
  await expect(line.getByTestId("cost-warning")).toContainText("Below your markup: cost + markup is $12.50/ton; margin 9.1% (markup 25%).");
  await line.getByLabel(/Rate/).fill("9.00");
  await expect(line.getByTestId("cost-warning")).toContainText("Below cost: the material costs $10.00/ton");

  // The office (makes quotes, no Costs and profit): the same calculated price, no cost or markup, "price to be checked".
  const office = await browser.newPage();
  await signIn(office, "office");
  await office.goto("/quotes/new");
  await office.getByRole("combobox", { name: "Customer" }).click();
  await office.keyboard.type("Lakeshore");
  await office.keyboard.press("Enter");
  await office.getByRole("button", { name: "Add material" }).click();
  const oLine = office.getByRole("listitem", { name: "Line 1" });
  await oLine.getByLabel("Material").selectOption({ label: name });
  await expect(oLine.getByLabel(/Rate/)).toHaveValue("12.50");
  await expect(oLine.getByTestId("calculated-price")).toHaveText("Calculated price (cost + markup)");
  await expect(oLine.getByText(/\$10\.00|markup 25|25% markup/)).toHaveCount(0);
  await oLine.getByLabel(/Rate/).fill("11.00");
  await expect(oLine.getByTestId("price-to-check")).toBeVisible();
  await expect(oLine.getByTestId("cost-warning")).toHaveCount(0);
  // No Profit page and no cost settings for the office.
  await office.goto("/reports/profit");
  await expect(office).toHaveURL(/no-access/);
  await office.goto("/settings?tab=material-costs");
  await expect(office.getByRole("heading", { name: "Material costs" })).toHaveCount(0);
  await office.close();

  // A dispatcher entering a phoned-in order: the calculated price too, never the cost.
  const dispatcher = await browser.newPage();
  await signIn(dispatcher, "dispatcher");
  await dispatcher.goto("/orders/new");
  await dispatcher.getByRole("combobox", { name: "Customer" }).click();
  await dispatcher.keyboard.type("Lakeshore");
  await dispatcher.keyboard.press("Enter");
  await dispatcher.getByRole("button", { name: "Add material" }).click();
  const dLine = dispatcher.getByRole("listitem", { name: "Line 1" });
  await dLine.getByLabel("Material").selectOption({ label: name });
  await expect(dLine.getByLabel(/Rate/)).toHaveValue("12.50");
  await expect(dLine.getByTestId("calculated-price")).toHaveText("Calculated price (cost + markup)");
  await expect(dispatcher.getByText(/cost \$10\.00/)).toHaveCount(0);
  await dispatcher.goto("/reports/profit");
  await expect(dispatcher).toHaveURL(/no-access/);
  await dispatcher.close();

  // Cost increase: a quote priced 30 days ago at $11.00 when the cost was $8.00; the cost is $10.00 now. Editing it, the
  // owner sees by how much the cost went up and the margin now; nothing changes the rate.
  const quoteId = await asUser(USERS.owner.email, async (q) => {
    await q("select public.set_material_cost($1, null, 'ton', 800, $2, 'e2e: earlier cost')", [material, addDays(today, -60)]);
    const customer = (await q("select id from public.customers where name = 'Lakeshore Paving Co.' limit 1")).rows[0].id as string;
    const r = (await q("select public.save_quote_draft($1::jsonb) r", [JSON.stringify({
      customer_id: customer, site_line1: "1 Cost Rise Rd (test)", quote_date: addDays(today, -30), valid_until: today,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: material, description: name, unit_code: "ton", quantity: "20", unit_rate_cents: 1100, taxable: true }],
    })])).rows[0].r as { quote_id: string };
    return r.quote_id;
  });
  await page.goto(`/quotes/${quoteId}/edit`);
  const eLine = page.getByRole("listitem", { name: "Line 1" });
  await expect(eLine.getByLabel(/Rate/)).toHaveValue("11.00");
  await expect(eLine.getByTestId("cost-warning")).toHaveAttribute("data-kind", "cost_increase");
  await expect(eLine.getByTestId("cost-warning")).toContainText("Cost went up $2.00/ton since this rate was set; margin now 9.1% (markup 25%).");
});

test("the Profit page groups loads, Today shows profit this week to the owner only", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await signIn(page, "owner");
  await page.goto("/reports/profit?period=90");
  await expect(page.getByRole("heading", { level: 1, name: "Profit" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Profit totals" })).toBeVisible();
  const empty = await page.getByText("No delivered loads in this period").count();
  for (const [tab, table] of [["By customer", "Profit by customer"], ["By material", "Profit by material"], ["By truck", "Profit by truck"], ["By driver", "Profit by driver"], ["By week", "Profit by week"], ["Each load", "Profit per load"]] as const) {
    await page.getByRole("navigation", { name: "Group profit by" }).getByRole("link", { name: tab }).click();
    if (empty) await expect(page.getByText("No delivered loads in this period")).toBeVisible();
    else await expect(page.getByRole("table", { name: table }).getByRole("row").nth(1), tab).toBeVisible();
  }
  // Every figure says whether it is actual or estimated.
  if (!empty) {
    await expect(page.getByRole("columnheader", { name: /Revenue\s*actual/ })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: /Fuel\s*est\./ })).toBeVisible();
  }
  await page.goto("/today");
  await expect(page.getByText("Profit this week", { exact: true })).toBeVisible();

  const dispatcher = await browser.newPage();
  await signIn(dispatcher, "dispatcher");
  await dispatcher.goto("/today");
  await expect(dispatcher.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await expect(dispatcher.getByText("Profit this week", { exact: true })).toHaveCount(0);
  await dispatcher.close();
});
