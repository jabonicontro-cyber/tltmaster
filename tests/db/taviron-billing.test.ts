// PAY1 Taviron billing (20261120025700): owner-only permission and pages, Admin console actions, never billed (demo,
// free beta, never bill), service-role-only Stripe writes, idempotent webhook events, the onboarding fee and the
// subscription states (failed payment, 14 days, read-only, paid restores), the owner-confirmed plan change (decision 3)
// and the rollback. Stripe itself is never called here.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pgError, pool, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const one = async <T>(s: Session, sql: string, params: unknown[] = []) => (await s.query<{ r: T }>(sql, params)).rows[0].r;
const file = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8").replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

async function staff(s: Session, level: "admin" | "support" = "admin") {
  const id = await s.createUser(null, { membership: false });
  await s.asAdmin();
  await s.query("insert into private.platform_admins (user_id, level) values ($1, $2)", [id, level]);
  return id;
}

/** A real customer company with an owner, a dispatcher and a Starter plan set by Taviron (monthly). */
async function customer(s: Session, opts: { offer?: string; terms?: string } = {}) {
  const company = await s.createCompany(`Billing Haul ${randomUUID().slice(0, 6)} (test)`);
  const owner = await s.createUser("owner", { companyId: company });
  const dispatcher = await s.createUser("dispatcher", { companyId: company });
  await s.asAdmin();
  const plan = (await s.query<{ id: string }>("select id from private.platform_plan_versions where plan_key = 'starter' order by version desc limit 1")).rows[0].id;
  await s.query(`insert into private.company_lifecycle (company_id, plan_version_id, terms, offer, agreed_monthly_cents, onboarding_fee_cents, onboarding_fee_status, stage)
                 values ($1, $2, $3, $4, case when $4 = 'free_beta' then 0 else 24900 end, case when $4 = 'free_beta' then 0 else 9900 end,
                         case when $4 = 'free_beta' then 'waived' else 'due' end, case when $4 = 'free_beta' then 'onboarding' else 'fee_due' end)`,
    [company, plan, opts.terms ?? "monthly", opts.offer ?? "standard"]);
  return { company, owner, dispatcher };
}

async function service<T>(s: Session, sql: string, params: unknown[] = []): Promise<T> {
  await s.asAdmin();
  await s.query("set local role service_role");
  try {
    return (await s.query<{ r: T }>(sql, params)).rows[0]?.r as T;
  } finally {
    await s.asAdmin();
  }
}

describe("permission", () => {
  it("is held by owners in every company, is a money permission, and cannot be given to any other role", async () => {
    await withSession(async (s) => {
      const { company } = await customer(s);
      await s.asAdmin();
      expect((await s.query("select role::text from public.role_permissions where company_id = $1 and permission = 'taviron_billing.manage'", [company])).rows).toEqual([{ role: "owner" }]);
      expect(await one<boolean>(s, "select 'taviron_billing.manage' = any (private.money_permissions()) r")).toBe(true);
      for (const role of ["dispatcher", "office", "driver", "accountant"]) {
        const e = await pgError(s.query("insert into public.role_permissions (company_id, role, permission) values ($1, $2, 'taviron_billing.manage')", [company, role]));
        expect(e.code, role).toBe("42501");
        // The accountant role's own guard (20261120006300) answers first for that role.
        if (role !== "accountant") expect(e.message, role).toMatch(/stay with the company's owners/);
      }
    });
  });
});

describe("the owner's billing", () => {
  it("only the real owner sees and acts; dispatchers, other companies, Taviron support visits and signed-out requests are refused", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      const other = await customer(s);
      await s.as(c.owner);
      const state = await one<{ status: string; plan: { key: string }; company_id: string; stripe_customer_id?: string }>(s, "select public.taviron_billing() r");
      expect(state).toMatchObject({ status: "awaiting_agreement", plan: { key: "starter" }, company_id: c.company });
      expect(state).not.toHaveProperty("stripe_customer_id");
      for (const who of [c.dispatcher, other.dispatcher]) {
        await s.as(who);
        expect((await pgError(s.query("select public.taviron_billing()"))).code).toBe("42501");
        expect((await pgError(s.query("select public.taviron_billing_accept_agreement('starter')"))).code).toBe("42501");
        expect((await pgError(s.query("select public.taviron_billing_begin('checkout')"))).code).toBe("42501");
      }
      // A support visit acts with the owner's permissions elsewhere, but never on billing.
      const sup = await staff(s, "support");
      await s.asAdmin();
      await s.query("insert into private.support_sessions (user_id, company_id, ends_at, reason) values ($1, $2, now() + interval '1 hour', 'test')", [sup, c.company]);
      await s.as(sup);
      expect(await one<string>(s, "select private.current_company_id() r")).toBe(c.company);
      expect((await pgError(s.query("select public.taviron_billing()"))).message).toMatch(/A Taviron support visit cannot/);
      expect((await pgError(s.query("select public.taviron_billing_confirm_upgrade('essential')"))).message).toMatch(/A Taviron support visit cannot/);
      await s.as(null);
      expect((await pgError(s.query("select public.taviron_billing()"))).code).toBe("42501");
      // The Stripe writes are for the service role only.
      await s.as(c.owner);
      for (const sql of ["select public.billing_service_context($1, true)", "select public.billing_service_set_customer($1, 'cus_fake123456', true)",
        "select public.billing_service_invoice_paid($1, 'in_fake123456', 100, now(), true)", "select public.billing_service_sync_subscription($1, '{}'::jsonb, true)",
        "select public.billing_service_set_checkout($1, 'cs_fake123456', 'onboarding', true)"]) {
        expect((await pgError(s.query(sql, [c.company]))).code, sql).toBe("42501");
      }
      expect((await pgError(s.query("select public.billing_service_event_begin('evt_fake123456', 'invoice.paid')"))).code).toBe("42501");
      await s.asAdmin();
      expect((await s.query("select 1 from private.company_billing where company_id = $1 and stripe_customer_id is not null", [c.company])).rowCount).toBe(0);
    });
  });

  it("accepting the agreement: stale plan refused, recorded once with audit; then the onboarding fee is the next step", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      await s.as(c.owner);
      expect((await pgError(s.query("select public.taviron_billing_begin('checkout')"))).message).toMatch(/Accept the service agreement first/);
      expect((await pgError(s.query("select public.taviron_billing_accept_agreement('growth')"))).message).toMatch(/plan changed/);
      const st = await one<{ status: string; agreement_signed_on: string; billing_starts_on: string; today: string }>(s, "select public.taviron_billing_accept_agreement('starter') r");
      expect(st.status).toBe("onboarding_fee_due");
      expect(st.agreement_signed_on).toBe(st.today);
      // Day 30 after signing (not live yet).
      expect(Date.parse(st.billing_starts_on) - Date.parse(st.today)).toBe(30 * 86_400_000);
      expect(await one<{ kind: string }>(s, "select public.taviron_billing_begin('checkout') r")).toMatchObject({ kind: "checkout", company_id: c.company });
      expect((await pgError(s.query("select public.taviron_billing_begin('portal')"))).message).toMatch(/set up payment first/);
      await s.asAdmin();
      expect((await s.query("select action from public.audit_events where company_id = $1 and action like 'billing.%' order by occurred_at", [c.company])).rows.map((r) => r.action).sort())
        .toEqual(["billing.agreement_accepted", "billing.stripe_opened"]); // same transaction: equal times, so compare as a set
      expect((await s.query("select 1 from private.platform_audit where action = 'billing_agreement_signed' and target_id = $1", [c.company])).rowCount).toBe(1);
    });
  });
});

describe("never billed", () => {
  it("demo companies, free beta (Top Line's arrangement) and companies marked never bill refuse every billing step", async () => {
    await withSession(async (s) => {
      const adm = await staff(s, "admin");
      // A demo company: refused by the owner page and by the console.
      const demo = await s.createCompany(`Demo Billing ${randomUUID().slice(0, 6)}`);
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const demoOwner = await s.createUser("owner", { companyId: demo });
      await s.as(demoOwner);
      expect(await one<{ status: string; exempt: string }>(s, "select public.taviron_billing() r")).toMatchObject({ status: "exempt", exempt: "demo" });
      expect((await pgError(s.query("select public.taviron_billing_accept_agreement('starter')"))).message).toMatch(/Demo companies are never billed/);
      await s.as(adm);
      expect((await pgError(s.query("select public.platform_billing_mark_signed($1, current_date)", [demo]))).message).toMatch(/never billed/);
      expect((await pgError(s.query("select public.platform_billing_set_never_bill($1, true, 'demo')", [demo]))).message).toMatch(/never billed/);

      // Free beta.
      const beta = await customer(s, { offer: "free_beta" });
      await s.as(beta.owner);
      expect(await one<{ status: string; exempt: string }>(s, "select public.taviron_billing() r")).toMatchObject({ status: "exempt", exempt: "free_beta" });
      expect((await pgError(s.query("select public.taviron_billing_begin('checkout')"))).message).toMatch(/not billed through Taviron/);
      // Even a failed payment recorded long ago never makes it read-only.
      await s.asAdmin();
      await s.query("insert into private.company_billing (company_id, subscription_status, payment_failed_at) values ($1, 'past_due', now() - interval '40 days')", [beta.company]);
      expect(await one<boolean>(s, "select private.billing_read_only($1) r", [beta.company])).toBe(false);

      // Never bill (an Admin, with a reason and the password again; audited).
      const nb = await customer(s);
      await s.as(adm);
      expect((await pgError(s.query("select public.platform_billing_set_never_bill($1, true, 'Written beta arrangement')", [nb.company]))).message).toMatch(/password again/);
      await s.asAdmin();
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [adm]);
      await s.as(adm);
      expect((await pgError(s.query("select public.platform_billing_set_never_bill($1, true, '')", [nb.company]))).code).toBe("22023");
      expect(await one<{ status: string; never_bill: boolean }>(s, "select public.platform_billing_set_never_bill($1, true, 'Written beta arrangement') r", [nb.company])).toMatchObject({ status: "exempt", never_bill: true });
      expect((await pgError(s.query("select public.platform_billing_mark_signed($1, current_date)", [nb.company]))).message).toMatch(/not billed through Taviron/);
      await s.as(nb.owner);
      expect((await pgError(s.query("select public.taviron_billing_accept_agreement('starter')"))).message).toMatch(/not billed through Taviron/);
      await s.asAdmin();
      expect((await s.query("select 1 from private.platform_audit where action = 'billing_never_bill_on' and target_id = $1", [nb.company])).rowCount).toBe(1);
      expect(await service<string>(s, "select public.billing_service_set_customer($1, 'cus_never1234567', true) r", [nb.company]).catch((e: Error) => e.message)).toMatch(/not billed/);
    });
  });
});

describe("the console", () => {
  it("Admin marks the agreement signed and sets a founding discount (fresh password); Support sees status words only", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      const adm = await staff(s, "admin");
      const sup = await staff(s, "support");
      await s.as(sup);
      expect((await pgError(s.query("select public.platform_billing($1)", [c.company]))).code).toBe("42501");
      expect((await pgError(s.query("select public.platform_billing_mark_signed($1, current_date)", [c.company]))).code).toBe("42501");
      expect((await pgError(s.query("select public.platform_billing_overview()"))).code).toBe("42501");
      const statuses = await one<Record<string, Record<string, unknown>>>(s, "select public.platform_billing_statuses() r");
      expect(statuses[c.company]).toEqual({ status: "awaiting_agreement", read_only: false, grace_ends_at: null });
      await s.as(c.owner);
      expect((await pgError(s.query("select public.platform_billing_statuses()"))).code).toBe("42501");

      await s.as(adm);
      expect((await pgError(s.query("select public.platform_billing_mark_signed($1, current_date + 1)", [c.company]))).code).toBe("22023");
      const st = await one<{ agreement_signed_via: string; status: string }>(s, "select public.platform_billing_mark_signed($1, current_date - 2) r", [c.company]);
      expect(st).toMatchObject({ agreement_signed_via: "console", status: "onboarding_fee_due" });
      expect((await pgError(s.query("select public.platform_billing_mark_signed($1, current_date - 1)", [c.company]))).message).toMatch(/already recorded as signed/); // a past day: UTC current_date can be ahead of the business day

      // The founding price needs the password again (last sign-in within 5 minutes).
      expect((await pgError(s.query("select public.platform_billing_set_founding($1, 20)", [c.company]))).message).toMatch(/password again/);
      await s.asAdmin();
      await s.query("update auth.users set last_sign_in_at = now() where id = $1", [adm]);
      await s.as(adm);
      expect((await pgError(s.query("select public.platform_billing_set_founding($1, 120)", [c.company]))).code).toBe("22023");
      expect(await one<{ founding_percent_off: number }>(s, "select public.platform_billing_set_founding($1, 20) r", [c.company])).toMatchObject({ founding_percent_off: 20 });
      // The coupon id is stored only by the service role, and only for the percent now recorded.
      expect(await service<string>(s, "select public.billing_service_store_coupon($1, 'taviron_founding_x_1500', 15, true) r", [c.company]).catch((e: Error) => e.message)).toMatch(/changed meanwhile/);
      await service(s, "select public.billing_service_store_coupon($1, 'taviron_founding_x_2000', 20, true) r", [c.company]);
      await s.asAdmin();
      expect((await s.query("select action, detail ->> 'percent_off' p from private.platform_audit where target_id = $1 and action like 'billing_%' order by occurred_at", [c.company])).rows)
        .toEqual([{ action: "billing_agreement_signed", p: null }, { action: "billing_founding_set", p: "20" }]);
      // The owner sees the discount on their own page; no amount is in any site file (unit test).
      await s.as(c.owner);
      expect(await one<{ founding_percent_off: number }>(s, "select public.taviron_billing() r")).toMatchObject({ founding_percent_off: 20 });
    });
  });
});

describe("Stripe events and payments (service role)", () => {
  it("handles each event id once; a failed one is retried; a concurrent one waits", async () => {
    await withSession(async (s) => {
      const id = `evt_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      expect(await service<string>(s, "select public.billing_service_event_begin($1, 'invoice.paid') r", [id])).toBe("new");
      expect(await service<string>(s, "select public.billing_service_event_begin($1, 'invoice.paid') r", [id])).toBe("busy");
      await service(s, "select public.billing_service_event_finish($1, false, 'boom', null) r", [id]);
      expect(await service<string>(s, "select public.billing_service_event_begin($1, 'invoice.paid') r", [id])).toBe("new");
      await service(s, "select public.billing_service_event_finish($1, true, 'payment recorded', null) r", [id]);
      expect(await service<string>(s, "select public.billing_service_event_begin($1, 'invoice.paid') r", [id])).toBe("done");
      await s.asAdmin();
      expect((await s.query("select status, attempts from private.stripe_events where id = $1", [id])).rows).toEqual([{ status: "done", attempts: 2 }]);
    });
  });

  it("onboarding fee paid once moves the lifecycle on; a failed plan payment gives 14 days, then read-only; paying restores at once", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      await s.as(c.owner);
      await s.query("select public.taviron_billing_accept_agreement('starter')");
      const cus = `cus_test${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const sub = `sub_test${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      await service(s, "select public.billing_service_set_customer($1, $2, true) r", [c.company, cus]);
      expect(await service<string>(s, "select public.billing_service_company_for_customer($1, true) r", [cus])).toBe(c.company);
      // The same customer id is unknown to the other Stripe mode.
      expect(await service<string | null>(s, "select public.billing_service_company_for_customer($1, false) r", [cus])).toBeNull();
      expect(await service<string>(s, "select public.billing_service_set_customer($1, 'cus_another12345', true) r", [c.company]).catch((e: Error) => e.message)).toMatch(/different Stripe customer/);

      expect(await service<string>(s, "select public.billing_service_onboarding_paid($1, 'pi_test_onboard1', 9900, now(), true) r", [c.company])).toBe("recorded");
      expect(await service<string>(s, "select public.billing_service_onboarding_paid($1, 'pi_test_onboard1', 9900, now(), true) r", [c.company])).toBe("seen");
      await s.asAdmin();
      expect((await s.query("select count(*)::int n, sum(amount_paid_cents)::int c from private.billing_payments where company_id = $1", [c.company])).rows[0]).toEqual({ n: 1, c: 9900 });
      expect((await s.query("select stage, onboarding_fee_status from private.company_lifecycle where company_id = $1", [c.company])).rows[0]).toEqual({ stage: "onboarding", onboarding_fee_status: "paid" });

      await service(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: sub, status: "trialing", lookup_key: "taviron_starter_monthly_24900", trial_end: new Date(Date.now() + 20 * 86_400_000).toISOString() })]);
      await s.as(c.owner);
      expect(await one<{ status: string }>(s, "select public.taviron_billing() r")).toMatchObject({ status: "scheduled" });
      // A second, different live subscription is refused.
      expect(await service<string>(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: "sub_other123456", status: "active" })]).catch((e: Error) => e.message)).toMatch(/another live subscription/);

      // Failed: normal use for 14 days (the grace starts at the first failure and does not move on retries).
      await service(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: sub, status: "active" })]);
      await service(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: sub, status: "past_due" })]);
      await service(s, "select public.billing_service_invoice_failed($1, 'in_test_fail01', 'https://invoice.stripe.com/i/test', now() - interval '3 days', true) r", [c.company]);
      await service(s, "select public.billing_service_invoice_failed($1, 'in_test_fail01', 'https://evil.example/x', now(), true) r", [c.company]);
      await s.as(c.owner);
      const failed = await one<{ status: string; read_only: boolean; open_invoice_url: string; grace_ends_at: string; payment_failed_at: string }>(s, "select public.taviron_billing() r");
      expect(failed).toMatchObject({ status: "payment_failed", read_only: false, open_invoice_url: "https://invoice.stripe.com/i/test" });
      expect(Date.parse(failed.grace_ends_at) - Date.parse(failed.payment_failed_at)).toBe(14 * 86_400_000);
      const notice = await one<{ payment_failed: boolean; read_only: boolean; owner: boolean }>(s, "select public.company_billing_notice() r");
      expect(notice).toMatchObject({ payment_failed: true, read_only: false, owner: true });
      await s.as(c.dispatcher);
      expect(await one<{ payment_failed: boolean; owner: boolean; grace_ends_at: string | null }>(s, "select public.company_billing_notice() r")).toMatchObject({ payment_failed: false, owner: false, grace_ends_at: null });

      // 15 days later: read-only.
      await s.asAdmin();
      await s.query("update private.company_billing set payment_failed_at = now() - interval '15 days', subscription_status = 'unpaid' where company_id = $1", [c.company]);
      await s.as(c.owner);
      expect(await one<{ status: string; read_only: boolean }>(s, "select public.taviron_billing() r")).toMatchObject({ status: "read_only", read_only: true });
      await s.as(c.dispatcher);
      expect(await one<{ read_only: boolean }>(s, "select public.company_billing_notice() r")).toMatchObject({ read_only: true });

      // A paid invoice alone records the money but does not lift anything: only Stripe's subscription state does.
      for (let i = 0; i < 2; i++) await service(s, "select public.billing_service_invoice_paid($1, 'in_test_fail01', 24900, now(), true) r", [c.company]);
      await s.as(c.owner);
      expect(await one<{ read_only: boolean }>(s, "select public.taviron_billing() r")).toMatchObject({ read_only: true });
      // Stripe says active again: restored at once, recorded once as collected, audited.
      await service(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: sub, status: "active" })]);
      await s.as(c.owner);
      expect(await one<{ status: string; read_only: boolean; payment_failed_at: string | null; open_invoice_url: string | null }>(s, "select public.taviron_billing() r"))
        .toMatchObject({ status: "active", read_only: false, payment_failed_at: null, open_invoice_url: null });
      await s.asAdmin();
      expect((await s.query("select kind, amount_paid_cents::int a from private.billing_payments where company_id = $1 order by kind", [c.company])).rows).toEqual([{ kind: "onboarding", a: 9900 }, { kind: "subscription", a: 24900 }]);
      expect((await s.query("select action from public.audit_events where company_id = $1 and action in ('billing.payment_failed', 'billing.read_only_lifted', 'billing.onboarding_paid') order by occurred_at", [c.company])).rows.map((r) => r.action).sort())
        .toEqual(["billing.onboarding_paid", "billing.payment_failed", "billing.read_only_lifted"]); // equal times possible: compare as a set

      // Collected figures: Admin only, demos never count.
      const adm = await staff(s, "admin");
      await s.as(adm);
      const months = await one<Array<{ month: string; collected_cents: number; onboarding_cents: number }>>(s, "select public.platform_billing_collected_by_month(1) r");
      expect(months[0].collected_cents).toBeGreaterThanOrEqual(34800);
      expect(months[0].onboarding_cents).toBeGreaterThanOrEqual(9900);
      const overview = await one<{ companies: Array<{ id: string; collected_total_cents: number; status: string }> }>(s, "select public.platform_billing_overview() r");
      expect(overview.companies.find((x) => x.id === c.company)).toMatchObject({ collected_total_cents: 34800, status: "active" });
      await s.as(c.owner);
      expect((await pgError(s.query("select public.platform_billing_collected_by_month(1)"))).code).toBe("42501");
    });
  });

  it("the plan starts at go-live when that comes before day 30", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      await s.as(c.owner);
      await s.query("select public.taviron_billing_accept_agreement('starter')");
      const sub = `sub_test${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      await service(s, "select public.billing_service_set_customer($1, $2, true) r", [c.company, `cus_t${randomUUID().replace(/-/g, "").slice(0, 12)}`]);
      await service(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: sub, status: "trialing", trial_end: new Date(Date.now() + 29 * 86_400_000).toISOString() })]);
      const due = async () => {
        await s.asAdmin();
        await s.query("set local role service_role");
        const r = (await s.query<{ company_id: string }>("select company_id from public.billing_service_starts_due(true)")).rows.map((x) => x.company_id);
        await s.asAdmin();
        return r;
      };
      expect(await due()).not.toContain(c.company);
      await s.query("update private.company_lifecycle set stage = 'live', live_at = now() where company_id = $1", [c.company]);
      expect(await due()).toContain(c.company);
      expect(await one<string>(s, "select private.billing_start_on($1)::text r", [c.company])).toBe(await one<string>(s, "select private.company_today($1)::text r", [c.company]));
    });
  });
});

describe("test and live mode share one database", () => {
  it("test payments never touch the lifecycle or the collected totals; live keys set test records aside", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      const adm = await staff(s, "admin");
      await s.as(c.owner);
      await s.query("select public.taviron_billing_accept_agreement('starter')");
      const testCus = `cus_test${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      await service(s, "select public.billing_service_set_customer($1, $2, false) r", [c.company, testCus]);
      expect(await service<string>(s, "select public.billing_service_onboarding_paid($1, 'pi_testmode00001', 9900, now(), false) r", [c.company])).toBe("recorded");
      await s.asAdmin();
      expect((await s.query("select stage, onboarding_fee_status from private.company_lifecycle where company_id = $1", [c.company])).rows[0]).toEqual({ stage: "fee_due", onboarding_fee_status: "due" });
      expect((await s.query("select 1 from private.platform_audit where action = 'onboarding_fee_paid' and target_id = $1", [c.company])).rowCount).toBe(0);
      await s.as(c.owner);
      expect(await one<{ status: string; stripe_mode: string }>(s, "select public.taviron_billing() r")).toMatchObject({ status: "payment_setup_due", stripe_mode: "test" });
      await s.as(adm);
      const ov = await one<{ companies: Array<{ id: string; collected_total_cents: number; test_total_cents: number }> }>(s, "select public.platform_billing_overview() r");
      expect(ov.companies.find((x) => x.id === c.company)).toMatchObject({ collected_total_cents: 0, test_total_cents: 9900 });
      expect(await one<{ collected: { total_cents: number; test_cents: number }; payments: Array<{ livemode: boolean }> }>(s, "select public.platform_billing($1) r", [c.company]))
        .toMatchObject({ collected: { total_cents: 0, test_cents: 9900 }, payments: [{ livemode: false }] });
      // The first call with live keys treats the test customer as none.
      const live = await service<{ stripe_customer_id: string | null; status: string; stripe_mode: string }>(s, "select public.billing_service_context($1, true) r", [c.company]);
      expect(live).toMatchObject({ stripe_customer_id: null, status: "onboarding_fee_due", stripe_mode: "live" });
      expect(await service<string | null>(s, "select public.billing_service_company_for_customer($1, false) r", [testCus])).toBeNull();
      await s.asAdmin();
      expect((await s.query("select 1 from private.platform_audit where action = 'billing_mode_live' and target_id = $1", [c.company])).rowCount).toBe(1);
    });
  });

  it("a second onboarding payment is flagged for the team; an open Checkout is recorded and cleared once subscribed", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      await s.as(c.owner);
      await s.query("select public.taviron_billing_accept_agreement('starter')");
      await service(s, "select public.billing_service_set_checkout($1, 'cs_test_open000001', 'onboarding', true) r", [c.company]);
      const adm = await staff(s, "admin");
      await s.as(adm);
      expect(await one<{ checkout_session_id: string; checkout_kind: string }>(s, "select public.platform_billing($1) r", [c.company])).toMatchObject({ checkout_session_id: "cs_test_open000001", checkout_kind: "onboarding" });
      expect(await service<string>(s, "select public.billing_service_onboarding_paid($1, 'pi_first0000001', 9900, now(), true) r", [c.company])).toBe("recorded");
      expect(await service<string>(s, "select public.billing_service_onboarding_paid($1, 'pi_second000001', 9900, now(), true) r", [c.company])).toBe("duplicate");
      await s.asAdmin();
      expect((await s.query("select duplicate_onboarding_at is not null d from private.company_billing where company_id = $1", [c.company])).rows[0].d).toBe(true);
      expect((await s.query("select 1 from private.platform_audit where action = 'billing_duplicate_onboarding' and target_id = $1", [c.company])).rowCount).toBe(1);
      await service(s, "select public.billing_service_sync_subscription($1, $2::jsonb, true) r", [c.company, JSON.stringify({ id: `sub_t${randomUUID().replace(/-/g, "").slice(0, 12)}`, status: "trialing" })]);
      await s.as(adm);
      const after = await one<{ checkout_session_id: string | null; duplicate_onboarding_at: string | null }>(s, "select public.platform_billing($1) r", [c.company]);
      expect(after.checkout_session_id).toBeNull();
      expect(after.duplicate_onboarding_at).not.toBeNull();
      const ov = await one<{ companies: Array<{ id: string; duplicate_onboarding_at: string | null }> }>(s, "select public.platform_billing_overview() r");
      expect(ov.companies.find((x) => x.id === c.company)?.duplicate_onboarding_at).not.toBeNull();
    });
  });
});

describe("growing past the plan (decision 3)", () => {
  it("never blocks; the owner confirms the next plan (audited); nothing changes without the yes; stale or wrong plans are refused", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      await s.asAdmin();
      await s.query("update private.company_lifecycle set stage = 'live', live_at = now(), onboarding_fee_status = 'paid' where company_id = $1", [c.company]);
      for (let i = 0; i < 11; i++) await s.query("insert into public.trucks (company_id, unit_number, truck_type) values ($1, $2, 'tri_axle_dump')", [c.company, `U-${i}-${randomUUID().slice(0, 4)}`]);
      await s.as(c.owner);
      const st = await one<{ next_plan_key: string; usage: { trucks: number } }>(s, "select public.taviron_billing() r");
      expect(st).toMatchObject({ next_plan_key: "essential", usage: { trucks: 11 } });
      await s.asAdmin();
      expect((await s.query<{ plan_key: string }>("select v.plan_key from private.company_lifecycle l join private.platform_plan_versions v on v.id = l.plan_version_id where l.company_id = $1", [c.company])).rows[0].plan_key).toBe("starter");
      await s.as(c.dispatcher);
      expect((await pgError(s.query("select public.taviron_billing_confirm_upgrade('essential')"))).code).toBe("42501");
      await s.as(c.owner);
      expect((await pgError(s.query("select public.taviron_billing_confirm_upgrade('growth')"))).message).toMatch(/changed since this page was opened/);
      const after = await one<{ next_plan_key: string | null; plan: { key: string }; agreed_monthly_cents: number; upgrade: { stripe_status: string } }>(s, "select public.taviron_billing_confirm_upgrade('essential') r");
      expect(after).toMatchObject({ next_plan_key: null, plan: { key: "essential" }, agreed_monthly_cents: 49900, upgrade: { stripe_status: "not_needed" } });
      expect((await pgError(s.query("select public.taviron_billing_confirm_upgrade('essential')"))).message).toMatch(/fits its plan/);
      await s.asAdmin();
      expect((await s.query("select detail ->> 'agreed_monthly_cents' a, notice_status from private.subscription_events where company_id = $1 and kind = 'tier_change_applied'", [c.company])).rows).toEqual([{ a: "49900", notice_status: "not_needed" }]);
      expect((await s.query("select 1 from public.audit_events where company_id = $1 and action = 'billing.plan_upgrade_confirmed'", [c.company])).rowCount).toBe(1);
      expect((await s.query("select 1 from private.platform_audit where action = 'billing_upgrade_confirmed' and target_id = $1", [c.company])).rowCount).toBe(1);
    });
  });

  it("a fleet larger than every listed plan is told Taviron will price it; confirming is refused", async () => {
    await withSession(async (s) => {
      const c = await customer(s);
      await s.asAdmin();
      for (let i = 0; i < 101; i++) await s.query("insert into public.trucks (company_id, unit_number, truck_type) values ($1, $2, 'tri_axle_dump')", [c.company, `B-${i}-${randomUUID().slice(0, 4)}`]);
      await s.as(c.owner);
      expect(await one<{ next_plan_key: string }>(s, "select public.taviron_billing() r")).toMatchObject({ next_plan_key: "custom" });
      expect((await pgError(s.query("select public.taviron_billing_confirm_upgrade('custom')"))).message).toMatch(/priced per company/);
    });
  });
});

describe("rollback", () => {
  it("removes billing and the read-only guard; the permission is gone and the money list is as before", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      // Dropping a trigger on every company table can meet a deadlock on a busy shared database: try again (the
      // statement runs in a savepoint, so a failed attempt leaves nothing behind).
      const retry = async (sql: string) => {
        for (let i = 0; ; i++) {
          try { return await s.query(sql); } catch (e) { if (i >= 5 || (e as { code?: string }).code !== "40P01") throw e; }
        }
      };
      await retry(file("supabase/rollbacks/20261120025710_billing_read_only.down.sql"));
      await s.query(file("supabase/rollbacks/20261120025700_taviron_billing.down.sql"));
      expect((await s.query("select 1 from pg_trigger where tgname in ('a_billing_read_only', 'role_permissions_taviron_billing_guard')")).rowCount).toBe(0);
      expect((await s.query("select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private') and (p.proname like 'billing\\_service\\_%' or p.proname in ('billing_exempt', 'billing_json', 'billing_read_only', 'billing_status', 'billing_write_guard', 'billing_guard_attach', 'billing_grace') or p.proname like '%taviron_billing%' or p.proname like 'platform_billing%' or p.proname = 'company_billing_notice')")).rows).toEqual([]);
      expect((await s.query("select to_regclass('private.company_billing') a, to_regclass('private.stripe_events') b, to_regclass('private.billing_payments') c")).rows[0]).toEqual({ a: null, b: null, c: null });
      expect((await s.query("select 1 from public.role_permissions where permission = 'taviron_billing.manage'")).rowCount).toBe(0);
      expect(await one<boolean>(s, "select 'taviron_billing.manage' = any (private.money_permissions()) r")).toBe(false);
      // And it applies again on top (apply, roll back, apply).
      await s.query(file("supabase/migrations/20261120025700_taviron_billing.sql"));
      await retry(file("supabase/migrations/20261120025710_billing_read_only.sql"));
      expect((await s.query("select 1 from public.role_permissions where permission = 'taviron_billing.manage' limit 1")).rowCount).toBe(1);
    });
  }, 180_000);
});
