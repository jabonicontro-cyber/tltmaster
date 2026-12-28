import { expect, test, type Page } from "@playwright/test";
import { closeDemoWelcome, signInPlatform } from "./helpers";
import { PREVIEW_COOKIE } from "@/lib/platform/preview";

// Learned trip times (CYC1, docs/TAVIRON_MASTER_PLAN.md §12): in the presenter demo, the Dispatcher mode sees the
// typical round trip with its trip count on the board, a load's expected return, a quiet running-late note on the sample
// load unloading longer than usual (and in Alerts), the Trip times list with a pair that has too few trips, and Plan the
// day's trip times. Nothing here assigns a load. Local stack only (starts a fresh presenter demo).

async function startDemo(page: Page) {
  await signInPlatform(page);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/admin/demo");
  await page.getByRole("button", { name: /Start the demo|Reset: start a fresh demo/ }).click();
  await page.waitForURL(/command-center/, { timeout: 240_000 });
  await closeDemoWelcome(page);
}

test("a dispatcher sees learned trip times and a running-late note in the demo", async ({ page, context }) => {
  test.setTimeout(420_000);
  await startDemo(page);
  await context.addCookies([{ name: PREVIEW_COOKIE, value: "dispatcher", url: new URL("/", page.url()).href }]);

  await page.goto("/dispatch");
  const estimate = page.getByTestId("trip-estimate").filter({ hasText: "Typical round trip from" }).first();
  await expect(estimate).toBeVisible();
  await expect(estimate).toContainText(/about \d+ loads? a day per truck/);
  await expect(estimate).toContainText(/Estimate from \d+ trips/);
  await expect(page.getByTestId("load-trip-estimate").first()).toContainText(/Back at the pit about .* Estimate from \d+ trips/);
  const late = page.getByTestId("running-late").first();
  await expect(late).toBeVisible();
  await expect(late).toContainText(/^Unloading at .+: \d+ min longer than usual\. Usually \d+ min, estimate from \d+ trips\. A note only\.$/);
  // A quiet note: never the critical red, and the load keeps its truck (nothing is changed).
  await expect(late).not.toHaveClass(/critical|red/);

  // The note is in Alerts too, as information.
  await page.goto("/communications/alerts");
  await expect(page.getByText(/Unloading at .+: \d+ min longer than usual/).first()).toBeVisible();

  // Reports → Trip times: pits and sites with their parts; one pair with too few trips says so.
  await page.goto("/reports/trip-times");
  await expect(page.getByRole("heading", { level: 1, name: "Trip times" })).toBeVisible();
  const table = page.getByRole("table", { name: "Trip times by pit and job site" });
  await expect(table.locator("[data-testid=trip-times-row][data-ready=yes]").first()).toBeVisible();
  await expect(table.locator("[data-testid=trip-times-row][data-ready=no]").first()).toContainText("Not enough trips yet");

  // Plan the day (tomorrow): the sample open load's job shows its trip time; nothing is assigned by it.
  await page.goto("/dispatch/plan");
  await expect(page.getByRole("heading", { level: 2, name: "Trip times for this day's jobs" }).or(page.getByText("Trip times for this day's jobs")).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("plan-trip-estimate").first()).toContainText(/Typical round trip from .+ about \d+ loads? .+ Estimate from \d+ trips/);

  // Settings → Dispatch rules: the Dispatcher mode reads the setting but cannot change it (settings.manage).
  await page.goto("/settings?tab=dispatch");
  await expect(page.getByLabel("Minutes past the usual time")).toBeDisabled();
  await context.clearCookies({ name: PREVIEW_COOKIE });
});
