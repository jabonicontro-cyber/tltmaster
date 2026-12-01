// "Delete my account" (APP1, migration 20261120024900, owner decision 2026-11-27; Apple 5.1.1(v)): the person's own
// account only, in one transaction; their own details erased, the company's work records kept under their name,
// every company's owners told (with the upcoming loads still assigned to a driver record made inactive); refused for a
// company's only owner, support visits, working inside a demo while also having a real company, the Taviron team and
// customer portal sign-ins; a sign-in with only demos may delete itself; a deleted account can never be given access
// again. Role previews are refused by the app server (a cookie there; tests/e2e/delete-account.spec.ts).
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { addDays } from "@/lib/dates";
import { assign, businessToday, fleet, planLoad, scheduledOrder } from "./fixtures";
import { TOP_LINE, pgError, pool, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

/**
 * Act as `user` in a session whose token says it signed in with `method` `ageSeconds` ago (the token's amr), as the
 * app's session does after the person entered their password or authenticator code again (security review L1: the
 * database checks THIS session, never auth.users.last_sign_in_at).
 */
async function asSession(s: Session, user: string, method = "password", ageSeconds = 0, aal = "aal2") {
  await s.client.query("reset role");
  await s.client.query("set local role authenticated");
  const amr = [{ method, timestamp: Math.floor(Date.now() / 1000) - ageSeconds }];
  await s.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: "authenticated", aal, amr })]);
}

async function deleteAs(s: Session, user: string, word = "DELETE") {
  await asSession(s, user);
  return (await s.query<{ r: { already: boolean; companies: number; owners_notified: number } }>("select public.delete_my_account($1) r", [word])).rows[0].r;
}

async function refusal(s: Session, user: string, word = "DELETE") {
  await asSession(s, user);
  return pgError(s.query("select public.delete_my_account($1)", [word]));
}

/** A company with a named owner (and optionally a second owner). */
async function company(s: Session, owners = 1) {
  const id = await s.createCompany(`Delete Haul ${randomUUID().slice(0, 6)} (test)`);
  const ids: string[] = [];
  for (let i = 0; i < owners; i++) ids.push(await s.createUser("owner", { companyId: id }));
  return { id, owners: ids };
}

const notices = async (s: Session, owner: string, company: string) => {
  await s.asAdmin();
  return (await s.query<{ title: string; link: string; category: string }>(
    "select title, link, category from public.comm_notifications where user_id = $1 and company_id = $2 and title like '%deleted their Taviron account%'", [owner, company])).rows;
};

describe("delete my account: who may", () => {
  it("deletes only the caller's own account; another person and another company are untouched", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const colleague = await s.createUser("driver");
      const other = await company(s);
      await s.asAdmin();
      await s.query("update public.profiles set phone = '555-0100', display_name = 'Coll' where id = $1", [colleague]);
      const r = await deleteAs(s, driver);
      expect(r).toMatchObject({ already: false, companies: 1 });
      await s.asAdmin();
      const col = (await s.query("select p.phone, p.display_name, m.active from public.profiles p join public.company_memberships m on m.user_id = p.id where p.id = $1", [colleague])).rows[0];
      expect(col).toMatchObject({ phone: "555-0100", display_name: "Coll", active: true });
      expect((await s.query("select active from public.company_memberships where user_id = $1", [other.owners[0]])).rows[0].active).toBe(true);
      expect((await s.query("select 1 from private.account_deletions where user_id = any($1)", [[colleague, other.owners[0]]])).rowCount).toBe(0);
      // No argument names a person: the function has only the confirmation word.
      const args = (await s.query<{ a: string }>("select pg_get_function_identity_arguments('public.delete_my_account(text)'::regprocedure) a")).rows[0].a;
      expect(args).toBe("p_confirm text");
    });
  });

  it("needs the word DELETE, a sign-in in the last 5 minutes and, with an authenticator, a verified session", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      expect((await refusal(s, driver, "delete me")).message).toBe("Type DELETE to confirm.");
      // An account without a password (QR code, passkey): any method of this session counts, but only within 5 minutes.
      await asSession(s, driver, "otp", 10 * 60);
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).message).toBe("Sign in again, then delete your account within 5 minutes.");
      // An authenticator on the account: an aal1 session is refused.
      await s.asAdmin();
      await s.query("insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values (gen_random_uuid(), $1, 'phone app', 'totp', 'verified', now(), now())", [driver]);
      await asSession(s, driver, "password", 0, "aal1");
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).message).toBe("Verify with your authenticator app first.");
      const state = (await s.query<{ r: { needs_two_step: boolean; has_authenticator: boolean; has_two_step: boolean } }>("select public.my_account_deletion() r")).rows[0].r;
      expect(state).toMatchObject({ needs_two_step: true, has_authenticator: true, has_two_step: true });
      // Verified but long ago: the authenticator code again.
      await asSession(s, driver, "totp", 10 * 60);
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).message).toBe("Enter a code from your authenticator app again to delete your account.");
      // Lower case works too (the person typed it); a code from the app just now in this session.
      await asSession(s, driver, "totp");
      expect((await s.query<{ r: { already: boolean } }>("select public.delete_my_account(' delete ') r")).rows[0].r.already).toBe(false);
      // Signed out callers are refused.
      await s.as(null);
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).code).toBe("42501");
    });
  });

  it("checks THIS session, not a sign-in elsewhere; with a password, only the password or the authenticator counts", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      await s.asAdmin();
      await s.query("update auth.users set encrypted_password = '$2a$10$not.a.real.hash.only.marks.a.password' where id = $1", [driver]);
      // Someone else signed in as the person a moment ago (say, by scanning their sign-in QR code): last_sign_in_at is
      // fresh, but this session signed in an hour ago. Refused.
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [driver]);
      await asSession(s, driver, "password", 3600);
      const st = (await s.query<{ r: { signed_in_recently: boolean; has_password: boolean; has_authenticator: boolean } }>("select public.my_account_deletion() r")).rows[0].r;
      expect(st).toMatchObject({ signed_in_recently: false, has_password: true, has_authenticator: false });
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).message).toBe("Enter your password again to delete your account.");
      // A fresh QR code, email link or passkey sign-in alone is not enough for an account with a password.
      for (const method of ["otp", "magiclink", "oauth"]) {
        await asSession(s, driver, method);
        expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).message, method).toBe("Enter your password again to delete your account.");
      }
      // A token without its sign-in methods, or with a time in the future, does not count either.
      await s.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: driver, role: "authenticated", aal: "aal2" })]);
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).code).toBe("42501");
      await asSession(s, driver, "password", -3600);
      expect((await pgError(s.query("select public.delete_my_account('DELETE')"))).code).toBe("42501");
      await s.asAdmin();
      expect((await s.query("select 1 from private.account_deletions where user_id = $1", [driver])).rowCount).toBe(0);
      // The password again in this session (the app signs this session in again): allowed.
      await asSession(s, driver, "password", 30);
      expect((await s.query<{ r: { signed_in_recently: boolean } }>("select public.my_account_deletion() r")).rows[0].r.signed_in_recently).toBe(true);
      expect((await s.query<{ r: { already: boolean } }>("select public.delete_my_account('DELETE') r")).rows[0].r.already).toBe(false);
      // The freshness check itself is not callable from outside.
      expect((await pgError(s.query("select private.account_session_fresh(auth.uid())"))).code).toBe("42501");
    });
  });

  it("a company's only owner is refused with the next step; with a second owner it is allowed and that owner is told", async () => {
    await withSession(async (s) => {
      const solo = await company(s, 1);
      await s.as(solo.owners[0]);
      const st = (await s.query<{ r: { refusal: string; companies: Array<{ only_owner: boolean; role: string }> } }>("select public.my_account_deletion() r")).rows[0].r;
      expect(st.refusal).toBe("only_owner");
      expect(st.companies).toEqual([expect.objectContaining({ role: "owner", only_owner: true })]);
      const e = await refusal(s, solo.owners[0]);
      expect(e.code).toBe("42501");
      expect(e.message).toMatch(/You are the only owner of Delete Haul .* Make someone else an owner first \(People → Sign-ins & roles\)/);
      await s.asAdmin();
      expect((await s.query("select active from public.company_memberships where user_id = $1", [solo.owners[0]])).rows[0].active).toBe(true);

      // An inactive second owner does not count.
      const extra = await s.createUser("owner", { companyId: solo.id, active: false });
      expect((await refusal(s, solo.owners[0])).message).toMatch(/only owner/);

      const pair = await company(s, 2);
      const r = await deleteAs(s, pair.owners[0]);
      expect(r).toMatchObject({ already: false, owners_notified: 1 });
      // The remaining owner is now the only one: they cannot delete themselves too.
      expect((await refusal(s, pair.owners[1])).message).toMatch(/only owner/);
      const n = await notices(s, pair.owners[1], pair.id);
      expect(n).toEqual([{ title: "Test owner deleted their Taviron account. Their work records stay with the company.", link: "/employees?view=access", category: "membership" }]);
      expect(extra).toBeTruthy();
    });
  });

  it("support visits, demos, the Taviron team and customer portal sign-ins are refused", async () => {
    await withSession(async (s) => {
      // Taviron team.
      const staffId = await s.createUser(null, { membership: false });
      await s.asAdmin();
      const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [staffId])).rows[0].email;
      await s.query("set local role service_role");
      await s.query("select public.platform_admin_grant($1, 'test')", [email]);
      expect((await refusal(s, staffId)).message).toBe("Ask another Taviron Admin to remove your Taviron access first.");

      // A support visit to a live company with the owner's grant: refused as a visit (not their account).
      const live = await company(s, 2);
      await s.asAdmin();
      await s.query("insert into private.company_lifecycle (company_id, stage, live_at) values ($1, 'live', now())", [live.id]);
      await s.query("update private.platform_admins set level = 'support' where user_id = $1", [staffId]);
      await s.as(live.owners[0]);
      await s.query("select public.support_access_grant(3)");
      await s.as(staffId);
      await s.query("select public.platform_support_enter($1, 'Help with a rate')", [live.id]);
      expect((await refusal(s, staffId)).message).toBe("A Taviron support visit cannot delete an account. Only the person can delete their own account.");
      await s.asAdmin();
      expect((await s.query("select count(*)::int n from public.company_memberships where company_id = $1 and active", [live.id])).rows[0].n).toBe(2);

      // Working inside a demo company while also having a real company (owner decision 15): switch to it first.
      const demo = await s.createCompany(`Delete Demo ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const demoOwner = await s.createUser("driver");
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'owner')", [demo, demoOwner]);
      await s.query("update public.profiles set active_company_id = $2 where id = $1", [demoOwner, demo]);
      await s.createUser("owner", { companyId: demo });
      expect((await refusal(s, demoOwner)).message).toBe("Not available in a demo.");
      await s.as(demoOwner);
      expect((await s.query<{ r: { refusal: string } }>("select public.my_account_deletion() r")).rows[0].r.refusal).toBe("demo");

      // A sign-in that is also a customer portal account.
      const driver = await s.createUser("driver");
      await s.asAdmin();
      const customer = (await s.query<{ id: string }>("select id from public.customers where company_id = $1 limit 1", [TOP_LINE])).rows[0].id;
      await s.query("insert into public.portal_accounts (company_id, customer_id, email, user_id, status) values ($1, $2, 'portal-person@test.example', $3, 'active')", [TOP_LINE, customer, driver]);
      expect((await refusal(s, driver)).message).toMatch(/also used for a customer portal/);
      await s.asAdmin();
      expect((await s.query("select 1 from private.account_deletions where user_id = any($1)", [[staffId, demoOwner, driver]])).rowCount).toBe(0);
    });
  });
});

describe("delete my account: what is erased and what stays", () => {
  it("erases the person's own details, keeps the company's records under their name, audits and tells owners", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      await s.asAdmin();
      await s.query("update public.profiles set full_name = 'Riley Roadrunner', display_name = 'Riley', phone = '(312) 555-0142', photo_updated_at = now() where id = $1", [driver]);
      await s.query("insert into private.profile_photos (user_id, mime_type, data) values ($1, 'image/jpeg', '\\x00')", [driver]);
      await s.query("insert into public.user_preferences (company_id, user_id, key, value) values ($1, $2, 'command_center', '{}')", [TOP_LINE, driver]);
      await s.query("insert into public.user_accessibility (user_id, settings) values ($1, '{\"text\":\"large\"}')", [driver]);
      await s.query("insert into public.comm_preferences (company_id, user_id) values ($1, $2)", [TOP_LINE, driver]);
      await s.query("insert into public.user_presence (company_id, user_id, manual_status) values ($1, $2, 'away')", [TOP_LINE, driver]);
      await s.query("insert into public.comm_notifications (company_id, user_id, category, title) values ($1, $2, 'direct', 'For Riley')", [TOP_LINE, driver]);
      await s.query("insert into private.mfa_recovery_codes (user_id, code_hash) select $1, md5(random()::text)", [driver]);
      // Push devices (migration 20261120024800, built in parallel): removed when that table is installed.
      const push = (await s.query<{ t: string | null }>("select to_regclass('public.push_devices')::text t")).rows[0].t;
      if (push) await s.query("insert into public.push_devices (user_id, token, platform) values ($1, 'test-token-' || gen_random_uuid(), 'android')", [driver]);
      // A company record that points at the person (its foreign key would cascade if the Auth user were deleted).
      const customer = (await s.query<{ id: string }>("select id from public.customers where company_id = $1 limit 1", [TOP_LINE])).rows[0].id;
      const activity = (await s.query<{ id: string }>("insert into public.customer_activities (company_id, customer_id, kind, subject, created_by) values ($1, $2, 'call', 'Called about the load', $3) returning id", [TOP_LINE, customer, driver])).rows[0].id;
      const owners = (await s.query<{ user_id: string }>("select user_id from public.company_memberships where company_id = $1 and role = 'owner' and active", [TOP_LINE])).rows.map((r) => r.user_id);

      // Editing the phone earlier was audited with its value; the deletion blanks it (owner decision 13) and adds no copy
      // of the erased values.
      const leaks = async () => (await s.query("select 1 from public.audit_events where (entity_id = $1 or actor_id = $1) and (details::text like '%555-0142%' or details::text like '%deleted.invalid%')", [driver])).rowCount;
      expect(await leaks()).toBeGreaterThan(0);
      const r = await deleteAs(s, driver);
      expect(r.owners_notified).toBe(owners.length);
      await s.asAdmin();
      const p = (await s.query("select email, full_name, display_name, phone, photo_updated_at, active_company_id from public.profiles where id = $1", [driver])).rows[0];
      expect(p).toEqual({ email: `deleted-${driver}@deleted.invalid`, full_name: "Riley Roadrunner", display_name: "", phone: "", photo_updated_at: null, active_company_id: null });
      for (const t of ["private.profile_photos", "public.user_preferences", "public.user_accessibility", "public.comm_preferences", "public.user_presence", "public.comm_notifications", "private.mfa_recovery_codes"]) {
        expect((await s.query(`select 1 from ${t} where user_id = $1`, [driver])).rowCount, t).toBe(0);
      }
      if (push) expect((await s.query("select 1 from public.push_devices where user_id = $1", [driver])).rowCount).toBe(0);
      expect((await s.query("select active from public.company_memberships where user_id = $1", [driver])).rows.every((m) => m.active === false)).toBe(true);
      // Kept: the company's record, still under the person's id and name.
      expect((await s.query("select created_by from public.customer_activities where id = $1", [activity])).rows[0].created_by).toBe(driver);
      // Audited once in the company, by the person, without their erased details; the erasure itself is not copied.
      const audit = (await s.query<{ summary: string; details: unknown }>("select summary, details from public.audit_events where company_id = $1 and action = 'account.deleted' and entity_id = $2", [TOP_LINE, driver])).rows;
      expect(audit).toEqual([{ summary: "Riley Roadrunner deleted their account", details: { records_kept: true, driver_inactive: false } }]);
      expect(await leaks()).toBe(0);
      for (const o of owners) expect((await notices(s, o, TOP_LINE)).map((n) => n.title)).toContain("Riley Roadrunner deleted their Taviron account. Their work records stay with the company.");
      expect((await s.query("select 1 from private.security_events where user_id = $1 and event = 'account.deleted'", [driver])).rowCount).toBe(1);

      // A repeat returns the earlier result and changes nothing.
      await s.as(driver);
      expect((await s.query<{ r: { already: boolean } }>("select public.delete_my_account('DELETE') r")).rows[0].r.already).toBe(true);
      expect((await s.query<{ r: unknown }>("select public.my_account_deletion() r")).rows[0].r).toEqual({ state: "deleted", sign_in_closed: false });
    });
  });

  it("a person in several companies: every membership ends and each company's owners are told", async () => {
    await withSession(async (s) => {
      const a = await company(s, 1);
      const b = await company(s, 1);
      const person = await s.createUser("dispatcher", { companyId: a.id });
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'office')", [b.id, person]);
      const r = await deleteAs(s, person);
      expect(r).toMatchObject({ companies: 2, owners_notified: 2 });
      await s.asAdmin();
      expect((await s.query("select count(*)::int n from public.company_memberships where user_id = $1 and active", [person])).rows[0].n).toBe(0);
      expect(await notices(s, a.owners[0], a.id)).toHaveLength(1);
      expect(await notices(s, b.owners[0], b.id)).toHaveLength(1);
      expect((await s.query("select count(*)::int n from public.audit_events where action = 'account.deleted' and entity_id = $1", [person])).rows[0].n).toBe(2);
      // Each owner sees only their own company's event.
      await s.as(a.owners[0]);
      expect((await s.query("select company_id from public.audit_events where action = 'account.deleted' and entity_id = $1", [person])).rows).toEqual([{ company_id: a.id }]);
    });
  });

  it("a deleted account can never be given access again, and its sign-in is confirmed closed only from Auth", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const owner = await s.createUser("owner");
      await deleteAs(s, driver);
      await s.as(owner);
      expect((await pgError(s.query("select public.set_user_access($1, 'driver', true, 'Back Again')", [driver]))).message).toMatch(/deleted their Taviron account/);
      await s.asAdmin();
      expect((await pgError(s.query("insert into public.membership_invitations (company_id, user_id, role) values ($1, $2, 'driver')", [TOP_LINE, driver]))).message).toMatch(/deleted their Taviron account/);
      const other = await s.createCompany(`Rejoin ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      expect((await pgError(s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'driver')", [other, driver]))).message).toMatch(/deleted their Taviron account/);
      await s.as(owner);
      expect((await s.query<{ r: boolean }>("select public.account_unblock_allowed($1, 'employee') r", [driver])).rows[0].r).toBe(false);

      // Not closed until Auth shows the ban, the placeholder email and no authenticator.
      await s.as(driver);
      expect((await s.query<{ r: boolean }>("select public.my_account_deletion_finish() r")).rows[0].r).toBe(false);
      await s.asAdmin();
      await s.query("update auth.users set banned_until = now() + interval '100 years', email = $2 where id = $1", [driver, `deleted-${driver}@deleted.invalid`]);
      await s.as(driver);
      expect((await s.query<{ r: boolean }>("select public.my_account_deletion_finish() r")).rows[0].r).toBe(true);
      expect((await s.query<{ r: unknown }>("select public.my_account_deletion() r")).rows[0].r).toEqual({ state: "deleted", sign_in_closed: true });
      // Someone who did not delete their account gets false and nothing is recorded.
      const colleague = await s.createUser("driver");
      await s.as(colleague);
      expect((await s.query<{ r: boolean }>("select public.my_account_deletion_finish() r")).rows[0].r).toBe(false);
    });
  });

  it("signed-out callers and app roles cannot reach the internal helpers or the record of deletions", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      await s.as(driver);
      for (const sql of ["select private.account_deletion_refusal(auth.uid())", "select * from private.account_only_owner_of(auth.uid())", "select * from private.account_deletions"]) {
        expect((await pgError(s.query(sql))).code, sql).toBe("42501");
      }
      await s.as(null);
      expect((await pgError(s.query("select public.my_account_deletion()"))).code).toBe("42501");
    });
  });

  it("the change history keeps its events, with the person's earlier phone and email values blanked; nobody else's", async () => {
    await withSession(async (s) => {
      const person = await s.createUser("driver");
      const colleague = await s.createUser("driver");
      await s.as(person);
      await s.query("select public.update_my_profile('Riles', '(312) 555-0101')");
      await s.query("select public.update_my_profile('Riles', '(312) 555-0102')");
      await s.as(colleague);
      await s.query("select public.update_my_profile('Col', '(312) 555-0199')");
      await s.asAdmin();
      await s.query("update public.profiles set email = 'riley.old@test.example' where id = $1", [person]);
      const events = async (user: string) => (await s.query<{ id: string; action: string; details: Record<string, unknown> }>(
        "select id, action, details from public.audit_events where entity_type = 'user' and entity_id = $1 order by occurred_at, id", [user])).rows;
      const before = await events(person);
      const colleagueBefore = await events(colleague);
      expect(JSON.stringify(before)).toContain("555-0101");
      expect(JSON.stringify(before)).toContain("riley.old@test.example");

      // No one can blank history by hand: not for a live account, not with the setting, not another change.
      await s.query("select set_config('tlt.account_erasure', $1, true)", [colleague]);
      expect((await pgError(s.query("update public.audit_events set details = private.account_erase_contact(details) where entity_type = 'user' and entity_id = $1", [colleague]))).code).toBe("42501");
      await s.query("select set_config('tlt.account_erasure', '', true)");

      await deleteAs(s, person);
      await s.asAdmin();
      const after = await events(person);
      expect(after.map((e) => [e.id, e.action])).toEqual(before.map((e) => [e.id, e.action])); // the events stay
      const text = JSON.stringify(after);
      for (const v of ["555-0101", "555-0102", "riley.old@test.example", "@test.example"]) expect(text).not.toContain(v);
      const phones = after.filter((e) => e.details.phone).map((e) => e.details.phone as { from: string; to: string }).map((p) => `${p.from}→${p.to}`).sort();
      expect(phones).toEqual(["erased→erased", "→erased"]);
      expect(after.find((e) => e.details.email)!.details.email).toEqual({ from: "erased", to: "erased" });
      // Other values in the same events are kept; the colleague's history is untouched.
      expect(after.find((e) => e.details.display_name)!.details.display_name).toEqual({ from: "", to: "Riles" });
      expect(await events(colleague)).toEqual(colleagueBefore);
      expect(JSON.stringify(await events(colleague))).toContain("555-0199");

      // After the deletion the history is append-only again, the deleted account included.
      await s.query("select set_config('tlt.account_erasure', $1, true)", [person]);
      expect((await pgError(s.query("update public.audit_events set summary = 'changed' where entity_type = 'user' and entity_id = $1", [person]))).code).toBe("42501");
      expect((await pgError(s.query("delete from public.audit_events where entity_type = 'user' and entity_id = $1", [person]))).code).toBe("42501");
    });
  });

  it("the person's driver record becomes inactive (history kept, owners told, an owner can turn it back on)", async () => {
    await withSession(async (s) => {
      const today = await businessToday(s);
      const office = await s.createUser("office");
      const person = await s.createUser("driver");
      const f = await fleet(s, office, today);
      await s.asAdmin();
      await s.query("update public.drivers set user_id = $1 where id = $2", [person, f.d1]);
      const yesterday = addDays(today, -1);
      const order = await scheduledOrder(s, office, yesterday, addDays(today, 6), yesterday);
      const past = await planLoad(s, order.id, yesterday, "06:00", "07:00");
      const future = await planLoad(s, order.id, addDays(today, 3), "06:00", "08:30");
      await s.as(office);
      const done = await assign(s, past.load_id, f.t1, null, f.d1);
      const planned = await assign(s, future.load_id, f.t1, null, f.d1);
      await s.asAdmin();
      // The test brings its own owner: a fresh database (CI) has no Top Line owner of its own.
      await s.createUser("owner");
      await s.asAdmin();
      const owners = (await s.query<{ user_id: string }>("select user_id from public.company_memberships where company_id = $1 and role = 'owner' and active", [TOP_LINE])).rows.map((r) => r.user_id);

      const r = await deleteAs(s, person);
      expect(owners.length).toBeGreaterThan(0);
      expect(r).toMatchObject({ already: false, drivers_inactive: 1, upcoming_loads: 1 });
      await s.asAdmin();
      expect((await s.query("select active, user_id, name from public.drivers where id = $1", [f.d1])).rows[0]).toEqual({ active: false, user_id: person, name: "Driver A" });
      // The same change Fleet's "Mark inactive" makes, in the driver's history.
      const hist = (await s.query<{ details: { active: unknown } }>("select details from public.audit_events where entity_type = 'driver' and entity_id = $1 and action = 'driver.updated' and actor_id = $2 and details ? 'active'", [f.d1, person])).rows;
      expect(hist.map((h) => h.details.active)).toEqual([{ from: true, to: false }]);
      // Assignments are not canceled (as with any deactivation): earlier and planned ones stay for dispatch to see.
      expect((await s.query<{ status: string }>("select status from public.dispatch_assignments where id = any($1) order by id", [[done, planned]])).rows.map((x) => x.status)).toEqual(["active", "active"]);
      // Other drivers untouched.
      expect((await s.query("select count(*)::int n from public.drivers where id = any($1) and active", [[f.d2, f.d3]])).rows[0].n).toBe(2);
      // The owners are told the driver record is inactive and that one upcoming load is still assigned (owner decision
      // 16; yesterday's load is not upcoming), with the Dispatch board on that day; the audit event says so.
      for (const o of owners) {
        expect((await notices(s, o, TOP_LINE)).map((n) => [n.title, n.link])).toContainEqual([
          "Test driver deleted their Taviron account. Their driver record is now inactive. 1 upcoming load is still assigned to them: reassign it on the Dispatch board. Their work records stay with the company.",
          `/dispatch?date=${addDays(today, 3)}`,
        ]);
      }
      expect((await s.query("select details from public.audit_events where company_id = $1 and action = 'account.deleted' and entity_id = $2", [TOP_LINE, person])).rows[0].details).toEqual({ records_kept: true, driver_inactive: true });
      // An owner can turn it back on in Fleet (the same update under their own permissions).
      await s.as(owners[0]);
      expect((await s.query("update public.drivers set active = true where id = $1 returning id", [f.d1])).rowCount).toBe(1);
    });
  });

  it("a demo membership does not block deleting a real account; only that membership ends, the demo is not touched", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany(`Delete Demo ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      // A real driver of Top Line who is also the demo's ONLY owner, linked to one of the demo's sample drivers.
      const person = await s.createUser("driver");
      await s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'owner')", [demo, person]);
      const demoDriver = (await s.query<{ id: string }>("insert into public.drivers (company_id, name, user_id) values ($1, 'Daniel Mitchell', $2) returning id", [demo, person])).rows[0].id;
      // The person's own things in both companies: erased in the real one, left as they are in the demo.
      const demo2 = await s.createCompany(`Invite Demo ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo2]);
      for (const c of [TOP_LINE, demo]) {
        await s.query("insert into public.comm_notifications (company_id, user_id, category, title) values ($1, $2, 'direct', 'Own notice')", [c, person]);
        await s.query("insert into public.user_preferences (company_id, user_id, key, value) values ($1, $2, 'command_center', '{}')", [c, person]);
        await s.query("insert into public.comm_preferences (company_id, user_id) values ($1, $2)", [c, person]);
        await s.query("insert into public.user_presence (company_id, user_id, manual_status) values ($1, $2, 'away')", [c, person]);
        await s.query("insert into public.audit_events (company_id, actor_id, action, entity_type, entity_id, summary, details) values ($1, $2, 'user.updated', 'user', $2, 'Profile updated', '{\"phone\": {\"from\": \"\", \"to\": \"(312) 555-0166\"}}')", [c, person]);
      }
      const realCompany = (await s.query<{ id: string }>("select private.create_company($1, $2) id", [`Invite Real ${randomUUID().slice(0, 6)} (test)`, `test-${randomUUID().slice(0, 8)}`])).rows[0].id;
      for (const c of [demo2, realCompany]) {
        await s.query("insert into public.membership_invitations (company_id, user_id, role) values ($1, $2, 'driver')", [c, person]);
      }
      const own = async (c: string) => (await s.query<{ t: string }>(
        `select (select count(*) from public.comm_notifications where company_id = $1 and user_id = $2)::text || '/' || (select count(*) from public.user_preferences where company_id = $1 and user_id = $2)::text
           || '/' || (select count(*) from public.comm_preferences where company_id = $1 and user_id = $2)::text || '/' || (select count(*) from public.user_presence where company_id = $1 and user_id = $2)::text
           || '/' || (select count(*) from public.audit_events where company_id = $1 and entity_type = 'user' and entity_id = $2 and details::text like '%555-0166%')::text t`, [c, person])).rows[0].t;
      await s.query("insert into public.trucks (company_id, unit_number, truck_type) values ($1, 'D-1', 'tri_axle_dump')", [demo]);
      const snapshot = async () => (await s.query<{ t: string }>(
        `select (select count(*) from public.drivers where company_id = $1 and active)::text || '/' || (select count(*) from public.trucks where company_id = $1)::text
           || '/' || (select count(*) from public.audit_events where company_id = $1 and entity_type <> 'membership')::text || '/' || (select count(*) from public.comm_notifications where company_id = $1)::text t`, [demo])).rows[0].t;
      const before = await snapshot();

      // Working inside the demo (or a role preview there): refused, and the page says to switch first.
      await s.query("update public.profiles set active_company_id = $2 where id = $1", [person, demo]);
      expect((await refusal(s, person)).message).toBe("Not available in a demo.");
      // From the person's own company: allowed. The demo is listed as a demo, never as "only owner".
      await s.asAdmin();
      await s.query("update public.profiles set active_company_id = $2 where id = $1", [person, TOP_LINE]);
      await s.as(person);
      const st = (await s.query<{ r: { refusal: string | null; companies: Array<{ name: string; demo: boolean; only_owner: boolean }> } }>("select public.my_account_deletion() r")).rows[0].r;
      expect(st.refusal).toBeNull();
      expect(st.companies.find((c) => c.demo)).toMatchObject({ demo: true, only_owner: false });
      expect(st.companies.filter((c) => !c.demo)).toHaveLength(1);
      const r = await deleteAs(s, person);
      expect(r).toMatchObject({ already: false, companies: 1, demos: 1 });

      await s.asAdmin();
      expect((await s.query("select count(*)::int n from public.company_memberships where user_id = $1 and active", [person])).rows[0].n).toBe(0);
      // Nothing in the demo changed but the membership (its own history line): the sample driver stays active and
      // linked, no deletion event, no notice.
      expect(await snapshot()).toBe(before);
      expect((await s.query("select active, user_id from public.drivers where id = $1", [demoDriver])).rows[0]).toEqual({ active: true, user_id: person });
      // Real company: the person's notice, settings, presence and earlier phone are gone; the demo keeps its copies, and
      // the demo's pending invitation stays pending while the real one is declined (the sign-in is closed anyway).
      expect(await own(TOP_LINE)).toBe("0/0/0/0/0");
      expect(await own(demo)).toBe("1/1/1/1/1");
      const invites = (await s.query<{ company_id: string; status: string }>("select company_id, status from public.membership_invitations where user_id = $1", [person])).rows;
      expect(Object.fromEntries(invites.map((i) => [i.company_id, i.status]))).toEqual({ [demo2]: "pending", [realCompany]: "declined" });
      // The demo has no owner now; the Taviron team's log says so, for staff to give it a new owner.
      expect((await s.query("select 1 from public.company_memberships where company_id = $1 and active and role = 'owner'", [demo])).rowCount).toBe(0);
      const log = (await s.query<{ summary: string; detail: unknown }>("select summary, detail from private.platform_audit where action = 'demo_member_deleted_account' and target_id = $1", [demo])).rows;
      expect(log).toEqual([{ summary: "The demo's only owner deleted their Taviron account: the demo has no owner now. Give it a new owner.", detail: { no_owner: true } }]);
      // Nothing errors on a demo without an owner: the console still lists and opens it.
      const admin = await s.createUser(null, { membership: false });
      const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [admin])).rows[0].email;
      await s.query("set local role service_role");
      await s.query("select public.platform_admin_grant($1, 'test')", [email]);
      await s.as(admin);
      expect((await s.query<{ r: { company?: { id: string } } }>("select public.platform_company($1) r", [demo])).rows[0].r).toBeTruthy();
    });
  });
  it("a sign-in with only demos deletes itself: its demo access ends, the demo is not touched, it cannot come back", async () => {
    await withSession(async (s) => {
      // A prospect demo's only owner login (as Apple's reviewer would use), working inside the demo.
      const demo = await s.createCompany(`Reviewer Demo ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const person = await s.createUser("owner", { companyId: demo });
      const helper = await s.createUser("office", { companyId: demo });
      await s.asAdmin();
      await s.query("update public.profiles set active_company_id = $2, phone = '(312) 555-0177', display_name = 'Rev' where id = $1", [person, demo]);
      await s.query("insert into public.drivers (company_id, name, user_id) values ($1, 'Daniel Mitchell', $2)", [demo, person]);
      await s.query("insert into public.trucks (company_id, unit_number, truck_type) values ($1, 'R-1', 'tri_axle_dump')", [demo]);
      await s.query("insert into public.comm_notifications (company_id, user_id, category, title) values ($1, $2, 'direct', 'For the helper')", [demo, helper]);
      // The person's own notice, setting and presence in the demo, and a profile event with their phone: they stay too.
      await s.query("insert into public.comm_notifications (company_id, user_id, category, title) values ($1, $2, 'direct', 'For the reviewer')", [demo, person]);
      await s.query("insert into public.user_preferences (company_id, user_id, key, value) values ($1, $2, 'command_center', '{}')", [demo, person]);
      await s.query("insert into public.user_presence (company_id, user_id, manual_status) values ($1, $2, 'away')", [demo, person]);
      await s.query("insert into public.audit_events (company_id, actor_id, action, entity_type, entity_id, summary, details) values ($1, $2, 'user.updated', 'user', $2, 'Profile updated', '{\"phone\": {\"from\": \"\", \"to\": \"(312) 555-0177\"}}')", [demo, person]);
      const snapshot = async () => (await s.query<{ t: string }>(
        `select (select count(*) from public.drivers where company_id = $1 and active)::text || '/' || (select count(*) from public.drivers where company_id = $1 and user_id = $2)::text
           || '/' || (select count(*) from public.trucks where company_id = $1)::text
           || '/' || (select md5(string_agg(e.id::text || e.details::text, ',' order by e.id)) from public.audit_events e where e.company_id = $1 and e.entity_type <> 'membership')
           || '/' || (select count(*) from public.comm_notifications where company_id = $1)::text
           || '/' || (select count(*) from public.user_preferences where company_id = $1)::text || '/' || (select count(*) from public.user_presence where company_id = $1)::text
           || '/' || (select count(*) from public.company_memberships where company_id = $1 and user_id <> $2 and active)::text t`, [demo, person])).rows[0].t;
      const before = await snapshot();

      await s.as(person);
      const st = (await s.query<{ r: { refusal: string | null; companies: Array<{ demo: boolean; only_owner: boolean }> } }>("select public.my_account_deletion() r")).rows[0].r;
      expect(st.refusal).toBeNull();
      expect(st.companies).toEqual([expect.objectContaining({ demo: true, only_owner: false })]);
      const r = await deleteAs(s, person);
      expect(r).toMatchObject({ already: false, companies: 0, demos: 1, owners_notified: 0, drivers_inactive: 0, upcoming_loads: 0 });

      await s.asAdmin();
      // Closed exactly as for a real account: the details erased, the record of the deletion, the security event.
      const p = (await s.query("select email, display_name, phone, active_company_id from public.profiles where id = $1", [person])).rows[0];
      expect(p).toEqual({ email: `deleted-${person}@deleted.invalid`, display_name: "", phone: "", active_company_id: null });
      expect((await s.query("select companies from private.account_deletions where user_id = $1", [person])).rows[0].companies).toEqual([demo]);
      expect((await s.query("select 1 from private.security_events where user_id = $1 and event = 'account.deleted'", [person])).rowCount).toBe(1);
      expect((await s.query("select count(*)::int n from public.company_memberships where user_id = $1 and active", [person])).rows[0].n).toBe(0);
      // The demo and its sample data stay as they were (the sample driver linked to the person included); no deletion
      // event and no notice in the demo; the helper keeps their access.
      expect(await snapshot()).toBe(before);
      expect((await s.query("select 1 from public.audit_events where company_id = $1 and action = 'account.deleted'", [demo])).rowCount).toBe(0);
      expect((await s.query("select 1 from public.comm_notifications where company_id = $1 and title like '%deleted their Taviron account%'", [demo])).rowCount).toBe(0);
      // An ownerless demo is fine: the Taviron team's log says so.
      const log = (await s.query<{ detail: unknown }>("select detail from private.platform_audit where action = 'demo_member_deleted_account' and target_id = $1", [demo])).rows;
      expect(log).toEqual([{ detail: { no_owner: true } }]);
      // It can never be given access again, not even to the demo.
      expect((await pgError(s.query("update public.company_memberships set active = true where company_id = $1 and user_id = $2", [demo, person]))).message).toMatch(/deleted their Taviron account/);
      expect((await pgError(s.query("insert into public.membership_invitations (company_id, user_id, role) values ($1, $2, 'owner')", [demo, person]))).message).toMatch(/deleted their Taviron account/);
      expect((await pgError(s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'driver')", [TOP_LINE, person]))).message).toMatch(/deleted their Taviron account/);
      // A repeat changes nothing.
      await s.as(person);
      expect((await s.query<{ r: { already: boolean } }>("select public.delete_my_account('DELETE') r")).rows[0].r.already).toBe(true);
    });
  });

  it("a person with a real company only ended (no active real membership) is not held back by working inside a demo", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany(`Former Demo ${randomUUID().slice(0, 6)} (test)`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const person = await s.createUser("driver", { active: false }); // Top Line access ended earlier
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'office')", [demo, person]);
      await s.query("update public.profiles set active_company_id = $2 where id = $1", [person, demo]);
      await s.createUser("owner", { companyId: demo });
      await s.as(person);
      expect((await s.query<{ r: { refusal: string | null } }>("select public.my_account_deletion() r")).rows[0].r.refusal).toBeNull();
      expect(await deleteAs(s, person)).toMatchObject({ already: false, demos: 1 });
    });
  });

  it("the owners' notice counts only that company's upcoming loads still assigned to the driver; none: no sentence", async () => {
    await withSession(async (s) => {
      const today = await businessToday(s);
      const yesterday = addDays(today, -1);
      const office = await s.createUser("office");
      const person = await s.createUser("driver");
      const f = await fleet(s, office, yesterday);
      await s.asAdmin();
      await s.query("update public.drivers set user_id = $1 where id = $2", [person, f.d1]);
      const order = await scheduledOrder(s, office, yesterday, addDays(today, 6), yesterday);
      const plan = (d: string, from: string, to: string) => planLoad(s, order.id, d, from, to);
      const past = await plan(yesterday, "06:00", "07:00");
      const todayLoad = await plan(today, "06:00", "07:00");
      const delivered = await plan(today, "10:00", "11:00");
      const later = await plan(addDays(today, 2), "06:00", "07:00");
      const canceled = await plan(addDays(today, 4), "06:00", "07:00");
      const someoneElse = await plan(addDays(today, 5), "06:00", "07:00");
      await s.as(office);
      const kept = [
        await assign(s, past.load_id, f.t1, null, f.d1),
        await assign(s, todayLoad.load_id, f.t1, null, f.d1),
        await assign(s, delivered.load_id, f.t1, null, f.d1),
        await assign(s, later.load_id, f.t1, null, f.d1),
      ];
      await assign(s, canceled.load_id, f.t1, null, f.d1);
      await assign(s, someoneElse.load_id, f.t2, null, f.d2);
      await s.query("select public.cancel_order_load($1, 'Customer canceled')", [canceled.load_id]);
      // Delivered: a live ticket on the load (it is done, nothing to reassign).
      await s.query("select public.submit_delivery_ticket($1::jsonb)", [JSON.stringify({
        load_id: delivered.load_id, order_line_id: order.materialLine, delivered_date: today, delivered_time: "00:30", quantity: "20", unit_code: "ton", external_reference: `DL-${randomUUID().slice(0, 8)}`,
      })]);

      // A second real company where the person also drives, with no loads: its owner's notice has no loads sentence.
      const other = await company(s, 1);
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'driver')", [other.id, person]);
      await s.query("insert into public.drivers (company_id, name, user_id) values ($1, 'Riley Other', $2)", [other.id, person]);
      const topOwners = (await s.query<{ user_id: string }>("select user_id from public.company_memberships where company_id = $1 and role = 'owner' and active", [TOP_LINE])).rows.map((x) => x.user_id);

      const r = await deleteAs(s, person);
      expect(r).toMatchObject({ already: false, companies: 2, drivers_inactive: 2, upcoming_loads: 2 });
      await s.asAdmin();
      // Today's and the day-after-tomorrow's loads count; yesterday's, the delivered, the canceled and another
      // driver's do not; the board opens on the first of those days.
      for (const o of topOwners) {
        expect((await notices(s, o, TOP_LINE)).map((n) => [n.title, n.link])).toContainEqual([
          // A notice holds 200 characters: the loads sentence always fits; "Their work records stay with the
          // company." is left out when it does not.
          "Test driver deleted their Taviron account. Their driver record is now inactive. 2 upcoming loads are still assigned to them: reassign them on the Dispatch board.",
          `/dispatch?date=${today}`,
        ]);
      }
      expect(await notices(s, other.owners[0], other.id)).toEqual([{
        title: "Test driver deleted their Taviron account. Their driver record is now inactive. Their work records stay with the company.",
        link: "/employees?view=access",
        category: "membership",
      }]);
      // Nothing is reassigned: the assignments stay as they were.
      expect((await s.query<{ status: string }>("select status from public.dispatch_assignments where id = any($1)", [kept])).rows.map((x) => x.status)).toEqual(["active", "active", "active", "active"]);
      // The notice is in the app only: no phone notification is queued for it (and nothing here sends email).
      if ((await s.query<{ t: string | null }>("select to_regclass('private.push_outbox')::text t")).rows[0].t) {
        expect((await s.query("select 1 from private.push_outbox o join public.comm_notifications n on n.id = o.notification_id where n.title like '%deleted their Taviron account%' and n.company_id = any($1)", [[TOP_LINE, other.id]])).rowCount).toBe(0);
      }
    });
  });
  it("with a long name the notice still ends with the loads sentence (the name is shortened to fit 200 characters)", async () => {
    await withSession(async (s) => {
      const today = await businessToday(s);
      const office = await s.createUser("office");
      const person = await s.createUser("driver");
      const f = await fleet(s, office, today);
      await s.asAdmin();
      const long = `Maximiliana ${"Featherstonehaugh-".repeat(8)}Smith`;
      await s.query("update public.profiles set full_name = $2 where id = $1", [person, long]);
      await s.query("update public.drivers set user_id = $1 where id = $2", [person, f.d1]);
      const order = await scheduledOrder(s, office, today, addDays(today, 6));
      const load = await planLoad(s, order.id, addDays(today, 1), "06:00", "07:00");
      await s.as(office);
      await assign(s, load.load_id, f.t1, null, f.d1);
      await s.asAdmin();
      // The test brings its own owner: a fresh database (CI) has no Top Line owner of its own.
      const owner = await s.createUser("owner");
      await s.asAdmin();
      await deleteAs(s, person);
      await s.asAdmin();
      const n = (await s.query<{ title: string; link: string }>("select title, link from public.comm_notifications where user_id = $1 and company_id = $2 and title like 'Maximiliana%'", [owner, TOP_LINE])).rows;
      expect(n).toHaveLength(1);
      expect(n[0].title.length).toBeLessThanOrEqual(200);
      expect(n[0].title).toMatch(/^Maximiliana Featherstonehaugh-.*… deleted their Taviron account\. Their driver record is now inactive\. 1 upcoming load is still assigned to them: reassign it on the Dispatch board\.$/);
      expect(n[0].link).toBe(`/dispatch?date=${addDays(today, 1)}`);
    });
  });
});
