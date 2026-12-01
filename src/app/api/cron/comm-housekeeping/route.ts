import { NextResponse } from "next/server";
import { authorizedCron, housekeepingFailed } from "@/server/cron";
import { createAdminClient } from "@/server/supabase/admin";
import { runDailySummaries } from "@/server/daily-summary";
import { drainPush } from "@/server/push/drain";
import { closeOutReminders } from "@/server/close-out";
import { prunePhonePositions } from "@/server/location/retention";

// Scheduled Communications housekeeping (Vercel Cron, vercel.json): escalations, document alerts, workspace
// archiving and the 14-day message retention for every company (public.comm_housekeeping_all), then removal of
// expired attachment files through the Storage API (Supabase forbids deleting storage rows in SQL).
// Only a request carrying CRON_SECRET is served; without that variable the route refuses everything.
// The service-role client is used for exactly these three database functions and the one bucket.

export const dynamic = "force-dynamic";

const BUCKET = "comm-attachments";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return json({ error: "Scheduled housekeeping is not configured (CRON_SECRET)." }, 503);
  if (!authorizedCron(request.headers.get("authorization"), secret)) return json({ error: "Unauthorized." }, 401);

  let admin;
  try {
    admin = createAdminClient();
  } catch {
    return json({ error: "The service-role key is not configured." }, 503);
  }
  const run = await admin.rpc("comm_housekeeping_all");
  if (run.error) {
    const missing = run.error.code === "PGRST202";
    console.error("comm-housekeeping: database call failed", run.error.code);
    return json({ error: missing ? "Needs the database update 20261108000100, which is not installed yet." : "Housekeeping failed." }, missing ? 503 : 500);
  }

  let removed = 0;
  let fileErrors = 0;
  const files = await admin.rpc("comm_expired_attachment_files", { p_limit: 500 });
  const rows = (files.data ?? []) as Array<{ attachment_id: string; object_path: string }>;
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const del = await admin.storage.from(BUCKET).remove(chunk.map((r) => r.object_path));
    if (del.error) { fileErrors += chunk.length; continue; }
    // Missing objects count as removed: the goal is that no file of an expired message remains.
    const marked = await admin.rpc("comm_mark_attachment_files_removed", { p_ids: chunk.map((r) => r.attachment_id) });
    if (marked.error) fileErrors += chunk.length; else removed += Number(marked.data ?? 0);
  }
  // End-of-day owner summaries (B97) ride on this evening run: the Hobby plan allows two daily jobs, both in use. Each
  // company gets at most one per day, from its chosen hour on (an hourly job on a paid plan would honour the hour exactly).
  let summaries: Awaited<ReturnType<typeof runDailySummaries>> | { error: string };
  try {
    summaries = await runDailySummaries(admin);
  } catch (e) {
    console.error("daily-summary failed", e instanceof Error ? e.message : "unknown");
    summaries = { error: "Daily summaries failed; they are retried on the next run." };
  }

  // End-of-day close-out reminders (EOD1): once per company and day, after the company's set time (idempotent; the
  // morning job catches an evening this run was too early for). Before the update it reports itself as not installed.
  const closeOut = await closeOutReminders(admin);

  // Lock-screen notifications (APP1): the same drain as /api/cron/push, which cannot have its own daily job on this plan.
  // A failure here is logged and retried by the next action or run; it does not fail the housekeeping run.
  const push = await drainPush(admin).catch(() => ({ status: "error" as const }));
  if (push.status === "error") console.error("comm-housekeeping: push drain failed");

  // Phone positions (PHONE1): after 90 days only each driver's daily miles stay (GPS1). Failures are logged and retried
  // by the next run; they do not fail the housekeeping run.
  const positions = await prunePhonePositions(admin as unknown as Parameters<typeof prunePhonePositions>[0]).catch(() => ({ status: "error" as const }));
  if (positions.status === "error" || (positions.status === "done" && positions.failed > 0)) console.error("comm-housekeeping: phone position retention failed");

  // Partial failures must be visible: Vercel marks a non-2xx cron run as failed, and the log names what failed
  // (company ids and counts only — never message content or secrets). The next run retries everything.
  if (housekeepingFailed(run.data as { failed?: unknown[] } | null, fileErrors)) {
    console.error("comm-housekeeping: partial failure", JSON.stringify({ failedCompanies: (run.data as { failed?: unknown[] }).failed ?? [], fileErrors }));
    return json({ ok: false, housekeeping: run.data, filesRemoved: removed, fileErrors, summaries, closeOut, push, positions }, 500);
  }
  return json({ ok: true, housekeeping: run.data, filesRemoved: removed, fileErrors, summaries, closeOut, push, positions });
}
