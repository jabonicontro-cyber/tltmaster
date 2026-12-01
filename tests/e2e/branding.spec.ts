import { expect, test, type Page } from "@playwright/test";
import { expectToast, signIn } from "./helpers";

// Company branding (N15): an owner sets the accent color; their company sees
// it, another company does not; colors too light for white text are refused.

const brandVar = (page: Page) => page.locator("#main").evaluate((el) => getComputedStyle(el).getPropertyValue("--color-brand").trim());

test("an owner's brand color applies to their own company only", async ({ page, browser }) => {
  await signIn(page, "owner");
  await page.goto("/settings?tab=company");
  const accent = page.getByRole("textbox", { name: "Accent color", exact: true });
  await accent.fill("#ffee00");
  await expect(page.getByText("Too light: white text on it would be hard to read")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save branding" })).toBeDisabled();
  await accent.fill("#1f6feb");
  await page.getByRole("button", { name: "Save branding" }).click();
  await expectToast(page, "Branding saved.");
  await page.goto("/command-center");
  await expect.poll(() => brandVar(page)).toBe("#1f6feb");
  await expect(page.getByText(/Powered by Taviron/)).toBeVisible();
  // The company's identity leads the workspace; urgency keeps its fixed red whatever the company's colors.
  await expect(page.getByRole("link", { name: /Top Line Trucking\s?, home/ }).first()).toBeVisible();
  const urgent = page.getByRole("region", { name: "Attention summary" }).getByRole("link", { name: /^\d+ urgent/ });
  if (await urgent.count()) expect(await urgent.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(185, 28, 28)");

  const other = await browser.newPage();
  await signIn(other, "otherOwner");
  await other.goto("/command-center");
  expect(await brandVar(other)).toBe("#0f6fd6"); // the default (Taviron) accent
  await other.close();

  // Back to the default look so other tests see the standard theme.
  await page.goto("/settings?tab=company");
  await page.getByRole("textbox", { name: "Accent color", exact: true }).fill("");
  await page.getByRole("button", { name: "Save branding" }).click();
  await expectToast(page, "Branding saved.");
});

// Owner 2026-11-30: a large logo stopped the page with an error, a light logo was barely visible, and there was no way
// to crop it. Every new logo now opens the editor (trim, crop, background) and is made small enough to save.
test("a large, light logo is trimmed, given a background and saved", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto("/settings?tab=company");
  // A 2400 x 1600 PNG with random noise (so it does not compress below 1 MB) and a white wordmark in the middle.
  const png = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 2400;
    c.height = 1600;
    const ctx = c.getContext("2d")!;
    const img = ctx.createImageData(c.width, c.height);
    for (let i = 0; i < img.data.length; i += 4) {
      const inside = (i / 4) % c.width > 700 && (i / 4) % c.width < 1700 && Math.floor(i / 4 / c.width) > 600 && Math.floor(i / 4 / c.width) < 1000;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = inside ? 255 : Math.floor(Math.random() * 255);
      img.data[i + 3] = inside ? 255 : Math.floor(Math.random() * 40);
    }
    ctx.putImageData(img, 0, 0);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  expect(png.length).toBeGreaterThan(1_000_000);
  await page.locator("#brand_logo").setInputFiles({ name: "big-logo.png", mimeType: "image/png", buffer: Buffer.from(png) });
  const editor = page.getByRole("dialog", { name: "Adjust your logo" });
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "Dark" }).click();
  await editor.getByRole("button", { name: "Use this logo" }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByText("Logo adjusted.")).toBeVisible();
  const size = await page.locator("#brand_logo").evaluate((el) => (el as HTMLInputElement).files?.[0]?.size ?? 0);
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThanOrEqual(250_000);
  await page.getByRole("button", { name: "Save branding" }).click();
  await expectToast(page, "Branding saved.");

  // Back to no logo so other tests see the standard look.
  await page.goto("/settings?tab=company");
  await page.getByLabel("Remove the logo (show the Taviron mark instead)").check();
  await page.getByRole("button", { name: "Save branding" }).click();
  await expectToast(page, "Branding saved.");
});
