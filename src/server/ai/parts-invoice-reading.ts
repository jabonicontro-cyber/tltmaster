import "server-only";
import { capability } from "@/lib/ai/capabilities";
import { PARTS_INVOICE_JSON_SCHEMA, PARTS_INVOICE_READING_INSTRUCTIONS, checkPartsInvoiceReading, type PartsInvoiceReading } from "@/lib/ai/parts-invoice-reading";
import { AiError, publicMessage, type AiProvider, type ImageMediaType } from "./types";
import { runCapability, type CapabilityRequest, type RunSettings, type UsageLedger } from "./run";
import type { Gate } from "@/lib/ai/capabilities";
import type { Permission } from "@/lib/permissions";

// "Read a parts invoice photo" (PINV1, docs/AI.md §19) as a capability request: one photo, no tools, a strict schema.
// Only the photo and the fixed instructions are sent; no name, id, part list or price of the company. The reading only
// fills in the Scan invoice review screen: the person checks every line and nothing is saved without their Save.
// Without AI (off, no evidence, not allowed for the company, over budget, failed) the person types the lines.

export function partsInvoiceReadingRequest(image: { mediaType: ImageMediaType; base64: string }): CapabilityRequest<null, PartsInvoiceReading> {
  return {
    capability: capability("parts_invoice_reading"),
    instructions: PARTS_INVOICE_READING_INSTRUCTIONS,
    input: "Read this parts invoice photo.",
    images: [image],
    output: { name: "parts_invoice_reading", schema: PARTS_INVOICE_JSON_SCHEMA as unknown as Record<string, unknown> },
    tools: [],
    secrets: [],
    maxOutputTokens: 1800,
    validate: (raw) => {
      const r = checkPartsInvoiceReading(raw);
      return r.ok ? { ok: true, value: r.value } : { ok: false, detail: r.findings.map((f) => f.detail).join(" ") };
    },
  };
}

export type InvoiceReadResult =
  | { ai: "read"; reading: PartsInvoiceReading }
  /** AI is not available for this person (any gate reason): the person types the lines. Reasons are not shown. */
  | { ai: "off" }
  /** The reading was tried and did not give anything usable; `message` says so in plain words. */
  | { ai: "failed"; message: string };

export interface InvoiceReadDeps {
  gate: Gate;
  provider: AiProvider | null;
  ledger: UsageLedger;
  settings: RunSettings;
  permissions: readonly Permission[];
}

export async function readPartsInvoice(image: { mediaType: ImageMediaType; base64: string }, deps: InvoiceReadDeps): Promise<InvoiceReadResult> {
  if (!deps.gate.canRun || !deps.provider) return { ai: "off" };
  try {
    const run = await runCapability(partsInvoiceReadingRequest(image), {
      provider: deps.provider, ledger: deps.ledger, gate: deps.gate, settings: deps.settings,
      toolContext: { permissions: [...deps.permissions], data: null },
    });
    if (!run.value.readable || run.value.lines.length === 0) return { ai: "failed", message: "The photo does not look like a parts invoice Taviron can read. Type the lines from the paper invoice, or take the photo again." };
    return { ai: "read", reading: run.value };
  } catch (e) {
    if (e instanceof AiError && e.kind === "invalid_output") return { ai: "failed", message: "The AI reading did not pass Taviron's checks, so it is not used. Type the lines from the paper invoice." };
    if (e instanceof AiError) return { ai: "failed", message: `The AI reading did not work: ${publicMessage(e)} Type the lines from the paper invoice.` };
    return { ai: "failed", message: "The AI reading did not work. Type the lines from the paper invoice." };
  }
}
