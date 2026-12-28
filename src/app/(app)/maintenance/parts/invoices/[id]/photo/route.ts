import { NextResponse, type NextRequest } from "next/server";
import { checkPhoto } from "@/lib/files/images";
import { can } from "@/lib/permissions";
import { uuid } from "@/lib/schemas/common";
import { sameOrigin } from "@/server/ai/ticket-scan-route";
import { getAccess } from "@/server/auth";
import { dbErrorMessage } from "@/server/errors";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

export const runtime = "nodejs";

// The photo of a parts invoice (PINV1). POST: the person who entered the invoice (or a cost holder) stores it once; the
// database reserves the path with their own session, then the service role stores the file at exactly that path in the
// private maintenance-photos bucket. GET: only people with maintenance.costs see it (owner decision 3); the database
// answers with the viewer's own session and the service role signs a one-minute link.

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!sameOrigin(request)) return reply(403, { error: "Not permitted." });
  const access = await getAccess();
  if (!access?.active || !access.companyId || !can(access, "maintenance.manage")) return reply(403, { error: "Not permitted." });
  const { id } = await params;
  if (!uuid.safeParse(id).success) return reply(404, { error: "Invoice not found." });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { error: "The photo did not arrive completely." });
  }
  const file = form.get("file");
  if (!(file instanceof File)) return reply(400, { error: "No photo was sent." });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkPhoto(bytes, file.type);
  if (!check.ok) return reply(check.status, { error: check.error });
  // Storage first, so a path is never reserved when the file cannot be stored.
  if (!adminAvailable()) return reply(503, { error: "The photo cannot be stored right now. The invoice was saved without it." });
  const begin = await (await createClient()).rpc("parts_invoice_photo_begin", { p_invoice: id, p_mime: check.type, p_size: bytes.length });
  if (begin.error) return reply(begin.error.code === "42501" ? 403 : 400, { error: dbErrorMessage(begin.error) });
  const path = begin.data as string;
  const admin = createAdminClient();
  const up = await admin.storage.from("maintenance-photos").upload(path, bytes, { contentType: check.type, upsert: false, cacheControl: "private, max-age=0" });
  if (up.error) {
    console.error("Parts invoice photo upload failed", { error: up.error.message });
    // Release the reserved path so the invoice does not claim a photo it lacks, and the photo can be sent again.
    const released = await admin.rpc("parts_invoice_photo_release", { p_invoice: id, p_path: path });
    if (released.error) console.error("Parts invoice photo path not released", { code: released.error.code });
    return reply(502, { error: "The photo could not be stored. The invoice was saved without it." });
  }
  return reply(200, { ok: true });
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const access = await getAccess();
  // A role preview without cost access does not see it either (previews only narrow).
  if (!access?.active || !can(access, "maintenance.costs")) return NextResponse.json({ error: "Not permitted" }, { status: 403 });
  const { id } = await params;
  if (!uuid.safeParse(id).success) return NextResponse.json({ error: "Photo not found" }, { status: 404 });
  const { data: path } = await (await createClient()).rpc("parts_invoice_photo_path", { p_invoice: id });
  if (typeof path !== "string" || !path || !adminAvailable()) return NextResponse.json({ error: "Photo not found" }, { status: 404 });
  const signed = await createAdminClient().storage.from("maintenance-photos").createSignedUrl(path, 60);
  if (signed.error || !signed.data?.signedUrl) return NextResponse.json({ error: "The photo file is missing." }, { status: 404 });
  return NextResponse.redirect(signed.data.signedUrl, { status: 302, headers: { "Cache-Control": "private, no-store" } });
}
