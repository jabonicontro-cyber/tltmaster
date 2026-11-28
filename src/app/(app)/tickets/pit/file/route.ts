import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { can } from "@/lib/permissions";
import { uuid } from "@/lib/schemas/common";
import { canSeePitCosts, layoutOf, PIT_FIELD_KEYS, PIT_MAX_BYTES, PIT_MAX_ROWS, pitMappingProblems, preparePitRows } from "@/lib/tickets/pit";
import { getAccess } from "@/server/auth";
import { readPitFile } from "@/server/data/pit-tickets";
import { businessToday } from "@/server/data/settings";
import { dbErrorMessage } from "@/server/errors";
import { mfaBlock } from "@/server/mfa";
import { createClient } from "@/server/supabase/server";

export const runtime = "nodejs";

const TOO_LARGE = "The file is larger than 4 MB. Split the pit's report by date (for example one week per file) and upload each part.";

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * Save a pit's ticket file (PT1). A route, not a server action, because files up to 4 MB pass (server actions take
 * 1 MB). The browser showed the preview; here the file itself is read again (CSV or Excel) with the chosen columns,
 * every row is checked again, and only rows without problems are sent. The database checks tickets.review, the pit,
 * every row and the price permission once more, and records the file once (the same file again returns the first
 * upload; a pit ticket already uploaded is kept as it was).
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
  if (!access) return reply(401, { error: "Sign in again." });
  if (!access.active || !access.companyId || !can(access, "tickets.review")) {
    return reply(403, { error: "Uploading pit tickets is for people who review tickets. Ask your company's owner." });
  }
  if (await mfaBlock()) return reply(403, { error: "Verify your sign-in with your second step first, then try again." });

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > PIT_MAX_BYTES + 64 * 1024) return reply(413, { error: TOO_LARGE });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { error: "The upload was incomplete. Try again." });
  }
  const file = form.get("file");
  const location = String(form.get("location_id") ?? "");
  if (!(file instanceof File)) return reply(400, { error: "Choose the pit's file." });
  if (!uuid.safeParse(location).success) return reply(400, { error: "Choose the pit the file is from." });
  if (file.size > PIT_MAX_BYTES) return reply(413, { error: TOO_LARGE });
  let mapping: string[];
  try {
    mapping = z.array(z.string().max(40)).max(200).parse(JSON.parse(String(form.get("mapping") ?? "[]")));
  } catch {
    return reply(400, { error: "The column choices could not be read. Choose the columns again." });
  }
  // Prices are material costs (FIN1 hook): someone who may not see costs never sends the price column.
  const withPrice = canSeePitCosts(access) && mapping.includes("price");
  mapping = mapping.map((m) => (PIT_FIELD_KEYS.includes(m as never) && (m !== "price" || withPrice) ? m : ""));
  const problems = pitMappingProblems(mapping);
  if (problems.length) return reply(400, { error: problems[0] });

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > PIT_MAX_BYTES) return reply(413, { error: TOO_LARGE });
  const read = await readPitFile(bytes, file.name);
  if (!read.ok) return reply(400, { error: read.error });
  const { table, rowNumbers } = read.sheet;
  if (table.length < 2) return reply(400, { error: "The file has column names but no rows." });
  if (table.length - 1 > PIT_MAX_ROWS) return reply(400, { error: `The file has ${(table.length - 1).toLocaleString()} rows. Upload at most ${PIT_MAX_ROWS.toLocaleString()} at a time (split it by date).` });

  const { today } = await businessToday();
  const prepared = preparePitRows(table, mapping, today, rowNumbers, { withPrice });
  const good = prepared.filter((r) => !r.errors.length).map((r) => r.data);
  const skipped = prepared.length - good.length;
  if (!good.length) return reply(400, { error: "No row can be saved: every row has a problem. Check the preview, fix the file and choose it again." });

  const { data, error } = await (await createClient()).rpc("pit_ticket_upload", {
    p: {
      location_id: location,
      file_name: file.name.slice(0, 200),
      file_sha256: createHash("sha256").update(bytes).digest("hex"),
      columns: layoutOf(table[0], mapping),
      rows: good.map((r) => ({ ...r, price_per_unit_cents: withPrice ? r.price_per_unit_cents : null })),
    },
  });
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883") return reply(503, { error: "Pit ticket matching is not available yet: the database update is not installed." });
    return reply(error.code === "42501" ? 403 : 400, { error: dbErrorMessage(error) });
  }
  revalidatePath("/tickets", "layout");
  revalidatePath("/command-center");
  const r = data as { upload_id: string; created: boolean; row_count: number; new_rows: number; already_rows: number; changed_rows: number };
  return reply(200, { ok: true, uploadId: r.upload_id, created: r.created, newRows: r.new_rows, alreadyRows: r.already_rows, changedRows: r.changed_rows, skipped });
}
