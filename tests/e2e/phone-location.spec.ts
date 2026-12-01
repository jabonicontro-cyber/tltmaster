// Phone location for drivers (PHONE1, owner 2026-11-30) on a phone: the driver is asked once; with location on, the
// phone records Arrived at the pit by itself ("(by location)", "Not right" takes it back); while the truck moves every
// driver page shows only the driving screen and no pop-ups. The browser's location is emulated; fictional records only.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import pg from "pg";
import { driverFixture, driverUserId, office } from "./driver-fixture";
import { signIn } from "./helpers";

const PIT = { latitude: 40.1, longitude: -86.1 };
const SITE = { latitude: 40.19, longitude: -86.1 };
const north = (p: { latitude: number; longitude: number }, m: number) => ({ latitude: p.latitude + m / 111_320, longitude: p.longitude, accuracy: 10 });

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ["geolocation"], geolocation: { ...north(SITE, 5000) } });
test.describe.configure({ mode: "serial", timeout: 150_000 });

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

/**
 * Not across the company's midnight: the phone records only today's loads (load_stop_auto), so a run that starts at
 * 11:59 PM would plan today's loads and record the arrival tomorrow. Waits for the new day when it is that close.
 */
async function awayFromMidnight() {
  const left = await admin(async (c) => Number((await c.query(
    "select extract(epoch from (private.business_today(id) + 1)::timestamp - (now() at time zone coalesce((select timezone from public.company_settings s where s.company_id = c.id), 'America/Chicago'))) as s from public.companies c where c.id = '00000000-0000-4000-8000-000000000001'",
  )).rows[0].s));
  if (left < 240) await new Promise((r) => setTimeout(r, (left + 5) * 1000));
}

/** The fixture's day plus an early load today (the current one), with a pit and a job site that have map locations. */
async function day() {
  await awayFromMidnight();
  const f = await driverFixture();
  const userId = await driverUserId();
  await office(async (q) => {
    const today = (await q("select l.load_date::text d from public.order_loads l join public.orders o on o.id = l.order_id where o.order_number = $1 and l.load_number = 2", [f.orderNumber])).rows[0].d as string;
    const load = ((await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: f.orderId, load_date: today, start_time: "05:00", end_time: "06:00", planned_quantity: "22", unit_code: "ton" })])).rows[0].r as { load_id: string }).load_id;
    const truck = (await q("select id from public.trucks where unit_number = $1", [f.myTruck])).rows[0].id;
    const driver = (await q("select id from public.drivers where user_id = $1", [userId])).rows[0].id;
    await q("select public.assign_load($1, $2, null, $3, '', null)", [load, truck, driver]);
  });
  await admin(async (c) => {
    const company = (await c.query("select company_id from public.orders where id = $1", [f.orderId])).rows[0].company_id;
    const pit = (await c.query("insert into public.company_locations (company_id, kind, name, latitude, longitude, location_source) values ($1, 'quarry', $2, $3, $4, 'manual') returning id", [company, `Pit ${f.ref}`, PIT.latitude, PIT.longitude])).rows[0].id;
    const customer = (await c.query("select customer_id from public.orders where id = $1", [f.orderId])).rows[0].customer_id;
    const site = (await c.query("insert into public.customer_sites (company_id, customer_id, label, line1, latitude, longitude, location_source) values ($1, $2, $3, '1 Test Rd', $4, $5, 'manual') returning id", [company, customer, `Job ${f.ref}`, SITE.latitude, SITE.longitude])).rows[0].id;
    await c.query("update public.orders set pickup_location_id = $1, site_id = $2, site_label = $3 where id = $4", [pit, site, `Job ${f.ref}`, f.orderId]);
    // Asked again in each run: the driver's earlier answer is forgotten.
    await c.query("delete from public.driver_location_consents where driver_id in (select id from public.drivers where user_id = $1)", [userId]);
  });
  return f;
}

async function myDay(page: Page) {
  await signIn(page, "driver");
  await page.goto("/driver");
  await expect(page.getByRole("heading", { name: "My Day" })).toBeVisible({ timeout: 30_000 });
}

async function moveTo(context: BrowserContext, p: { latitude: number; longitude: number; accuracy?: number }) {
  await context.setGeolocation({ accuracy: 10, ...p });
}

test("asked once: Not now keeps the buttons, Turn on shows Location on", async ({ page }) => {
  await day();
  await myDay(page);
  const ask = page.getByTestId("location-ask");
  await expect(ask).toContainText("Arrive and leave without tapping");
  await expect(ask).toContainText("from your first arrival at the pit to your last delivery of the day, never off duty");
  await ask.getByRole("button", { name: "Not now" }).click();
  await expect(page.getByTestId("location-off")).toContainText("Location is off");
  await expect(page.getByTestId("location-on")).toHaveCount(0);
  await page.getByTestId("location-off").getByRole("button", { name: "Turn on location" }).click();
  await expect(page.getByTestId("location-on")).toContainText("Location on");
  await expect(page.getByTestId("location-on")).toContainText("Keep Taviron open on the screen.");
});

test("Arrived at the pit is recorded by the phone's location and can be taken back", async ({ page, context }) => {
  const f = await day();
  await myDay(page);
  await page.getByTestId("location-ask").getByRole("button", { name: "Turn on location" }).click();
  await expect(page.getByTestId("location-on")).toBeVisible();
  // At the pit, slowly, for longer than the dwell time.
  await moveTo(context, north(PIT, 60));
  await page.waitForTimeout(2_000);
  await moveTo(context, north(PIT, 58));
  await page.waitForTimeout(16_000);
  await moveTo(context, north(PIT, 57));
  await expect(page.getByText(new RegExp(`Arrived at Pit ${f.ref}, `))).toBeVisible({ timeout: 20_000 });
  const card = page.getByRole("listitem", { name: `Load 4, ${f.orderNumber}` });
  await expect(card.getByRole("form", { name: "Pickup times" })).toContainText("(by location)");
  await card.getByTestId("auto-not-right").click();
  await expect(card.getByRole("form", { name: "Pickup times" })).toContainText("Not arrived yet", { timeout: 20_000 });
  // The tap still works.
  await expect(card.getByRole("button", { name: "Record arrival at the pickup" })).toBeVisible();
});

test("while moving only the driving screen shows; it names where the load goes", async ({ page, context }) => {
  const f = await day();
  await myDay(page);
  await page.getByTestId("location-ask").getByRole("button", { name: "Turn on location" }).click();
  await expect(page.getByTestId("location-on")).toBeVisible();
  for (let i = 1; i <= 4; i++) {
    await moveTo(context, north(SITE, -8000 + i * 60));
    await page.waitForTimeout(1_100);
  }
  const screen = page.getByTestId("driving-screen");
  await expect(screen).toBeVisible({ timeout: 15_000 });
  await expect(screen).toContainText("Pick up at");
  await expect(screen).toContainText(`Pit ${f.ref}`);
  await expect(screen).toContainText("Pull over to use Taviron");
  // No pop-up shows while moving (the page behind is inert).
  await expect(page.locator("[data-sonner-toaster]")).toHaveCount(0);
});
