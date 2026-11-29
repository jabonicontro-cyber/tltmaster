import { NextResponse, type NextRequest } from "next/server";
import { uuid } from "@/lib/schemas/common";
import { canSeeCosts } from "@/lib/permissions";
import { getAccess } from "@/server/auth";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

export const runtime = "nodejs";

/**
 * A yard fuel photo (FUEL3): a fill's meter photo for people who may read the fill (fleet.view, Costs and profit, or the
 * driver of the fill), a delivery's invoice photo only with Costs and profit. The database answers with the viewer's own
 * session; the service role then signs a one-minute link to the file in the private bucket.
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const access = await getAccess();
  if (!access || !access.active) return NextResponse.json({ error: "Not permitted" }, { status: 403 });
  const { kind, id } = await params;
  if ((kind !== "fill" && kind !== "delivery") || !uuid.safeParse(id).success) return NextResponse.json({ error: "Photo not found" }, { status: 404 });
  // An invoice photo shows dollars: only with Costs and profit as the app shows the person (a demo role preview only
  // narrows); the database checks costs.view again (security review 2026-11-29).
  if (kind === "delivery" && !canSeeCosts(access)) return NextResponse.json({ error: "Photo not found" }, { status: 404 });
  const supabase = await createClient();
  const { data: path } = kind === "fill"
    ? await supabase.rpc("yard_fuel_fill_photo_path", { p_fill: id })
    : await supabase.rpc("yard_fuel_delivery_photo_path", { p_delivery: id });
  if (typeof path !== "string" || !path || !adminAvailable()) return NextResponse.json({ error: "Photo not found" }, { status: 404 });
  const signed = await createAdminClient().storage.from("field-report-photos").createSignedUrl(path, 60);
  if (signed.error || !signed.data?.signedUrl) return NextResponse.json({ error: "The photo file is missing." }, { status: 404 });
  return NextResponse.redirect(signed.data.signedUrl, { status: 302, headers: { "Cache-Control": "private, no-store" } });
}
