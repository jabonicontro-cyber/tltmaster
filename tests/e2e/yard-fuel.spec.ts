// Yard fuel tanks (FUEL3, owner decisions 2026-11-28), end to end: the owner records a tank reading and a supplier
// delivery (the tank's average cost); the driver taps "Filled from yard tank" on My Day; the fill is charged to the
// truck at the tank's average cost (the owner sees dollars, a dispatcher only gallons); a second reading shows the gap;
// over the company's threshold it goes to Fuel to check, where the owner marks it OK with a note. Fictional records only.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { asUser } from "./db";
import { driverFixture } from "./driver-fixture";
import { expectToast, signIn, unique } from "./helpers";
import { USERS } from "./users";

/** Chooses the tank in a form when the company has more than one (a single tank has no choice to make). */
async function pickTank(form: Locator, name: string) {
  const select = form.getByLabel("Tank", { exact: true });
  if (await select.count()) await select.selectOption({ label: name });
}

async function reading(page: Page, tank: string, gallons: string) {
  const form = page.getByRole("form", { name: "Record a tank reading" });
  await pickTank(form, tank);
  await form.getByLabel("Gallons", { exact: true }).fill(gallons);
  await form.getByRole("button", { name: "Save reading" }).click();
  await expectToast(page, /Reading saved/);
}

test("a delivery prices the tank, the driver's fill is charged to the truck, and a tank gap goes to Fuel to check", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const tag = unique();
  const tank = `Yard diesel ${tag} (test)`;
  const fx = await driverFixture();
  await asUser(USERS.owner.email, (q) => q("select public.yard_fuel_tank_save($1::jsonb)", [JSON.stringify({ name: tank, fuel_type: "diesel", capacity_gallons: 4000 })]));

  // The owner: a first reading, then a delivery at $3.000 a gallon.
  await signIn(page, "owner");
  await page.goto("/fleet/yard-fuel");
  await expect(page.getByRole("heading", { name: "Weekly tank check" })).toBeVisible();
  await reading(page, tank, "100");
  const del = page.getByRole("form", { name: "Record a delivery" });
  await pickTank(del, tank);
  await del.getByLabel("Gallons delivered").fill("1000");
  await del.getByLabel("Price per gallon ($)").fill("3.000");
  await del.getByLabel("Supplier").fill("Sample Fuel Supply (test)");
  await del.getByRole("button", { name: "Record delivery" }).click();
  await expectToast(page, "Delivery recorded.");
  await expect(page.getByTestId("yard-tank").filter({ hasText: tank }).getByTestId("tank-avg")).toHaveText("$3.000 per gallon");
  await expect(page.getByTestId("yard-delivery").filter({ hasText: tank }).first()).toContainText("$3,000.00");

  // The driver on My Day: Filled from yard tank, their truck today chosen, gallons from the pump.
  const driver = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await signIn(driver, "driver");
  await driver.goto("/driver");
  const yard = driver.getByTestId("yard-fuel");
  await yard.getByRole("button", { name: "Filled from yard tank" }).click();
  const form = yard.getByRole("form", { name: "Filled from yard tank" });
  const choice = form.getByRole("radio", { name: tank });
  if (await choice.count()) await choice.check();
  const truck = form.getByRole("radio", { name: new RegExp(`Truck ${fx.myTruck}`) });
  if (await truck.count()) await expect(truck).toBeChecked();
  await form.getByLabel("Gallons on the pump display").fill("82.4");
  await form.getByRole("button", { name: "Save fill" }).click();
  await expectToast(driver, new RegExp(`Fill recorded: 82\\.4 gal into truck ${fx.myTruck} from ${tank.replace(/[()]/g, "\\$&")}`));
  // My Day refreshes after the save (slow on the dev server's first render of the page).
  await expect(yard.getByRole("list", { name: "Your yard fills today" })).toContainText(`82.4 gal into truck ${fx.myTruck}`, { timeout: 60_000 });
  // No prices anywhere on the driver's screen.
  await expect(yard.getByText(/\$\d/)).toHaveCount(0);
  await driver.close();

  // The owner sees the fill charged at the tank's average cost: 82.4 gal x $3.000 = $247.20.
  await page.reload();
  const fill = page.getByTestId("yard-fill").filter({ hasText: `Truck ${fx.myTruck}` }).first();
  await expect(fill).toContainText("82.4 gal");
  await expect(fill.getByTestId("fill-cost")).toHaveText("$247.20");
  await expect(fill).toContainText("(My Day)");

  // A dispatcher: gallons, never dollars, and no Fuel to check.
  const dispatch = await browser.newPage();
  await signIn(dispatch, "dispatcher");
  await dispatch.goto("/fleet/yard-fuel");
  await expect(dispatch.getByTestId("yard-fill").filter({ hasText: `Truck ${fx.myTruck}` }).first()).toContainText("82.4 gal");
  await expect(dispatch.getByTestId("fill-cost")).toHaveCount(0);
  await expect(dispatch.getByTestId("tank-avg")).toHaveCount(0);
  await expect(dispatch.getByRole("heading", { name: "Fuel to check" })).toHaveCount(0);
  await expect(dispatch.getByRole("form", { name: "Record a delivery" })).toHaveCount(0);
  await dispatch.close();

  // The weekly check: expected 100 + 1,000 - 82.4 = 1,017.6; the tank reads 900, 117.6 gal less than the records.
  await reading(page, tank, "900");
  const row = page.getByTestId("tank-check-row").filter({ hasText: tank }).first();
  await expect(row).toContainText("1,017.6 gal");
  await expect(row).toContainText("−117.6 gal");
  // With a 50-gallon threshold it goes to Fuel to check, with the reason in plain words.
  const threshold = page.getByRole("form", { name: "Tank check threshold" });
  await threshold.getByLabel(/more than \(gallons\)/).fill("50");
  await threshold.getByRole("button", { name: "Save" }).click();
  await expectToast(page, /Gaps over 50 gal now go to Fuel to check/);
  const item = page.getByTestId("fuel-to-check-item").filter({ hasText: tank }).first();
  await expect(item).toContainText("117.6 gal less than the records");
  await expect(item).toContainText("To check");
  await expect(item).not.toContainText(/driver/i);
  await item.getByPlaceholder(/Note/).fill("Pump meter reset on Monday (test)");
  await item.getByRole("button", { name: "Mark OK" }).click();
  await expectToast(page, "Marked OK.");
  await expect(page.getByTestId("fuel-to-check-item").filter({ hasText: tank }).first()).toContainText("OK");
  await expect(page.getByTestId("fuel-to-check-item").filter({ hasText: tank }).first()).toContainText("Pump meter reset on Monday (test)");
  // Leave the shared test company as it was: no threshold, the tank no longer in use.
  await asUser(USERS.owner.email, async (q) => {
    await q("select public.yard_fuel_set_gap_threshold(null)");
    const id = (await q("select id from public.yard_fuel_tanks where name = $1", [tank])).rows[0].id as string;
    await q("select public.yard_fuel_tank_save($1::jsonb)", [JSON.stringify({ id, name: tank, fuel_type: "diesel", capacity_gallons: 4000, active: false })]);
  });
});

// Driver walkthrough 2026-11-29: a fill saved without signal kept saying "not sent yet" after the phone had sent it; the
// gallons box showed "84.6" as if already filled in; the card did not say which button is for which fuel.
test("a fill saved without signal says it was sent once the phone sends it", async ({ browser }) => {
  test.setTimeout(180_000);
  const tank = `Yard offline ${unique()} (test)`;
  const fx = await driverFixture();
  await asUser(USERS.owner.email, (q) => q("select public.yard_fuel_tank_save($1::jsonb)", [JSON.stringify({ name: tank, fuel_type: "diesel", capacity_gallons: 4000 })]));
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const driver = await ctx.newPage();
    await signIn(driver, "driver");
    await driver.goto("/driver");
    await expect(driver.getByText("for the company's tank and Record fuel for a station receipt")).toBeVisible({ timeout: 30_000 });
    const yard = driver.getByTestId("yard-fuel");
    await yard.getByRole("button", { name: "Filled from yard tank" }).click();
    const form = yard.getByRole("form", { name: "Filled from yard tank" });
    const choice = form.getByRole("radio", { name: tank });
    if (await choice.count()) await choice.check();
    const truck = form.getByRole("radio", { name: new RegExp(`Truck ${fx.myTruck}`) });
    if (await truck.count()) await expect(truck).toBeChecked();
    const gallons = form.getByLabel("Gallons on the pump display");
    expect(await gallons.getAttribute("placeholder")).toBeNull();
    await ctx.setOffline(true);
    await gallons.fill("40.5");
    await form.getByRole("button", { name: "Save fill" }).click();
    await expect(form.getByTestId("yard-fill-queued")).toContainText("not sent yet");
    await ctx.setOffline(false);
    await driver.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(form.getByTestId("yard-fill-sent")).toContainText("Sent to the office", { timeout: 45_000 });
    await expect(form.getByTestId("yard-fill-queued")).toHaveCount(0);
  } finally {
    await ctx.close();
    await asUser(USERS.owner.email, async (q) => {
      const id = (await q("select id from public.yard_fuel_tanks where name = $1", [tank])).rows[0].id as string;
      await q("select public.yard_fuel_tank_save($1::jsonb)", [JSON.stringify({ id, name: tank, fuel_type: "diesel", capacity_gallons: 4000, active: false })]);
    });
  }
});
