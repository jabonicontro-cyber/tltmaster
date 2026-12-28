import type { NextRequest } from "next/server";
import { SAMPLE_READING, splitReading, type PartsInvoiceReading } from "@/lib/ai/parts-invoice-reading";
import { checkPhoto } from "@/lib/files/images";
import { can } from "@/lib/permissions";
import { aiConfig, runSettings } from "@/server/ai/config";
import { capabilityGate, provider, sessionLedger } from "@/server/ai/gates";
import { readPartsInvoice } from "@/server/ai/parts-invoice-reading";
import { sameOrigin, scanReply } from "@/server/ai/ticket-scan-route";
import { getAccess } from "@/server/auth";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";

export const runtime = "nodejs";

// PINV1 "Scan invoice" (docs/AI.md §19): the AI reading of a supplier's parts invoice photo, for people who enter
// parts invoices (maintenance.manage), through the capability parts_invoice_reading with its own gate, budgets and
// usage ledger. Read only: nothing is saved here; the person checks the lines and saves them through
// parts_invoice_submit. GET says whether a reading is available, so the photo is not sent for nothing.
//
// Prices (owner decision 2): people with maintenance.costs get them with the lines. For everyone else the prices never
// reach the browser: they are held on the server (parts_invoice_hold_reading, service role) and become unconfirmed
// suggestions on the saved invoice for a cost holder's price check.
//
// Demo companies (docs/DEMO_TENANTS.md §2): a demo never sends the photo to an AI provider; the screen is filled with a
// fictional sample reading, labelled as a sample (`simulated`).

async function scanner() {
  const access = await getAccess();
  if (!access) return { error: scanReply(401, { error: "Sign in again." }) } as const;
  if (!access.active || !access.companyId || !can(access, "maintenance.manage")) return { error: scanReply(403, { error: "Not permitted." }) } as const;
  return { access } as const;
}

export async function GET() {
  const d = await scanner();
  if ("error" in d) return d.error;
  if (d.access.isDemo) return scanReply(200, { ready: true, simulated: true });
  const config = aiConfig();
  const gate = await capabilityGate("parts_invoice_reading", d.access, await sessionLedger(), config).catch(() => null);
  return scanReply(200, { ready: Boolean(gate?.canRun && provider(config)), simulated: false });
}

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return scanReply(403, { error: "Not permitted." });
  const d = await scanner();
  if ("error" in d) return d.error;
  const { access } = d;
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

  let reading: PartsInvoiceReading;
  const simulated = access.isDemo;
  if (simulated) reading = SAMPLE_READING;
  else {
    const config = aiConfig();
    const ledger = await sessionLedger();
    const gate = await capabilityGate("parts_invoice_reading", access, ledger, config);
    const result = await readPartsInvoice(
      { mediaType: check.type, base64: Buffer.from(bytes).toString("base64") },
      { gate, provider: provider(config), ledger, settings: runSettings(config), permissions: access.permissions },
    );
    if (result.ai !== "read") return scanReply(200, result);
    reading = result.reading;
  }

  const { lines, prices } = splitReading(reading);
  // Every reading is held on the server for this person: saving with its id is how the invoice is labelled as read by
  // AI (or as the demo's sample), never a label from the browser. Its prices are used only for someone without cost
  // access, as suggestions for the price check; those people never receive the prices here.
  let readingId: string | null = null;
  if (adminAvailable()) {
    const held = await createAdminClient().rpc("parts_invoice_hold_reading", { p_company: access.companyId, p_user: access.userId, p_prices: prices, p_simulated: simulated });
    if (held.error) console.error("Parts invoice reading not held", { code: held.error.code });
    else readingId = held.data as string;
  }
  if (can(access, "maintenance.costs")) return scanReply(200, { ai: "read", simulated, reading: lines, prices, readingId });
  return scanReply(200, { ai: "read", simulated, reading: lines, readingId });
}
