import type { NextRequest } from "next/server";
import { can } from "@/lib/permissions";
import { sameOrigin, scanReadReply, scanReadyReply, scanReply } from "@/server/ai/ticket-scan-route";
import { getAccess } from "@/server/auth";

export const runtime = "nodejs";

// SCAN1 "Scan ticket": the AI reading for the driver's photo (docs/COMPANION_APP.md, docs/AI.md §18). GET says whether
// the reading is available for this person; POST reads one photo (src/server/ai/ticket-scan-route.ts, shared with the
// office's /tickets/scan). Read only: the photo is attached to the ticket only when the driver confirms.

async function driver() {
  const access = await getAccess();
  if (!access) return { error: scanReply(401, { error: "Sign in again." }) } as const;
  if (!access.active || !can(access, "driver.portal")) return { error: scanReply(403, { error: "Not permitted." }) } as const;
  return { access } as const;
}

export async function GET() {
  const d = await driver();
  if ("error" in d) return d.error;
  return scanReadyReply(d.access);
}

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return scanReply(403, { error: "Not permitted." });
  const d = await driver();
  if ("error" in d) return d.error;
  return scanReadReply(request, d.access);
}
