// SCAN2 "Scan ticket" for owners and the office (owner 2026-11-29): a Scan ticket button on the phone's Today screen
// and on the Tickets page; Taviron (never the AI) matches the load across every driver and truck and says why; the
// person confirms; the ticket is saved through the normal office entry on that load, with the load's driver and the
// photo attached. The AI reading is mocked in the browser (the /tickets/scan answers); the local stack has no AI
// provider, so the "AI off" cases are the real server's answer. Fictional records only.
import { expect, test, type Page, type Route } from "@playwright/test";
import { join } from "node:path";
import pg from "pg";
import { office } from "./driver-fixture";
import { signIn, unique } from "./helpers";

test.describe.configure({ mode: "serial", timeout: 150_000 });

const TOP_LINE = "00000000-0000-4000-8000-000000000001";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const SHOTS = process.env.SCAN2_SHOTS;
const PHOTO = join(process.cwd(), "tests/fixtures/ai-tickets/scale-ticket.png");
const PHOTO_2 = join(process.cwd(), "tests/fixtures/ai-tickets/load-ticket.png");

async function sql(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** Today: one order with two loads on two trucks with two drivers (each the only load of its truck), or on one truck. */
async function twoLoadsToday(opts: { sameTruck?: boolean } = {}) {
  const id = unique();
  return office(async (q) => {
    const ins = async (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      return (await q(`insert into public.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row))).rows[0].id as string;
    };
    const today = (await q("select (now() at time zone coalesce((select timezone from public.company_settings limit 1), 'America/Chicago'))::date::text as d")).rows[0].d as string;
    const verified = new Date().toISOString();
    const far = new Date(Date.now() + 600 * 86_400_000).toISOString().slice(0, 10);
    const driver = async (name: string) => {
      const d = await ins("drivers", { name });
      await ins("driver_qualifications", { driver_id: d, kind: "cdl", cdl_class: "A", expires_on: far, verified_at: verified });
      await ins("driver_qualifications", { driver_id: d, kind: "medical_card", expires_on: far, verified_at: verified });
      return d;
    };
    const d1 = await driver(`Scan Driver A ${id}`);
    const d2 = await driver(`Scan Driver B ${id}`);
    const t1 = await ins("trucks", { unit_number: `SCA-${id}`, truck_type: "tri_axle_dump" });
    const t2 = await ins("trucks", { unit_number: `SCB-${id}`, truck_type: "tri_axle_dump" });
    const cust = await q("select id from public.customers where name = 'Prairie View Landscaping' and company_id = $1", [TOP_LINE]);
    const mats = await q("select id from public.materials where code = 'GRV-53' and company_id = $1", [TOP_LINE]);
    const r = await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      site_line1: "100 Scan Site Rd (test)", customer_id: cust.rows[0].id, order_date: today, project_name: `Office scan e2e ${id}`,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: mats.rows[0].id, description: "Gravel #53 limestone", unit_code: "ton", quantity: "44", unit_rate_cents: 1000 }],
    })]);
    const o = r.rows[0].r as { order_id: string; order_number: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
    await q("select public.update_order_schedule($1, null, $2::jsonb)", [o.order_id, JSON.stringify({ scheduled_start: today, scheduled_end: today })]);
    await q("select public.set_order_status($1, 'scheduled', '')", [o.order_id]);
    const plan = async (start: string, end: string) => ((await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: o.order_id, load_date: today, start_time: start, end_time: end, planned_quantity: "22", unit_code: "ton" })])).rows[0].r as { load_id: string }).load_id;
    const l1 = await plan("07:00", "08:00");
    const l2 = await plan("09:00", "10:00");
    await q("select public.assign_load($1, $2, null, $3, '', null)", [l1, t1, d1]);
    await q("select public.assign_load($1, $2, null, $3, '', null)", [l2, opts.sameTruck ? t1 : t2, d2]);
    const num = (l: string) => q("select load_number from public.order_loads where id = $1", [l]).then((x) => x.rows[0].load_number as number);
    return { id, orderNumber: o.order_number, today, loads: [{ id: l1, number: await num(l1), truck: `SCA-${id}`, driver: d1 }, { id: l2, number: await num(l2), truck: opts.sameTruck ? `SCA-${id}` : `SCB-${id}`, driver: d2 }] };
  });
}

/** The tickets saved with this paper number: on which load, with which driver, and how many photos. */
const ticketsWith = (ref: string) => sql(
  `select t.load_id, t.driver_id, t.quantity::float8::text as quantity, t.unit_code, t.status,
          (select count(*)::int from public.ticket_attachments a where a.company_id = t.company_id and a.ticket_number = t.ticket_number and a.status = 'attached') photos
     from public.delivery_tickets t where t.external_reference = $1 and t.status not in ('voided', 'superseded')`, [ref]);

/**
 * Choose photos with the Scan ticket button, once the page is running in the browser (React has wired up the photo
 * input; a file chosen before that is ignored, as on a slow phone before the page finished loading).
 */
async function choosePhotos(page: Page, files: string | string[]) {
  await page.waitForFunction(() => {
    const el = document.querySelector("#office-scan-photo");
    return Boolean(el && Object.keys(el).some((k) => k.startsWith("__reactProps")));
  }, undefined, { timeout: 60_000 });
  await page.locator("#office-scan-photo").setInputFiles(files);
  await expect(page.getByRole("dialog")).toBeVisible({ timeout: 30_000 });
}

async function mockAi(page: Page, readings: Array<Record<string, unknown>>) {
  let i = 0;
  await page.route("**/tickets/scan", async (route: Route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ready: true } });
    const reading = readings[Math.min(i++, readings.length - 1)];
    return route.fulfill({ json: { ai: "read", reading: { readable: true, date: null, gross_weight: null, tare_weight: null, net_weight: null, weight_unit: null, material: null, unit: null, ...reading } } });
  });
}

test.describe("on the phone", () => {
  test.use({ userAgent: IPHONE, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  test("AI mocked: scan on Today, Taviron picks the load by its truck, Confirm saves it on that load with the photo and the load's driver", async ({ page }) => {
    const f = await twoLoadsToday();
    const ref = `SC-${f.id}`;
    await signIn(page, "office");
    await page.goto("/today");
    await expect(page.getByRole("heading", { name: "Today", level: 1 })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("office-scan-button")).toBeVisible();
    await shot(page, "1-phone-today-scan-button");
    await mockAi(page, [{ ticket_number: ref, material: "Gravel #53 limestone", quantity: 21.36, unit: "TN", truck: f.loads[1].truck }]);

    await choosePhotos(page, PHOTO);
    const sheet = page.getByRole("dialog", { name: "Check the ticket" });
    await expect(sheet.getByTestId("office-scan-summary")).toHaveText(`Truck ${f.loads[1].truck} · Load ${f.loads[1].number} for Prairie View Landscaping · 21.36 t · ticket ${ref}`, { timeout: 30_000 });
    await expect(sheet.getByTestId("office-scan-why")).toContainText("Load picked by Taviron");
    await expect(sheet.getByTestId("office-scan-why")).toContainText(`Truck ${f.loads[1].truck} on the ticket is this load's truck (Scan Driver B ${f.id} driving).`);
    await expect(sheet.getByTestId("office-scan-ai")).toContainText('Numbers marked "Read by AI" were read from the photo');
    for (const tag of ["paper", "truck", "quantity", "unit"]) await expect(sheet.getByTestId(`ai-${tag}`)).toBeVisible();
    await expect(sheet.getByTestId("office-scan-unit-shown")).toHaveText("t");
    const confirm = sheet.getByTestId("office-scan-confirm");
    await expect(confirm).toHaveText(/^Confirm 21\.36 tons?$/);
    await shot(page, "2-phone-check-the-ticket");
    // Nothing is saved before Confirm.
    expect(await ticketsWith(ref)).toHaveLength(0);
    await confirm.click();
    const done = page.getByRole("dialog", { name: "Ticket saved" });
    await expect(done.getByTestId("office-scan-saved")).toContainText(`saved on Load ${f.loads[1].number} for Prairie View Landscaping, truck ${f.loads[1].truck} with its photo.`, { timeout: 30_000 });
    await shot(page, "3-phone-ticket-saved");
    const rows = await ticketsWith(ref);
    expect(rows).toEqual([expect.objectContaining({ load_id: f.loads[1].id, driver_id: f.loads[1].driver, quantity: "21.36", unit_code: "ton", status: "submitted", photos: 1 })]);
    await done.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("a stack of two: each ticket matched to its own load and saved; Next ticket moves on", async ({ page }) => {
    const f = await twoLoadsToday();
    const [refA, refB] = [`SA-${f.id}`, `SB-${f.id}`];
    await signIn(page, "owner");
    await page.goto("/today");
    await expect(page.getByTestId("office-scan-button")).toBeVisible({ timeout: 30_000 });
    await mockAi(page, [
      { ticket_number: refA, quantity: 20, unit: "tons", truck: f.loads[0].truck },
      { ticket_number: refB, quantity: 19.5, unit: "tons", truck: f.loads[1].truck },
    ]);
    await choosePhotos(page, [PHOTO, PHOTO_2]);
    const sheet = page.getByRole("dialog", { name: "Check the ticket" });
    await expect(sheet).toContainText("1 more waiting", { timeout: 30_000 });
    await expect(sheet.getByTestId("office-scan-summary")).toContainText(`Truck ${f.loads[0].truck} · Load ${f.loads[0].number}`, { timeout: 30_000 });
    await sheet.getByTestId("office-scan-confirm").click();
    const done = page.getByRole("dialog", { name: "Ticket saved" });
    await expect(done.getByTestId("office-scan-saved")).toContainText("with its photo.", { timeout: 30_000 });
    await done.getByRole("button", { name: /Next ticket/ }).click();
    const second = page.getByRole("dialog", { name: "Check the ticket" });
    await expect(second.getByTestId("office-scan-summary")).toContainText(`Truck ${f.loads[1].truck} · Load ${f.loads[1].number}`, { timeout: 30_000 });
    await second.getByTestId("office-scan-confirm").click();
    await expect(page.getByRole("dialog", { name: "Ticket saved" }).getByTestId("office-scan-saved")).toContainText("with its photo.", { timeout: 30_000 });
    await expect(page.getByRole("dialog", { name: "Ticket saved" }).getByTestId("office-scan-another")).toBeVisible();
    await shot(page, "4-phone-stack-second-saved");
    expect((await ticketsWith(refA))[0]).toMatchObject({ load_id: f.loads[0].id, photos: 1 });
    expect((await ticketsWith(refB))[0]).toMatchObject({ load_id: f.loads[1].id, photos: 1 });

    // Scanning the same paper ticket again: a possible second copy is warned and needs the person's tick.
    await page.getByRole("dialog", { name: "Ticket saved" }).getByRole("button", { name: "Done" }).click();
    await choosePhotos(page, PHOTO);
    const again = page.getByRole("dialog", { name: "Check the ticket" });
    await expect(again.getByTestId("office-scan-duplicate").first()).toContainText(`Paper ticket ${refB} is already on ticket`, { timeout: 30_000 });
    // Both of the order's loads have their ticket now: they are not offered, and nothing is picked for the person.
    await expect(again.getByTestId("office-scan-summary")).toHaveCount(0);
    await expect(again.getByTestId("office-scan-confirm")).toBeDisabled();
    await again.getByRole("button", { name: "Close without saving" }).click();
    expect(await ticketsWith(refB)).toHaveLength(1);
  });
});

test("a number from the company's printed pads goes in Pad ticket #, and the ticket is saved with it", async ({ page }) => {
  const f = await twoLoadsToday();
  // One blank ticket printed, as the print page does (TKP1): its number is one of the company's own.
  const pad = await office(async (q) => String(((await q("select public.ticket_pad_reserve(1, gen_random_uuid()) as r")).rows[0].r as { first_number: number | string }).first_number));
  await signIn(page, "office");
  await page.goto("/tickets");
  await expect(page.getByTestId("office-scan-button")).toBeVisible({ timeout: 30_000 });
  await shot(page, "5-desktop-tickets-scan-button");
  await mockAi(page, [{ ticket_number: pad, quantity: 15, unit: "tons", truck: f.loads[0].truck }]);
  await choosePhotos(page, PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  await expect(sheet.getByTestId("office-scan-summary")).toContainText(`ticket ${pad}`, { timeout: 30_000 });
  await expect(sheet.getByLabel("Pad ticket #")).toHaveValue(pad);
  await expect(sheet.getByTestId("ai-pad")).toBeVisible();
  await expect(sheet.getByLabel("Paper / scale ticket #")).toHaveValue("");
  await sheet.getByTestId("office-scan-confirm").click();
  await expect(page.getByRole("dialog", { name: "Ticket saved" }).getByTestId("office-scan-saved")).toContainText("with its photo.", { timeout: 30_000 });
  const rows = await sql("select load_id, pad_number::text pad from public.delivery_tickets where pad_number = $1 and status not in ('voided', 'superseded')", [pad]);
  expect(rows).toEqual([{ load_id: f.loads[0].id, pad }]);
});

test("AI off, on the Tickets page: the person types the numbers and the load is still matched from them", async ({ page }) => {
  const f = await twoLoadsToday();
  const ref = `SO-${f.id}`;
  await signIn(page, "office");
  await page.goto("/tickets");
  await choosePhotos(page, PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  await expect(sheet.getByTestId("office-scan-ai")).toContainText("Taviron doesn't read the photo for you yet", { timeout: 30_000 });
  await expect(sheet.getByTestId("ai-paper")).toHaveCount(0);
  await sheet.getByLabel("Paper / scale ticket #").fill(ref);
  await sheet.getByLabel("Truck on the ticket").fill(f.loads[0].truck.toLowerCase());
  await expect(sheet.getByTestId("office-scan-summary")).toContainText(`Truck ${f.loads[0].truck} · Load ${f.loads[0].number} for Prairie View Landscaping`, { timeout: 20_000 });
  await expect(sheet.getByTestId("office-scan-why")).toContainText("Load picked by Taviron");
  await sheet.getByLabel("Quantity on the ticket").fill("18");
  await expect(sheet.getByTestId("office-scan-confirm")).toHaveText(/^Confirm 18 tons$/);
  await shot(page, "6-desktop-ai-off-typed");
  await sheet.getByTestId("office-scan-confirm").click();
  await expect(page.getByRole("dialog", { name: "Ticket saved" }).getByTestId("office-scan-saved")).toContainText("with its photo.", { timeout: 30_000 });
  expect((await ticketsWith(ref))[0]).toMatchObject({ load_id: f.loads[0].id, driver_id: f.loads[0].driver, quantity: "18", photos: 1 });
});

test("unclear match: the same truck on two loads asks the person to choose; nothing is picked silently", async ({ page }) => {
  const f = await twoLoadsToday({ sameTruck: true });
  const ref = `SU-${f.id}`;
  await signIn(page, "office");
  await page.goto("/tickets");
  await choosePhotos(page, PHOTO);
  const sheet = page.getByRole("dialog", { name: "Check the ticket" });
  await sheet.getByLabel("Paper / scale ticket #").fill(ref, { timeout: 30_000 });
  await sheet.getByLabel("Truck on the ticket").fill(f.loads[0].truck);
  await expect(sheet.getByTestId("office-scan-choose")).toContainText("More than one load could be this ticket", { timeout: 20_000 });
  await expect(sheet.getByTestId("office-scan-confirm")).toHaveText("Choose the load first");
  await expect(sheet.getByTestId("office-scan-confirm")).toBeDisabled();
  await shot(page, "7-desktop-choose-load");
  await sheet.getByTestId("office-scan-list").getByText(`Load ${f.loads[1].number} for Prairie View Landscaping`).click();
  await expect(sheet.getByTestId("office-scan-why")).toContainText("Load you chose");
  await sheet.getByLabel("Quantity on the ticket").fill("17");
  await sheet.getByTestId("office-scan-confirm").click();
  await expect(page.getByRole("dialog", { name: "Ticket saved" }).getByTestId("office-scan-saved")).toBeVisible({ timeout: 30_000 });
  expect((await ticketsWith(ref))[0]).toMatchObject({ load_id: f.loads[1].id });
});

test("a dispatcher without tickets.edit sees no Scan ticket button, and the reading refuses them", async ({ page }) => {
  await sql("delete from public.role_permissions where company_id = $1 and role = 'dispatcher' and permission = 'tickets.edit'", [TOP_LINE]);
  try {
    await signIn(page, "dispatcher");
    await page.goto("/tickets");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("office-scan-button")).toHaveCount(0);
    expect((await page.request.get("/tickets/scan")).status()).toBe(403);
    await page.goto("/today");
    await expect(page.getByRole("heading", { name: "Today", level: 1 })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("office-scan-button")).toHaveCount(0);
  } finally {
    await sql("insert into public.role_permissions (company_id, role, permission) values ($1, 'dispatcher', 'tickets.edit') on conflict do nothing", [TOP_LINE]);
  }
});
