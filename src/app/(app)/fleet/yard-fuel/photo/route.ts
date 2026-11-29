import { NextResponse, type NextRequest } from "next/server";
import { checkPhoto } from "@/lib/files/images";
import { uuid } from "@/lib/schemas/common";
import { canManageCosts } from "@/lib/permissions";
import { getAccess } from "@/server/auth";
import { dbErrorMessage } from "@/server/errors";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

export const runtime = "nodejs";

const BUCKET = "field-report-photos";
const MISSING = new Set(["42883", "PGRST202"]);

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * One photo for a yard fuel record (FUEL3, 20261120026500): the pump meter of a fill (the driver who recorded it, within
 * a day, or fleet.edit) or a delivery's supplier invoice (Costs and profit). The database, with the person's own session,
 * checks who may add it, the type and size, and reserves the path; the bytes are checked here; only then does the
 * service-role client store the file at exactly that path in the private bucket. The record itself is already saved.
 */
export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  let sameOrigin = false;
  try {
    sameOrigin = Boolean(origin && host && new URL(origin).host === host);
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin) return reply(403, { error: "Not permitted." });
  const access = await getAccess();
  if (!access?.active || !access.companyId) return reply(401, { error: "Sign in again." });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { error: "The upload was incomplete. Try again." });
  }
  const file = form.get("file");
  const kind = String(form.get("kind") ?? "");
  const id = String(form.get("id") ?? "");
  if (!(file instanceof File) || (kind !== "fill" && kind !== "delivery") || !uuid.safeParse(id).success) return reply(400, { error: "Invalid upload." });
  // An invoice photo shows dollars: Costs and profit to change, also as the app shows the person (a demo role preview
  // only narrows); the database checks costs.manage again (security review 2026-11-29).
  if (kind === "delivery" && !canManageCosts(access)) return reply(403, { error: "Not permitted." });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkPhoto(bytes, file.type);
  if (!check.ok) return reply(check.status, { error: check.error });
  if (!adminAvailable()) return reply(503, { error: "Photos cannot be stored right now. The record was saved without it." });

  const supabase = await createClient();
  const begin = kind === "fill"
    ? await supabase.rpc("yard_fuel_fill_photo_begin", { p_fill: id, p_mime: check.type, p_size: bytes.length })
    : await supabase.rpc("yard_fuel_delivery_photo_begin", { p_delivery: id, p_mime: check.type, p_size: bytes.length });
  if (begin.error) {
    if (MISSING.has(begin.error.code ?? "")) return reply(501, { error: "Photos on yard fuel are not available yet. The record was saved without it." });
    return reply(begin.error.code === "42501" ? 403 : 400, { error: dbErrorMessage(begin.error) });
  }
  const path = begin.data as string;
  const admin = createAdminClient();
  const up = await admin.storage.from(BUCKET).upload(path, bytes, { contentType: check.type, upsert: false, cacheControl: "private, max-age=0" });
  if (up.error) {
    console.error("Yard fuel photo upload failed", { kind, id, error: up.error.message });
    // The reserved path is cleared again (only if it is still this one), so no broken photo link shows and the person can
    // try once more.
    if (kind === "fill") await admin.from("yard_fuel_fills").update({ meter_photo_path: null, meter_photo_mime: null }).eq("id", id).eq("meter_photo_path", path);
    else await admin.from("yard_fuel_delivery_prices").update({ invoice_photo_path: null, invoice_photo_mime: null }).eq("id", id).eq("invoice_photo_path", path);
    return reply(502, { error: "The photo could not be stored. The record was saved without it; you can try the photo again." });
  }
  return reply(200, { ok: true });
}
