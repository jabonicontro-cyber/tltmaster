// Two-step reset (MFA2, migration 20261120025900, owner decisions 2026-11-28): an owner resets an employee who lost
// their phone and codes; never another owner, a Taviron team member, themselves, someone outside the company or
// someone who also belongs to another company; never a dispatcher; a support visit sends a request instead; a Taviron
// Admin (not Support) resets an owner with a note; each reset ends the person's sessions, removes their lost recovery
// codes, leaves an in-app notice and is audited. Moving to a new phone needs a fresh proof and never leaves the
// account without a verified factor.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { pgError, pool, readAsAdmin, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

/** The person entered their password and authenticator code again just now (as confirmPasswordAndCode does). */
async function freshReauth(s: Session, user: string) {
  await s.asAdmin();
  const factor = randomUUID();
  await s.query("update auth.users set last_sign_in_at = now() where id = $1", [user]);
  await s.query("insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values ($1, $2, $3, 'totp', 'verified', now(), now())", [factor, user, `app ${factor.slice(0, 6)}`]);
  await s.query("insert into auth.mfa_challenges (id, factor_id, created_at, verified_at, ip_address) values (gen_random_uuid(), $1, now(), now(), '127.0.0.1')", [factor]);
  return factor;
}

async function factorFor(s: Session, user: string, status: "verified" | "unverified" = "verified") {
  await s.asAdmin();
  const id = randomUUID();
  await s.query("insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at) values ($1, $2, $3, 'totp', $4, now(), now())", [id, user, `phone ${id.slice(0, 6)}`, status]);
  return id;
}

async function staff(s: Session, level: "admin" | "support") {
  const id = await s.createUser(null, { membership: false });
  await s.asAdmin();
  const email = (await s.query<{ email: string }>("select email from auth.users where id = $1", [id])).rows[0].email;
  await s.query("set local role service_role");
  await s.query("select public.platform_admin_grant($1, 'test')", [email]);
  await s.asAdmin();
  await s.query("update private.platform_admins set level = $2 where user_id = $1", [id, level]);
  return id;
}

async function company(s: Session, demo = false) {
  const id = await s.createCompany(`Reset Haul ${randomUUID().slice(0, 6)} (test)`);
  await s.asAdmin();
  if (demo) await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [id]);
  const owner = await s.createUser("owner", { companyId: id });
  const driver = await s.createUser("driver", { companyId: id });
  return { id, owner, driver };
}

/** A session of `user` with a refresh token, and recovery codes saved, as a real signed-in person has. */
async function signedInWithCodes(s: Session, user: string) {
  await s.asAdmin();
  const sid = randomUUID();
  await s.query("insert into auth.sessions (id, user_id, created_at, updated_at, aal) values ($1, $2, now(), now(), 'aal2')", [sid, user]);
  await s.query("insert into auth.refresh_tokens (token, user_id, session_id, revoked, created_at, updated_at, instance_id) values ($1, $2::text, $3, false, now(), now(), '00000000-0000-0000-0000-000000000000')", [randomUUID(), user, sid]);
  await s.query("insert into private.mfa_recovery_codes (user_id, code_hash) values ($1, 'x1'), ($1, 'x2')", [user]);
  await s.query("insert into private.mfa_recovery_confirmations (user_id) values ($1)", [user]);
}

const begin = async (s: Session, user: string) => (await s.query<{ r: { reset: string; name: string; email: string; demo: boolean } }>("select public.mfa_reset_member_begin($1) r", [user])).rows[0].r;
const finish = async (s: Session, reset: string, ok = true) =>
  (await s.query<{ r: { signed_out: boolean } }>("select public.mfa_reset_finish($1, $2, 1, 'not_sent', 'Email is not set up on this server.') r", [reset, ok])).rows[0].r;

describe("two-step reset by an owner", () => {
  it("an owner resets an employee: sessions end, lost codes go, a notice and an audit entry name who and whom", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      await factorFor(s, c.driver);
      await signedInWithCodes(s, c.driver);
      // Without the password and code again: refused.
      await s.as(c.owner);
      expect((await pgError(begin(s, c.driver))).code).toBe("42501");
      const check = (await s.query<{ r: { allowed: boolean; set_up: boolean } }>("select public.mfa_reset_member_check($1) r", [c.driver])).rows[0].r;
      expect(check).toMatchObject({ allowed: true, set_up: true });
      // Below the second factor: refused.
      await freshReauth(s, c.owner);
      await s.as(c.owner);
      await s.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: c.owner, role: "authenticated", aal: "aal1" })]);
      expect((await pgError(begin(s, c.driver))).code).toBe("42501");
      await s.as(c.owner);
      const r = await begin(s, c.driver);
      expect(r.name).toBe("Test driver");
      expect(r.demo).toBe(false);
      // The app removes the factors with the Auth admin API between begin and finish.
      await s.asAdmin();
      await s.query("delete from auth.mfa_factors where user_id = $1", [c.driver]);
      await s.as(c.owner);
      expect((await finish(s, r.reset)).signed_out).toBe(true);
      // Never twice, and only by the person who began it.
      expect((await pgError(finish(s, r.reset))).code).toBe("P0001");

      await s.asAdmin();
      expect((await s.query("select 1 from auth.sessions where user_id = $1", [c.driver])).rowCount).toBe(0);
      expect((await s.query("select 1 from auth.refresh_tokens where user_id = $1::text", [c.driver])).rowCount).toBe(0);
      expect((await s.query("select 1 from private.mfa_recovery_codes where user_id = $1", [c.driver])).rowCount).toBe(0);
      expect((await s.query("select 1 from private.mfa_recovery_confirmations where user_id = $1", [c.driver])).rowCount).toBe(0);
      const row = (await s.query("select status, actor_id, by_platform, email_status, signed_out from private.mfa_resets where id = $1", [r.reset])).rows[0];
      expect(row).toMatchObject({ status: "done", actor_id: c.owner, by_platform: false, email_status: "not_sent", signed_out: true });
      const audit = (await s.query("select actor_id, entity_id, summary from public.audit_events where company_id = $1 and action = 'security.mfa_reset'", [c.id])).rows;
      expect(audit).toEqual([{ actor_id: c.owner, entity_id: c.driver, summary: "Two-step verification reset for Test driver" }]);
      const notice = (await s.query<{ title: string }>("select title from public.comm_notifications where company_id = $1 and user_id = $2", [c.id, c.driver])).rows;
      expect(notice).toHaveLength(1);
      expect(notice[0].title).toMatch(/^Test owner reset your two-step verification/);
      expect((await s.query("select 1 from private.security_events where user_id = $1 and event = 'mfa.reset'", [c.driver])).rowCount).toBe(1);

      // The person: no factor, and at their next sign-in the company's rule (or money access) asks for setup again.
      await s.as(c.owner);
      await s.query("select public.set_company_mfa_policy(true)");
      await s.as(c.driver);
      await s.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: c.driver, role: "authenticated", aal: "aal1" })]);
      const policy = (await s.query<{ r: { enrolled: boolean; reason: string | null } }>("select public.mfa_policy() r")).rows[0].r;
      expect(policy.enrolled).toBe(false);
      expect(policy.reason).toBe("Your company requires two-step verification.");
      // The database gives them no company until they set it up and verify (the app sends them to /mfa).
      expect((await s.query<{ a: { company_id: string | null } }>("select public.my_access() a")).rows[0].a.company_id).toBeNull();
    });
  });

  it("refused for another owner, a Taviron team member, the owner's own account, another company and a shared sign-in", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      const other = await company(s);
      const secondOwner = await s.createUser("owner", { companyId: c.id });
      const shared = await s.createUser("dispatcher", { companyId: c.id });
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'office', true)", [other.id, shared]);
      const teamMember = await staff(s, "support");
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'office', true)", [c.id, teamMember]);
      await freshReauth(s, c.owner);
      await s.as(c.owner);
      expect((await pgError(begin(s, secondOwner))).message).toMatch(/Another owner/);
      expect((await pgError(begin(s, teamMember))).message).toMatch(/Taviron team/);
      expect((await pgError(begin(s, c.owner))).message).toMatch(/your own two-step/);
      expect((await pgError(begin(s, other.driver))).message).toBe("Person not found.");
      expect((await pgError(begin(s, shared))).message).toMatch(/another company/);
      const check = (await s.query<{ r: { allowed: boolean; reason: string } }>("select public.mfa_reset_member_check($1) r", [secondOwner])).rows[0].r;
      expect(check.allowed).toBe(false);
      await s.asAdmin();
      expect((await s.query("select 1 from private.mfa_resets where company_id = $1", [c.id])).rowCount).toBe(0);
    });
  });

  it("refused too when access elsewhere is turned off, or the sign-in is another company's customer portal login", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      const other = await company(s);
      const inactiveElsewhere = await s.createUser("dispatcher", { companyId: c.id });
      const portalElsewhere = await s.createUser("office", { companyId: c.id });
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'office', false)", [other.id, inactiveElsewhere]);
      const customer = (await s.query<{ id: string }>("insert into public.customers (company_id, name) values ($1, 'Portal Customer (test)') returning id", [other.id])).rows[0].id;
      await s.query("insert into public.portal_accounts (company_id, customer_id, email, user_id, status) values ($1, $2, $3, $4, 'active')", [other.id, customer, `portal-${randomUUID().slice(0, 6)}@test.example`, portalElsewhere]);
      await freshReauth(s, c.owner);
      await s.as(c.owner);
      expect((await pgError(begin(s, inactiveElsewhere))).message).toMatch(/another company/);
      expect((await pgError(begin(s, portalElsewhere))).message).toMatch(/another company/);
    });
  });

  it("a dispatcher cannot reset anyone, even with a fresh password and code", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      const dispatcher = await s.createUser("dispatcher", { companyId: c.id });
      await freshReauth(s, dispatcher);
      await s.as(dispatcher);
      expect((await pgError(begin(s, c.driver))).code).toBe("42501");
      expect((await pgError(s.query("select public.mfa_reset_member_check($1)", [c.driver]))).code).toBe("42501");
    });
  });

  it("a Taviron support visit cannot reset; the change goes to the owner as a request", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      await s.asAdmin();
      await s.query("insert into private.company_lifecycle (company_id, stage, live_at) values ($1, 'live', now())", [c.id]);
      const sup = await staff(s, "support");
      await s.as(c.owner);
      await s.query("select public.support_access_grant(3)");
      await s.as(sup);
      await s.query("select public.platform_support_enter($1, 'Lost phone')", [c.id]);
      await freshReauth(s, sup);
      await s.as(sup);
      expect((await pgError(begin(s, c.driver))).code).toBe("42501");
      // The screen can show the button (the visit acts as the owner) and records a request instead.
      expect((await s.query<{ r: { allowed: boolean } }>("select public.mfa_reset_member_check($1) r", [c.driver])).rows[0].r.allowed).toBe(true);
      const id = (await s.query<{ id: string }>(
        "select public.support_change_request('signin.mfa_reset', $1, 'Reset Test driver''s two-step verification (lost phone and codes)', $2, '') id",
        [JSON.stringify([c.driver]), JSON.stringify([{ label: "Person", value: "Test driver" }])])).rows[0].id;
      await s.as(c.owner);
      const list = (await s.query<{ r: Array<{ id: string; kind: string; status: string }> }>("select public.support_change_requests() r")).rows[0].r;
      expect(list.find((x) => x.id === id)).toMatchObject({ kind: "signin.mfa_reset", status: "pending" });
      await s.asAdmin();
      expect((await s.query("select 1 from private.mfa_resets where company_id = $1", [c.id])).rowCount).toBe(0);
    });
  });
});

describe("two-step reset by Taviron", () => {
  it("an Admin resets an owner after an identity check; Support is refused; the note is required", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      await factorFor(s, c.owner);
      await signedInWithCodes(s, c.owner);
      const admin = await staff(s, "admin");
      const support = await staff(s, "support");

      await freshReauth(s, support);
      await s.as(support);
      expect((await pgError(s.query("select public.platform_mfa_reset_targets($1)", [c.id]))).code).toBe("42501");
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, 'Called them back on file number')", [c.id, c.owner]))).code).toBe("42501");

      await s.as(admin);
      // Without the password and code again.
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, 'Called them back on file number')", [c.id, c.owner]))).code).toBe("42501");
      await freshReauth(s, admin);
      await s.as(admin);
      const targets = (await s.query<{ r: Array<{ user_id: string; set_up: boolean; refusal: string | null }> }>("select public.platform_mfa_reset_targets($1) r", [c.id])).rows[0].r;
      expect(targets).toEqual([expect.objectContaining({ user_id: c.owner, set_up: true, refusal: null })]);
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, '  ')", [c.id, c.owner]))).code).toBe("22023");
      // Owners only: the driver is the owner's to reset.
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, 'Called them back on file number')", [c.id, c.driver]))).message).toMatch(/owners only/);
      const r = (await s.query<{ r: { reset: string } }>("select public.platform_mfa_reset_begin($1, $2, 'Called them back on file number') r", [c.id, c.owner])).rows[0].r;
      await s.asAdmin();
      await s.query("delete from auth.mfa_factors where user_id = $1", [c.owner]);
      await s.as(admin);
      expect((await finish(s, r.reset)).signed_out).toBe(true);

      const log = await readAsAdmin<{ action: string; summary: string; detail: { identity_check: string } }>(s, admin,
        "select action, summary, detail from private.platform_audit where target_id = $1 and action = 'mfa_reset'", [c.id]);
      expect(log.rows).toEqual([expect.objectContaining({ summary: "Reset two-step verification for owner Test owner", detail: expect.objectContaining({ identity_check: "Called them back on file number" }) })]);
      const company_ = await readAsAdmin(s, admin, "select actor_id from public.audit_events where company_id = $1 and action = 'security.mfa_reset'", [c.id]);
      expect(company_.rows).toEqual([{ actor_id: admin }]);
      const notice = await readAsAdmin<{ title: string }>(s, admin, "select title from public.comm_notifications where user_id = $1", [c.owner]);
      expect(notice.rows[0].title).toMatch(/^Taviron reset your two-step verification/);
      const sessions = await readAsAdmin(s, admin, "select 1 from auth.sessions where user_id = $1", [c.owner]);
      expect(sessions.rowCount).toBe(0);
    });
  });

  it("never the Admin's own account or a team member; in a demo only demo-only sign-ins", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      const demo = await company(s, true);
      const admin = await staff(s, "admin");
      const otherAdmin = await staff(s, "admin");
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true), ($1, $3, 'owner', true)", [c.id, admin, otherAdmin]);
      // The demo's owner also owns a real company.
      await s.query("insert into public.company_memberships (company_id, user_id, role, active) values ($1, $2, 'owner', true)", [c.id, demo.owner]);
      await freshReauth(s, admin);
      await s.as(admin);
      const note = "Video call, matched their ID";
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, $3)", [c.id, admin, note]))).message).toMatch(/your own/);
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, $3)", [c.id, otherAdmin, note]))).message).toMatch(/Taviron team/);
      expect((await pgError(s.query("select public.platform_mfa_reset_begin($1, $2, $3)", [demo.id, demo.owner, note]))).message).toMatch(/only demo sign-ins/);
      // A demo-only owner can be reset in the demo.
      const demoOnly = await s.createUser("owner", { companyId: demo.id });
      await s.as(admin);
      const r = (await s.query<{ r: { demo: boolean } }>("select public.platform_mfa_reset_begin($1, $2, $3) r", [demo.id, demoOnly, note])).rows[0].r;
      expect(r.demo).toBe(true);
    });
  });
});

/** A session of `user` that started a while ago (auth.sessions), as the token's session_id names it. */
async function sessionFor(s: Session, user: string, startedSecondsAgo = 60) {
  await s.asAdmin();
  const sid = randomUUID();
  await s.query("insert into auth.sessions (id, user_id, created_at, updated_at, aal) values ($1, $2, now() - make_interval(secs => $3), now(), 'aal2')", [sid, user, startedSecondsAgo]);
  return sid;
}

async function claimsAs(s: Session, user: string, claims: Record<string, unknown>) {
  await s.as(user);
  await s.client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: "authenticated", aal: "aal2", ...claims })]);
}

const amr = (secondsAgo: number) => [{ method: "totp", timestamp: Math.floor(Date.now() / 1000) - secondsAgo }];

describe("moving to a new phone", () => {
  it("needs a fresh proof, keeps the old phone until the new one is verified, and is recorded", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      const old = await factorFor(s, c.driver);
      const fresh = await factorFor(s, c.driver, "unverified");
      const sid = await sessionFor(s, c.driver);
      const asDriver = (claims: Record<string, unknown> = {}) => claimsAs(s, c.driver, { session_id: sid, ...claims });
      // No fresh password.
      await asDriver({ amr: amr(0) });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [fresh]))).code).toBe("42501");
      await s.asAdmin();
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [c.driver]);
      // A fresh password but a code from before it.
      await asDriver({ amr: amr(900) });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [fresh]))).code).toBe("42501");
      // A verified factor cannot be the new phone.
      await asDriver({ amr: amr(0) });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [old]))).code).toBe("P0001");
      await s.query("select public.mfa_move_begin($1)", [fresh]);
      // Not verified yet: nothing to remove, the move cannot finish.
      expect((await pgError(s.query("select public.mfa_move_finish($1)", [fresh]))).message).toMatch(/not verified/);
      await s.asAdmin();
      await s.query("update auth.mfa_factors set status = 'verified' where id = $1", [fresh]);
      await asDriver({ amr: amr(0) });
      expect((await s.query<{ ids: string[] }>("select public.mfa_move_finish($1) ids", [fresh])).rows[0].ids).toEqual([old]);
      // While the old phone is still set up, the move is not complete.
      expect((await pgError(s.query("select public.mfa_move_complete($1)", [fresh]))).message).toMatch(/still set up/);
      await s.asAdmin();
      await s.query("delete from auth.mfa_factors where id = $1", [old]);
      await asDriver({ amr: amr(0) });
      await s.query("select public.mfa_move_complete($1)", [fresh]);
      const events = await readAsAdmin<{ event: string }>(s, c.driver, "select event from private.security_events where user_id = $1", [c.driver]);
      expect(events.rows.map((e) => e.event)).toEqual(expect.arrayContaining(["mfa.move_started", "mfa.moved"]));
      // The move recorded the new phone as known: nothing is reported as changed outside Taviron.
      await asDriver({ amr: amr(0) });
      expect((await s.query<{ p: { factors_changed: boolean } }>("select public.mfa_policy() p")).rows[0].p.factors_changed).toBe(false);
      // A wrong attempt counts towards the limit.
      await s.query("select public.mfa_record_event('mfa.move_failed')");
      const fails = await readAsAdmin(s, c.driver, "select 1 from private.mfa_attempts where user_id = $1 and not ok", [c.driver]);
      expect(fails.rowCount).toBe(1);
    });
  });

  it("the proof is tied to this session: a session started after the password, or no session, is refused", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      await factorFor(s, c.driver);
      const fresh = await factorFor(s, c.driver, "unverified");
      await s.asAdmin();
      await s.query("update auth.users set last_sign_in_at = now() - interval '30 seconds' where id = $1", [c.driver]);
      // This session started after the password was entered: that password check was not for this session.
      const later = await sessionFor(s, c.driver, 10);
      await claimsAs(s, c.driver, { session_id: later, amr: amr(0) });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [fresh]))).code).toBe("42501");
      // No session in the token.
      await claimsAs(s, c.driver, { amr: amr(0) });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [fresh]))).code).toBe("42501");
      // The right session, but the code came before the password.
      const earlier = await sessionFor(s, c.driver, 120);
      await claimsAs(s, c.driver, { session_id: earlier, amr: amr(90) });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [fresh]))).code).toBe("42501");
      await claimsAs(s, c.driver, { session_id: earlier, amr: amr(0) });
      await s.query("select public.mfa_move_begin($1)", [fresh]);
    });
  });

  it("a recovery code used after the password is a proof too; another person's move cannot be finished", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      await factorFor(s, c.driver);
      const fresh = await factorFor(s, c.driver, "unverified");
      const sid = await sessionFor(s, c.driver);
      await s.asAdmin();
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [c.driver]);
      // Used before the password: not a proof for this move.
      await s.query("insert into private.mfa_recovery_codes (user_id, code_hash, used_at) values ($1, 'old', now() - interval '1 minute')", [c.driver]);
      await claimsAs(s, c.driver, { session_id: sid });
      expect((await pgError(s.query("select public.mfa_move_begin($1)", [fresh]))).code).toBe("42501");
      await s.asAdmin();
      await s.query("insert into private.mfa_recovery_codes (user_id, code_hash, used_at) values ($1, 'used', now())", [c.driver]);
      await claimsAs(s, c.driver, { session_id: sid });
      await s.query("select public.mfa_move_begin($1)", [fresh]);
      await s.as(c.owner);
      expect((await pgError(s.query("select public.mfa_move_finish($1)", [fresh]))).code).toBe("P0001");
      expect((await pgError(s.query("select public.mfa_move_complete($1)", [fresh]))).code).toBe("P0001");
    });
  });
});

describe("factors changed outside Taviron", () => {
  it("removing a verified factor is refused unless a flow covers it", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      const f = await factorFor(s, c.driver);
      const unverified = await factorFor(s, c.driver, "unverified");
      await s.asAdmin();
      // As Supabase Auth would on a direct API call from a stolen session (no reset, move, recovery code or permit).
      expect((await pgError(s.query("delete from auth.mfa_factors where id = $1", [f]))).code).toBe("42501");
      // An unfinished (unverified) setup can always be removed.
      await s.query("delete from auth.mfa_factors where id = $1", [unverified]);
      // A recovery code used just now (the lost-phone flow) covers it.
      await s.query("insert into private.mfa_recovery_codes (user_id, code_hash, used_at) values ($1, 'used', now())", [c.driver]);
      await s.query("delete from auth.mfa_factors where id = $1", [f]);

      // Turning it off from My profile: a permit, only after the password in this session and while nothing requires it.
      const d = await s.createUser("dispatcher", { companyId: c.id });
      const h = await factorFor(s, d);
      const dsid = await sessionFor(s, d);
      await claimsAs(s, d, { session_id: dsid });
      expect((await pgError(s.query("select public.mfa_remove_permit()"))).message).toMatch(/password again/);
      await s.asAdmin();
      expect((await pgError(s.query("delete from auth.mfa_factors where id = $1", [h]))).code).toBe("42501");
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [d]);
      await claimsAs(s, d, { session_id: dsid });
      await s.query("select public.mfa_remove_permit()");
      await s.asAdmin();
      await s.query("delete from auth.mfa_factors where id = $1", [h]);

      // The owner has money access in a real company, so two-step is required there: no permit.
      await factorFor(s, c.owner);
      const osid = await sessionFor(s, c.owner);
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [c.owner]);
      await claimsAs(s, c.owner, { session_id: osid });
      expect((await pgError(s.query("select public.mfa_remove_permit()"))).message).toMatch(/required/);
      // Only the service role (operators' scripts, local test setup) grants a permit for someone else.
      expect((await pgError(s.query("select public.mfa_service_permit($1)", [c.driver]))).code).toBe("42501");
      // Deleting the whole account removes its factors.
      await s.asAdmin();
      await s.query("delete from auth.users where id = $1", [c.owner]);
    });
  });

  it("a change no flow recorded is reported once: security event and an in-app notice", async () => {
    await withSession(async (s) => {
      const c = await company(s);
      await factorFor(s, c.driver);
      await s.as(c.driver);
      const policy = async () => (await s.query<{ p: { factors_changed: boolean; factors_unrecorded: boolean } }>("select public.mfa_policy() p")).rows[0].p;
      // First sight: recorded silently.
      expect(await policy()).toMatchObject({ factors_changed: false, factors_unrecorded: true });
      expect((await s.query<{ r: { changed: boolean } }>("select public.mfa_factor_change_ack() r")).rows[0].r.changed).toBe(false);
      expect(await policy()).toMatchObject({ factors_changed: false, factors_unrecorded: false });
      // Someone adds their own authenticator through Supabase Auth directly.
      await factorFor(s, c.driver);
      await s.as(c.driver);
      expect((await policy()).factors_changed).toBe(true);
      const r = (await s.query<{ r: { changed: boolean; email: string; demo: boolean } }>("select public.mfa_factor_change_ack() r")).rows[0].r;
      expect(r).toMatchObject({ changed: true, demo: false });
      expect(r.email).toMatch(/@test\.example$/);
      // Reported once.
      expect((await policy()).factors_changed).toBe(false);
      expect((await s.query<{ r: { changed: boolean } }>("select public.mfa_factor_change_ack() r")).rows[0].r.changed).toBe(false);
      const events = await readAsAdmin(s, c.driver, "select 1 from private.security_events where user_id = $1 and event = 'mfa.changed_outside'", [c.driver]);
      expect(events.rowCount).toBe(1);
      const notice = await readAsAdmin<{ critical: boolean }>(s, c.driver, "select critical from public.comm_notifications where user_id = $1 and title like 'Your two-step verification was changed outside Taviron%'", [c.driver]);
      expect(notice.rows).toEqual([{ critical: true }]);
    });
  });
});
