import type { NextRequest } from "next/server";
import { can } from "@/lib/permissions";
import { sameOrigin, scanReadReply, scanReadyReply, scanReply } from "@/server/ai/ticket-scan-route";
import { getAccess } from "@/server/auth";

export const runtime = "nodejs";

// SCAN2 "Scan ticket" for owners and the office (docs/AI.md §18): the AI reading of a scanned paper ticket, for people
// who enter tickets (tickets.edit), with the same capability, gate, budgets and ledger as the drivers' scan. Read only:
// Taviron picks the load (src/lib/tickets/office-scan-match.ts) and nothing is saved without the person's Confirm.

async function enterer() {
  const access = await getAccess();
  if (!access) return { error: scanReply(401, { error: "Sign in again." }) } as const;
  if (!access.active || !access.companyId || !can(access, "tickets.edit")) return { error: scanReply(403, { error: "Not permitted." }) } as const;
  return { access } as const;
}

export async function GET() {
  const d = await enterer();
  if ("error" in d) return d.error;
  return scanReadyReply(d.access);
}

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return scanReply(403, { error: "Not permitted." });
  const d = await enterer();
  if ("error" in d) return d.error;
  return scanReadReply(request, d.access);
}
