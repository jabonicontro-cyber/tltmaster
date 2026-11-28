import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { writeFileSync } from "node:fs";
import { TOTP_FILE, totp, writeUserTotpSecret } from "./mfa";
import { OTHER_COMPANY, PASSWORD, PLATFORM_USER, USERS } from "./users";

/**
 * Ensure the e2e users exist with known passwords, roles and companies
 * (idempotent). Local / disposable databases only.
 */
export default async function globalSetup() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const dbUrl = process.env.TEST_DATABASE_URL;
  if (!url || !key || !dbUrl) {
    throw new Error("E2E tests need NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and TEST_DATABASE_URL (local stack only).");
  }
  if ((!/127\.0\.0\.1|localhost/.test(url) || !/127\.0\.0\.1|localhost/.test(dbUrl)) && process.env.E2E_ALLOW_REMOTE !== "1") {
    throw new Error(`Refusing to run e2e setup against ${url}. Use a local stack, or set E2E_ALLOW_REMOTE=1 for a disposable test project.`);
  }

  // The second company is created the way an operator would (not exposed to app users).
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  try {
    await db.query(
      "select private.create_company($1, $2) where not exists (select 1 from public.companies where slug = $2)",
      [OTHER_COMPANY.name, OTHER_COMPANY.slug],
    );
    // Test isolation (master plan §8 P8): loads left unassigned by earlier runs' fixtures (marked "e2e" or a "(test)"
    // site) are canceled, so Smart Dispatch on the board computes this run's loads instead of an ever-growing backlog
    // (190 loads after a day of runs made every board refresh take over 10 s). Only fixture orders, only unassigned
    // planned loads, only rows older than 10 minutes; seed and demo data are untouched.
    const swept = await db.query(
      `update public.order_loads l set status = 'canceled', canceled_at = now(), cancel_reason = 'Leftover from an earlier e2e run'
         from public.orders o
        where o.id = l.order_id and o.company_id = '00000000-0000-4000-8000-000000000001' and l.status = 'planned'
          and (o.project_name ilike '%e2e%' or o.site_line1 like '%(test)%')
          and l.created_at < now() - interval '10 minutes'
          and not exists (select 1 from public.dispatch_assignments a where a.load_id = l.id and a.status = 'active')
          and not exists (select 1 from public.delivery_tickets t where t.load_id = l.id)`,
    );
    if (swept.rowCount) console.log(`e2e setup: canceled ${swept.rowCount} leftover fixture loads`);
  } finally {
    await db.end();
  }

  const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  for (const u of Object.values(USERS)) {
    const { data: existing } = await admin.from("profiles").select("id").eq("email", u.email).maybeSingle();
    let id = existing?.id as string | undefined;
    if (!id) {
      const { data, error } = await admin.auth.admin.createUser({ email: u.email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: u.name } });
      if (error) throw new Error(`createUser ${u.email}: ${error.message}`);
      id = data.user.id;
    } else {
      await admin.auth.admin.updateUserById(id, { password: PASSWORD });
    }
    await admin.from("profiles").update({ full_name: u.name }).eq("id", id);
    const { data: company, error: cErr } = await admin.from("companies").select("id").eq("slug", u.company).single();
    if (cErr) throw new Error(`company ${u.company}: ${cErr.message}`);
    const { error } = await admin
      .from("company_memberships")
      .upsert({ company_id: company.id, user_id: id, role: u.role, active: true }, { onConflict: "company_id,user_id" });
    if (error) throw new Error(`membership ${u.email}: ${error.message}`);
  }

  // The platform team member: a login with no company, granted the platform role the operator's way.
  const { data: existing } = await admin.from("profiles").select("id").eq("email", PLATFORM_USER.email).maybeSingle();
  if (!existing) {
    const { error } = await admin.auth.admin.createUser({ email: PLATFORM_USER.email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: PLATFORM_USER.name } });
    if (error) throw new Error(`createUser ${PLATFORM_USER.email}: ${error.message}`);
  } else {
    await admin.auth.admin.updateUserById(existing.id, { password: PASSWORD });
  }
  const { data: granted, error: gErr } = await admin.rpc("platform_admin_grant", { p_email: PLATFORM_USER.email, p_note: "e2e" });
  if (gErr || !(granted as { ok: boolean }).ok) throw new Error(`platform_admin_grant: ${gErr?.message ?? JSON.stringify(granted)}`);

  // Two-step verification is mandatory for the platform role (20261120000900): a fresh authenticator each run, whose
  // secret the tests use to compute codes (tests/e2e/mfa.ts). Earlier factors are removed first.
  const { data: platformRow } = await admin.from("profiles").select("id").eq("email", PLATFORM_USER.email).single();
  const platformId = (platformRow as { id: string }).id;
  const { data: old } = await admin.auth.admin.mfa.listFactors({ userId: platformId });
  // Removing a verified factor needs a permit (20261120025900 guard on auth.mfa_factors); service role only.
  await admin.rpc("mfa_service_permit", { p_user: platformId });
  for (const f of old?.factors ?? []) await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: platformId });
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!anon) throw new Error("E2E tests need NEXT_PUBLIC_SUPABASE_ANON_KEY.");
  const userClient = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error: sErr } = await userClient.auth.signInWithPassword({ email: PLATFORM_USER.email, password: PASSWORD });
  if (sErr) throw new Error(`platform sign-in for MFA setup: ${sErr.message}`);
  const { data: enrolled, error: eErr } = await userClient.auth.mfa.enroll({ factorType: "totp", friendlyName: "e2e" });
  if (eErr || !enrolled) throw new Error(`MFA enroll: ${eErr?.message}`);
  const { error: vErr } = await userClient.auth.mfa.challengeAndVerify({ factorId: enrolled.id, code: totp(enrolled.totp.secret) });
  if (vErr) throw new Error(`MFA verify: ${vErr.message}`);
  writeFileSync(TOTP_FILE, enrolled.totp.secret, { mode: 0o600 });
  // Set up on purpose: recorded as known, so it is not reported as a change made outside Taviron (20261120025900).
  await admin.rpc("mfa_service_sync", { p_user: platformId });

  // Shared test users: a fresh authenticator for each one the database says must use two-step verification (money
  // access in a real company, 20261120018000, or a company rule); none for the others. Never turned off for tests.
  const policyDb = new pg.Client({ connectionString: dbUrl });
  await policyDb.connect();
  try {
    for (const [who, u] of Object.entries(USERS)) {
      const { data: row } = await admin.from("profiles").select("id").eq("email", u.email).single();
      const userId = (row as { id: string }).id;
      const { data: factors } = await admin.auth.admin.mfa.listFactors({ userId });
      // Removing a verified factor needs a permit (20261120025900 guard on auth.mfa_factors); service role only.
      await admin.rpc("mfa_service_permit", { p_user: userId });
      for (const f of factors?.factors ?? []) await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId });
      if (!(await twoStepRequired(policyDb, userId))) {
        writeUserTotpSecret(who, null);
        continue;
      }
      const client = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
      const { error: inErr } = await client.auth.signInWithPassword({ email: u.email, password: PASSWORD });
      if (inErr) throw new Error(`${u.email} sign-in for MFA setup: ${inErr.message}`);
      const { data: f, error: fErr } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "e2e" });
      if (fErr || !f) throw new Error(`MFA enroll ${u.email}: ${fErr?.message}`);
      const { error: cErr } = await client.auth.mfa.challengeAndVerify({ factorId: f.id, code: totp(f.totp.secret) });
      if (cErr) throw new Error(`MFA verify ${u.email}: ${cErr.message}`);
      await admin.rpc("mfa_service_sync", { p_user: userId });
      // Setup is finished with recovery codes created and confirmed as saved (required for money access, owner
      // 2026-11-10), from this verified session, as the person does on the page.
      const { error: gErr } = await client.rpc("mfa_recovery_generate");
      if (gErr) throw new Error(`recovery codes ${u.email}: ${gErr.message}`);
      const { error: kErr } = await client.rpc("mfa_recovery_confirm");
      if (kErr && !["PGRST202", "42883"].includes(kErr.code ?? "")) throw new Error(`recovery codes saved ${u.email}: ${kErr.message}`);
      writeUserTotpSecret(who, f.totp.secret);
    }
  } finally {
    await policyDb.end();
  }
}

/** What the database's own policy says for this person (public.mfa_policy, evaluated as them). */
async function twoStepRequired(db: pg.Client, userId: string): Promise<boolean> {
  await db.query("begin");
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId, role: "authenticated", aal: "aal1" })]);
    const { rows } = await db.query<{ p: { platform?: boolean; money?: boolean; current_company?: boolean } }>("select public.mfa_policy() p");
    const p = rows[0]?.p ?? {};
    return Boolean(p.platform || p.money || p.current_company);
  } finally {
    await db.query("rollback");
  }
}
