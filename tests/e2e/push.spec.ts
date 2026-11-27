import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

// Lock-screen notifications (APP1) belong to the Taviron store app only. In a browser and the home-screen web app the
// "Turn on notifications" card never appears and nothing asks for permission; the scheduled sender refuses requests
// without CRON_SECRET. Real delivery needs the native shell and Firebase, which no browser test can stand in for.

test("on the web, My Day and Profile show no notification card and never ask for permission", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().grantPermissions([]); // the browser would refuse any request; none should be made
  const asked: string[] = [];
  await page.exposeFunction("__permissionAsked", (what: string) => { asked.push(what); });
  await page.addInitScript(() => {
    const original = window.Notification?.requestPermission?.bind(window.Notification);
    if (window.Notification && original) {
      window.Notification.requestPermission = (...args: Parameters<typeof original>) => {
        (window as unknown as { __permissionAsked: (w: string) => void }).__permissionAsked("notification");
        return original(...args);
      };
    }
  });
  await signIn(page, "driver");
  await page.goto("/driver");
  await expect(page.getByText("Use Taviron only when you are parked.")).toBeVisible();
  await expect(page.getByTestId("push-offer")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Turn on notifications" })).toHaveCount(0);
  await page.goto("/profile");
  await expect(page.getByRole("heading", { level: 1, name: "My profile" })).toBeVisible();
  await expect(page.getByTestId("push-offer")).toHaveCount(0);
  expect(asked).toEqual([]);
});

test("the scheduled sender refuses a request without the cron secret", async ({ request }) => {
  const r = await request.get("/api/cron/push", { maxRedirects: 0 });
  expect([401, 503]).toContain(r.status());
  const wrong = await request.get("/api/cron/push", { headers: { authorization: "Bearer not-the-secret-0000" }, maxRedirects: 0 });
  expect([401, 503]).toContain(wrong.status());
});
