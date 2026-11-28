import { mkdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { expect, test, type Browser, type Page } from "@playwright/test";
import pg from "pg";
import { totp } from "./mfa";
import { startStripeMock, type StripeMock } from "./stripe-mock";
import { PASSWORD } from "./users";

// PAY1 Taviron billing in the browser, with Stripe MOCKED (tests/e2e/stripe-mock.ts): never a call to Stripe.
// Two ways to run it:
//   * the app started WITHOUT Stripe settings: the owner sees "Billing is not set up yet" (and can still accept the
//     agreement); the console says so too;
//   * the app started with E2E Stripe settings (E2E_STRIPE_MOCK=1 here, and on the server STRIPE_SECRET_KEY=
//     sk_test_e2emockkey0000000000, STRIPE_WEBHOOK_SECRET=whsec_e2emocksecret00000000, STRIPE_API_BASE=
//     http://127.0.0.1:12111): Admin marks the agreement signed; the owner goes to (mock) Checkout; signed webhooks
//     record the payment and the subscription; failed payment banner; 14 days later read-only (a write is refused with
//     the message); paid again restores; grown past the plan → confirm; console overview and founding discount.
// Its own company and people (never Top Line, which other runs use). Screenshots (deviceScaleFactor 2) go to PAY1_SHOTS.
test.describe.configure({ mode: "serial" });

const MOCKED = process.env.E2E_STRIPE_MOCK === "1";
const SECRET = "whsec_e2emocksecret00000000";
const SHOTS = process.env.PAY1_SHOTS ?? "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page: Page, name: string, fullPage = true) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); };

const COMPANY = { slug: "e2e-pay1-billing", name: "Copperleaf Haul (e2e billing)" };
const OWNER = { email: "e2e-pay1-owner@tavirontest.example", name: "Paula Payer" };
const ADMIN = { email: "e2e-pay1-admin@tavirontest.example", name: "Ari Admin" };
let companyId = "";
let ownerSecret = "";
let adminSecret = "";
let mock: StripeMock | null = null;

async function db<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

function clients() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!, key = process.env.SUPABASE_SERVICE_ROLE_KEY!, anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  if (!/127\.0\.0\.1|localhost/.test(url)) throw new Error("local database only");
  return { url, anon, admin: createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } }) };
}

/** A sign-in with a fresh authenticator app (and saved recovery codes, which money access needs). Local database only. */
async function ensurePerson(who: { email: string; name: string }, setup: (id: string) => Promise<void>): Promise<string> {
  const { url, anon, admin } = clients();
  const { data: existing } = await admin.from("profiles").select("id").eq("email", who.email).maybeSingle();
  let id = (existing as { id: string } | null)?.id;
  if (!id) {
    const { data, error } = await admin.auth.admin.createUser({ email: who.email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: who.name } });
    if (error) throw error;
    id = data.user.id;
  }
  await setup(id);
  const { data: old } = await admin.auth.admin.mfa.listFactors({ userId: id });
  // Removing a verified factor needs a permit (20261120025900 guard on auth.mfa_factors); service role only.
  await admin.rpc("mfa_service_permit", { p_user: id });
  for (const f of old?.factors ?? []) await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: id });
  const user = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error: sErr } = await user.auth.signInWithPassword({ email: who.email, password: PASSWORD });
  if (sErr) throw sErr;
  const { data: f, error: eErr } = await user.auth.mfa.enroll({ factorType: "totp", friendlyName: `e2e pay1 ${Date.now()}` });
  if (eErr) throw eErr;
  const { error: vErr } = await user.auth.mfa.challengeAndVerify({ factorId: f.id, code: totp(f.totp.secret) });
  if (vErr) throw vErr;
  await user.rpc("mfa_recovery_generate");
  await user.rpc("mfa_recovery_confirm");
  // Set up on purpose: recorded as known, so it is not reported as a change made outside Taviron (20261120025900).
  await admin.rpc("mfa_service_sync", { p_user: id });
  return f.totp.secret;
}

async function nextWindowCode(page: Page, secret: string): Promise<string> {
  await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 500);
  return totp(secret);
}

async function signInWith(browser: Browser, who: { email: string }, secret: string) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.getByLabel(/^Email/).fill(who.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => u.pathname === "/mfa");
  await page.getByLabel("6-digit code").fill(await nextWindowCode(page, secret));
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL((u) => u.pathname !== "/mfa");
  return { ctx, page };
}

/** A Stripe event signed the way Stripe signs it, posted to the webhook. */
async function webhook(page: Page, type: string, object: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: `evt_e2e${now}${Math.random().toString(36).slice(2, 10)}`, object: "event", type, livemode: false, created: now, data: { object } });
  const sig = createHmac("sha256", SECRET).update(`${now}.${body}`).digest("hex");
  return page.request.post("/api/stripe/webhook", { data: body, headers: { "content-type": "application/json", "stripe-signature": `t=${now},v1=${sig}` } });
}

const billingRow = () => db(async (c) => (await c.query<{ cus: string | null; sub: string | null }>("select stripe_customer_id cus, stripe_subscription_id sub from private.company_billing where company_id = $1", [companyId])).rows[0] ?? { cus: null, sub: null });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  if (MOCKED) mock = await startStripeMock();
  companyId = await db(async (c) => {
    const found = await c.query<{ id: string }>("select id from public.companies where slug = $1", [COMPANY.slug]);
    const id = found.rows[0]?.id ?? (await c.query<{ id: string }>("select private.create_company($1, $2) id", [COMPANY.name, COMPANY.slug])).rows[0].id;
    // A fresh start every run: no billing records, no trucks, the Starter plan set by Taviron, the onboarding fee due.
    await c.query("delete from private.billing_payments where company_id = $1", [id]);
    await c.query("delete from private.company_billing where company_id = $1", [id]);
    await c.query("delete from private.tier_changes where company_id = $1", [id]);
    await c.query("delete from private.subscription_grace where company_id = $1", [id]);
    await c.query("delete from private.subscription_events where company_id = $1", [id]);
    await c.query("delete from public.trucks where company_id = $1", [id]);
    const plan = (await c.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'starter' order by version desc limit 1")).rows[0].id;
    await c.query(`insert into private.company_lifecycle (company_id, plan_version_id, terms, offer, agreed_monthly_cents, onboarding_fee_cents, onboarding_fee_status, stage, go_live_on, live_at)
                   values ($1, $2, 'monthly', 'standard', 24900, 9900, 'due', 'fee_due', null, null)
                   on conflict (company_id) do update set plan_version_id = excluded.plan_version_id, terms = 'monthly', offer = 'standard', agreed_monthly_cents = 24900,
                     onboarding_fee_cents = 9900, onboarding_fee_status = 'due', onboarding_fee_note = '', stage = 'fee_due', go_live_on = null, live_at = null, commitment_start = null`, [id, plan]);
    return id;
  });
  ownerSecret = await ensurePerson(OWNER, (uid) => db(async (c) => {
    await c.query(`insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)
                   on conflict (company_id, user_id) do update set role = 'owner', active = true`, [companyId, uid]);
    await c.query("update public.profiles set active_company_id = $1, full_name = $3 where id = $2", [companyId, uid, OWNER.name]);
  }));
  adminSecret = await ensurePerson(ADMIN, async (uid) => {
    const { admin } = clients();
    await admin.rpc("platform_admin_grant", { p_email: ADMIN.email, p_note: "e2e pay1 admin" });
    await db((c) => c.query("update private.platform_admins set level = 'admin' where user_id = $1", [uid]));
  });
});

test.afterAll(async () => { await mock?.close(); });

test("without Stripe settings the owner's page says billing is not set up yet, and nothing is a dead end", async ({ browser }) => {
  test.skip(MOCKED, "the app runs with the mocked Stripe settings");
  test.setTimeout(150_000);
  const { ctx, page } = await signInWith(browser, OWNER, ownerSecret);
  await page.goto("/settings?tab=plan");
  await expect(page.getByRole("heading", { name: "Your Taviron plan" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Plan details" }).or(page.getByLabel("Plan details"))).toContainText("Starter, month to month");
  await expect(page.getByLabel("Plan details")).toContainText("$249 a month");
  // The agreement can be accepted without Stripe; paying then says it is not set up (no button that would fail).
  await page.getByLabel(/I accept the Taviron service agreement/).check();
  await page.getByRole("button", { name: "Accept the agreement" }).click();
  await expect(page.getByText("Service agreement accepted.")).toBeVisible();
  await expect(page.getByText("Billing is not set up yet")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pay with card or bank account" })).toHaveCount(0);
  await shot(page, "01-owner-billing-not-set-up");
  await ctx.close();
});

test.describe("with Stripe mocked", () => {
  test.skip(!MOCKED, "set E2E_STRIPE_MOCK=1 and start the app with the mocked Stripe settings");

  test("Admin records the signed agreement; the owner pays on Stripe's page; webhooks start the plan; Manage billing opens the portal", async ({ browser }) => {
    test.setTimeout(240_000);
    const a = await signInWith(browser, ADMIN, adminSecret);
    await a.page.goto(`/admin/companies/${companyId}#billing`);
    const card = a.page.getByRole("region", { name: "Taviron billing" });
    await expect(card).toContainText("Agreement not signed");
    await card.getByRole("button", { name: "Record as signed" }).click();
    await expect(a.page.getByText("Agreement recorded as signed.")).toBeVisible();
    await expect(a.page.getByRole("region", { name: "Taviron billing" })).toContainText("Onboarding fee due");

    const o = await signInWith(browser, OWNER, ownerSecret);
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByRole("heading", { name: /Next: pay the onboarding fee of \$99/ })).toBeVisible();
    await o.page.getByRole("button", { name: "Pay with card or bank account" }).click();
    await o.page.waitForURL(/127\.0\.0\.1:12111\/checkout\/cs_mock/);
    await expect(o.page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
    const checkout = mock!.calls.find((c) => c.path === "/v1/checkout/sessions")!;
    expect(checkout.params).toMatchObject({ mode: "payment", "line_items[0][price]": "price_taviron_starter_onboarding_9900", "payment_method_types[0]": "card",
      "payment_method_types[1]": "us_bank_account", "payment_intent_data[setup_future_usage]": "off_session", "metadata[kind]": "onboarding", "metadata[company_id]": companyId });
    expect(checkout.params).not.toHaveProperty("automatic_tax[enabled]");
    // Going back and pressing Pay again reopens the same Stripe page: never a second payment page (no double fee).
    const first = o.page.url();
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByText("Payments on this page are Stripe test payments")).toBeVisible();
    await o.page.getByRole("button", { name: "Pay with card or bank account" }).click();
    await o.page.waitForURL(/127\.0\.0\.1:12111\/checkout\/cs_mock/);
    expect(o.page.url()).toBe(first);
    expect(mock!.calls.filter((c) => c.method === "POST" && c.path === "/v1/checkout/sessions")).toHaveLength(1);

    // Stripe calls the webhook: paid by card. A bad signature changes nothing.
    const { cus } = await billingRow();
    expect(cus).toMatch(/^cus_mock/);
    const bad = await o.page.request.post("/api/stripe/webhook", { data: "{}", headers: { "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` } });
    expect(bad.status()).toBe(400);
    const r = await webhook(o.page, "checkout.session.completed", { id: "cs_mockdone1", object: "checkout.session", mode: "payment", customer: cus, payment_status: "paid", payment_intent: "pi_mockonboard1", amount_total: 9900, metadata: { kind: "onboarding", company_id: companyId } });
    expect(await r.json()).toMatchObject({ received: true, outcome: "onboarding paid; subscription created, starts later" });
    const created = mock!.calls.find((c) => c.method === "POST" && c.path === "/v1/subscriptions")!;
    expect(created.params).toMatchObject({ "items[0][price]": "price_taviron_starter_monthly_24900", default_payment_method: "pm_mockcard1234", "metadata[company_id]": companyId });
    // One subscription per company and signed agreement, whatever Checkout or retry led here.
    expect(created.idempotencyKey).toMatch(new RegExp(`^taviron-subscription-${companyId}-\\d+$`));
    // Day 30 after signing (not live yet): trial_end about 30 days from now.
    expect(Number(created.params.trial_end) - Date.now() / 1000).toBeGreaterThan(28 * 86400);
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByRole("heading", { name: "Payment is set up" })).toBeVisible();

    // The first bill is paid.
    const { sub } = await billingRow();
    mock!.setStatus(sub!, "active");
    await webhook(o.page, "invoice.paid", { id: "in_mockpaid1", object: "invoice", customer: cus, subscription: sub, amount_paid: 24900, status_transitions: { paid_at: Math.floor(Date.now() / 1000) } });
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByRole("heading", { name: "You are paid up" })).toBeVisible();
    await shot(o.page, "02-owner-billing-active");
    await o.page.getByRole("button", { name: "Manage billing" }).click();
    await o.page.waitForURL(/127\.0\.0\.1:12111\/portal\//);
    await expect(o.page.getByRole("heading", { name: "Mock Stripe Customer Portal" })).toBeVisible();
    await o.ctx.close();
    await a.ctx.close();
  });

  test("a failed payment shows the owner a banner; after 14 days the account is read-only (writes refused); paying restores it", async ({ browser }) => {
    test.setTimeout(180_000);
    const { cus, sub } = await billingRow();
    const o = await signInWith(browser, OWNER, ownerSecret);
    mock!.setStatus(sub!, "past_due");
    await webhook(o.page, "invoice.payment_failed", { id: "in_mockfail1", object: "invoice", customer: cus, subscription: sub, hosted_invoice_url: "https://invoice.stripe.com/i/acct_mock/test_e2e" });
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByRole("status", { name: "Taviron payment did not go through" })).toContainText("Everything works as usual until");
    await expect(o.page.getByRole("heading", { name: "Your last Taviron payment did not go through" })).toBeVisible();
    await expect(o.page.getByRole("button", { name: "Pay the bill now" })).toBeVisible();
    await shot(o.page, "03-owner-billing-payment-failed");

    // 15 days later.
    await db((c) => c.query("update private.company_billing set payment_failed_at = now() - interval '15 days', subscription_status = 'unpaid' where company_id = $1", [companyId]));
    mock!.setStatus(sub!, "unpaid");
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByRole("alert", { name: "Account is read-only" })).toBeVisible();
    await expect(o.page.getByRole("heading", { name: "Your account is read-only until the bill is paid" })).toBeVisible();
    await shot(o.page, "04-owner-billing-read-only");
    // Everything stays visible; a change is refused with the reason.
    await o.page.goto("/settings?tab=company");
    await o.page.getByRole("button", { name: "Save company details" }).click();
    await expect(o.page.getByText(/read-only until the overdue Taviron bill is paid/).first()).toBeVisible();
    await shot(o.page, "05-read-only-change-refused", false);

    // Paid on Stripe: restored at once.
    mock!.setStatus(sub!, "active");
    await webhook(o.page, "invoice.paid", { id: "in_mockfail1", object: "invoice", customer: cus, subscription: sub, amount_paid: 24900, status_transitions: { paid_at: Math.floor(Date.now() / 1000) } });
    await o.page.goto("/settings?tab=plan");
    await expect(o.page.getByRole("heading", { name: "You are paid up" })).toBeVisible();
    await expect(o.page.getByRole("alert", { name: "Account is read-only" })).toHaveCount(0);
    await o.ctx.close();
  });

  test("grown past the plan: the owner sees the next plan and confirms it; Stripe changes from the next bill; the console shows it", async ({ browser }) => {
    test.setTimeout(180_000);
    await db(async (c) => {
      await c.query("update private.company_lifecycle set stage = 'live', live_at = now(), go_live_on = current_date where company_id = $1", [companyId]);
      for (let i = 0; i < 11; i++) await c.query("insert into public.trucks (company_id, unit_number, truck_type) values ($1, $2, 'tri_axle_dump')", [companyId, `CL-${i + 1}`]);
    });
    const o = await signInWith(browser, OWNER, ownerSecret);
    await o.page.goto("/settings?tab=plan");
    const step = o.page.getByRole("region", { name: /You have grown past your plan: Essential fits/ });
    await expect(step).toContainText("You have 11 trucks");
    await expect(step).toContainText("$499 a month");
    await expect(step).toContainText("Nothing changes and nothing is charged until you confirm");
    await step.scrollIntoViewIfNeeded();
    await shot(o.page, "06-owner-upgrade-prompt");
    await step.getByLabel(/Move .* to the Essential plan/).check();
    await step.getByRole("button", { name: "Confirm the change" }).click();
    await expect(o.page.getByText("Plan changed. Your next bill uses the new plan")).toBeVisible();
    const change = mock!.calls.filter((c) => c.method === "POST" && /^\/v1\/subscriptions\/sub_/.test(c.path)).pop()!;
    expect(change.params).toMatchObject({ "items[0][price]": "price_taviron_essential_monthly_49900", proration_behavior: "none" });
    await o.ctx.close();

    // The console: the company's billing card and the overview (Admin).
    const a = await signInWith(browser, ADMIN, adminSecret);
    await a.page.goto("/admin/billing");
    await expect(a.page.getByRole("heading", { name: "Billing", exact: true })).toBeVisible();
    const row = a.page.getByRole("row", { name: new RegExp(COMPANY.name.replace(/[()]/g, "\\$&")) });
    await expect(row).toContainText("Paid up");
    await expect(row).toContainText("Essential");
    await shot(a.page, "07-console-billing-overview");
    await a.page.goto(`/admin/companies/${companyId}#billing`);
    const card = a.page.getByRole("region", { name: "Taviron billing" });
    await expect(card).toContainText("Collected so far");
    // A founding price: the Admin's password again; Stripe gets a coupon on the subscription.
    await card.getByLabel("Discount (percent)").fill("20");
    await card.locator("#founding_password").fill(PASSWORD); // the never-bill form has its own password field
    await card.getByLabel(/I confirm this founding price/).check();
    await card.getByRole("button", { name: "Save founding price" }).click();
    await expect(a.page.getByText("Founding price saved and sent to Stripe.")).toBeVisible();
    expect(mock!.calls.some((c) => c.path === "/v1/coupons" && c.params.percent_off === "20" && c.params.duration === "forever")).toBe(true);
    await a.page.getByRole("region", { name: "Taviron billing" }).scrollIntoViewIfNeeded();
    await shot(a.page, "08-console-company-billing");
    await a.ctx.close();
  });
});
