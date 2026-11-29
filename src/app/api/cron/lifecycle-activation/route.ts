import { NextResponse } from "next/server";
import { authorizedCron } from "@/server/cron";
import { createAdminClient } from "@/server/supabase/admin";
import { sendSubscriptionNotices } from "@/server/subscription/notices";
import { startDueSubscriptions } from "@/server/payments/billing";
import { stripeOrNull } from "@/server/payments/stripe";
import { closeOutReminders } from "@/server/close-out";

// Scheduled go-live (Vercel Cron, vercel.json): customer companies whose go-live day has come become live
// (public.lifecycle_activate_due_cron, idempotent — a second run activates nothing). Only a request carrying CRON_SECRET
// is served. The platform console also runs the same activation whenever it is opened.

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return json({ error: "Scheduled activation is not configured (CRON_SECRET)." }, 503);
  if (!authorizedCron(request.headers.get("authorization"), secret)) return json({ error: "Unauthorized." }, 401);
  let admin;
  try {
    admin = createAdminClient();
  } catch {
    return json({ error: "The service-role key is not configured." }, 503);
  }
  const run = await admin.rpc("lifecycle_activate_due_cron");
  if (run.error) {
    const missing = run.error.code === "PGRST202";
    console.error("lifecycle-activation: database call failed", run.error.code);
    return json({ error: missing ? "Needs the database update 20261118000300, which is not installed yet." : "Activation failed." }, missing ? 503 : 500);
  }
  // Subscription notices (SUB1, 20261120008800) ride on this daily job (the hosting plan's cron slots are limited):
  // renewal reminders, grace periods and scheduled plan changes, then the pending customer emails. Before that update
  // is installed this part reports itself as not installed and activation still succeeds.
  const subs = await admin.rpc("subscription_run_cron");
  const notices = subs.error ? null : await sendSubscriptionNotices(admin);
  // Taviron billing (PAY1 decision 1): a company that went live before day 30 starts its monthly plan now (idempotent;
  // nothing without a Stripe key or before 20261120025700 is installed).
  const stripe = stripeOrNull();
  const billing = stripe ? await startDueSubscriptions(admin, stripe).catch(() => null) : "not set up";
  // End-of-day close-out reminders (EOD1): this morning run (just after midnight in US time zones) sends yesterday's
  // reminder where the evening run came before the company's set time. Once per company and day.
  const closeOut = await closeOutReminders(admin);
  return json({ ok: true, activated: run.data, closeOut, subscriptions: subs.error ? (subs.error.code === "PGRST202" ? "not installed" : "failed") : subs.data, notices, billing });
}
