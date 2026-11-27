import { NextResponse } from "next/server";
import { authorizedCron } from "@/server/cron";
import { createAdminClient } from "@/server/supabase/admin";
import { drainPush } from "@/server/push/drain";

// Lock-screen notifications (APP1): send what is waiting and release finished holds as one catch-up push. Pushes also
// go out right after the action that created them (pushSoon); this route is the scheduled safety net. Only a request
// carrying CRON_SECRET is served. Not in vercel.json yet: the current plan allows two daily jobs, both in use, so the
// evening Communications run calls the same drain; on Vercel Pro the owner adds "* * * * *" for this path
// (docs/COMPANION_APP.md §7a). Counts only in the response and logs, never tokens or notice content.

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return json({ error: "Scheduled sending is not configured (CRON_SECRET)." }, 503);
  if (!authorizedCron(request.headers.get("authorization"), secret)) return json({ error: "Unauthorized." }, 401);
  let admin;
  try {
    admin = createAdminClient();
  } catch {
    return json({ error: "The service-role key is not configured." }, 503);
  }
  const result = await drainPush(admin);
  if (result.status === "not_installed") return json({ ...result, error: "Needs the database update 20261120024800, which is not installed yet." }, 503);
  if (result.status === "error") return json(result, 500);
  // "not_configured": no Firebase service account yet. Nothing is sent; that is the expected state until the owner adds it.
  return json(result);
}
