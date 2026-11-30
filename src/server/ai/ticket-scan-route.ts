import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { checkPhoto } from "@/lib/files/images";
import type { Access } from "@/lib/permissions";
import { aiConfig, runSettings } from "./config";
import { capabilityGate, provider, sessionLedger } from "./gates";
import { readScannedTicket } from "./ticket-scan";

// The answers of a Scan ticket reading route (SCAN1 /driver/scan for drivers, SCAN2 /tickets/scan for owners and the
// office), shared so both keep the same checks. The route has already checked who may scan. GET says whether the
// reading is available for this person, so the photo is not sent for nothing; POST reads one photo. Read only: nothing
// is stored here (the photo is attached to the ticket only once the person confirms, through the normal photo
// upload). The gate (company allowlist, AI_SEND_PHOTOS, AI_IN_DEMOS), budgets and usage ledger are the capability's
// own, under the person's session.

export function scanReply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Same-origin only (no cross-site posts with the person's cookies), as the photo uploads. */
export function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export async function scanReadyReply(access: Access) {
  const config = aiConfig();
  const gate = await capabilityGate("ticket_reading", access, await sessionLedger(), config).catch(() => null);
  return scanReply(200, { ready: Boolean(gate?.canRun && provider(config)) });
}

export async function scanReadReply(request: NextRequest, access: Access) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return scanReply(400, { error: "The photo did not arrive completely. Try again." });
  }
  const file = form.get("file");
  if (!(file instanceof File)) return scanReply(400, { error: "No photo was sent." });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkPhoto(bytes, file.type);
  if (!check.ok) return scanReply(check.status, { error: check.error });

  const config = aiConfig();
  const ledger = await sessionLedger();
  const gate = await capabilityGate("ticket_reading", access, ledger, config);
  const result = await readScannedTicket(
    { mediaType: check.type, base64: Buffer.from(bytes).toString("base64") },
    { gate, provider: provider(config), ledger, settings: runSettings(config), permissions: access.permissions },
  );
  return scanReply(200, result);
}
