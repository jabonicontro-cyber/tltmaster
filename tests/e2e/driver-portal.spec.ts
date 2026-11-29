import { expect, test, type Page } from "@playwright/test";
import { driverFixture as fixture, driverUserId, office } from "./driver-fixture";
import { expectToast, signIn } from "./helpers";


async function noHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

test.use({ viewport: { width: 390, height: 844 } });

test("a driver sees only their own day, sends a ticket (saved without signal, sent later) and reports a breakdown", async ({ page }) => {
  const f = await fixture();
  await signIn(page, "driver");
  await expect(page).toHaveURL(/\/driver$/);
  await expect(page.getByRole("heading", { name: "My Day" })).toBeVisible();
  // One plain line says what comes next (first-day walkthrough 2026-11-09).
  await expect(page.getByTestId("next-load")).toHaveText(/^Next: \d{1,2}:\d{2} [AP]M · /);
  await expect(page.getByText(/medical card expires on/)).toBeVisible();
  const still = page.getByRole("region", { name: "Tickets still needed" });
  const pastCard = still.getByRole("listitem", { name: `Load 1, ${f.orderNumber}` });
  await expect(pastCard).toContainText(f.myTruck);
  await pastCard.getByText("Instructions and directions").click();
  await expect(pastCard).toContainText("Dump at the north pad, back in from Elm St.");
  await expect(page.getByText(f.otherTruck)).toHaveCount(0);
  await expect(page.getByText("OFFICE-ONLY-NOTE e2e")).toHaveCount(0);
  await expect(page.getByText("$10.00")).toHaveCount(0);
  await noHorizontalScroll(page);

  // Ticket for yesterday's load.
  await pastCard.getByRole("link", { name: "Enter delivery ticket" }).click();
  await expect(page).toHaveURL(new RegExp(`/driver/assignments/${f.past}/ticket`));
  await expect(page.getByLabel("Gravel #53 limestone")).toBeChecked(); // the only line
  await page.getByLabel("Quantity on the ticket").fill("21.47");
  await expect(page.getByLabel(/^Tons/)).toBeChecked(); // the order line's unit, chosen for the driver (UX6)
  await page.getByRole("button", { name: "Send ticket" }).click();
  // A failed send goes to the first error; changing that field clears its message.
  await expect(page.getByText("Enter the delivery time.")).toBeInViewport();
  await expect(page.getByText("Tap the unit on the paper ticket.")).toHaveCount(0);
  await page.getByLabel("Delivery time").fill("08:30");
  await expect(page.getByText("Enter the delivery time.")).toHaveCount(0);
  await page.getByLabel("Paper / scale ticket number").fill(f.ref);
  await noHorizontalScroll(page);

  // No signal (B133): the ticket is saved on the phone, never reported as sent; it goes out once signal returns.
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "Send ticket" }).dblclick();
  await expect(page.getByRole("status").filter({ hasText: "Saved on this phone, not sent yet" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/ticket$`));
  await page.context().setOffline(false);
  await page.goto("/driver");
  await expect(page.getByRole("region", { name: "Waiting to send" })).toHaveCount(0, { timeout: 30_000 });
  const recent = page.getByRole("list", { name: "My recent tickets" });
  await expect(recent.getByText("Sent: waiting for office review").first()).toBeVisible();
  // Units in words, never a code ("21.47 cu_yd" in the driver walkthrough 2026-11-29).
  await expect(recent).toContainText("21.47 tons");
  const count = await office(async (q) => (await q("select count(*)::int as n from public.delivery_tickets where external_reference = $1", [f.ref])).rows[0].n as number);
  expect(count).toBe(1); // one ticket despite the double tap and the late send
  await expect(page.getByRole("region", { name: "Tickets still needed" })).toHaveCount(0);

  // Breakdown report on today's load.
  const todayCard = page.getByRole("region", { name: "Today" }).getByRole("listitem", { name: `Load 2, ${f.orderNumber}` });
  await todayCard.getByRole("link", { name: "Report a problem" }).click();
  await page.getByLabel(/^Breakdown/).check();
  await page.getByLabel(`Truck ${f.myTruck}`).check();
  await page.getByLabel("What happened?").fill("Air leak on the tag axle (e2e)");
  await page.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByRole("status")).toContainText("Report sent to the office.");
  await expect(page.getByTestId("sent-confirmation")).toBeInViewport(); // at the top of My Day, where it opens
  await expect(page.getByRole("list", { name: "My reports" })).toContainText("Sent: not seen yet");

  // Direct access to someone else's load or to office pages is refused.
  await page.goto(`/driver/assignments/${f.otherAssignment}/ticket`);
  await expect(page.getByText("This load is not available")).toBeVisible();
  for (const path of ["/tickets", "/billing", "/orders", "/field-reports"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/no-access/);
  }
  // The Command Center sends a driver-only account to its own day (it never shows office data).
  await page.goto("/command-center");
  await expect(page).toHaveURL(/\/driver$/);

  // The office sees the report, resolves it, and the driver sees the result.
  await page.context().clearCookies();
  await page.setViewportSize({ width: 1366, height: 900 });
  await signIn(page, "office");
  await page.goto("/command-center?kind=equipment_report");
  const item = page.getByRole("listitem", { name: new RegExp(`Drew Driver reported a problem with truck ${f.myTruck}`) });
  await expect(item.getByText("Urgent", { exact: true })).toBeVisible();
  await item.getByRole("link", { name: "Open the report" }).click();
  await expect(page).toHaveURL(/\/field-reports\/[0-9a-f-]{36}(\?back=[^\s]+)?$/);
  await expect(page.getByRole("heading", { name: "Breakdown · Drew Driver" })).toBeVisible();
  await expect(page.getByText("Air leak on the tag axle (e2e)")).toBeVisible();
  await page.getByRole("button", { name: "Resolve" }).click();
  await page.getByRole("dialog").getByLabel("How was it resolved?").fill("Shop replaced the fitting (e2e)");
  await page.getByRole("dialog").getByRole("button", { name: "Resolve" }).click();
  await expectToast(page, "Report resolved.");
  const truckStatus = await office(async (q) => (await q("select service_status from public.trucks where unit_number = $1", [f.myTruck])).rows[0].service_status);
  expect(truckStatus).toBe("in_service"); // the report changed nothing by itself

  await page.context().clearCookies();
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "driver");
  await expect(page.getByRole("list", { name: "My reports" })).toContainText("Resolved");
});

// Driver walkthrough 2026-11-29: after leaving the pickup and then the site, "Next" still said where to pick up.
test("My Day's Next line follows the taps: deliver after the pickup, then enter the ticket after the site", async ({ page }) => {
  test.setTimeout(120_000);
  const f = await fixture();
  await signIn(page, "driver");
  await expect(page.getByRole("heading", { name: "My Day" })).toBeVisible({ timeout: 30_000 });
  const next = page.getByTestId("next-load");
  await expect(next).toHaveText(/^Next: 11:00 PM · /);
  const card = page.getByRole("region", { name: "Today" }).getByRole("listitem", { name: `Load 2, ${f.orderNumber}` });
  const pickup = card.getByRole("form", { name: "Pickup times" });
  const site = card.getByRole("form", { name: "Job site times" });
  await pickup.getByRole("button", { name: "Record arrival at the pickup" }).click();
  await expect(pickup).toContainText("Arrived");
  await pickup.getByRole("button", { name: "Record departure from the pickup" }).click();
  await expect(next).toHaveText(/^Next: 11:00 PM · Deliver to 100 Test Site Rd \(test\)/, { timeout: 30_000 });
  await site.getByRole("button", { name: "Record arrival at the job site" }).click();
  await expect(site).toContainText("Arrived");
  await site.getByRole("button", { name: "Record departure from the job site" }).click();
  await expect(next).toHaveText(`Next: 11:00 PM · Enter the ticket · Truck ${f.myTruck}`, { timeout: 30_000 });
  // The line leads to that load's ticket.
  await next.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/driver/assignments/${f.late}/ticket$`));
});

test("an account not linked to a driver record gets a clear message", async ({ page }) => {
  const userId = await driverUserId();
  await office(async (q) => {
    await q("update public.drivers set user_id = null, name = 'Drew Driver (unlinked by e2e)', active = false where user_id = $1", [userId]);
  });
  await signIn(page, "driver");
  await expect(page.getByText("Your account is not linked to a driver yet")).toBeVisible();
  await noHorizontalScroll(page);
});
