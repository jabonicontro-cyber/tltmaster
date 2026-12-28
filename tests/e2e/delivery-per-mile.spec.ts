import { expect, test, type Page } from "@playwright/test";
import { deliveredOrder, setUpDelivery, turnOffDelivery } from "./delivery-fixture";
import { expectToast, signIn, unique } from "./helpers";

// Delivery per mile from the base (DLV1): the office adds a town with its miles from the base in Settings → Delivery
// towns and miles, puts a job site in it, and the order's billing page shows "Delivery: 18 mi one way × $4.00 = $72.00
// per load"; billing adds it to the order. An order whose miles are unknown says "Miles missing" and charges nothing.
// The charge item is turned off again afterwards, so other specs never see the delivery card.

async function openBilling(page: Page, orderId: string) {
  await page.goto(`/billing/orders/${orderId}`);
  await expect(page.getByTestId("delivery-line")).toBeVisible();
}

test("the office adds a town with its miles, and the order's billing page charges delivery per load", async ({ page }) => {
  test.slow();
  const tag = unique();
  const town = `Millbrook ${tag} (e2e)`;
  const site = await deliveredOrder(`Delivery site ${tag}`);
  const noSite = await deliveredOrder(null);
  await setUpDelivery();
  try {
    await signIn(page, "office");

    // Settings → Delivery towns and miles: add a town with 18 miles one way from the main base.
    await page.goto("/settings?tab=towns");
    await expect(page.getByRole("heading", { name: "Delivery towns and miles" })).toBeVisible();
    await expect(page.getByText("$4.00 per mile")).toBeVisible();
    await page.getByRole("button", { name: "Add a town" }).first().click();
    const form = page.getByRole("form", { name: "Add a town" });
    await form.getByLabel("Town").fill(town);
    await form.getByLabel("State").fill("IN");
    await form.getByLabel(/^Miles from /).first().fill("18");
    await form.getByRole("button", { name: "Add town" }).click();
    await expectToast(page, `${town} added.`);
    const row = page.getByRole("table", { name: "Towns and miles from each base" }).getByRole("row").filter({ hasText: town });
    await expect(row).toContainText("18 mi");

    // Put the order's job site in the town.
    await page.getByLabel("Find a job site").fill(site.siteLabel!);
    await page.getByLabel(`Town for ${site.siteLabel}`).selectOption({ label: `${town}, IN` });
    await expectToast(page, "Town saved for the job site.");

    // The billing page shows the delivery in plain words and billing adds it.
    await openBilling(page, site.orderId);
    await expect(page.getByTestId("delivery-line")).toHaveText("Delivery: 18 mi one way × $4.00 = $72.00 per load");
    await expect(page.getByText(/Miles from the town list \(Millbrook/)).toBeVisible();
    await expect(page.getByText("1 delivered load not charged yet:")).toBeVisible();
    await page.getByRole("button", { name: "Add delivery to the order" }).click();
    await expectToast(page, "Delivery added to the order: $72.00.");
    await expect(page.getByRole("table", { name: "Order lines" }).getByText(/Delivery: 18 mi one way × 1 load/)).toBeVisible();
    await expect(page.getByRole("table", { name: "Invoice draft" }).getByText(/Delivery: 18 mi one way × 1 load/)).toBeVisible();
    await expect(page.getByText("Added to the order", { exact: true })).toBeVisible();

    // No saved job site and no typed miles: "Miles missing", nothing to add, and the next step.
    await openBilling(page, noSite.orderId);
    await expect(page.getByTestId("delivery-line")).toHaveText("Delivery: Miles missing");
    await expect(page.getByText("No delivery charge yet: the miles are missing.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add delivery to the order" })).toHaveCount(0);
    // Typing the miles for the order fixes it.
    await page.getByLabel("One-way miles from the base").fill("7.5");
    await page.getByRole("button", { name: "Save miles" }).click();
    await expectToast(page, "Saved: 7.5 miles one way for this order.");
    await expect(page.getByTestId("delivery-line")).toHaveText("Delivery: 7.5 mi one way × $4.00 = $30.00 per load");
  } finally {
    await turnOffDelivery();
  }
});
