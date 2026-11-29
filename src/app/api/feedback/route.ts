import { after, NextResponse, type NextRequest } from "next/server";
import { checkPhoto } from "@/lib/files/images";
import { appModeFromWidth, appVersion, feedbackPage, isFeedbackKind } from "@/lib/feedback";
import { isAppUserAgent } from "@/lib/app-mode";
import { parsePreviewRole } from "@/lib/platform/preview";
import { getAccess } from "@/server/auth";
import { dbErrorMessage } from "@/server/errors";
import { deliverFeedback, isFeedbackMissing } from "@/server/feedback";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

export const runtime = "nodejs";

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * File one "Something's wrong / Suggest something" report (FB1) with an optional screenshot. What the app sends: the
 * kind, the text, the page path (query dropped here and in the database), the screen width and the file. The company,
 * the person, their role and whether it is a demo are decided by the database from the session; the app mode "app"
 * from the store app's user agent; the version from the deployment. Nothing else from the page is read or stored.
 * The screenshot is checked by its bytes, then the database reserves its path and the service role stores it in the
 * private feedback-screenshots bucket. The email to the Taviron team goes out after the answer (never from a demo).
 */
export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host || new URL(origin).host !== host) return reply(403, { error: "Not permitted." });
  const access = await getAccess();
  if (!access?.active || !access.companyId) return reply(401, { error: "Sign in again, then send it." });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { error: "The report did not arrive completely. Try again." });
  }
  const kind = form.get("kind");
  const message = String(form.get("message") ?? "").trim();
  if (!isFeedbackKind(kind)) return reply(400, { error: "Choose Something's wrong or Suggestion." });
  if (message.length < 5) return reply(400, { error: "Write a few words (at least 5 characters)." });
  if (message.length > 4000) return reply(400, { error: "Keep it under 4000 characters." });

  // The screenshot is checked before anything is saved, so a wrong file never leaves half a report.
  const file = form.get("screenshot");
  let shot: { bytes: Uint8Array; type: string } | null = null;
  if (file instanceof File && file.size > 0) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const check = checkPhoto(bytes, file.type);
    if (!check.ok) return reply(check.status, { error: check.status === 413 ? "The screenshot is larger than 4 MB. Choose a smaller one." : "Attach a screenshot or photo (JPEG, PNG or WebP)." });
    shot = { bytes, type: check.type };
  }

  const width = Number(form.get("width") ?? 0);
  const mode = isAppUserAgent(request.headers.get("user-agent")) ? "app" : appModeFromWidth(Number.isFinite(width) ? width : 0);
  const supabase = await createClient();
  const submitted = await supabase.rpc("feedback_submit", {
    p_kind: kind,
    p_message: message,
    p_page: feedbackPage(form.get("page")),
    p_app_mode: mode,
    p_app_version: appVersion(process.env.VERCEL_GIT_COMMIT_SHA),
    // A demo view (role preview) is read from the session, never from the form; the database keeps it for demos only.
    p_viewing_as: parsePreviewRole(access.preview) ?? null,
  });
  if (submitted.error) {
    if (isFeedbackMissing(submitted.error.code)) return reply(503, { error: "Reports need a database update that has not been installed yet. Nothing was sent." });
    return reply(submitted.error.code === "42501" ? 403 : submitted.error.code === "P0001" ? 429 : 400, { error: dbErrorMessage(submitted.error) });
  }
  const saved = submitted.data as { id: string };

  let screenshot: "none" | "stored" | "failed" = "none";
  if (shot) {
    const begin = await supabase.rpc("feedback_screenshot_begin", { p_id: saved.id, p_mime: shot.type, p_size: shot.bytes.length });
    if (begin.error || !adminAvailable()) screenshot = "failed";
    else {
      const up = await createAdminClient().storage.from("feedback-screenshots").upload(begin.data as string, shot.bytes, { contentType: shot.type, upsert: false, cacheControl: "private, max-age=0" });
      if (up.error) console.error("Feedback screenshot upload failed", { id: saved.id, error: up.error.message });
      screenshot = up.error ? "failed" : "stored";
    }
  }
  // After the answer: the email to the Taviron team (none from a demo) and its record; a lost screenshot is cleared.
  after(() =>
    deliverFeedback(saved.id, { screenshotStored: shot ? screenshot === "stored" : undefined }).then(
      () => undefined,
      (e) => console.error("Feedback email failed", { id: saved.id, error: e instanceof Error ? e.message : "unknown" }),
    ),
  );
  return reply(200, { ok: true, id: saved.id, screenshot });
}
