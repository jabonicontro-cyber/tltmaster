import { randomUUID } from "node:crypto";
import { devices, expect, test, type Browser, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { asUser } from "./db";
import { driverFixture, driverUserId } from "./driver-fixture";
import { setUpAuthenticator, signIn, unique } from "./helpers";
import { TOP_LINE_SLUG, USERS } from "./users";
import { APP_MARKER } from "@/lib/app-mode";

// The Taviron store app (APP1, docs/COMPANION_APP.md §2a): the native shell adds "TavironApp/1" to the browser's user
// agent; with it the same web app shows the focused phone app. Phone size, Chromium with the marker.
const PHONE_UA = `Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 ${APP_MARKER}`;
test.use({ userAgent: PHONE_UA, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });

const appTabs = (page: Page) => page.getByRole("navigation", { name: "App tabs" });
const figure = (page: Page, id: string) => page.getByTestId(`today-${id}`);
const valueOf = async (page: Page, id: string) => Number(await figure(page, id).getAttribute("data-value"));

/** The same signed-in person on the normal website (no marker), in a second window. */
async function onTheWebsite(page: Page, browser: Browser) {
  const ctx = await browser.newContext({ storageState: await page.context().storageState(), userAgent: devices["Desktop Chrome"].userAgent, viewport: { width: 1366, height: 900 }, hasTouch: false, deviceScaleFactor: 1 });
  return { web: await ctx.newPage(), close: () => ctx.close() };
}

test("a driver lands on My Day with the app's tabs and no website menu", async ({ page }) => {
  await driverFixture();
  await signIn(page, "driver");
  await expect(page).toHaveURL(/\/driver$/);
  await expect(appTabs(page).getByRole("link", { name: "My Day" })).toHaveAttribute("aria-current", "page");
  await expect(appTabs(page).getByRole("link", { name: "Time off" })).toBeVisible();
  await expect(appTabs(page).getByRole("link", { name: "Today" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open menu" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Search records" })).toHaveCount(0);
  // The app's start address goes to the person's app home too.
  await page.goto("/");
  await expect(page).toHaveURL(/\/driver$/);
});

test("office staff land on Today with the Command Center's own figures and money owed", async ({ page, browser }) => {
  await signIn(page, "office");
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await expect(appTabs(page).getByRole("link", { name: "Today" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText(/^Updated \d{1,2}:\d{2}/)).toBeVisible();
  for (const id of ["urgent", "loads", "trucks", "drivers", "reports", "tickets"]) await expect(figure(page, id), id).toBeVisible();
  // Office staff have billing access: money owed is shown (the Command Center's figure).
  await expect(page.getByText("Money owed", { exact: true })).toBeVisible();
  const today = Object.fromEntries(await Promise.all(["urgent", "loads", "drivers", "reports", "tickets"].map(async (id) => [id, await valueOf(page, id)] as const)));

  // The same person on the website's Command Center sees the same numbers (read live from the same records).
  const { web, close } = await onTheWebsite(page, browser);
  try {
    await web.goto("/command-center");
    const row = (label: string) => web.getByRole("list", { name: "Overview" }).getByRole("listitem", { name: label, exact: true }).locator("span.tabular");
    const urgentTile = web.getByRole("region", { name: "Attention summary" }).locator("div.rounded-panel").filter({ has: web.locator("p", { hasText: /^Urgent$/ }) }).locator("p[aria-hidden]");
    await expect(urgentTile).toHaveText(String(today.urgent));
    await expect(row("Loads today")).toHaveText(String(today.loads));
    await expect(row("Drivers ready today")).toHaveText(String(today.drivers));
    await expect(row("Driver reports not resolved")).toHaveText(String(today.reports));
    await expect(row("Tickets to review")).toHaveText(String(today.tickets));
    // Without the marker the website is unchanged: its menu, no app tabs, and the Command Center is not sent to Today.
    await expect(web).toHaveURL(/\/command-center/);
    await expect(web.getByRole("navigation", { name: "App tabs" })).toHaveCount(0);
    await expect(web.getByRole("complementary", { name: "Sidebar" })).toBeVisible();
  } finally {
    await close();
  }
});

test("a dispatcher sees today's loads with truck, driver and status, and no money owed", async ({ page }) => {
  const f = await driverFixture();
  await signIn(page, "dispatcher");
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.getByText("Money owed", { exact: true })).toHaveCount(0);
  await figure(page, "loads").click();
  await expect(page).toHaveURL(/\/today\/loads$/);
  const loads = page.getByRole("list", { name: "Loads today" });
  const mine = loads.getByRole("listitem", { name: new RegExp(`${f.orderNumber} load`) });
  await expect(mine.first()).toBeVisible();
  await expect(mine.first()).toContainText(f.myTruck);
  await expect(mine.first()).toContainText("Drew Driver");
  await expect(mine.first()).toContainText(/Covered|On a truck that cannot run|Ticket in/);
  // The list is read-only; the board itself opens on the full website.
  const board = page.getByRole("link", { name: "Open the dispatch board on the full website" });
  await expect(board).toHaveAttribute("target", "_blank");
  await expect(board).toHaveAttribute("href", /^https?:\/\/[^/]+\/dispatch\?date=\d{4}-\d{2}-\d{2}$/);
  await page.getByRole("link", { name: "Today", exact: true }).first().click();
  await expect(page).toHaveURL(/\/today$/);
});

test("any other page shows “This is on the full website”, with the full address and Back", async ({ page }) => {
  await signIn(page, "dispatcher");
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/dispatch?view=timeline");
  await expect(page).toHaveURL(/\/dispatch\?view=timeline$/); // the address stays; the screen explains
  await expect(page.getByRole("heading", { name: "This is on the full website" })).toBeVisible();
  const open = page.getByRole("link", { name: "Open the full website" });
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", "noopener");
  await expect(open).toHaveAttribute("href", /^https?:\/\/[^/]+\/dispatch\?view=timeline$/);
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page).toHaveURL(/\/today$/);
  // Signed-out marketing pages too, and an address that is not on this site is never offered.
  await page.goto("/full-website?path=//evil.example/x");
  await expect(page.getByRole("link", { name: "Open the full website" })).toHaveAttribute("href", /^https?:\/\/[^/]+\/dashboard$/);
});

test("quick actions: mark a driver report seen and acknowledge an urgent order, with the website's checks", async ({ page }) => {
  const f = await driverFixture();
  const tag = randomUUID().slice(0, 6);
  await asUser(USERS.driver.email, async (q) => {
    await q("select public.driver_submit_field_report($1::jsonb)", [JSON.stringify({ assignment_id: f.late, kind: "delay", description: `Waiting at the pit ${tag} (e2e)`, submission_key: randomUUID() })]);
  });
  await asUser(USERS.office.email, async (q) => { await q("select public.flag_order_urgent($1, $2, null)", [f.orderId, `Customer called ${tag} (e2e)`]); });

  await signIn(page, "dispatcher");
  await figure(page, "reports").click();
  const report = page.getByRole("list", { name: "Driver reports" }).getByRole("listitem").filter({ hasText: tag });
  await expect(report).toContainText("Not seen yet");
  await report.getByRole("button", { name: "Mark as seen" }).click();
  await expect(report.getByRole("status")).toContainText("Marked as seen. The driver sees that the office has it.");
  await page.reload();
  await expect(page.getByRole("list", { name: "Driver reports" }).getByRole("listitem").filter({ hasText: tag })).toContainText("Seen");
  await expect(page.getByRole("list", { name: "Driver reports" }).getByRole("listitem").filter({ hasText: tag }).getByRole("button", { name: "Mark as seen" })).toHaveCount(0);

  await page.goto("/today/urgent");
  const urgent = page.getByRole("list", { name: "Urgent items" }).getByRole("listitem", { name: new RegExp(`${f.orderNumber} is urgent`) });
  await urgent.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByText(/Acknowledged\. You are shown as handling it/).first()).toBeVisible();
  // Acknowledged: no longer awaiting acknowledgement, so it is not offered again.
  await page.reload();
  await expect(page.getByRole("list", { name: "Urgent items" }).getByRole("listitem", { name: new RegExp(`${f.orderNumber} is urgent`) }).getByRole("button", { name: "Acknowledge" })).toHaveCount(0);
  await asUser(USERS.office.email, async (q) => {
    const u = (await q("select id from public.order_urgencies where order_id = $1 and state not in ('resolved', 'withdrawn')", [f.orderId])).rows[0];
    if (u) await q("select public.update_order_urgency($1, 'resolved', 'e2e cleanup')", [u.id]);
  }).catch(() => undefined);
});

test("time off: the owner approves from Today; people who cannot approve are not offered it", async ({ page, browser }) => {
  const userId = await driverUserId();
  const id = await asUser(USERS.owner.email, async (q) => {
    let driverId = (await q("select id from public.drivers where user_id = $1 and active", [userId])).rows[0]?.id as string | undefined;
    if (!driverId) driverId = (await q("insert into public.drivers (user_id) values ($1) returning id", [userId])).rows[0].id as string;
    let empId = (await q("select id from public.employees where user_id = $1", [userId])).rows[0]?.id as string | undefined;
    if (!empId) empId = (await q("insert into public.employees (user_id, full_name, driver_id) values ($1, 'Drew Driver', $2) returning id", [userId, driverId])).rows[0].id as string;
    for (const r of (await q("select id from public.time_off_requests where employee_id = $1 and status in ('pending', 'approved')", [empId])).rows) await q("select public.time_off_cancel($1, 'e2e cleanup')", [r.id]);
    const day = (await q("select to_char((now() at time zone coalesce((select timezone from public.company_settings limit 1), 'America/Chicago'))::date + 40, 'YYYY-MM-DD') as d")).rows[0].d as string;
    return (await q("select public.time_off_save($1::jsonb) as r", [JSON.stringify({ employee_id: empId, category: "personal", start_date: day, full_day: true })])).rows[0].r.id as string;
  });

  // A dispatcher (no time_off.approve) sees no decision on Today.
  const other = await browser.newContext({ userAgent: PHONE_UA, viewport: { width: 390, height: 844 } });
  const dispatcher = await other.newPage();
  await signIn(dispatcher, "dispatcher");
  await expect(dispatcher.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await expect(dispatcher.getByRole("region", { name: "Time off waiting for you" })).toHaveCount(0);
  await expect(dispatcher.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await other.close();

  await signIn(page, "owner");
  await expect(page).toHaveURL(/\/today$/);
  const waiting = page.getByRole("region", { name: "Time off waiting for you" });
  const row = waiting.getByRole("listitem", { name: /Drew Driver/ });
  // Deny needs a reason, as on the website.
  await row.getByRole("button", { name: "Deny" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Deny" }).click();
  await expect(page.getByRole("dialog")).toContainText("Give the reason for denying it. The employee sees it.");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await row.getByRole("button", { name: "Approve" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText(/Drew Driver: (Request approved|Approved)/).first()).toBeVisible();
  const status = await asUser(USERS.owner.email, async (q) => (await q("select status from public.time_off_requests where id = $1", [id])).rows[0].status as string);
  expect(status).toBe("approved");
  await asUser(USERS.owner.email, async (q) => { await q("select public.time_off_cancel($1, 'e2e cleanup')", [id]); }).catch(() => undefined);
});

async function sql<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** A brand-new owner of Top Line with a known password (the operator's way, as tests/e2e/global-setup.ts). */
async function freshOwner() {
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
  const email = `e2e-app-owner-${unique()}-${randomUUID().slice(0, 6)}@toplinetest.example`;
  const password = `Pw-${randomUUID()}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: "Olly Owner-Driver" } });
  if (error) throw new Error(error.message);
  const [{ id: company }] = await sql<{ id: string }>("select id from public.companies where slug = $1", [TOP_LINE_SLUG]);
  await sql("update public.profiles set full_name = 'Olly Owner-Driver' where id = $1", [data.user.id]);
  await sql("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'owner')", [company, data.user.id]);
  return { id: data.user.id, email, password };
}

test("someone who drives and also runs the office opens on My Day with a load today, otherwise on Today", async ({ page }) => {
  // Owner decision 12. An owner (office and dispatch work) who also has a driver record and a load late today.
  const person = await freshOwner();
  try {
    const f = await driverFixture(person.id);
    await page.goto("/login");
    await page.getByLabel("Email").fill(person.email);
    await page.getByLabel("Password").fill(person.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    // Owners can see money, so two-step verification comes first (20261120018000).
    await page.waitForURL((u) => u.pathname === "/mfa");
    await setUpAuthenticator(page);
    await expect(page).toHaveURL(/\/driver$/);
    await expect(appTabs(page).getByRole("link", { name: "My Day" })).toHaveAttribute("aria-current", "page");
    await expect(appTabs(page).getByRole("link", { name: "Today" })).toBeVisible();
    // The app's start address follows the same rule.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/driver$/);

    // Today's load is canceled: only yesterday's open load is left on My Day, so the app opens on Today.
    await asUser(USERS.dispatcher.email, async (q) => { await q("select public.cancel_assignment($1, 'e2e: no load today')", [f.late]); });
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/today$/);
    await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
    await page.goto("/command-center");
    await expect(page).toHaveURL(/\/today$/);
    // My Day is still one tap away.
    await appTabs(page).getByRole("link", { name: "My Day" }).click();
    await expect(page).toHaveURL(/\/driver$/);
  } finally {
    await sql("update public.drivers set active = false, user_id = null where user_id = $1", [person.id]).catch(() => undefined);
    await sql("update public.company_memberships set active = false where user_id = $1", [person.id]).catch(() => undefined);
  }
});

test("Profile, notifications and Delete my account open inside the app", async ({ page }) => {
  await driverFixture();
  await signIn(page, "driver");
  await expect(page).toHaveURL(/\/driver$/);
  await appTabs(page).getByRole("link", { name: "Profile" }).click();
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByRole("heading", { level: 1, name: "My profile" })).toBeVisible();
  // No native shell in this browser: the "Turn on notifications" card stays away and nothing is asked.
  await expect(page.getByTestId("push-offer")).toHaveCount(0);
  await page.locator("summary", { hasText: "Account" }).click();
  await page.getByRole("link", { name: "Delete My Account" }).click();
  await expect(page).toHaveURL(/\/account\/delete$/);
  await expect(page.getByRole("heading", { level: 1, name: "Delete my account" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This is on the full website" })).toHaveCount(0);
  await expect(page.getByLabel("Type DELETE to confirm")).toBeVisible();
  // Keeping the account goes back to Profile, still inside the app.
  await page.getByRole("link", { name: "Keep My Account" }).click();
  await expect(page).toHaveURL(/\/profile$/);
  await expect(appTabs(page).getByRole("link", { name: "Profile" })).toHaveAttribute("aria-current", "page");
});
