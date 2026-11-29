// SCAN1 "Scan ticket" (owner 2026-11-28) on a phone: one tap on My Day, a photo of the paper ticket, Taviron picks the
// load (never the AI), the driver confirms or picks another load, and the ticket is saved on that load with the photo.
// The AI reading is mocked in the browser (the /driver/scan answers); the local stack has no AI provider, so the
// "AI off" case is the real server's answer. Fictional records only.
import { expect, test, type Page, type Route } from "@playwright/test";
import { join } from "node:path";
import { driverFixture, driverUserId, office } from "./driver-fixture";
import { signIn, unique } from "./helpers";

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
test.describe.configure({ mode: "serial", timeout: 120_000 });

const SHOTS = process.env.SCAN1_SHOTS;
const PHOTO = join(process.cwd(), "tests/fixtures/ai-tickets/scale-ticket.png");

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  // The development build's own badge is not part of the app.
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** The fixture's day plus an early load today on the same order and truck (load 4). */
async function day() {
  const f = await driverFixture();
  const userId = await driverUserId();
  await office(async (q) => {
    const today = (await q("select l.load_date::text d from public.order_loads l join public.orders o on o.id = l.order_id where o.order_number = $1 and l.load_number = 2", [f.orderNumber])).rows[0].d as string;
    const load = ((await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: f.orderId, load_date: today, start_time: "05:00", end_time: "06:00", planned_quantity: "22", unit_code: "ton" })])).rows[0].r as { load_id: string }).load_id;
    const truck = (await q("select id from public.trucks where unit_number = $1", [f.myTruck])).rows[0].id;
    const driver = (await q("select id from public.drivers where user_id = $1", [userId])).rows[0].id;
    await q("select public.assign_load($1, $2, null, $3, '', null)", [load, truck, driver]);
  });
  return f;
}

/** The AI reading, mocked: available, and what it "reads" from the photo. */
async function mockAi(page: Page, reading: Record<string, unknown>) {
  await page.route("**/driver/scan", async (route: Route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ready: true } });
    return route.fulfill({ json: { ai: "read", reading: { readable: true, date: null, gross_weight: null, tare_weight: null, net_weight: null, weight_unit: null, ...reading } } });
  });
}

const ticketOn = (ref: string) => office(async (q) => (await q(
  "select l.load_number, (select count(*)::int from public.ticket_attachments a where a.ticket_number = t.ticket_number and a.status = 'attached') photos, t.quantity::text, t.unit_code from public.delivery_tickets t join public.order_loads l on l.id = t.load_id where t.external_reference = $1",
  [ref],
)).rows);

async function openMyDay(page: Page, orderNumber: string) {
  await signIn(page, "driver");
  await page.goto("/driver");
  await expect(page.getByRole("heading", { name: "My Day" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("scan-ticket")).toBeVisible();
  await expect(page.getByRole("listitem", { name: `Load 2, ${orderNumber}` })).toBeVisible();
}

async function arriveAtPickup(page: Page, orderNumber: string) {
  const card = page.getByRole("listitem", { name: `Load 2, ${orderNumber}` });
  await card.getByRole("form", { name: "Pickup times" }).getByRole("button", { name: "Record arrival at the pickup" }).click();
  await expect(card.getByRole("form", { name: "Pickup times" })).toContainText("Arrived");
  // Its confirmation closes by itself; the scan sheet opens on a clear screen.
  await expect(page.getByText(/Arrival at the pickup saved/)).toHaveCount(0, { timeout: 20_000 });
}

test("scan: the load in progress is matched, the AI fill is labelled, Confirm saves the ticket with its photo on that load", async ({ page }) => {
  const f = await day();
  await openMyDay(page, f.orderNumber);
  await shot(page, "1-my-day-scan-button");
  await arriveAtPickup(page, f.orderNumber);
  await mockAi(page, { ticket_number: f.ref, material: "Gravel #53 limestone", quantity: 21.36, unit: "TN", truck: f.myTruck });

  await page.locator("#scan-ticket-photo").setInputFiles(PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  await expect(sheet.getByTestId("scan-summary")).toContainText(`Load 2 for Prairie View Landscaping · 21.36 t · ticket ${f.ref}`);
  await expect(sheet.getByTestId("scan-why")).toContainText("Load picked by Taviron");
  await expect(sheet.getByTestId("scan-why")).toContainText("You are on this load: you arrived at the pickup at");
  await expect(sheet.getByTestId("scan-ai")).toContainText('Numbers marked "Read by AI" were read from the photo');
  await expect(sheet.getByTestId("ai-reference")).toBeVisible();
  await expect(sheet.getByTestId("ai-quantity")).toBeVisible();
  await expect(sheet.getByLabel(/^Paper \/ scale ticket number/)).toHaveValue(f.ref);
  await expect(sheet.getByLabel(/^Quantity on the ticket/)).toHaveValue("21.36");
  // The unit the AI read ("TN") is chosen, and Confirm says what is saved.
  await expect(sheet.getByTestId("scan-unit").getByRole("radio", { name: /^Tons/ })).toBeChecked();
  await expect(sheet.getByRole("button", { name: "Confirm 21.36 tons" })).toBeVisible();
  await shot(page, "2-confirm-ai-filled");
  // Nothing is saved before Confirm.
  expect(await ticketOn(f.ref)).toEqual([]);

  await sheet.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByTestId("sent-confirmation")).toContainText(`and its photo sent to the office for ${f.orderNumber} load 2`, { timeout: 30_000 });
  await shot(page, "3-saved");
  const rows = await ticketOn(f.ref);
  expect(rows.map((r) => [r.load_number, r.photos, r.unit_code])).toEqual([[2, 1, "ton"]]);
  expect(Number(rows[0].quantity)).toBeCloseTo(21.36);
});

test("wrong load: Pick another load moves the ticket to the load the driver chose", async ({ page }) => {
  const f = await day();
  await openMyDay(page, f.orderNumber);
  await arriveAtPickup(page, f.orderNumber);
  const ref = `SC-${unique()}`;
  await mockAi(page, { ticket_number: ref, material: "Gravel #53 limestone", quantity: 19.8, unit: "TN", truck: null });

  await page.locator("#scan-ticket-photo").setInputFiles(PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  await expect(sheet.getByTestId("scan-summary")).toContainText("Load 2 for Prairie View Landscaping");
  await sheet.getByRole("button", { name: "Pick another load" }).click();
  await shot(page, "4-pick-another-load");
  await sheet.getByRole("radio", { name: new RegExp(`^Load 4 · ${f.orderNumber}`) }).click();
  await expect(sheet.getByTestId("scan-summary")).toContainText(`Load 4 for Prairie View Landscaping · 19.8 t · ticket ${ref}`);
  await expect(sheet.getByTestId("scan-why")).toContainText("Load you picked");
  await sheet.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByTestId("sent-confirmation")).toContainText(`for ${f.orderNumber} load 4`, { timeout: 30_000 });
  const rows = await ticketOn(ref);
  expect(rows.map((r) => [r.load_number, r.photos])).toEqual([[4, 1]]);
});

test("AI off (the local stack has none): the driver types the numbers and the load is still matched", async ({ page }) => {
  const f = await day();
  await openMyDay(page, f.orderNumber);
  await arriveAtPickup(page, f.orderNumber);
  await page.locator("#scan-ticket-photo").setInputFiles(PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  // AI off: never "Reading the ticket…", one plain line instead (driver walkthrough 2026-11-29).
  await expect(sheet.getByTestId("scan-ai")).toHaveText("Taviron doesn't read the numbers yet: type them from the paper.");
  await expect(sheet.getByText("Reading the ticket…")).toHaveCount(0);
  await expect(sheet.getByTestId("scan-summary")).toContainText("Load 2 for Prairie View Landscaping");
  await expect(sheet.getByText("Read by AI")).toHaveCount(0);
  const ref = `SC-${unique()}`;
  await sheet.getByLabel(/^Paper \/ scale ticket number/).fill(ref);
  await sheet.getByLabel(/^Quantity on the ticket/).fill("18.5");
  await expect(sheet.getByTestId("scan-summary")).toContainText(`Load 2 for Prairie View Landscaping · 18.5 t · ticket ${ref}`);
  // The unit sits with the quantity, set to the order unit with the form's hint, and Confirm says it in words.
  const unit = sheet.getByTestId("scan-unit");
  await expect(unit.getByRole("radio", { name: /^Tons/ })).toBeChecked();
  await expect(unit).toContainText("Set to the order unit. Tap another if the paper ticket shows a different one.");
  await expect(sheet.getByRole("button", { name: "Confirm 18.5 tons" })).toBeVisible();
  await unit.getByRole("radio", { name: /^Cubic yards/ }).check();
  await expect(sheet.getByRole("button", { name: "Confirm 18.5 cubic yards" })).toBeVisible();
  await unit.getByRole("radio", { name: /^Tons/ }).check();
  await shot(page, "5-confirm-ai-off");
  await sheet.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByTestId("sent-confirmation")).toContainText(`for ${f.orderNumber} load 2`, { timeout: 30_000 });
  expect((await ticketOn(ref)).map((r) => [r.load_number, r.photos])).toEqual([[2, 1]]);
});

test("no signal: the photo waits as 'Ticket photo waiting to be checked' and is confirmed once signal returns", async ({ page, context }) => {
  const f = await day();
  await openMyDay(page, f.orderNumber);
  await arriveAtPickup(page, f.orderNumber);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("taviron-offline-day")), { timeout: 20_000 }).toContain(f.myTruck);
  const ref = `SC-${unique()}`;
  await mockAi(page, { ticket_number: ref, material: "Gravel #53 limestone", quantity: 20.1, unit: "TN", truck: f.myTruck });

  await context.setOffline(true);
  await page.locator("#scan-ticket-photo").setInputFiles(PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  await expect(sheet.getByTestId("scan-ai")).toContainText("No signal.");
  await expect(sheet.getByTestId("scan-summary")).toContainText("Load 2 for Prairie View Landscaping");
  await sheet.getByRole("button", { name: "Check it later" }).click();
  const waiting = page.getByTestId("scan-waiting");
  await expect(waiting).toContainText("Ticket photo waiting to be checked");
  await expect(waiting).toContainText(`Ticket photo for ${f.orderNumber} load 2`);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, "6-waiting-to-be-checked");
  // Not under "Waiting to send": it is never sent without the driver's Confirm.
  await expect(page.getByRole("region", { name: "Waiting to send" })).toHaveCount(0);

  // Signal is back and the driver opens My Day again: the photo is still waiting for them, nothing was sent.
  await context.setOffline(false);
  await page.goto("/driver");
  await expect(waiting).toContainText(`Ticket photo for ${f.orderNumber} load 2`);
  expect(await ticketOn(ref)).toEqual([]);
  await waiting.getByRole("button", { name: "Check it now" }).click();
  await expect(sheet.getByTestId("scan-summary")).toContainText(`Load 2 for Prairie View Landscaping · 20.1 t · ticket ${ref}`);
  expect(await ticketOn(ref)).toEqual([]);
  await sheet.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByTestId("sent-confirmation")).toContainText(`for ${f.orderNumber} load 2`, { timeout: 30_000 });
  await expect(page.getByTestId("scan-waiting")).toHaveCount(0);
  expect((await ticketOn(ref)).map((r) => [r.load_number, r.photos])).toEqual([[2, 1]]);
});
