import { NextResponse, type NextRequest } from "next/server";
import { uuid } from "@/lib/schemas/common";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

export const runtime = "nodejs";

/**
 * The screenshot of one feedback report (FB1) for the person who sent it, in their company, or the Taviron team: the
 * database answers with the viewer's own session (public.feedback_screenshot_path); the service role then signs a
 * one-minute link to the file in the private feedback-screenshots bucket.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!uuid.safeParse(id).success) return NextResponse.json({ error: "Screenshot not found" }, { status: 404 });
  const { data: path } = await (await createClient()).rpc("feedback_screenshot_path", { p_id: id });
  if (typeof path !== "string" || !path || !adminAvailable()) return NextResponse.json({ error: "Screenshot not found" }, { status: 404 });
  const signed = await createAdminClient().storage.from("feedback-screenshots").createSignedUrl(path, 60);
  if (signed.error || !signed.data?.signedUrl) return NextResponse.json({ error: "The screenshot file is missing." }, { status: 404 });
  return NextResponse.redirect(signed.data.signedUrl, { status: 302, headers: { "Cache-Control": "private, no-store" } });
}
