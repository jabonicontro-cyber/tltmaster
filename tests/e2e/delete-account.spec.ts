import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { setUpAuthenticator, unique } from "./helpers";
import { totp } from "./mfa";
import { TOP_LINE_SLUG } from "./users";

// "Delete my account" (APP1, migration 20261120024900; Apple 5.1.1(v)): a fresh person deletes their own account from
// My profile and can no longer sign in; their company's owners are told and the work records stay; a company's only
// owner sees the refusal with the next step instead of the form. Local stack only (fresh logins every run).

const admin = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });

async function sql<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(text, params)).rows;
  } finally {
    await c.end();
  }
}

/** A brand-new login with a known password and a membership (the operator's way, as tests/e2e/global-setup.ts). */
async function freshLogin(role: string, companyId: string, name: string) {
  const email = `e2e-delete-${unique()}-${randomUUID().slice(0, 6)}@toplinetest.example`;
  const password = `Pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: name } });
  if (error) throw new Error(error.message);
  await sql("update public.profiles set full_name = $2, phone = '(312) 555-0199' where id = $1", [data.user.id, name]);
  await sql("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, $3)", [companyId, data.user.id, role]);
  return { id: data.user.id, email, password };
}

async function signInWith(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("a person deletes their own account from My profile and can no longer sign in", async ({ page }) => {
  const [{ id: topLine, name: companyName }] = await sql<{ id: string; name: string }>("select id, name from public.companies where slug = $1", [TOP_LINE_SLUG]);
  const person = await freshLogin("driver", topLine, `Riley Delete ${unique()}`);
  const owners = (await sql<{ user_id: string }>("select user_id from public.company_memberships where company_id = $1 and role = 'owner' and active", [topLine])).map((r) => r.user_id);

  await signInWith(page, person.email, person.password);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/profile");
  // Folded away under Account: never the main action of the page.
  await expect(page.getByRole("link", { name: "Delete My Account" })).toBeHidden();
  await page.locator("summary", { hasText: "Account" }).click();
  await page.getByRole("link", { name: "Delete My Account" }).click();
  await page.waitForURL(/\/account\/delete$/);

  await expect(page.getByRole("heading", { name: "Delete my account", level: 1 })).toBeVisible();
  await expect(page.getByText(`Your work records stay with ${companyName} because they are business records`)).toBeVisible();
  await expect(page.getByText(`The owners of ${companyName} are told in Taviron that you deleted your account.`)).toBeVisible();
  const button = page.getByRole("button", { name: "Delete My Account" });
  await expect(button).toBeDisabled(); // until DELETE is typed
  await page.getByLabel("Type DELETE to confirm").fill("DELETE");
  await page.getByLabel("Your password").fill("not-my-password-1");
  await button.click();
  await expect(page.getByText("That password is not correct. Nothing was deleted.")).toBeVisible();
  expect((await sql("select 1 from private.account_deletions where user_id = $1", [person.id])).length).toBe(0);

  await page.getByLabel("Your password").fill(person.password);
  await button.click();
  await page.waitForURL(/\/account\/deleted$/);
  await expect(page.getByRole("heading", { name: "Your account is deleted" })).toBeVisible();

  // Signed out: the app sends this browser to sign in.
  await page.goto("/profile");
  await page.waitForURL(/\/login/);
  // The old email and password no longer sign in.
  await signInWith(page, person.email, person.password);
  await expect(page.getByText("Email or password is incorrect.")).toBeVisible();

  // Erased vs kept, the owners told, and the Auth record closed.
  const [p] = await sql<{ email: string; full_name: string; phone: string }>("select email, full_name, phone from public.profiles where id = $1", [person.id]);
  expect(p).toEqual({ email: `deleted-${person.id}@deleted.invalid`, full_name: expect.stringMatching(/^Riley Delete/), phone: "" });
  expect((await sql("select 1 from public.company_memberships where user_id = $1 and active", [person.id])).length).toBe(0);
  const [u] = await sql<{ email: string; banned: boolean }>("select email, banned_until > now() + interval '50 years' as banned from auth.users where id = $1", [person.id]);
  expect(u).toEqual({ email: `deleted-${person.id}@deleted.invalid`, banned: true });
  expect((await sql<{ c: string | null }>("select sign_in_closed_at::text c from private.account_deletions where user_id = $1", [person.id]))[0].c).not.toBeNull();
  const told = await sql<{ user_id: string }>("select user_id from public.comm_notifications where company_id = $1 and title like $2", [topLine, `${p.full_name} deleted their Taviron account.%`]);
  expect(told.map((r) => r.user_id).sort()).toEqual([...owners].sort());
});

test("a company's only owner sees why they cannot delete their account yet, and what to do", async ({ page }) => {
  const [{ id: company }] = await sql<{ id: string }>("select private.create_company($1, $2) as id", [`E2E Solo Owner ${unique()} (test)`, `e2e-solo-${randomUUID().slice(0, 8)}`]);
  const owner = await freshLogin("owner", company, `Sole Owner ${unique()}`);
  await signInWith(page, owner.email, owner.password);
  // Owners can see money, so two-step verification comes first (20261120018000).
  await page.waitForURL((u) => u.pathname === "/mfa");
  await setUpAuthenticator(page);

  await page.goto("/account/delete");
  await expect(page.getByText(/^You are the only owner of E2E Solo Owner/)).toBeVisible();
  await expect(page.getByText("Make someone else an owner first: People → Sign-ins & roles")).toBeVisible();
  await expect(page.getByLabel("Type DELETE to confirm")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open Sign-ins & Roles" })).toHaveAttribute("href", "/employees?view=access");
  expect((await sql("select 1 from public.company_memberships where user_id = $1 and active", [owner.id])).length).toBe(1);
});

test("a sign-in with only a demo deletes itself; a role preview of the demo is refused first", async ({ page, baseURL }) => {
  // A prospect demo with its owner login (as Apple's reviewer would use) and a little sample data (owner decision 15).
  const [{ id: demo }] = await sql<{ id: string }>("select private.create_company($1, $2) as id", [`E2E Reviewer Demo ${unique()} (test)`, `e2e-demo-${randomUUID().slice(0, 8)}`]);
  await sql("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
  const owner = await freshLogin("owner", demo, `Demo Reviewer ${unique()}`);
  await sql("insert into public.drivers (company_id, name) values ($1, 'Daniel Mitchell'), ($1, 'Ava Brooks')", [demo]);
  await sql("insert into public.trucks (company_id, unit_number, truck_type) values ($1, 'PL-7', 'tri_axle_dump')", [demo]);
  const sample = async () => (await sql<{ t: string }>(
    "select (select count(*) from public.drivers where company_id = $1 and active)::text || '/' || (select count(*) from public.trucks where company_id = $1)::text t", [demo]))[0].t;
  const before = await sample();

  // A demo's owner has no real money to protect, so no two-step verification is asked for (it lands in the demo).
  await signInWith(page, owner.email, owner.password);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));

  // Viewing the demo as another role (Change view): refused with the way back, no form.
  await page.context().addCookies([{ name: "taviron-preview", value: "driver", url: baseURL! }]);
  await page.goto("/account/delete");
  await expect(page.getByText("Not available while you view the demo as another role")).toBeVisible();
  await expect(page.getByText("Go back to your own view first (tap your picture at the top, Change view, Myself), then open Delete my account again.")).toBeVisible();
  await expect(page.getByLabel("Type DELETE to confirm")).toHaveCount(0);

  // In their own view: the form, saying only the demo access ends and the demo stays as it is.
  await page.context().clearCookies({ name: "taviron-preview" });
  await page.goto("/account/delete");
  await expect(page.getByText(/^Your access to the demo E2E Reviewer Demo .* ends\. The demo stays as it is: its sample data, and your notifications, settings and history there\.$/)).toBeVisible();
  await expect(page.getByText("Not available in a demo")).toHaveCount(0);
  // The password again, in this session (the database checks this session, not a sign-in somewhere else).
  await page.getByLabel("Type DELETE to confirm").fill("DELETE");
  await page.getByLabel("Your password").fill(owner.password);
  await page.getByRole("button", { name: "Delete My Account" }).click();
  await page.waitForURL(/\/account\/deleted$/);

  // The sign-in is closed exactly as for a real account; the demo and its sample data are untouched.
  await signInWith(page, owner.email, owner.password);
  await expect(page.getByText("Email or password is incorrect.")).toBeVisible();
  const [u] = await sql<{ email: string; banned: boolean }>("select email, banned_until > now() + interval '50 years' as banned from auth.users where id = $1", [owner.id]);
  expect(u).toEqual({ email: `deleted-${owner.id}@deleted.invalid`, banned: true });
  expect((await sql("select 1 from public.company_memberships where user_id = $1 and active", [owner.id])).length).toBe(0);
  expect(await sample()).toBe(before);
  expect((await sql("select 1 from public.comm_notifications where company_id = $1 and title like '%deleted their Taviron account%'", [demo])).length).toBe(0);
});

test("wrong passwords on Delete my account count toward the same limit as the sign-in page", async ({ page }) => {
  const [{ id: topLine }] = await sql<{ id: string }>("select id from public.companies where slug = $1", [TOP_LINE_SLUG]);
  const person = await freshLogin("driver", topLine, `Riley Limit ${unique()}`);
  await signInWith(page, person.email, person.password);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/account/delete");
  await page.getByLabel("Type DELETE to confirm").fill("DELETE");
  const limit = page.getByText("Too many wrong passwords for this sign-in.", { exact: false });
  let limited = false;
  for (let i = 0; i < 10 && !limited; i++) {
    await page.getByLabel("Your password").fill(`wrong-${i}-password`);
    await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/account/delete"),
      page.getByRole("button", { name: "Delete My Account" }).click(),
    ]);
    await expect(page.getByText("That password is not correct. Nothing was deleted.").or(limit)).toBeVisible();
    limited = await limit.isVisible();
  }
  expect(limited).toBe(true);
  // Even the right password is refused now, and nothing was deleted.
  await page.getByLabel("Your password").fill(person.password);
  await page.getByRole("button", { name: "Delete My Account" }).click();
  await expect(limit).toBeVisible();
  expect((await sql("select 1 from private.account_deletions where user_id = $1", [person.id])).length).toBe(0);
});

test("an owner with an authenticator app confirms with a code from it, in this session", async ({ page }) => {
  const [{ id: company }] = await sql<{ id: string }>("select private.create_company($1, $2) as id", [`E2E Two Owners ${unique()} (test)`, `e2e-two-${randomUUID().slice(0, 8)}`]);
  await freshLogin("owner", company, `Other Owner ${unique()}`);
  const owner = await freshLogin("owner", company, `Leaving Owner ${unique()}`);
  await signInWith(page, owner.email, owner.password);
  await page.waitForURL((u) => u.pathname === "/mfa");
  const { secret } = await setUpAuthenticator(page);

  await page.goto("/account/delete");
  await expect(page.getByLabel("6-digit code from your authenticator app")).toBeVisible();
  await expect(page.getByLabel("Your password")).toHaveCount(0);
  await page.getByLabel("Type DELETE to confirm").fill("DELETE");
  const wrong = totp(secret) === "000000" ? "111111" : "000000";
  await page.getByLabel("6-digit code from your authenticator app").fill(wrong);
  await page.getByRole("button", { name: "Delete My Account" }).click();
  await expect(page.getByText("That code did not work. Nothing was deleted. Enter the newest code from the app.")).toBeVisible();
  expect((await sql("select 1 from private.account_deletions where user_id = $1", [owner.id])).length).toBe(0);

  // A new code (the next 30-second window, so it is not the one used to set the app up).
  await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 500);
  await page.getByLabel("6-digit code from your authenticator app").fill(totp(secret));
  await page.getByRole("button", { name: "Delete My Account" }).click();
  await page.waitForURL(/\/account\/deleted$/);
  const [u] = await sql<{ factors: number; banned: boolean }>(
    "select (select count(*)::int from auth.mfa_factors f where f.user_id = u.id) factors, banned_until > now() + interval '50 years' banned from auth.users u where id = $1", [owner.id]);
  expect(u).toEqual({ factors: 0, banned: true });
});
