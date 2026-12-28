import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { asUser } from "./db";
import { expectToast, signIn, unique } from "./helpers";
import { USERS } from "./users";

// Scan a parts invoice (PINV1, migration 20261120027640). A mechanic (maintenance.manage, no costs) types an invoice
// with a photo: parts go into stock and onto a truck, no price is shown or asked, and the invoice waits on Invoices to
// price-check. The owner (costs) sees the photo, confirms the prices, and the invoice is done. The owner then scans an
// invoice whose reading is mocked (the AI capability is off without evaluation evidence; nothing reaches a model here):
// the read lines and prices fill the review, a line goes to a work order, and the saved invoice is complete. A mechanic
// opening it sees the lines and where they went, never the prices or the photo.

const PHOTO = join(process.cwd(), "tests/fixtures/ai-parts-invoices/printed-invoice.png");

async function openTyped(page: Page, withPhoto: boolean) {
  await page.goto("/maintenance/parts/scan");
  await expect(page.getByRole("heading", { name: "Add the parts from a supplier's invoice" })).toBeVisible();
  if (withPhoto) await page.getByLabel("Choose a photo of the invoice").setInputFiles(PHOTO);
  else await page.getByRole("button", { name: "Type it in instead" }).click();
  await expect(page.getByTestId("invoice-review")).toBeVisible();
}

test("a mechanic enters an invoice without prices; the owner checks the prices", async ({ page }) => {
  test.slow();
  const id = unique();
  const supplier = `Northgate Parts ${id}`;
  const unit = `PI-${id}`.slice(0, 20);
  await asUser(USERS.owner.email, (q) => q("insert into public.trucks (unit_number, truck_type) values ($1, 'tri_axle_dump')", [unit]));

  await signIn(page, "mechanic");
  await page.goto("/maintenance/parts");
  await page.getByRole("link", { name: "Scan invoice" }).click();
  await openTyped(page, true);
  // Photo reading is off here (no evaluation evidence), so the lines are typed; the photo is still kept.
  await expect(page.getByText("Type the lines")).toBeVisible();
  await expect(page.getByLabel(/Price each/)).toHaveCount(0);

  await page.getByRole("button", { name: "Save to parts" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Check the fields marked below." })).toBeVisible();
  await expect(page.getByText("Enter who the invoice is from.")).toBeVisible();

  await page.getByLabel(/Who the invoice is from/).fill(supplier);
  await page.getByLabel("Invoice number").fill(`NP-${id}`);
  const first = page.getByRole("listitem", { name: "Line 1" });
  await first.getByLabel(/New part's name/).fill(`Oil filter ${id}`);
  await first.getByLabel(/Part number/).fill(`OF-${id}`);
  await first.getByLabel(/How many/).fill("6");
  await page.getByRole("button", { name: "Add a line" }).click();
  const second = page.getByRole("listitem", { name: "Line 2" });
  await second.getByLabel(/New part's name/).fill(`Bulb ${id}`);
  await second.getByLabel(/How many/).fill("2");
  await second.getByText("Used on a truck").click();
  await expect(second.getByText(/cannot be put back into stock later/)).toBeVisible();
  await second.getByLabel(/Which truck/).selectOption({ label: unit });
  await page.getByRole("button", { name: "Save to parts" }).click();
  await expectToast(page, "2 lines saved to parts. The prices wait for a price check.");
  await expect(page.getByRole("status").filter({ hasText: "Saved to parts" })).toBeVisible();
  await expect(page.getByText("The photo is kept with the invoice for the price check.")).toBeVisible();

  // The same invoice again is refused, in plain words.
  await page.getByRole("button", { name: "Scan another invoice" }).click();
  await openTyped(page, false);
  await page.getByLabel(/Who the invoice is from/).fill(supplier);
  await page.getByLabel("Invoice number").fill(`NP-${id}`);
  await page.getByRole("listitem", { name: "Line 1" }).getByLabel(/New part's name/).fill(`Oil filter ${id}`);
  await page.getByRole("listitem", { name: "Line 1" }).getByLabel(/How many/).fill("1");
  await page.getByRole("button", { name: "Save to parts" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /was already entered/ })).toBeVisible();

  // Stock went up for the stock line only; the mechanic sees no prices on the invoice.
  await page.goto("/maintenance/parts");
  await expect(page.getByRole("table", { name: "Parts" }).getByRole("row").filter({ hasText: `Oil filter ${id}` })).toContainText("6 each");
  await page.goto("/maintenance/parts/invoices");
  await expect(page.getByRole("table", { name: "Invoices to price-check" })).toHaveCount(0);
  await page.getByRole("link", { name: supplier }).click();
  await expect(page.getByText("The parts are in. Someone who handles costs checks the prices.")).toBeVisible();
  await expect(page.getByRole("table", { name: "Invoice lines" })).toContainText(`Used on truck ${unit}`);
  await expect(page.getByRole("columnheader", { name: "Price each" })).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Photo of the invoice" })).toHaveCount(0);

  // The owner checks the prices against the photo.
  await page.context().clearCookies();
  await signIn(page, "owner");
  await page.goto("/maintenance/parts");
  await expect(page.getByText(/wait(s)? for a price check/)).toBeVisible();
  await page.goto("/maintenance/parts/invoices");
  const waiting = page.getByRole("table", { name: "Invoices to price-check" }).getByRole("row").filter({ hasText: supplier });
  await waiting.getByRole("link", { name: "Check prices" }).click();
  const check = page.getByTestId("price-check");
  await expect(check.getByRole("img", { name: "Photo of the invoice" })).toBeVisible();
  await check.getByRole("button", { name: "Confirm prices" }).click();
  await expect(check.getByText("Enter the price each (0 when it was free).").first()).toBeVisible();
  await check.getByLabel("Price each for line 1").fill("18.95");
  await check.getByLabel("Price each for line 2").fill("4.75");
  await check.getByLabel("Sales tax ($)").fill("1.00");
  await check.getByLabel("Invoice total ($)").fill("125.20");
  await expect(check.getByTestId("price-sum")).toContainText("The lines and tax add up to $124.20, not the $125.20 total.");
  await check.getByLabel("Invoice total ($)").fill("124.20");
  await check.getByRole("button", { name: "Confirm prices" }).click();
  await expectToast(page, "Prices saved. This invoice is done.");
  await expect(page.getByRole("table", { name: "Invoice lines" })).toContainText("$18.95");
  await expect(page.getByText("Priced", { exact: true })).toBeVisible();
  await expect(page.getByText(/Prices checked by/)).toBeVisible();
});

test("the owner scans an invoice with a reading and sends a line to a work order; mechanics never see its prices", async ({ page }) => {
  test.slow();
  const id = unique();
  const supplier = `Read Parts ${id}`;
  const wo = await asUser(USERS.owner.email, async (q) => {
    const truck = (await q("insert into public.trucks (unit_number, truck_type) values ($1, 'tri_axle_dump') returning id", [`PR-${id}`.slice(0, 20)])).rows[0].id as string;
    return (await q("select public.maintenance_create_work_order($1::jsonb) r", [JSON.stringify({ truck_id: truck, title: `Brakes (e2e ${id})`, category: "repair" })])).rows[0].r as { id: string; number: string };
  });
  // A mocked reading: the AI capability is off until it has evaluation evidence, and tests never call a model.
  await page.route("**/maintenance/parts/scan/read", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ready: true, simulated: false } });
    return route.fulfill({ json: {
      ai: "read", simulated: false,
      reading: { supplier, invoice_number: `RP-${id}`, invoice_date: "2026-09-21", lines: [
        { line: 0, part_number: `BK-${id}`, description: "Brake shoe kit", quantity: 1 },
        { line: 1, part_number: `CL-${id}`, description: "Clamp", quantity: 4 },
      ] },
      prices: { lines: [{ line: 0, unit_cost_cents: 8900, line_total_cents: 8900 }, { line: 1, unit_cost_cents: 250, line_total_cents: 1000 }], tax_cents: 700, total_cents: 10600 },
    } });
  });

  await signIn(page, "owner");
  await page.goto("/maintenance/parts/scan");
  await page.getByLabel("Choose a photo of the invoice").setInputFiles(PHOTO);
  const review = page.getByTestId("invoice-review");
  await expect(review.getByText("Read from the photo by AI")).toBeVisible();
  await expect(page.getByLabel(/Who the invoice is from/)).toHaveValue(supplier);
  const first = page.getByRole("listitem", { name: "Line 1" });
  await expect(first.getByText("Read from photo")).toBeVisible();
  await expect(first.getByLabel(/New part's name/)).toHaveValue("Brake shoe kit");
  await expect(first.getByLabel(/Price each/)).toHaveValue("89.00");
  await first.getByText("For a work order").click();
  await first.getByLabel(/Which work order/).selectOption(wo.id);
  await page.getByRole("button", { name: "Save to parts" }).click();
  await expectToast(page, "2 lines saved to parts, with prices.");
  await expect(page.getByText(/The prices are saved too/)).toBeVisible();
  await expect(page.getByText("The photo is kept with the invoice.")).toBeVisible();
  await page.getByRole("link", { name: "See the invoice" }).click();
  await expect(page.getByRole("table", { name: "Invoice lines" })).toContainText(`For work order ${wo.number}`);
  await expect(page.getByRole("table", { name: "Invoice lines" })).toContainText("$89.00");
  await expect(page.getByText("$106.00")).toBeVisible();
  const invoiceUrl = page.url();

  // The work order carries the part and its cost.
  await page.goto(`/maintenance/work-orders/${wo.id}?tab=parts`);
  await expect(page.getByRole("list", { name: "Parts used" })).toContainText("Brake shoe kit");

  // A mechanic sees the lines, not the prices or the photo; the photo address refuses them.
  await page.context().clearCookies();
  await signIn(page, "mechanic");
  await page.goto(invoiceUrl);
  await expect(page.getByRole("table", { name: "Invoice lines" })).toContainText("Brake shoe kit");
  await expect(page.getByText("$89.00")).toHaveCount(0);
  await expect(page.getByText("$106.00")).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Photo of the invoice" })).toHaveCount(0);
  const photo = await page.request.get(`${invoiceUrl}/photo`, { maxRedirects: 0 });
  expect(photo.status()).toBe(403);
});
