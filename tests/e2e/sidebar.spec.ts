import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

// The desktop sidebar is a compact icon rail that expands on hover or keyboard
// focus and can be pinned; phones keep the menu button. The greeting uses the
// signed-in person's own name.

const width = async (page: import("@playwright/test").Page) => (await page.getByRole("complementary", { name: "Sidebar" }).boundingBox())?.width ?? 0;

test("the rail expands on hover and focus, collapses again, and a pin survives a reload", async ({ page }) => {
  await signIn(page, "dispatcher");
  await page.goto("/command-center");
  await expect(page.getByTestId("greeting")).toHaveText(/^(Hi, \S+!|Welcome back!)$/);

  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  await expect(sidebar).toHaveAttribute("data-expanded", "false");
  expect(await width(page)).toBeLessThan(80);
  // Every destination is still there, with its accessible name, while collapsed.
  await expect(sidebar.getByRole("link", { name: "Dispatch" })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Dispatch" })).toHaveAttribute("href", "/dispatch");
  await expect(sidebar.getByRole("link", { name: "Dispatch" })).toHaveAttribute("title", "Dispatch"); // tooltip while collapsed

  // Under a loaded dev server the first hover can land before the rail's handlers are attached (hydration); move
  // off and back until it registers, so the test checks the behaviour, not the hydration timing.
  await expect(async () => {
    await page.mouse.move(900, 450);
    await sidebar.hover();
    await expect(sidebar).toHaveAttribute("data-expanded", "true", { timeout: 1_500 });
  }).toPass({ timeout: 15_000 });
  await page.mouse.move(900, 450);
  await expect(sidebar).toHaveAttribute("data-expanded", "false");

  // Keyboard: focus inside expands it; Escape returns focus to the page.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let i = 0; i < 4 && !(await sidebar.evaluate((el) => el.contains(document.activeElement))); i++) await page.keyboard.press("Tab");
  await expect(sidebar).toHaveAttribute("data-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(sidebar).toHaveAttribute("data-expanded", "false");

  // Pinned: stays open, the page makes room, and the choice survives a reload.
  await sidebar.hover();
  await sidebar.getByRole("button", { name: "Keep sidebar open" }).click();
  await page.mouse.move(900, 450);
  await expect(sidebar).toHaveAttribute("data-expanded", "true");
  await expect(page.locator(".app-root")).toHaveAttribute("data-sidebar", "pinned");
  await page.reload();
  await expect(page.getByRole("complementary", { name: "Sidebar" })).toHaveAttribute("data-expanded", "true");
  const main = await page.locator("#main").boundingBox();
  expect(main?.x ?? 0).toBeGreaterThanOrEqual(256);

  await page.getByRole("button", { name: "Unpin sidebar" }).click();
  await page.mouse.move(900, 450);
  await expect(page.getByRole("complementary", { name: "Sidebar" })).toHaveAttribute("data-expanded", "false");
});

test("role permissions still decide what the sidebar offers", async ({ page }) => {
  await signIn(page, "mechanic");
  await page.goto("/command-center");
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  await expect(sidebar.getByRole("link", { name: "Fleet" })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Billing" })).toHaveCount(0);
});

test("phones use the menu button, not the hover rail", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "dispatcher");
  await page.goto("/command-center");
  await expect(page.getByRole("complementary", { name: "Sidebar" })).toBeHidden();
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("dialog").getByRole("link", { name: "Dispatch" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// Tablets in landscape (and other touch screens at 1024 px or wider) get the rail, which a finger cannot hover: the
// toggle at its top opens and closes it on purpose; tapping outside, Escape or choosing a page closes it again.
test.describe("touch screens", () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: false });

  test("the rail opens and closes with the toggle, without hover", async ({ page }) => {
    await signIn(page, "dispatcher");
    await page.goto("/command-center");
    const sidebar = page.getByRole("complementary", { name: "Sidebar" });
    await expect(sidebar).toHaveAttribute("data-expanded", "false");
    const toggle = sidebar.getByRole("button", { name: "Expand navigation" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect((await toggle.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44); // a comfortable touch target

    await toggle.tap();
    await expect(sidebar).toHaveAttribute("data-expanded", "true");
    await expect(sidebar.getByText("Dispatch", { exact: true })).toBeVisible();
    await expect(sidebar.getByRole("button", { name: "Collapse navigation" })).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => width(page)).toBeGreaterThan(240); // after the width transition
    // Opened over the page: the content does not move.
    expect((await page.locator("#main").boundingBox())?.x ?? 0).toBeLessThan(200 + 72);

    // Tap outside closes it.
    await page.getByTestId("sidebar-backdrop").tap({ position: { x: 900, y: 400 } });
    await expect(sidebar).toHaveAttribute("data-expanded", "false");

    // Choosing a page navigates and closes it.
    await sidebar.getByRole("button", { name: "Expand navigation" }).tap();
    await sidebar.getByRole("link", { name: "Dispatch" }).tap();
    await page.waitForURL(/\/dispatch/);
    await expect(page.getByRole("complementary", { name: "Sidebar" })).toHaveAttribute("data-expanded", "false");

    // The toggle again collapses it; Escape too.
    await sidebar.getByRole("button", { name: "Expand navigation" }).tap();
    await sidebar.getByRole("button", { name: "Collapse navigation" }).tap();
    await expect(sidebar).toHaveAttribute("data-expanded", "false");
    await sidebar.getByRole("button", { name: "Expand navigation" }).tap();
    await page.keyboard.press("Escape");
    await expect(sidebar).toHaveAttribute("data-expanded", "false");
  });

  test("scrolling the page never opens the rail", async ({ page }) => {
    await signIn(page, "dispatcher");
    await page.goto("/dispatch");
    const sidebar = page.getByRole("complementary", { name: "Sidebar" });
    await page.mouse.wheel(0, 600);
    await page.touchscreen.tap(30, 500); // a tap on a rail icon area that is not the toggle navigates, it does not expand
    await expect(sidebar).toHaveAttribute("data-expanded", "false");
  });

  test("tablets in portrait use the menu button", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await signIn(page, "dispatcher");
    await page.goto("/command-center");
    await expect(page.getByRole("complementary", { name: "Sidebar" })).toBeHidden();
    await page.getByRole("button", { name: "Open menu" }).tap();
    await expect(page.getByRole("dialog").getByRole("link", { name: "Dispatch" })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test("keyboard: the toggle is reachable, labelled and works with Enter", async ({ page }) => {
  await signIn(page, "dispatcher");
  await page.goto("/command-center");
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  const toggle = sidebar.getByRole("button", { name: /Expand navigation|Collapse navigation/ });
  await toggle.focus();
  await expect(sidebar).toHaveAttribute("data-expanded", "true"); // keyboard focus inside opens it, as before
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
});

// Unfinished modules are labelled "Coming soon" (owner 2026-10-13). Route Planner was the last one; it went live
// 2026-10-14 and moved into Dispatch on 2026-10-26 (one page for the board and the routes), so it has no entry of its own.
test("routes live on Dispatch: no Route Planner entry; the old address opens the Routes view, straight lines without a key", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/command-center");
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  await expect(sidebar.getByRole("link", { name: /Dispatch/ })).toHaveCount(1);
  await expect(sidebar.getByRole("link", { name: /Route Planner/ })).toHaveCount(0);
  await expect(sidebar).not.toContainText("Coming soon");
  await page.goto("/route-planner");
  await expect(page).toHaveURL(/\/dispatch\?view=routes/);
  await expect(page.getByRole("heading", { name: "Dispatch", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Dispatch views" }).getByRole("link", { name: "Routes" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Straight-line distances")).toBeVisible();
});

test("Powered by Taviron is a link to the public homepage, on the rail and in the phone menu, without breaking the pin", async ({ page }) => {
  await signIn(page, "dispatcher");
  await page.goto("/command-center");
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  const link = sidebar.getByRole("link", { name: /Powered by Taviron/ });
  await expect(link).toHaveAttribute("href", "https://mytaviron.com/");
  await expect(link).not.toHaveAttribute("target", /.+/); // same tab: Back returns to the workspace
  // Keyboard: it takes focus with a visible outline, and the pin button beside it still works.
  await link.focus();
  expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
  await sidebar.getByRole("button", { name: "Keep sidebar open" }).click();
  await expect(sidebar.getByRole("button", { name: "Unpin sidebar" })).toBeVisible();
  await sidebar.getByRole("button", { name: "Unpin sidebar" }).click();

  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("dialog").getByRole("link", { name: /Powered by Taviron/ })).toHaveAttribute("href", "https://mytaviron.com/");
});

test("without a choice the sidebar follows the window: open on a wide screen, the icon rail on a laptop; a pin wins", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 });
  await signIn(page, "dispatcher");
  await page.goto("/command-center");
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  const root = page.locator(".app-root");
  // Wide (a large monitor): open with labels, and the page makes room.
  await expect(sidebar).toHaveAttribute("data-expanded", "true");
  await expect(root).toHaveAttribute("data-sidebar", "pinned");
  // A full reload renders it open straight away (the width hint), not the rail first.
  await page.reload();
  await expect(page.locator(".app-root")).toHaveAttribute("data-sidebar", "pinned");

  // A laptop-sized window folds it into the icon rail, and widening opens it again.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.mouse.move(900, 450);
  await expect(sidebar).toHaveAttribute("data-expanded", "false");
  await expect(root).toHaveAttribute("data-sidebar", "rail");
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expect(sidebar).toHaveAttribute("data-expanded", "true");

  // The person's own choice wins from then on: unpinned on the wide screen stays the rail, also after a reload.
  await sidebar.getByRole("button", { name: "Unpin sidebar" }).click();
  await page.mouse.move(900, 450);
  await expect(sidebar).toHaveAttribute("data-expanded", "false");
  await page.reload();
  await page.mouse.move(900, 450);
  await expect(page.getByRole("complementary", { name: "Sidebar" })).toHaveAttribute("data-expanded", "false");
  await expect(page.locator(".app-root")).toHaveAttribute("data-sidebar", "rail");
});

test("the collapsed rail has no scrollbar taking room: every icon sits on the rail's centre line", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 600 }); // short, so the menu must scroll
  await signIn(page, "owner");
  await page.goto("/command-center");
  const sidebar = page.getByRole("complementary", { name: "Sidebar" });
  await expect(sidebar).toHaveAttribute("data-expanded", "false");
  const nav = page.locator("#sidebar-nav");
  expect(await nav.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect(await nav.evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth)).toBe(0);
  const rail = (await sidebar.boundingBox())!;
  const icon = (await sidebar.getByRole("link", { name: "Dispatch" }).locator("svg").boundingBox())!;
  expect(Math.abs(icon.x + icon.width / 2 - (rail.x + rail.width / 2))).toBeLessThanOrEqual(1);
});
