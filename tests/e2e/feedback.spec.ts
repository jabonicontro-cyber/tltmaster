import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { signIn, signInPlatform, unique } from "./helpers";
import { USERS } from "./users";

// Something's wrong / Suggest (FB1): the header button on a computer, the profile menu on a phone (My Day), the short
// form with an optional screenshot, the page path without its query, the person's own list under Help, and the
// Taviron console list with status and reply that the person then sees.

// A 1×1 PNG, as a screenshot stand-in.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test.beforeAll(async () => {
  // Earlier local runs must not count towards this run's rate limit (5 reports in 10 minutes per person).
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      "update public.feedback_reports set created_at = created_at - interval '1 day' where user_id in (select id from public.profiles where email = any($1)) and created_at > now() - interval '1 day'",
      [[USERS.dispatcher.email, USERS.driver.email]],
    );
  } finally {
    await client.end();
  }
});

async function fillForm(page: Page, kind: "Something's wrong" | "Suggestion", text: string) {
  const dialog = page.getByRole("dialog", { name: "Something's wrong? Suggest something" });
  await expect(dialog).toBeVisible();
  await dialog.getByText(kind, { exact: true }).click();
  await dialog.getByRole("textbox").fill(text);
  return dialog;
}

test("a dispatcher reports a problem with a screenshot; only they see it under Help; the console updates it", async ({ page, browser }) => {
  const text = `The Assign button did nothing on the board ${unique()}`;
  await signIn(page, "dispatcher");
  await page.goto("/dispatch?q=Jane%20Doe");
  await page.getByRole("button", { name: /Something's wrong or a suggestion/ }).click();
  const dialog = await fillForm(page, "Something's wrong", text);
  await expect(dialog.getByText("This page (/dispatch)", { exact: false })).toBeHidden();
  await dialog.getByText("What is sent with it").click();
  await expect(dialog.getByText(/This page \(\/dispatch\)/)).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles({ name: "screen.png", mimeType: "image/png", buffer: PNG });
  await expect(dialog.getByText("screen.png")).toBeVisible();
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("dialog", { name: "Thank you" })).toContainText("Your report is with the Taviron team.");
  await page.getByRole("link", { name: "See your reports" }).click();
  await expect(page).toHaveURL(/\/help\/my-reports$/);
  const mine = page.getByRole("list", { name: "Your reports" }).getByRole("listitem").filter({ hasText: text });
  await expect(mine).toContainText("Received, not looked at yet");
  await expect(mine).toContainText("Sent from /dispatch");
  await expect(mine).not.toContainText("Jane");
  await expect(mine.getByRole("link", { name: "Screenshot" })).toBeVisible();

  // A coworker does not see it.
  const other = await browser.newPage();
  await signIn(other, "office");
  await other.goto("/help/my-reports");
  await expect(other.getByText(text)).toHaveCount(0);
  await other.close();

  // The Taviron team sees it with its context, sets Looking and a reply.
  const admin = await browser.newPage();
  await signInPlatform(admin);
  await admin.goto("/admin/support");
  const item = admin.getByTestId("feedback-item").filter({ hasText: text });
  await expect(item).toContainText("Something's wrong");
  await expect(item).toContainText("/dispatch");
  await expect(item).toContainText("Dispatcher");
  await expect(item).toContainText("Computer or tablet");
  await expect(item.getByRole("link", { name: "Open the screenshot" })).toBeVisible();
  await item.getByText("Update").click();
  await item.getByLabel("Status").selectOption("looking");
  await item.getByLabel("Reply (the person sees it)").fill("Thanks, we can see it. A fix is on the way.");
  await item.getByRole("button", { name: "Save" }).click();
  await expect(admin.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  await expect(admin.getByTestId("feedback-item").filter({ hasText: text })).toContainText("Looking");
  await admin.close();

  await page.reload();
  await expect(mine).toContainText("Taviron is looking at it");
  await expect(mine).toContainText("Thanks, we can see it. A fix is on the way.");
});

test("on a phone a driver sends a suggestion from the profile menu on My Day", async ({ page }) => {
  const text = `Show tomorrow's first stop on My Day ${unique()}`;
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "driver");
  await page.goto("/driver");
  await expect(page.getByTestId("feedback-button")).toBeHidden();
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: /Something's wrong\? Suggest/ }).click();
  const dialog = await fillForm(page, "Suggestion", text);
  await dialog.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("dialog", { name: "Thank you" })).toBeVisible();
  await page.goto("/help/my-reports");
  const mine = page.getByRole("list", { name: "Your reports" }).getByRole("listitem").filter({ hasText: text });
  await expect(mine).toContainText("Suggestion");
  await expect(mine).toContainText("Sent from /driver");
});
