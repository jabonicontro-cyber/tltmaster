import { expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { totp } from "./mfa";

// Two-step reset (MFA2, owner decisions 2026-11-28) with throwaway accounts in a throwaway company that requires
// two-step verification: an employee moves to a new phone from My profile (the old phone stops working only after
// the new one is verified); the owner resets the employee (password and own code again); the employee is then made
// to set it up again at sign-in. The shared test users are not touched.

const PASSWORD = `Mfa2-${randomUUID()}`;
const tag = randomUUID().slice(0, 8);

async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}

const admin = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

/** A user with an authenticator already set up; returns the id and the authenticator secret. */
async function userWithAuthenticator(email: string, name: string, companyId: string, role: string): Promise<{ id: string; secret: string }> {
  const { data, error } = await admin().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: name } });
  if (error) throw error;
  const id = data.user.id;
  await sql("update public.profiles set full_name = $2 where id = $1", [id, name]);
  await sql("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, $3, true)", [companyId, id, role]);
  await sql("insert into public.employees (company_id, full_name, department, status, user_id) values ($1, $2, 'operations', 'active', $3)", [companyId, name, id]);
  const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  await client.auth.signInWithPassword({ email, password: PASSWORD });
  const { data: f, error: fErr } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "e2e" });
  if (fErr || !f) throw fErr;
  await client.auth.mfa.challengeAndVerify({ factorId: f.id, code: totp(f.totp.secret) });
  await client.rpc("mfa_recovery_generate");
  await client.rpc("mfa_recovery_confirm");
  return { id, secret: f.totp.secret };
}

async function signIn(page: Page, email: string, secret: string | null) {
  await page.goto("/login");
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  if (secret) {
    await expect(page).toHaveURL(/\/mfa/);
    await page.getByLabel("6-digit code").fill(totp(secret));
    await page.getByRole("button", { name: "Verify" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/mfa"));
  }
}

/** The next 30-second window, so a code is never reused within the same window. */
async function nextWindow() {
  const ms = 30_000 - (Date.now() % 30_000) + 500;
  await new Promise((r) => setTimeout(r, ms));
}

let companyId = "";
let owner = { id: "", secret: "" };
let employee = { id: "", secret: "" };
const ownerEmail = `e2e-mfa2-owner-${tag}@toplinetest.example`;
const employeeEmail = `e2e-mfa2-driver-${tag}@toplinetest.example`;

test.beforeAll(async () => {
  companyId = (await sql<{ id: string }>("select private.create_company($1, $2) as id", [`Reset Haul ${tag} (test)`, `reset-haul-${tag}`]))[0].id;
  await sql("update public.company_settings set require_mfa = true where company_id = $1", [companyId]);
  owner = await userWithAuthenticator(ownerEmail, "Riley Owner", companyId, "owner");
  employee = await userWithAuthenticator(employeeEmail, "Dana Driver", companyId, "dispatcher");
});

test.afterAll(async () => {
  await sql("update public.companies set active = false where id = $1", [companyId]);
});

test("move to a new phone, an owner resets an employee, and the employee sets it up again", async ({ page, browser }) => {
  test.slow();
  // 1. The employee moves to a new phone: the old phone keeps working until the new one is verified.
  await signIn(page, employeeEmail, employee.secret);
  await page.goto("/profile");
  await page.getByRole("button", { name: "Move to a New Phone" }).click();
  await page.getByLabel("Your password").fill(PASSWORD);
  await nextWindow();
  await page.getByLabel("6-digit code from your current phone").fill(totp(employee.secret));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("img", { name: "QR code for your new phone" })).toBeVisible();
  const newSecret = (await page.getByLabel("Or type this key").inputValue()).replace(/\s/g, "");
  // Both phones are set up until the move finishes.
  const before = await sql<{ n: number }>("select count(*)::int n from auth.mfa_factors where user_id = $1", [employee.id]);
  expect(before[0].n).toBe(2);
  await page.getByLabel("6-digit code from the new phone").fill(totp(newSecret));
  await page.getByRole("button", { name: "Finish Moving" }).click();
  await expect(page.getByTestId("move-phone-done")).toContainText("Your new phone is set up");
  await expect(page.getByRole("button", { name: "Make New Recovery Codes" })).toBeVisible();
  const after = await sql<{ n: number }>("select count(*)::int n from auth.mfa_factors where user_id = $1 and status = 'verified'", [employee.id]);
  expect(after[0].n).toBe(1);
  employee.secret = newSecret;

  // 2. The owner resets the employee's two-step verification from their page.
  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  await signIn(ownerPage, ownerEmail, owner.secret);
  const emp = await sql<{ id: string }>("select id from public.employees where user_id = $1", [employee.id]);
  await ownerPage.goto(`/employees/${emp[0].id}`);
  await ownerPage.getByRole("button", { name: "Reset Two-Step Verification" }).click();
  const dialog = ownerPage.getByRole("dialog");
  await dialog.getByLabel("Your password").fill(PASSWORD);
  await nextWindow();
  await dialog.getByLabel("6-digit code from your own authenticator app").fill(totp(owner.secret));
  await dialog.getByRole("button", { name: "Reset Two-Step Verification" }).click();
  await expect(ownerPage.getByTestId("reset-two-step")).toContainText("Two-step verification was reset for Dana Driver");
  const factors = await sql<{ n: number }>("select count(*)::int n from auth.mfa_factors where user_id = $1", [employee.id]);
  expect(factors[0].n).toBe(0);
  const audit = await sql("select actor_id from public.audit_events where company_id = $1 and action = 'security.mfa_reset'", [companyId]);
  expect(audit).toEqual([{ actor_id: owner.id }]);
  await ownerContext.close();

  // 3. The employee is signed out and, at the next sign-in, must set it up again (the company requires it).
  await page.context().clearCookies();
  await signIn(page, employeeEmail, null);
  await expect(page).toHaveURL(/\/mfa/);
  await expect(page.getByRole("heading", { name: "Set up two-step verification" })).toBeVisible();
  await expect(page.getByTestId("mfa-was-reset")).toBeVisible();
  await page.goto("/command-center");
  await expect(page).toHaveURL(/\/mfa/);
});
