import { NextResponse, type NextRequest } from "next/server";
import { checkPhoto } from "@/lib/files/images";
import { can } from "@/lib/permissions";
import { aiConfig, runSettings } from "@/server/ai/config";
import { capabilityGate, provider, sessionLedger } from "@/server/ai/gates";
import { readScannedTicket } from "@/server/ai/ticket-scan";
import { getAccess } from "@/server/auth";

export const runtime = "nodejs";

// SCAN1 "Scan ticket": the AI reading for the driver's photo (docs/COMPANION_APP.md, docs/AI.md §18). GET says whether
// the reading is available for this person, so the phone does not send the photo for nothing; POST reads one photo.
// Read only: nothing is stored here (the photo is attached to the ticket only when the driver confirms, through the
// normal ticket photo upload). The gate, budgets and usage ledger are the capability's own, under the driver's session.

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function driver() {
  const access = await getAccess();
  if (!access) return { error: reply(401, { error: "Sign in again." }) } as const;
  if (!access.active || !can(access, "driver.portal")) return { error: reply(403, { error: "Not permitted." }) } as const;
  return { access } as const;
}

export async function GET() {
  const d = await driver();
  if ("error" in d) return d.error;
  const config = aiConfig();
  const gate = await capabilityGate("ticket_reading", d.access, await sessionLedger(), config).catch(() => null);
  return reply(200, { ready: Boolean(gate?.canRun && provider(config)) });
}

export async function POST(request: NextRequest) {
  // Same-origin only (no cross-site posts with the driver's cookies), as the photo upload.
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host || new URL(origin).host !== host) return reply(403, { error: "Not permitted." });
  const d = await driver();
  if ("error" in d) return d.error;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, { error: "The photo did not arrive completely. Try again." });
  }
  const file = form.get("file");
  if (!(file instanceof File)) return reply(400, { error: "No photo was sent." });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkPhoto(bytes, file.type);
  if (!check.ok) return reply(check.status, { error: check.error });

  const config = aiConfig();
  const ledger = await sessionLedger();
  const gate = await capabilityGate("ticket_reading", d.access, ledger, config);
  const result = await readScannedTicket(
    { mediaType: check.type, base64: Buffer.from(bytes).toString("base64") },
    { gate, provider: provider(config), ledger, settings: runSettings(config), permissions: d.access.permissions },
  );
  return reply(200, result);
}
