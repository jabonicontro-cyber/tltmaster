import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Demo tenants run the same application as every company (docs/DEMO_TENANTS.md). The only places allowed to
// branch on a company being a demo are the intentional differences documented in DEMO_TENANTS.md §2. A new
// branch fails this test until it is documented there with its reason — so demos never quietly drift into a
// separate version of the product.

const ROOT = join(__dirname, "..", "..");
const ALLOWED = new Set([
  "src/app/(app)/setup/kit/page.tsx",
  "src/app/portal/[slug]/layout.tsx",
  "src/lib/portal.ts",
  "src/app/admin/testing-lab/page.tsx",
  "src/app/portal/[slug]/page.tsx",
  "src/app/admin/support/page.tsx",
  "src/components/admin/company-lifecycle-controls.tsx",
  "src/app/admin/companies/[id]/page.tsx",
  "src/server/auth.ts",
  "src/components/layout/app-shell.tsx",
  "src/app/(app)/layout.tsx",
  "src/app/(app)/demo-actions.ts",
  "src/server/data/profile.ts",
  "src/app/(app)/driver/page.tsx",
  "src/app/(app)/quotes/actions.ts",
  "src/app/(app)/billing/invoices/actions.ts",
  // Payment reminders (CASH1): a demo records a labelled simulated send, never an email.
  "src/app/(app)/billing/cash/actions.ts",
  "src/app/(app)/billing/cash/page.tsx",
  "src/app/(app)/support/actions.ts",
  "src/server/support/notice.ts",
  "src/server/people/invite.ts",
  "src/app/admin/actions.ts",
  "src/app/admin/demo/page.tsx",
  // Company access desk (SA1): demo companies are listed apart from customers and need no grant.
  "src/app/staff/page.tsx",
  // Platform console (PC1): the support inbox, search, "My visits" and the audit filter list label demo companies.
  "src/components/admin/support-inbox.tsx",
  "src/lib/platform/console.ts",
  "src/app/staff/work/page.tsx",
  "src/app/admin/platform/page.tsx",
  "src/lib/ai/capabilities.ts",
  "src/server/ai/gates.ts",
  "src/server/routing/service.ts",
  "src/lib/permissions.ts", // the Access type's isDemo field
  // Taviron billing (PAY1): a demo is never billed; its owner actions refuse and the page shows a labelled sample.
  "src/app/(app)/settings/taviron-billing-actions.ts",
  // Username sign-ins (20261120001200): never created, reset or emailed in a demo.
  "src/server/accounts.ts",
  "src/app/(app)/employees/account-actions.ts",
  "src/app/(app)/employees/new-sign-in/page.tsx",
  "src/app/(app)/employees/page.tsx",
  "src/app/(app)/employees/[id]/page.tsx",
  "src/app/(app)/customer-portal/account-actions.ts",
  "src/app/(app)/settings/accountant-actions.ts", // B134: no real accountant sign-in from a demo (as employee sign-ins)
  "src/app/(app)/customer-portal/page.tsx",
  // QR sign-in (DS1): a demo shows a labelled sample code that signs nothing in; the database refuses real codes there.
  "src/app/(app)/fleet/drivers/[id]/page.tsx",
  "src/server/people/driver-qr.ts", // the same rule for People → person (2026-11-11)
  // Settings → Security (SEC4): says money roles are exempt from two-step in a demo (fictional data).
  "src/components/security/mfa-who.tsx",
  // QuickBooks Online (B82): demos never connect to or send to QuickBooks; sends are recorded as simulated.
  "src/server/accounting/send.ts",
  "src/app/api/accounting/qbo/connect/route.ts",
  "src/app/api/accounting/qbo/callback/route.ts",
  "src/app/(app)/billing/setup/page.tsx",
  "src/components/billing/accounting-setup.tsx",
  "src/app/(app)/billing/accounting-actions.ts",
  "src/server/data/accounting.ts", // Send is offered in demos without a QuickBooks connection (sends are simulated)
  // Weather alerts (B92): demo sites are fictional places, so demos read a labelled sample forecast instead of NWS.
  "src/server/weather.ts",
  "src/app/(app)/command-center/page.tsx",
  "src/app/(app)/dispatch/page.tsx",
  // End-of-day summary (B97): demos never send it; Settings shows the figures without the switch.
  "src/app/(app)/settings/page.tsx",
  "src/app/portal/actions.ts", // PR1: a demo portal sends no password reset email
  // Lock-screen notifications (APP1): a demo never registers a phone or sends a push (the database never queues one).
  "src/lib/push.ts",
  // Something's wrong / Suggest (FB1): reports from a demo are stored and labelled demo in the console, never emailed.
  "src/server/feedback.ts",
  "src/components/admin/feedback-list.tsx",
  // Scan a parts invoice (PINV1): a demo never sends the invoice photo to an AI provider; a labelled sample reading fills the screen.
  "src/app/(app)/maintenance/parts/scan/read/route.ts",
]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe("demo parity", () => {
  it("only the documented places branch on demo companies", () => {
    const branching = files(join(ROOT, "src"))
      .map((f) => relative(ROOT, f))
      .filter((f) => !f.startsWith("src/server/demo/")) // the demo seed and refresh themselves
      .filter((f) => /\bisDemo\b|\bis_demo\b|\bdemo_kind\b/.test(readFileSync(join(ROOT, f), "utf8")));
    const undocumented = branching.filter((f) => !ALLOWED.has(f));
    expect(undocumented, "Document these in docs/DEMO_TENANTS.md §2 and add them to ALLOWED").toEqual([]);
  });

  it("every allowed place is listed in DEMO_TENANTS.md", () => {
    const doc = readFileSync(join(ROOT, "docs", "DEMO_TENANTS.md"), "utf8");
    for (const f of ALLOWED) if (f !== "src/lib/permissions.ts") expect(doc, f).toContain(f);
  });
});
