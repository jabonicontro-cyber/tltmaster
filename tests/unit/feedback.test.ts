// Something's wrong / Suggest (FB1): the context the app attaches (page path only, app mode, version), the email to the
// Taviron team, the recipient setting, and the delivery rules (never from a demo, nothing in preview mode, recorded).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appModeFromWidth, appVersion, feedbackEmail, feedbackPage, isFeedbackFilter, isFeedbackKind, isFeedbackStatus } from "@/lib/feedback";
import type { EmailMode, OutgoingEmail } from "@/server/email/provider";

const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
let report: Record<string, unknown> | null = null;
vi.mock("@/server/supabase/admin", () => ({
  adminAvailable: () => true,
  createAdminClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return fn === "feedback_for_email" ? { data: report, error: null } : { data: null, error: null };
    },
  }),
}));
vi.mock("@/server/supabase/server", () => ({ createClient: async () => ({}) }));
const envValues: Record<string, string | undefined> = {};
vi.mock("@/server/env", async (orig) => {
  const real = await orig<typeof import("@/server/env")>();
  return { ...real, env: () => real.parseEnv({ NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key-anon-key-anon-key", ...envValues }) };
});

const base = {
  id: "11111111-1111-4111-8111-111111111111", company: "Top Line Trucking", is_demo: false, kind: "problem", message: "The Send button did nothing.\nSecond line.",
  page: "/orders/123", role: "dispatcher", viewing_as: null, app_mode: "phone", app_version: "abc123def456", has_screenshot: true,
  created_at: "2026-11-28T15:00:00Z", from_name: "Dana Fields",
};

function provider() {
  const sent: OutgoingEmail[] = [];
  return { sent, mode: (m: "test" | "live"): EmailMode => {
    const p = { name: "fake", send: async (e: OutgoingEmail) => { sent.push(e); return { ok: true as const, providerMessageId: "m1" }; } };
    return m === "test" ? { mode: "test", provider: p, testRecipient: "qa@example.com" } : { mode: "live", provider: p };
  } };
}

beforeEach(() => {
  calls.length = 0;
  report = { ...base };
  for (const k of Object.keys(envValues)) delete envValues[k];
});

describe("context attached to a report", () => {
  it("keeps the page path only, never a query or fragment, and drops anything unusual", () => {
    expect(feedbackPage("/orders/123?customer=Jane%20Doe&phone=555#notes")).toBe("/orders/123");
    expect(feedbackPage("/driver")).toBe("/driver");
    expect(feedbackPage("https://evil.example/x")).toBe("");
    expect(feedbackPage("javascript:alert(1)")).toBe("");
    expect(feedbackPage("/a b")).toBe("");
    expect(feedbackPage(42)).toBe("");
    expect(feedbackPage(`/${"x".repeat(300)}`)).toBe(`/${"x".repeat(199)}`);
    // The open tab only (walkthrough 2026-11-29); never another query value.
    expect(feedbackPage("/settings?tab=invoicing")).toBe("/settings?tab=invoicing");
    expect(feedbackPage("/tickets/pit?state=suggested&pit=5f12bc3c#x")).toBe("/tickets/pit?state=suggested");
    expect(feedbackPage("/customers?q=Jane%20Doe&tab=Jane%20Doe")).toBe("/customers");
    expect(feedbackPage("/billing?view=Exceptions")).toBe("/billing");
  });

  it("app mode from the screen width; the version is a short commit or 'local'", () => {
    expect(appModeFromWidth(390)).toBe("phone");
    expect(appModeFromWidth(767)).toBe("phone");
    expect(appModeFromWidth(768)).toBe("desktop");
    expect(appModeFromWidth(0)).toBe("desktop");
    expect(appVersion("0123456789abcdef0123456789abcdef01234567")).toBe("0123456789ab");
    expect(appVersion(undefined)).toBe("local");
    expect(appVersion("bad value; rm")).toBe("local");
  });

  it("guards kinds, statuses and filters", () => {
    expect(isFeedbackKind("problem")).toBe(true);
    expect(isFeedbackKind("praise")).toBe(false);
    expect(isFeedbackStatus("wont_fix")).toBe(true);
    expect(isFeedbackStatus("closed")).toBe(false);
    expect(isFeedbackFilter("open")).toBe(true);
    expect(isFeedbackFilter("x")).toBe(false);
  });
});

describe("the email to the Taviron team", () => {
  it("names the kind, company, person, page and app, escapes the text and links to the console", () => {
    const m = feedbackEmail({ ...base, message: "<b>Broken</b> totals", kind: "problem", app_mode: "phone" } as never, { consoleUrl: "https://app.example.com/admin/support#feedback" });
    expect(m.subject).toBe("Something's wrong: Top Line Trucking · <b>Broken</b> totals");
    expect(m.text).toContain("From: Dana Fields (dispatcher)");
    expect(m.text).toContain("Page: /orders/123");
    expect(m.text).toContain("App: Phone, version abc123def456");
    expect(m.text).toContain("Open the list: https://app.example.com/admin/support#feedback");
    expect(m.html).toContain("&lt;b&gt;Broken&lt;/b&gt;");
    expect(m.html).not.toContain("<b>Broken</b>");
  });
});

describe("delivery", () => {
  it("uses FEEDBACK_NOTIFY_EMAIL, else LEAD_NOTIFY_EMAIL", async () => {
    const { feedbackRecipient } = await import("@/server/feedback");
    envValues.LEAD_NOTIFY_EMAIL = "leads@example.com";
    expect(feedbackRecipient()).toBe("leads@example.com");
    envValues.FEEDBACK_NOTIFY_EMAIL = "beta@example.com";
    expect(feedbackRecipient()).toBe("beta@example.com");
  });

  it("never emails a demo report, and records it", async () => {
    const { deliverFeedback } = await import("@/server/feedback");
    report = { ...base, is_demo: true };
    envValues.FEEDBACK_NOTIFY_EMAIL = "beta@example.com";
    const p = provider();
    const d = await deliverFeedback(base.id, { mode: p.mode("live") });
    expect(d).toEqual({ status: "not_sent", detail: "Demo company: nothing is emailed." });
    expect(p.sent).toHaveLength(0);
    expect(calls.find((c) => c.fn === "feedback_record_delivery")?.args).toMatchObject({ p_id: base.id, p_email_status: null });
  });

  it("preview mode sends nothing and records why; without an inbox it records that", async () => {
    const { deliverFeedback } = await import("@/server/feedback");
    envValues.FEEDBACK_NOTIFY_EMAIL = "beta@example.com";
    const d = await deliverFeedback(base.id, { mode: { mode: "preview", reason: "Email sending is not configured." } });
    expect(d).toEqual({ status: "not_sent", detail: "Email sending is not configured." });
    delete envValues.FEEDBACK_NOTIFY_EMAIL;
    const p = provider();
    const none = await deliverFeedback(base.id, { mode: p.mode("live") });
    expect(none?.status).toBe("not_sent");
    expect(none?.detail).toMatch(/FEEDBACK_NOTIFY_EMAIL/);
    expect(p.sent).toHaveLength(0);
  });

  it("live mode emails the team inbox once per report (idempotent key); test mode goes to the test inbox", async () => {
    const { deliverFeedback } = await import("@/server/feedback");
    envValues.FEEDBACK_NOTIFY_EMAIL = "beta@example.com";
    const p = provider();
    expect(await deliverFeedback(base.id, { mode: p.mode("live") })).toEqual({ status: "sent", detail: "" });
    expect(p.sent[0].to).toEqual(["beta@example.com"]);
    expect(p.sent[0].attachments).toEqual([]);
    const t = provider();
    await deliverFeedback(base.id, { mode: t.mode("test") });
    expect(t.sent[0].to).toEqual(["qa@example.com"]);
    expect(t.sent[0].subject.startsWith("[TEST] ")).toBe(true);
    expect(calls.filter((c) => c.fn === "feedback_record_delivery").map((c) => c.args.p_email_status)).toEqual(["sent", "sent"]);
  });

  it("a screenshot that could not be stored is cleared and not mentioned", async () => {
    const { deliverFeedback } = await import("@/server/feedback");
    envValues.FEEDBACK_NOTIFY_EMAIL = "beta@example.com";
    const p = provider();
    await deliverFeedback(base.id, { mode: p.mode("live"), screenshotStored: false });
    expect(p.sent[0].text).toContain("Screenshot: None");
    expect(calls.find((c) => c.fn === "feedback_record_delivery")?.args.p_screenshot_stored).toBe(false);
  });
});
