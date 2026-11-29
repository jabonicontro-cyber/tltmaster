// Something's wrong / Suggest (FB1, 20261120026300): who may file a report and read it, what the database decides
// itself (company, person, role, demo, the page path), the Taviron team's list and audited updates, the screenshot
// path, the email record (service role only, never "sent" for a demo), the rate limit, and that the rollback works.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pgError, pool, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

const migration = readFileSync(join(__dirname, "../../supabase/migrations/20261120026300_feedback.sql"), "utf8");
const rollback = readFileSync(join(__dirname, "../../supabase/rollbacks/20261120026300_feedback.down.sql"), "utf8")
  .replace(/^\s*begin;\s*$/m, "").replace(/^\s*commit;\s*$/m, "");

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

async function file(s: Session, user: string, opts: { kind?: string; message?: string; page?: string; mode?: string; view?: string | null } = {}) {
  await s.as(user);
  const r = await s.query<{ r: { id: string; is_demo: boolean } }>("select public.feedback_submit($1, $2, $3, $4, $5, $6) r", [
    opts.kind ?? "problem", opts.message ?? "The Send button did nothing on the order page.", opts.page ?? "/orders/123?customer=Jane+Doe#x", opts.mode ?? "phone", "abc123def456", opts.view ?? null,
  ]);
  return r.rows[0].r;
}

describe("filing a report", () => {
  it("a person files for their own company; the database decides company, person, role and demo, and keeps only the path", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const saved = await file(s, driver, { view: "owner" });
      expect(saved.is_demo).toBe(false);
      await s.asAdmin();
      const row = (await s.query("select * from public.feedback_reports where id = $1", [saved.id])).rows[0];
      expect(row).toMatchObject({ company_id: TOP_LINE, user_id: driver, kind: "problem", role: "driver", page: "/orders/123", app_mode: "phone",
        app_version: "abc123def456", status: "new", email_status: "pending", is_demo: false, has_screenshot: false });
      // A demo view is only recorded in demo companies.
      expect(row.viewing_as).toBeNull();

      // Bad input is refused with plain words; an odd page is dropped, not stored.
      await s.as(driver);
      expect((await pgError(s.query("select public.feedback_submit('praise', 'Great app overall', '/', 'phone', '', null)"))).code).toBe("22023");
      expect((await pgError(s.query("select public.feedback_submit('problem', 'hi', '/', 'phone', '', null)"))).code).toBe("22023");
      const odd = await file(s, driver, { page: "javascript:alert(1)", mode: "fridge", kind: "suggestion" });
      await s.asAdmin();
      expect((await s.query("select page, app_mode, kind from public.feedback_reports where id = $1", [odd.id])).rows[0]).toEqual({ page: "", app_mode: "desktop", kind: "suggestion" });
      // The open tab is kept (a tab name only); any other query value is dropped (20261120027000).
      const tab = await file(s, driver, { page: "/settings?tab=invoicing" });
      const other = await file(s, driver, { page: "/customers?tab=Jane%20Doe&q=x" });
      const view = await file(s, driver, { page: "/billing?view=exceptions&customer=abc" });
      await s.asAdmin();
      const pages = (await s.query<{ id: string; page: string }>("select id, page from public.feedback_reports where id = any ($1::uuid[])", [[tab.id, other.id, view.id]])).rows;
      const pageOf = (id: string) => pages.find((p) => p.id === id)?.page;
      expect([pageOf(tab.id), pageOf(other.id), pageOf(view.id)]).toEqual(["/settings?tab=invoicing", "/customers", "/billing"]);
      expect((await pgError(s.query("update public.feedback_reports set page = '/x?q=Jane' where id = $1", [tab.id]))).code).toBe("23514");
    });
  });

  it("people cannot write the table directly or file for another company, and signed-out requests are refused", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      const other = await s.createCompany("Feedback Other Co (test)");
      await s.as(office);
      expect((await pgError(s.query("insert into public.feedback_reports (company_id, user_id, kind, message) values ($1, $2, 'problem', 'Injected report')", [other, office]))).code).toBe("42501");
      expect((await pgError(s.query("update public.feedback_reports set status = 'fixed'"))).code).toBe("42501");
      await s.as(null);
      expect((await pgError(s.query("select public.feedback_submit('problem', 'Signed out report', '/', 'phone', '', null)"))).code).toBe("42501");
    });
  });

  it("a demo company's report is stored, labelled demo, recorded not emailed, and keeps the demo view", async () => {
    await withSession(async (s) => {
      const demo = await s.createCompany("Feedback Demo Haul (test)");
      await s.asAdmin();
      await s.query("update public.companies set is_demo = true, demo_kind = 'prospect' where id = $1", [demo]);
      const owner = await s.createUser("owner", { companyId: demo });
      const saved = await file(s, owner, { view: "dispatcher" });
      expect(saved.is_demo).toBe(true);
      await s.asAdmin();
      expect((await s.query("select is_demo, email_status, email_detail, viewing_as from public.feedback_reports where id = $1", [saved.id])).rows[0])
        .toEqual({ is_demo: true, email_status: "not_sent", email_detail: "Demo company: nothing is emailed.", viewing_as: "dispatcher" });
      // Even the server cannot record a demo report as emailed.
      await s.query("set local role service_role");
      await s.query("select public.feedback_record_delivery($1, 'sent', '', null)", [saved.id]);
      await s.asAdmin();
      expect((await s.query("select email_status from public.feedback_reports where id = $1", [saved.id])).rows[0].email_status).toBe("not_sent");
    });
  });

  it("rate limit: at most 5 reports in 10 minutes per person", async () => {
    await withSession(async (s) => {
      const dispatcher = await s.createUser("dispatcher");
      for (let i = 0; i < 5; i++) await file(s, dispatcher, { message: `Report number ${i + 1} about the board` });
      await s.as(dispatcher);
      const e = await pgError(s.query("select public.feedback_submit('problem', 'One report too many', '/', 'phone', '', null)"));
      expect(e.code).toBe("P0001");
      expect(e.message).toMatch(/Wait a few minutes/);
      // Another person is not affected.
      const office = await s.createUser("office");
      await file(s, office);
      // Older reports no longer count.
      await s.asAdmin();
      await s.query("update public.feedback_reports set created_at = now() - interval '20 minutes' where user_id = $1", [dispatcher]);
      await file(s, dispatcher, { message: "Back again after a while" });
    });
  });
});

describe("who reads reports", () => {
  it("the reporter reads their own; coworkers, owners and another company read none; Admin and Support read every one", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const owner = await s.createUser("owner");
      const saved = await file(s, driver);
      const otherCo = await s.createCompany("Feedback Elsewhere (test)");
      const outsider = await s.createUser("owner", { companyId: otherCo });
      await file(s, outsider, { message: "A report from the other company" });

      await s.as(driver);
      const mine = (await s.query("select id, kind, message, page, status, reply, has_screenshot from public.feedback_reports")).rows;
      expect(mine).toEqual([{ id: saved.id, kind: "problem", message: "The Send button did nothing on the order page.", page: "/orders/123", status: "new", reply: "", has_screenshot: false }]);
      // The Taviron team's bookkeeping is not readable by the reporter.
      expect((await pgError(s.query("select email_status from public.feedback_reports"))).code).toBe("42501");
      expect((await pgError(s.query("select handled_by from public.feedback_reports"))).code).toBe("42501");

      // A coworker (even the owner) does not read someone else's report; another company reads nothing of Top Line's.
      await s.as(owner);
      expect((await s.query("select id from public.feedback_reports")).rowCount).toBe(0);
      expect((await pgError(s.query("select public.platform_feedback_list('all')"))).code).toBe("42501");
      await s.as(outsider);
      expect((await s.query("select id from public.feedback_reports where company_id = $1", [TOP_LINE])).rowCount).toBe(0);

      for (const level of ["admin", "support"] as const) {
        const st = await staff(s, level);
        await s.as(st);
        const list = (await s.query<{ r: { counts: { new: number }; items: Array<{ id: string; company: string; from_email: string; role: string; is_demo: boolean }> } }>("select public.platform_feedback_list('open') r")).rows[0].r;
        const item = list.items.find((i) => i.id === saved.id);
        expect(item).toMatchObject({ role: "driver", is_demo: false });
        expect(item?.from_email).toMatch(/@test\.example$/);
        expect(list.items.length).toBeGreaterThanOrEqual(2);
      }
    });
  });

  it("staff set the status and the reply (audited); the reporter sees both; others cannot change them", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const saved = await file(s, driver);
      const sup = await staff(s, "support");
      await s.as(sup);
      await s.query("select public.platform_feedback_update($1, 'looking', 'Thanks, we can see it. Fix coming today.')", [saved.id]);
      expect((await pgError(s.query("select public.platform_feedback_update($1, 'looking', 'Thanks, we can see it. Fix coming today.')", [saved.id]))).code).toBe("22023");
      expect((await pgError(s.query("select public.platform_feedback_update($1, 'closed', null)", [saved.id]))).code).toBe("22023");
      // Status only: a null reply keeps the reply.
      await s.query("select public.platform_feedback_update($1, 'fixed', null)", [saved.id]);
      await s.asAdmin();
      const audit = (await s.query("select action, summary, detail from private.platform_audit where target_id = $1 order by id", [saved.id])).rows;
      expect(audit.map((a) => a.action)).toEqual(["feedback_update", "feedback_update"]);
      expect(audit[1].summary).toBe("Marked fixed");
      expect(audit[0].detail).toMatchObject({ company_id: TOP_LINE, from: "new", to: "looking", reply_changed: true });

      await s.as(driver);
      expect((await s.query("select status, reply from public.feedback_reports where id = $1", [saved.id])).rows[0]).toEqual({ status: "fixed", reply: "Thanks, we can see it. Fix coming today." });
      expect((await pgError(s.query("select public.platform_feedback_update($1, 'new', '')", [saved.id]))).code).toBe("42501");
    });
  });
});

describe("screenshot and email record", () => {
  it("only the reporter reserves one screenshot path, soon after sending; the reporter and staff read it; others do not", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const owner = await s.createUser("owner");
      const saved = await file(s, driver);
      await s.as(owner);
      expect((await pgError(s.query("select public.feedback_screenshot_begin($1, 'image/png', 1000)", [saved.id]))).code).toBe("P0002");
      await s.as(driver);
      expect((await pgError(s.query("select public.feedback_screenshot_begin($1, 'application/pdf', 1000)", [saved.id]))).code).toBe("22023");
      expect((await pgError(s.query("select public.feedback_screenshot_begin($1, 'image/png', 5000000)", [saved.id]))).code).toBe("22023");
      const path = (await s.query<{ p: string }>("select public.feedback_screenshot_begin($1, 'image/png', 1000) p", [saved.id])).rows[0].p;
      expect(path).toMatch(new RegExp(`^${TOP_LINE}/feedback/[0-9a-f-]{36}\\.png$`));
      expect((await pgError(s.query("select public.feedback_screenshot_begin($1, 'image/png', 1000)", [saved.id]))).code).toBe("22023");
      expect((await s.query("select public.feedback_screenshot_path($1) p", [saved.id])).rows[0].p).toBe(path);
      expect((await s.query("select has_screenshot from public.feedback_reports where id = $1", [saved.id])).rows[0].has_screenshot).toBe(true);
      await s.as(owner);
      expect((await s.query("select public.feedback_screenshot_path($1) p", [saved.id])).rows[0].p).toBeNull();
      const adm = await staff(s, "admin");
      await s.as(adm);
      expect((await s.query("select public.feedback_screenshot_path($1) p", [saved.id])).rows[0].p).toBe(path);

      // Too late for a screenshot on an older report.
      await s.asAdmin();
      const older = await file(s, driver, { message: "An older report here" });
      await s.asAdmin();
      await s.query("update public.feedback_reports set created_at = now() - interval '1 hour' where id = $1", [older.id]);
      await s.as(driver);
      expect((await pgError(s.query("select public.feedback_screenshot_begin($1, 'image/png', 1000)", [older.id]))).code).toBe("22023");
    });
  });

  it("the delivery record and the email details are service role only; a lost screenshot is cleared", async () => {
    await withSession(async (s) => {
      const driver = await s.createUser("driver");
      const saved = await file(s, driver);
      await s.query("select public.feedback_screenshot_begin($1, 'image/jpeg', 1000)", [saved.id]);
      expect((await pgError(s.query("select public.feedback_record_delivery($1, 'sent', '', null)", [saved.id]))).code).toBe("42501");
      expect((await pgError(s.query("select public.feedback_for_email($1)", [saved.id]))).code).toBe("42501");
      await s.asAdmin();
      await s.query("set local role service_role");
      const mail = (await s.query<{ r: { company: string; from_name: string; kind: string } }>("select public.feedback_for_email($1) r", [saved.id])).rows[0].r;
      expect(mail).toMatchObject({ kind: "problem", from_name: "Test driver" });
      expect(mail.company.length).toBeGreaterThan(0);
      await s.query("select public.feedback_record_delivery($1, 'failed', 'Email service unreachable', false)", [saved.id]);
      await s.asAdmin();
      expect((await s.query("select email_status, email_detail, screenshot_path from public.feedback_reports where id = $1", [saved.id])).rows[0])
        .toEqual({ email_status: "failed", email_detail: "Email service unreachable", screenshot_path: null });
    });
  });

  it("works while the company is read-only over an unpaid Taviron bill", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      expect((await s.query("select private.billing_open_table('feedback_reports') ok")).rows[0].ok).toBe(true);
      expect((await s.query("select count(*)::int n from pg_trigger where tgrelid = 'public.feedback_reports'::regclass and tgname = 'a_billing_read_only'")).rows[0].n).toBe(1);
    });
  });
});

describe("rollback", () => {
  it("the rollback removes everything and the migration applies again", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      await s.query(rollback);
      expect((await s.query("select to_regclass('public.feedback_reports') t")).rows[0].t).toBeNull();
      expect((await s.query("select count(*)::int n from pg_proc where proname like '%feedback_%' and pronamespace = 'public'::regnamespace and proname <> 'help_feedback'")).rows[0].n).toBe(0);
      expect((await s.query("select private.billing_open_table('feedback_reports') ok")).rows[0].ok).toBe(false);
      await s.query(migration);
      expect((await s.query("select to_regclass('public.feedback_reports') t")).rows[0].t).toBe("feedback_reports");
    });
  });
});
