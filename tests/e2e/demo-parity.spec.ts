import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeDemoWelcome, closeDemoWelcomeIfShown, signIn, unique, signInPlatform } from "./helpers";

import { PREVIEW_COOKIE, PREVIEW_ROLES } from "@/lib/platform/preview";

// Demo tenants run the current product (docs/DEMO_TENANTS.md): a demo company's owner gets the same navigation
// as a standard company's owner, every page loads, the demo is marked as such, and it cannot send anything.
// Local stack only (creates a throwaway demo company and owner).

async function demoOwner() {
  const tag = unique();
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  let companyId: string;
  try {
    companyId = (await c.query<{ id: string }>("select private.create_company($1, $2) as id", [`Parity Demo ${tag}`, `prospect-parity${tag}`])).rows[0].id;
    await c.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [companyId]);
  } finally {
    await c.end();
  }
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const email = `e2e-parity-${tag}@demotest.example`;
  const password = `Pw-${randomUUID()}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: "Parity Owner" } });
  if (error) throw error;
  const c2 = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c2.connect();
  try {
    await c2.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [companyId, data.user.id]);
    await c2.query("update public.profiles set active_company_id = $1 where id = $2", [companyId, data.user.id]);
  } finally {
    await c2.end();
  }
  return { email, password };
}

/** Go to a page; a navigation superseded by a redirect or a background refresh (ERR_ABORTED) is retried once. */
/** Is the guided onboarding update (20261120001000) installed on this database? */
async function onboardingInstalled(): Promise<boolean> {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return Boolean((await c.query<{ ok: boolean }>("select to_regclass('public.onboarding_tasks') is not null as ok")).rows[0]?.ok);
  } finally {
    await c.end();
  }
}

const visit = async (page: Page, href: string) => {
  try { await page.goto(href); } catch (e) { if (!String(e).includes("ERR_ABORTED")) throw e; await page.goto(href); }
};

/**
 * The sidebar's destinations, read once the page has settled: the dev server can reload a page it has just compiled,
 * which destroys the page mid-read. The pages themselves are still opened and checked one by one by each test.
 */
const sidebarHrefs = async (page: Page): Promise<string[]> => {
  let hrefs: string[] = [];
  await expect(async () => {
    await page.waitForLoadState("networkidle");
    hrefs = (await page.getByRole("complementary", { name: "Sidebar" }).locator("a[href^='/']").evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? "")))
      .filter((h, i, all) => all.indexOf(h) === i);
    expect(hrefs.length).toBeGreaterThan(0);
  }).toPass({ timeout: 30_000 });
  return hrefs;
};

const navHrefs = async (page: Page) =>
  (await sidebarHrefs(page)).filter((h) => h !== "/driver").sort(); // My Day depends on being a driver, not on being a demo

test("a demo company's owner has the same navigation and working pages as a standard company's owner", async ({ page, browser }) => {
  await signIn(page, "owner");
  await page.goto("/command-center");
  const standard = await navHrefs(page);
  expect(standard.length).toBeGreaterThan(10); // never compare two empty lists

  const owner = await demoOwner();
  const demo = await browser.newPage();
  await demo.goto("/login");
  await demo.getByLabel("Email or username").fill(owner.email);
  await demo.getByLabel("Password").fill(owner.password);
  await demo.getByRole("button", { name: "Sign in" }).click();
  await demo.waitForURL(/\/command-center/);
  await expect(demo.getByRole("dialog", { name: "Welcome to the Taviron demo" })).toContainText("nothing is sent outside Taviron");
  await closeDemoWelcome(demo);
  await expect(demo.getByRole("banner")).toContainText("Demo"); // still marked as a demo, unobtrusively
  const inDemo = await navHrefs(demo);
  expect(inDemo).toEqual(standard);

  for (const href of inDemo) {
    await demo.goto(href);
    await expect(demo, href).not.toHaveURL(/no-access/);
    await expect(demo.getByText("This page could not be loaded"), href).toHaveCount(0);
  }

  // Communications runs with the same policies as any company (5-minute window, 14-day retention).
  await demo.goto("/communications/settings");
  await expect(demo.getByText(/authors can edit or delete a message for 5 minutes/)).toBeVisible();

  // Nothing leaves a demo: invitations are refused.
  await demo.goto("/settings?tab=users");
  await demo.getByRole("button", { name: "Invite user" }).click();
  const dialog = demo.getByRole("dialog");
  await dialog.getByLabel("Email").fill(`someone-${unique()}@example.com`);
  await dialog.getByLabel("Name").fill("Someone Real");
  await dialog.getByRole("button", { name: /Invite|Send/ }).last().click();
  await expect(dialog.getByText("Invitations are turned off in the demo company")).toBeVisible();
  await demo.close();
});

// Demo feature parity (CLAUDE.md, docs/DEMO_TENANTS.md §3): in a seeded demo, every demo mode (role preview) opens
// every page of its navigation without an error, and each feature's page shows sample data in every mode whose
// role can use it — not only the Owner view.
test("every demo mode opens its pages and each feature shows sample data", async ({ page, context }) => {
  test.setTimeout(600_000);
  await signInPlatform(page);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/admin/demo");
  await page.getByRole("button", { name: /Start the demo|Reset: start a fresh demo/ }).click();
  await page.waitForURL(/command-center/, { timeout: 240_000 });
  // The presenter demo refreshes like a prospect demo (northfield-refresh.ts): additive, and a second run adds no loads.
  await page.goto("/admin/demo");
  await page.getByRole("button", { name: "Refresh demo data" }).first().click();
  await page.waitForURL(/saved=refreshed/, { timeout: 240_000 });
  // A second run adds nothing.
  await page.getByRole("button", { name: "Refresh demo data" }).first().click();
  await page.waitForURL(/saved=refreshed&loads=0&added=0/, { timeout: 240_000 });
  await expect(page.getByText(/already up to date/)).toBeVisible();
  await page.goto("/command-center");
  await closeDemoWelcome(page);
  // Northfield matches Prairie Lantern's fleet: tractors with end-dump and belly-dump trailers.
  await visit(page, "/fleet/trailers");
  await expect(page.getByRole("link", { name: /E-21/ }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: /B-31/ }).first()).toBeVisible();

  // Feature pages that must not be empty, for the modes whose role can open them.
  const filled: Record<string, RegExp> = {
    "/maintenance": /No open work orders/,
    "/time-off": /No requests yet/,
    "/quotes": /No quotes yet/,
    "/communications": /No conversations yet/,
    "/schedule": /No people yet/,
    "/safety": /No open incidents/,
    "/maintenance/parts": /No parts yet/,
    // Driver reports (DP1, samples.ts demo_field_report_samples): "Not resolved" has the sample breakdown in every mode
    // that opens it (the shop sees equipment reports only, and the breakdown is one).
    "/field-reports": /No reports to resolve/,
  };
  try {
    for (const role of PREVIEW_ROLES) {
      await context.addCookies([{ name: PREVIEW_COOKIE, value: role, url: new URL("/", page.url()).href }]);
      await visit(page, "/command-center");
      const nav = await sidebarHrefs(page);
      expect(nav.length, role).toBeGreaterThan(2);
      for (const href of nav) {
        await visit(page, href);
        await expect(page.getByText("This page could not be loaded"), `${role} ${href}`).toHaveCount(0);
        await expect(page.getByRole("heading", { level: 1 }).first(), `${role} ${href}`).toBeVisible();
        const empty = filled[href];
        if (empty) await expect(page.getByText(empty), `${role} ${href} has sample data`).toHaveCount(0);
      }
      // Dispatch and the Route Planner are one page (owner 2026-10-26): its timeline and routes views have the day too.
      if (nav.includes("/dispatch")) {
        // Stops (MK2, samples.ts orderStopSamples): one of today's orders shows its route instead of the job site.
        await visit(page, "/dispatch");
        await expect(page.getByText(/^Stops:/).first(), `${role} board shows a stops route`).toBeAttached();
        await visit(page, "/dispatch?view=routes");
        await expect(page.getByText(/No assigned loads on this day/), `${role} routes view has routes`).toHaveCount(0);
        await visit(page, "/dispatch?view=timeline");
        await expect(page.getByRole("table", { name: "Trucks by hour" }).getByRole("button").first(), `${role} timeline has loads`).toBeVisible();
      }
      // Driver reports (DP1): every view has a report: resolved for every mode that opens the page (an equipment
      // problem), acknowledged for the modes that see delays (dispatch roles; the shop sees equipment reports only).
      if (nav.includes("/field-reports")) {
        await visit(page, "/field-reports?view=resolved");
        await expect(page.getByRole("list", { name: "Driver reports" }).getByText("resolved", { exact: true }).first(), `${role} resolved report`).toBeVisible();
        if (role !== "mechanic") {
          await visit(page, "/field-reports?view=acknowledged");
          await expect(page.getByRole("list", { name: "Driver reports" }).getByText("acknowledged", { exact: true }).first(), `${role} acknowledged report`).toBeVisible();
        }
        await visit(page, "/field-reports");
        await expect(page.getByRole("list", { name: "Driver reports" }).getByRole("link", { name: "Breakdown" }).first(), `${role} breakdown not resolved`).toBeVisible();
      }
      // Compliance calendar (CC1): the fleet roles see sample dates coming due.
      if (nav.includes("/fleet")) {
        await visit(page, "/fleet/compliance");
        await expect(page.getByText(/Nothing due in the next 90 days/), `${role} compliance calendar has dates`).toHaveCount(0);
      }
      // Time-off balances (20261112000100): the owner mode manages a real bank with balances and history.
      if (role === "owner") {
        await visit(page, "/time-off/balances");
        // Before the hosted database update the page says so (the normal "not available yet" state, DEMO_TENANTS §2).
        if (!(await page.getByText("Not available yet").isVisible())) {
          await expect(page.getByRole("row").filter({ hasText: "Paid time off" }).first(), "owner balances").toBeVisible();
          await expect(page.getByText("No balances to show"), "owner balances").toHaveCount(0);
        }
        // Guided onboarding (20261120001000, samples.ts guidedOnboarding): a mid-onboarding checklist in varied states.
        // Before that database update the section is absent (the normal state, DEMO_TENANTS §2).
        await visit(page, "/setup");
        if (await onboardingInstalled()) {
          await expect(page.getByRole("heading", { name: "Onboarding with Taviron" }), "owner onboarding checklist").toBeVisible();
          for (const state of ["Changes requested", "Submitted for review", "Blocked", "Awaiting customer", "Approved"]) {
            await expect(page.getByText(state, { exact: true }).first(), `onboarding state ${state}`).toBeVisible();
          }
        }
      }
      // The mechanic's phone workspace: My jobs lists the demo owner's own jobs, with the mechanic tab bar on a phone.
      if (role === "mechanic") {
        await visit(page, "/maintenance/my-jobs");
        await expect(page.getByText("No jobs for you right now"), "mechanic My jobs has jobs").toHaveCount(0);
        await expect(page.getByRole("link", { name: /^Open work order MWO-/ }).first(), "mechanic My jobs").toBeVisible();
      }
      // Parts on order (20261120012300, samples.ts demo_part_wait_samples): the Maintenance overview says how many jobs
      // wait for parts and when the next part is expected; the weekly shop report opens with the week's records.
      if ((role === "owner" || role === "mechanic") && nav.includes("/maintenance")) {
        await visit(page, "/maintenance");
        await expect(page.getByTestId("parts-waiting"), `${role} parts waiting`).toContainText(/Waiting for parts/);
        await expect(page.getByTestId("parts-waiting"), `${role} parts waiting has jobs`).not.toContainText("None");
        await visit(page, "/maintenance/weekly");
        await expect(page.getByRole("heading", { name: /^Shop week of/ }), `${role} weekly shop report`).toBeVisible();
      }
      // Shop decisions (MD1, samples.ts demo_shop_decision_samples): a truck with a part on order for a job not started
      // stays on the board with its note; a truck parked by hand whose shop work is done is offered back to the shop
      // and dispatch; the office's list of inspection certificates the shop recorded and nobody checked yet.
      if (nav.includes("/dispatch")) {
        await visit(page, "/dispatch");
        await expect(page.getByTestId("part-on-order-note").first(), `${role} board part on order`).toContainText(/^Part on order: /);
        await expect(page.getByTestId("back-from-shop"), `${role} board shop work done`).toContainText("Put it back in service?");
      }
      if (nav.includes("/maintenance") && role !== "driver") {
        await visit(page, "/maintenance");
        await expect(page.getByTestId("back-from-shop"), `${role} maintenance shop work done`).toContainText("Put it back in service?");
      }
      if (nav.includes("/fleet")) {
        await visit(page, "/fleet");
        await expect(page.getByTestId("certificates-to-check"), `${role} certificates to check`).toContainText("Not checked yet");
        // Fuel and IFTA (B130, samples.ts demo_fuel_samples): the sample receipts; what fuel cost only in the modes with
        // billing access (SEC5, owner 2026-11-12), never in the Dispatcher or Mechanic modes.
        await visit(page, "/fleet/fuel");
        const receipts = page.getByRole("list", { name: "Fuel purchases" }).locator("li");
        // Early in a quarter the samples may all be in the previous one.
        if (!(await receipts.count())) await page.getByRole("link", { name: "Previous quarter" }).click();
        await expect(receipts.first(), `${role} fuel receipts`).toBeVisible();
        if (role === "owner" || role === "office") await expect(page.getByTestId("fuel-amount").first(), `${role} fuel amounts`).toBeVisible();
        else await expect(page.getByTestId("fuel-amount"), `${role} no fuel amounts`).toHaveCount(0);
      }
      // Tickets ready to invoice (TKINV1, samples.ts ticketInvoiceSamples): billing modes see the sample customer's
      // tickets from two jobs to pick, the surcharge job's tickets with their reason, and a running total once ticked.
      if (role === "owner" || role === "office") {
        await visit(page, "/billing/tickets");
        await expect(page.getByTestId("ticket-row").first(), `${role} tickets to invoice`).toBeVisible();
        await expect(page.getByTestId("not-pickable-reason").filter({ hasText: /also charges Fuel surcharge/ }).first(), `${role} reason not pickable`).toBeVisible();
        await page.getByRole("checkbox", { name: /^Ticket / }).and(page.locator(":enabled")).first().check();
        await expect(page.getByTestId("selection-summary"), `${role} running total`).toContainText(/1 ticket from 1 order · \$[\d,]+\.\d\d before tax/);
      }
      // Modes that drive see a day with loads on My Day.
      if (role === "driver" || role === "multi") {
        await visit(page, "/driver");
        await expect(page.getByText(/\bload \d/i).first(), `${role} My Day has loads`).toBeVisible();
        // The presenter's own driver report (the seed's delay; demo_field_report_samples gives an owner without one theirs).
        await expect(page.getByRole("list", { name: "My reports" }).getByRole("listitem").first(), `${role} My reports`).toBeVisible();
      }
      // Costs, markup and profit (FIN1, samples.ts demo_cost_samples): only the Owner mode has Costs and profit. It sees
      // profit per load with sample costs (and an incomplete load), the material costs, and the Command Center item for
      // open orders below the markup after the sample cost increase; every other mode is refused and sees no cost.
      await visit(page, "/reports/profit");
      if (role === "owner") {
        await expect(page.getByRole("heading", { level: 1, name: "Profit" }), "owner Profit page").toBeVisible();
        await expect(page.getByTestId("profit-load").first(), "owner profit per load").toBeVisible();
        await expect(page.locator("[data-testid=profit-load][data-complete=yes]").first(), "owner complete load").toBeVisible();
        await expect(page.getByRole("table", { name: "Orders below markup" }).getByRole("row").nth(1), "owner orders below markup").toBeVisible();
        await visit(page, "/settings?tab=material-costs");
        await expect(page.getByRole("table", { name: "Material costs in effect today" }).getByRole("row").nth(1), "owner material costs").toBeVisible();
      } else {
        await expect(page, `${role} has no Profit page`).toHaveURL(/no-access/);
        await visit(page, "/settings?tab=material-costs");
        await expect(page.getByRole("table", { name: "Material costs in effect today" }), `${role} no material costs`).toHaveCount(0);
      }
      await visit(page, "/command-center");
      if (role === "owner") await expect(page.getByRole("listitem", { name: "Open orders below your markup after a cost increase" }), "owner cost-increase item").toBeVisible();
      else await expect(page.getByText("Open orders below your markup after a cost increase"), `${role} no cost item`).toHaveCount(0);
      // Pit tickets (PT1, samples.ts demo_pit_ticket_samples): the modes that review tickets (Owner, Office) see the sample
      // pit file in every list; the other modes have no page (no ticket review). Before the database update the page
      // says it is not available yet (DEMO_TENANTS §2).
      if (role === "owner" || role === "office") {
        await visit(page, "/tickets/pit");
        if (!(await page.getByText("Not available yet").isVisible())) {
          for (const state of ["difference", "not_ticketed", "suggested", "matched", "not_ours"]) {
            await visit(page, `/tickets/pit?state=${state}`);
            await expect(page.locator(`[data-testid="pit-row"][data-state="${state}"]`).first(), `${role} pit tickets ${state}`).toBeVisible();
          }
          await visit(page, "/tickets?view=check");
          await expect(page.getByTestId("pit-differences"), `${role} pit difference in ticket review`).toContainText("Pit says");
        }
      } else {
        await visit(page, "/tickets/pit");
        await expect(page.getByTestId("pit-row"), `${role} has no pit tickets`).toHaveCount(0);
      }
      // Money owed (Command Center, billing permission): the demo's issued sample invoices (one 45 days past due,
      // samples.ts demo_invoice_samples) show as owed and overdue; roles without billing never see the tile.
      await visit(page, "/command-center");
      if (role === "owner" || role === "office") {
        await expect(page.getByText("Money owed", { exact: true }), `${role} money owed`).toBeVisible();
        if (!(await page.getByTestId("money-owed-empty").count())) await expect(page.getByTestId("money-owed-overdue"), `${role} overdue sample invoice`).toContainText(/Oldest \d+ days? late/);
      } else {
        await expect(page.getByText("Money owed", { exact: true }), `${role} has no billing`).toHaveCount(0);
      }
      // The store app's Today screen (APP1, docs/COMPANION_APP.md §2a): the Command Center's figures from the sample day,
      // in every mode whose role gets Today in the app; money owed only with billing access; a dispatcher's loads list.
      if (role === "owner" || role === "office" || role === "dispatcher" || role === "multi") {
        await visit(page, "/today");
        await expect(page.getByRole("heading", { level: 1, name: "Today" }), `${role} Today`).toBeVisible();
        await expect(page.getByText(/could not be loaded/i), `${role} Today figures`).toHaveCount(0);
        for (const id of ["urgent", "loads", "trucks", "drivers", "reports", "tickets"]) await expect(page.getByTestId(`today-${id}`), `${role} Today ${id}`).toBeVisible();
        await expect(page.getByTestId("today-loads"), `${role} Today has the sample loads`).not.toHaveAttribute("data-value", "0");
        await expect(page.getByTestId("today-reports"), `${role} Today has the sample driver reports`).not.toHaveAttribute("data-value", "0");
        if (role === "owner" || role === "office") await expect(page.getByText("Money owed", { exact: true }), `${role} Today money owed`).toBeVisible();
        else await expect(page.getByText("Money owed", { exact: true }), `${role} Today has no billing`).toHaveCount(0);
        // Profit this week (FIN1): the Owner mode only.
        if (role === "owner") await expect(page.getByText("Profit this week", { exact: true }), "owner Today profit").toBeVisible();
        else await expect(page.getByText("Profit this week", { exact: true }), `${role} Today has no profit`).toHaveCount(0);
        await visit(page, "/today/loads");
        await expect(page.getByRole("list", { name: "Loads today" }).getByRole("listitem").first(), `${role} Today loads list`).toBeVisible();
        await visit(page, "/today/reports");
        await expect(page.getByRole("list", { name: "Driver reports" }).getByRole("listitem").first(), `${role} Today reports list`).toBeVisible();
        await visit(page, "/command-center");
      }
      // Getting started (first days): on each role's landing page; a step nothing records (tomorrow's plan, today's
      // load) is open in a fresh browser, so the dispatcher and driver checklists always show.
      if (role === "dispatcher" || role === "multi") {
        await expect(page.getByTestId("getting-started"), `${role} getting started`).toContainText("Open tomorrow's plan");
      }
      if (role === "driver") {
        await visit(page, "/driver");
        await expect(page.getByTestId("getting-started"), "driver getting started").toContainText("Do your pre-trip inspection");
      }
    }
  } finally {
    await context.clearCookies({ name: PREVIEW_COOKIE });
  }
});

// The same in a prospect demo, seen by its owner: created and refreshed the operator's way (/admin/demo), the owner
// added as `demo-owner` does. Refresh gives the existing demo the shared samples, including the owner's driver day.
test("a prospect demo's owner sees sample data in every demo mode after Refresh", async ({ page, browser, context }) => {
  test.setTimeout(900_000);
  await signInPlatform(page);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  // A fresh Prairie Lantern demo (retire an earlier one first: its owner record is already linked).
  await page.goto("/admin/demo");
  const old = page.locator("li").filter({ hasText: "Prairie Lantern Freight" }).filter({ has: page.getByRole("button", { name: "Retire" }) });
  // Bounded: a retire that silently does nothing must fail here with a message, not spin until the test times out.
  for (let i = 0; i < 10 && (await old.count()); i++) {
    await old.first().getByRole("checkbox").check();
    await old.first().getByRole("button", { name: "Retire" }).click();
    await page.waitForLoadState("load");
    await page.goto("/admin/demo");
  }
  await expect(old, "earlier Prairie Lantern demos could not be retired").toHaveCount(0);
  await page.getByRole("button", { name: /Create the Prairie Lantern Freight demo/ }).click();
  await page.waitForURL(/command-center/, { timeout: 240_000 });

  // The prospect owner, added the way scripts/platform-admin.mjs demo-owner does (service role).
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const { data: co } = await admin.from("companies").select("id").eq("name", "Prairie Lantern Freight").eq("active", true).single();
  const email = `e2e-prospect-${unique()}@demotest.example`;
  const password = `Pw-${randomUUID()}`;
  const { data: u, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  const added = await admin.rpc("platform_prospect_demo_add_owner", { p_company: co!.id, p_user: u.user.id, p_full_name: "Colby Chapman" });
  if (added.error) throw added.error;

  // Existing demo receives the samples through Refresh.
  await page.goto("/admin/demo");
  await page.locator("li").filter({ hasText: "Prairie Lantern Freight" }).getByRole("button", { name: "Refresh demo data" }).first().click();
  await page.waitForURL(/saved=refreshed/, { timeout: 240_000 });

  // Records the checks below open (samples.ts; looked up with the service role, outside the app).
  const one = async (q: PromiseLike<{ data: unknown; error: unknown }>) => { const r = await q; if (r.error) throw r.error; return r.data as { id?: string; truck_id?: string } | null; };
  const priceOrder = (await one(admin.from("orders").select("id").eq("company_id", co!.id).eq("project_name", "Rush job phoned in, price to check (sample)").maybeSingle()))?.id;
  const operatorDraft = (await one(admin.from("orders").select("id").eq("company_id", co!.id).eq("project_name", "Phoned-in order, not confirmed yet (sample)").eq("status", "draft").limit(1).maybeSingle()))?.id;
  const readingTruck = (await one(admin.from("truck_readings").select("truck_id").eq("company_id", co!.id).eq("note", "Demo: one digit typed wrong").limit(1).maybeSingle()))?.truck_id;
  const sampleDriver = (await one(admin.from("drivers").select("id").eq("company_id", co!.id).eq("active", true).is("hauler_id", null).order("name").limit(1).maybeSingle()))?.id;
  const limitCustomer = (await one(admin.from("customers").select("id").eq("company_id", co!.id).not("credit_limit_cents", "is", null).limit(1).maybeSingle()))?.id;
  for (const [what, id] of Object.entries({ priceOrder, operatorDraft, readingTruck, sampleDriver, limitCustomer })) expect(id, `${what} sample exists`).toBeTruthy();

  // Delivery per mile (DLV1): the sample job site in a town has an order; the owner sees the rate, the Dispatcher modes
  // (no sales money) see the miles without any dollar amount, also on the card's details.
  const townSite = ((await one(admin.from("site_delivery_towns").select("site_id").eq("company_id", co!.id).limit(1).maybeSingle())) as { site_id?: string } | null)?.site_id;
  const deliveryOrder = townSite
    ? (await one(admin.from("orders").select("id").eq("company_id", co!.id).eq("site_id", townSite).neq("status", "canceled").neq("status", "draft").order("order_date", { ascending: false }).limit(1).maybeSingle()))?.id
    : null;
  expect(deliveryOrder, "delivery sample order exists").toBeTruthy();
  await visit(page, `/orders/${deliveryOrder}`);
  await closeDemoWelcomeIfShown(page);
  await expect(page.getByTestId("delivery-line"), "owner sees the delivery rate").toContainText("$4.00");
  try {
    for (const role of ["dispatcher", "multi"] as const) {
      await context.addCookies([{ name: PREVIEW_COOKIE, value: role, url: new URL("/", page.url()).href }]);
      await visit(page, `/orders/${deliveryOrder}`);
      await closeDemoWelcomeIfShown(page);
      const line = page.getByTestId("delivery-line");
      await expect(line, `${role} sees the delivery miles`).toContainText(/Delivery: \d+(\.\d)? mi one way per load/);
      const card = page.locator("section, div").filter({ has: line }).filter({ hasText: "Delivery per mile" }).last();
      await expect(card, `${role}: no dollar amounts on the delivery card`).not.toContainText("$");
    }
  } finally {
    await context.clearCookies({ name: PREVIEW_COOKIE });
  }

  // Own-order actions (MD1, samples.ts ownDraftSample): the operator ran Refresh, so the draft is theirs; in the
  // Dispatcher modes (orders.create, no orders.edit) they may still confirm or cancel their own draft.
  try {
    for (const role of ["dispatcher", "multi"] as const) {
      await context.addCookies([{ name: PREVIEW_COOKIE, value: role, url: new URL("/", page.url()).href }]);
      await visit(page, `/orders/${operatorDraft}`);
      await closeDemoWelcomeIfShown(page);
      await expect(page.getByRole("button", { name: "Cancel order" }), `${role} cancels own draft`).toBeVisible();
      await expect(page.getByRole("button", { name: "Confirm order" }), `${role} confirms own draft`).toBeVisible();
    }
  } finally {
    await context.clearCookies({ name: PREVIEW_COOKIE });
  }

  const owner = await browser.newPage();
  await owner.goto("/login");
  await owner.getByLabel("Email or username").fill(email);
  await owner.getByLabel("Password").fill(password);
  await owner.getByRole("button", { name: "Sign in" }).click();
  await owner.waitForURL(/command-center/);
  await closeDemoWelcome(owner);
  // Plan the day works for a tractor fleet: each tractor is planned with a trailer.
  await visit(owner, "/dispatch/plan");
  await expect(owner.getByRole("region", { name: /Proposed assignments/ })).toContainText("+ trailer");
  // Truck 207 is out of service in the Prairie Lantern sample fleet: listed as unavailable all day, with the reason.
  await expect(owner.getByRole("region", { name: /Unavailable resources/ })).toContainText(/Truck 207 · Out of service/);
  // Smart Dispatch proposes tractors with a trailer (all-tractor fleet; the 2026-10-14 fix).
  await visit(owner, "/dispatch?horizon=7");
  const smart = owner.getByRole("group", { name: "Smart Dispatch" }).or(owner.locator('[aria-label="Smart Dispatch"]'));
  if (await smart.getByText(/unassigned load/).count()) await expect(smart.getByText(/Proposed:/).first()).toBeVisible();
  // Billing shows every state in a demo: an order ready to bill and one handed off (samples.ts billing()).
  await visit(owner, "/billing");
  const views = owner.getByRole("navigation", { name: "Billing views" });
  await expect(views.getByRole("link", { name: /Ready to bill\s*\d/ })).toBeVisible();
  await expect(views.getByRole("link", { name: /Handed off\s*\d/ })).toBeVisible();
  // Two businesses (samples.ts billingEntities) and a simulated Send to QuickBooks: nothing leaves the demo.
  await visit(owner, "/billing/setup");
  await expect(owner.getByRole("heading", { name: /Stone & Sand \(demo\)/ })).toBeVisible();
  await expect(owner.getByText(/QuickBooks is not connected in demo companies/).first()).toBeVisible();
  // Invoicing (B99, samples.ts): Taviron issues the demo's invoices — one past due, one partly paid, one paid.
  await visit(owner, "/billing/invoices");
  await expect(owner.getByRole("table", { name: "Receivables by age" })).toBeVisible();
  await expect(owner.getByRole("table", { name: "Invoices" })).toContainText(/INV-\d{4,}/);
  await expect(owner.getByText(/invoice(s)? past due/).first()).toBeVisible();
  // Revenue check (B110): the demo's delivered work held up by review or exceptions appears with its estimated value.
  await visit(owner, "/billing/leaks");
  await expect(owner.getByRole("list", { name: "Billing held up" })).toBeVisible();
  // GPS and hours (B101, samples.ts): hand-entered sample positions with one stale truck, and drivers' hours.
  await visit(owner, "/fleet/locations");
  await expect(owner.getByRole("list", { name: "Truck positions" })).toContainText("Sample (demo)");
  await expect(owner.getByRole("list", { name: "Truck positions" }).getByText("Stale").first()).toBeVisible();
  await expect(owner.getByRole("list", { name: "Drivers' hours" })).toContainText(/Drive \d/);
  // A company that lets QuickBooks issue its invoices gets Send to QuickBooks instead (simulated in a demo).
  await admin.from("invoicing_settings").update({ issuer: "quickbooks" }).eq("company_id", co!.id);
  await visit(owner, "/billing?view=handed_off");
  await owner.getByRole("button", { name: "Send to QuickBooks" }).first().click();
  await expect(owner.getByText(/Demo: simulated sending invoice/).first()).toBeVisible();
  await expect(owner.getByText("Simulated").first()).toBeVisible();
  // Site directions verification (samples.ts siteDirections): a safety/access critical site nobody verified is flagged.
  const { data: flagged } = await admin.from("customer_sites").select("customer_id").eq("company_id", co!.id).eq("directions_risk", "safety_access").is("directions_verified_at", null).limit(1).single();
  await visit(owner, `/customers/${flagged!.customer_id}`);
  await expect(owner.getByText("Directions not verified").first()).toBeVisible();
  await expect(owner.getByText("Safety or access critical").first()).toBeVisible();
  // Colby's own touches (prairie-lantern-colby.ts): the Southfield lane and his friend Cam Webster as a driver.
  await visit(owner, `/orders?q=${encodeURIComponent("Southfield Crossing")}`);
  await expect(owner.getByText("Southfield Crossing Distribution").filter({ visible: true }).first()).toBeVisible();
  await visit(owner, "/employees?q=Cam");
  await expect(owner.getByText("Cam Webster").first()).toBeVisible();
  const filled: Record<string, RegExp> = { "/maintenance": /No open work orders/, "/time-off": /No requests yet/, "/quotes": /No quotes yet/, "/communications": /No conversations yet/, "/field-reports": /No reports to resolve/ };
  const ownerContext = owner.context();
  try {
    for (const role of PREVIEW_ROLES) {
      await ownerContext.addCookies([{ name: PREVIEW_COOKIE, value: role, url: new URL("/", owner.url()).href }]);
      await visit(owner, "/command-center");
      const nav = await sidebarHrefs(owner);
      for (const href of nav) {
        await visit(owner, href);
        await expect(owner.getByText("This page could not be loaded"), `${role} ${href}`).toHaveCount(0);
        const empty = filled[href];
        if (empty) await expect(owner.getByText(empty), `${role} ${href} has sample data`).toHaveCount(0);
      }
      if (nav.includes("/dispatch")) {
        await visit(owner, "/dispatch?view=routes");
        await expect(owner.getByText(/No assigned loads on this day/), `${role} routes view has routes`).toHaveCount(0);
        await visit(owner, "/dispatch?view=timeline");
        await expect(owner.getByRole("table", { name: "Trucks by hour" }).getByRole("button").first(), `${role} timeline has loads`).toBeVisible();
      }
      // Support center (B138, samples.ts demo_support_samples): cases with types, one waiting past the reply target.
      if (nav.includes("/support")) {
        await visit(owner, "/support?filter=all");
        await expect(owner.getByRole("table", { name: "Support cases" }), `${role} support has cases`).toBeVisible();
      }
      if (role === "driver" || role === "multi") {
        await visit(owner, "/driver");
        await expect(owner.getByText(/\bload \d/i).first(), `${role} My Day has loads`).toBeVisible();
        await expect(owner.getByText(/Last checked by the office|Not checked by the office yet/), `${role} My Day shows site directions status`).not.toHaveCount(0);
        // Pickups (UX7, samples.ts orderPickups): where to load, and one tap to the maps app for the pickup and the site.
        await expect(owner.getByText(/^Pick up at /).first(), `${role} My Day shows the pickup`).toBeVisible();
        await expect(owner.getByRole("link", { name: "Navigate to pickup" }).first()).toHaveAttribute("href", /^https:\/\/www\.google\.com\/maps\/dir\//);
        await expect(owner.getByRole("link", { name: "Navigate to site" }).first()).toHaveAttribute("href", /destination=/);
        // Colby's own driver report (DP1, demo_field_report_samples: each demo owner who drives relief gets one).
        await expect(owner.getByRole("list", { name: "My reports" }).getByText("Equipment problem").first(), `${role} My reports`).toBeVisible();
      }
      // Price to be checked (M1, samples.ts priceCheckSample): the phoned-in order is marked; Owner and Office confirm
      // the price, Dispatcher sees who decides.
      if (role === "owner" || role === "office" || role === "dispatcher") {
        await visit(owner, `/orders/${priceOrder}`);
        await expect(owner.getByText("Price to be checked", { exact: true }), `${role} price to be checked`).toBeVisible();
        await expect(owner.getByRole("button", { name: "Confirm price" }), `${role} confirm price`).toHaveCount(role === "dispatcher" ? 0 : 1);
      }
      // Standing jobs (RO1, samples.ts standingJobSample): the weekly sample's drafts are on the Command Center and the
      // confirm screen. The operator's Refresh prepared them, so Owner and Office confirm; Dispatcher sees who decides.
      if (role === "owner" || role === "office" || role === "dispatcher") {
        await visit(owner, "/command-center");
        await expect(owner.getByRole("link", { name: /Standing jobs to confirm/ }).first(), `${role} standing jobs on the Command Center`).toBeVisible();
        await visit(owner, "/orders/standing/confirm");
        await expect(owner.getByRole("heading", { name: "Standing jobs to confirm" }), `${role} confirm screen`).toBeVisible();
        await expect(owner.getByText("Weekly stone, Mon to Fri (sample)", { exact: false }).first(), `${role} standing sample drafts`).toBeVisible();
        if (role === "dispatcher") await expect(owner.getByText(/confirms this one/).first()).toBeVisible();
        else await expect(owner.getByRole("button", { name: "Confirm", exact: true }).first(), `${role} confirms`).toBeVisible();
        await visit(owner, "/orders/standing");
        await expect(owner.getByRole("link", { name: "Weekly stone, Mon to Fri (sample)" }).or(owner.getByText("Weekly stone, Mon to Fri (sample)")).first(), `${role} standing jobs list`).toBeVisible();
      }
      // Own-order actions: the operator's draft is not Colby's, so Dispatcher mode offers him no cancel on it.
      if (role === "dispatcher") {
        await visit(owner, `/orders/${operatorDraft}`);
        await expect(owner.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await expect(owner.getByRole("button", { name: "Cancel order" }), "dispatcher cannot cancel someone else's draft").toHaveCount(0);
      }
      // Customer money fields (L1, samples.ts creditLimitSample): the fictional credit limit for billing roles only.
      if (role === "owner" || role === "office" || role === "dispatcher") {
        await visit(owner, `/customers/${limitCustomer}`);
        await expect(owner.getByRole("heading", { level: 1 }).first()).toBeVisible();
        if (role === "dispatcher") await expect(owner.getByText(/Credit limit/), "dispatcher sees no credit limit").toHaveCount(0);
        else await expect(owner.getByLabel("Credit limit ($)"), `${role} credit limit`).toHaveValue("25000.00");
      }
      // Shop decisions (MD1): the truck with the wrong reading lists the reading the feed did not use, with Mark as wrong.
      if (role === "owner" || role === "office" || role === "mechanic") {
        await visit(owner, `/fleet/trucks/${readingTruck}`);
        await expect(owner.getByTestId("readings-not-used"), `${role} readings not used`).toContainText("Readings not used");
        await expect(owner.getByTestId("truck-readings").getByRole("button", { name: /^Mark the reading .+ as wrong$/ }).first(), `${role} mark as wrong`).toBeVisible();
      }
      // Driver QR sign-in (DS1): in a demo the code is a labelled sample that signs nothing in.
      if (role === "owner") {
        await visit(owner, `/fleet/drivers/${sampleDriver}`);
        await owner.getByTestId("show-sign-in-qr").click();
        const qr = owner.getByRole("dialog");
        await expect(qr.getByText("Demo: a sample code. Nothing signs in.")).toBeVisible();
        await expect(qr.getByTestId("sign-in-qr")).toBeVisible();
        await qr.getByRole("button", { name: "Close", exact: true }).last().click();
        await expect(qr).toHaveCount(0);
      }
    }
  } finally {
    await ownerContext.clearCookies({ name: PREVIEW_COOKIE });
    await owner.close();
    await context.clearCookies({ name: PREVIEW_COOKIE });
  }
});
