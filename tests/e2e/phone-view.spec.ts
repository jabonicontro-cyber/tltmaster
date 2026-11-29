import { devices, expect, test, type Page } from "@playwright/test";
import { driverFixture } from "./driver-fixture";
import { signIn } from "./helpers";

// Phones get the focused app (MOB1, owner 2026-11-28, docs/COMPANION_APP.md §2c): an iPhone or Android phone, in the
// browser or from the home screen, opens the same per-role app as the store app (no store marker here), with "Full
// website" one tap away and remembered on the phone. iPads, tablets and computers keep the full website. Every page
// still checks permissions; only what is shown first changes.

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const IPAD_AS_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// isMobile: Chromium then sends Sec-CH-UA-Mobile ?1, as a phone browser does (without it, ?0 says "not a phone").
test.use({ userAgent: IPHONE, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

const appTabs = (page: Page) => page.getByRole("navigation", { name: "App tabs" });
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

test("each role lands on its focused phone home, with the app's tabs and Full website one tap away", async ({ page }) => {
  await driverFixture();
  const homes: Array<[Parameters<typeof signIn>[1], RegExp, string]> = [
    ["driver", /\/driver$/, "My Day"],
    ["mechanic", /\/maintenance\/my-jobs$/, "My jobs"],
    ["office", /\/today$/, "Today"],
    ["dispatcher", /\/today$/, "Today"],
    ["owner", /\/(today|driver)$/, "Today"],
  ];
  for (const [who, home, tab] of homes) {
    await page.context().clearCookies();
    await signIn(page, who);
    await page.goto("/dashboard");
    await expect(page, who).toHaveURL(home);
    await expect(appTabs(page).getByRole("link", { name: tab }), who).toBeVisible();
    await expect(page.getByRole("button", { name: "Open menu" }), who).toHaveCount(0);
    await expect(page.getByTestId("view-switch"), who).toHaveText("Full website");
    await noSideways(page);
  }
  // Dispatchers: Today plus the loads list.
  await page.context().clearCookies();
  await signIn(page, "dispatcher");
  await page.goto("/today/loads");
  await expect(page.getByRole("list", { name: "Loads today" })).toBeVisible();
  // A link from an email or a notification opens its own page (not the full-website screen of the store app).
  await page.goto("/orders");
  await expect(page).toHaveURL(/\/orders$/);
  await expect(page.getByRole("heading", { level: 1, name: "Orders" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This is on the full website" })).toHaveCount(0);
  await noSideways(page);
});

test("Full website is remembered on the phone, keeps the page, and Phone view comes back", async ({ page }) => {
  await signIn(page, "dispatcher");
  await page.goto("/orders?view=all");
  await page.getByTestId("view-switch").click();
  await expect(page).toHaveURL(/\/orders\?view=all$/);
  await expect(appTabs(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open menu" })).toBeVisible();
  // Remembered: the start page is the full website's now.
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/command-center/);
  // Back to the phone view from the profile menu, on the same page.
  await page.goto("/orders");
  await page.getByRole("button", { name: /^Account menu/ }).click();
  await page.getByRole("menuitem", { name: "Phone view" }).click();
  await expect(page).toHaveURL(/\/orders$/);
  await expect(appTabs(page)).toBeVisible();
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/today$/);
  // The switch follows only addresses on this site.
  await page.goto("/api/view-mode?to=phone&next=//evil.example/x");
  await expect(page).toHaveURL(/\/today$/);
});

for (const [name, ua] of [["an iPad (iPadOS reports a Mac)", IPAD_AS_MAC], ["an Android tablet", ANDROID_TABLET]] as const) {
  test(`${name} keeps the full website`, async ({ browser }) => {
    const ctx = await browser.newContext({ ...devices["Desktop Chrome"], userAgent: ua, viewport: { width: 820, height: 1180 }, hasTouch: true });
    const page = await ctx.newPage();
    try {
      await signIn(page, "dispatcher");
      await page.goto("/dashboard");
      await expect(page).toHaveURL(/\/command-center/);
      await expect(appTabs(page)).toHaveCount(0);
      await expect(page.getByTestId("view-switch")).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });
}

// Owner 2026-11-28 (iPhone screenshot of My Day): the tab bar is docked on a solid strip to the bottom edge, and the end
// of the page scrolls fully above it; safety stays a clear button near the top.
test("My Day: the tab bar never covers the page, and Report a safety incident is a button near the top", async ({ page }) => {
  await driverFixture();
  await signIn(page, "driver");
  await expect(page).toHaveURL(/\/driver$/);
  const safety = page.getByRole("link", { name: "Report a safety incident" });
  // My Day reads the whole company's schedule for the driver's own shift (getMyShifts): slow on the shared test company.
  await expect(safety).toBeVisible({ timeout: 45_000 });
  expect((await safety.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const nav = await appTabs(page).boundingBox();
  expect(nav!.y + nav!.height, "docked to the bottom edge").toBeGreaterThanOrEqual(page.viewportSize()!.height - 1);
  const lastBottom = await page.locator("main > *").last().evaluate((el) => el.getBoundingClientRect().bottom);
  expect(lastBottom, "the last item scrolls fully above the tab bar").toBeLessThanOrEqual(nav!.y);
  expect(await appTabs(page).evaluate((el) => getComputedStyle(el).backgroundColor)).not.toMatch(/rgba\(.*, 0(\.\d+)?\)$/);
});

// Mobile polish (2026-11-29): the pages people use daily on a phone never scroll sideways, in the phone view and on the
// full website (wide tables become stacked cards there: quotes, invoices, profit, line items, sign-ins).
test("key phone pages never scroll sideways, in the phone view and on the full website", async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page, "owner");
  for (const path of ["/today", "/today/loads", "/communications", "/profile"]) {
    await page.goto(path);
    await expect(page.getByRole("main"), path).toBeVisible();
    await noSideways(page);
  }
  await page.context().addCookies([{ name: "taviron-view", value: "full", url: new URL("/", page.url()).href }]);
  for (const path of ["/command-center", "/dispatch", "/orders", "/quotes", "/tickets", "/billing", "/billing/invoices", "/reports/profit", "/settings?tab=users", "/maintenance"]) {
    await page.goto(path);
    await expect(page.getByRole("main"), path).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${path} scrolls sideways`).toBeLessThanOrEqual(0);
  }
  // A stacked table shows every figure on its card (the profit column used to sit off-screen in a sideways scroll box).
  for (const [path, name] of [["/reports/profit", "Profit per load"], ["/billing/invoices", "Invoices"]] as const) {
    await page.goto(path);
    const table = page.getByRole("table", { name });
    if (!(await table.count())) continue;
    const box = await table.evaluate((t) => ({ sw: t.parentElement!.scrollWidth, cw: t.parentElement!.clientWidth }));
    expect(box.sw, `${name} fits the phone`).toBeLessThanOrEqual(box.cw + 1);
  }
});
