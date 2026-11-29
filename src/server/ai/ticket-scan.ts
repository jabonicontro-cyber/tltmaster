import "server-only";
import type { Gate } from "@/lib/ai/capabilities";
import type { Permission } from "@/lib/permissions";
import type { TicketReading } from "@/lib/ai/ticket-reading";
import { runCapability, type RunSettings, type UsageLedger } from "./run";
import { ticketReadingRequest } from "./ticket-reading";
import { AiError, publicMessage, type AiProvider, type ImageMediaType } from "./types";

// SCAN1 "Scan ticket" (owner 2026-11-28): the driver's photo read by the existing B84 capability `ticket_reading`, with
// its instructions and schema unchanged (ticketReadingRequest), so its evaluation evidence still applies. Only the
// photo and the fixed instructions are sent; no name, id or load detail. The reading only fills in the driver's
// confirmation screen: Taviron picks the load (src/lib/driver/scan-match.ts) and nothing is saved without the
// driver's Confirm. Without AI (off, not allowed for the company, over budget, failed) the driver types the numbers.

export type ScanReading =
  | { ai: "read"; reading: TicketReading }
  /** AI is not available for this person (any gate reason): the driver types the numbers. Reasons are not shown. */
  | { ai: "off" }
  /** The reading was tried and did not give anything usable; `message` says so in plain words. */
  | { ai: "failed"; message: string };

export interface ScanDeps {
  gate: Gate;
  provider: AiProvider | null;
  ledger: UsageLedger;
  settings: RunSettings;
  permissions: readonly Permission[];
}

export async function readScannedTicket(image: { mediaType: ImageMediaType; base64: string }, deps: ScanDeps): Promise<ScanReading> {
  if (!deps.gate.canRun || !deps.provider) return { ai: "off" };
  try {
    const run = await runCapability(ticketReadingRequest(image), {
      provider: deps.provider, ledger: deps.ledger, gate: deps.gate, settings: deps.settings,
      toolContext: { permissions: [...deps.permissions], data: null },
    });
    if (!run.value.readable) return { ai: "failed", message: "The photo does not look like a ticket Taviron can read. Type the numbers from the paper ticket, or take the photo again." };
    return { ai: "read", reading: run.value };
  } catch (e) {
    if (e instanceof AiError && e.kind === "invalid_output") return { ai: "failed", message: "The AI reading did not pass Taviron's checks, so it is not used. Type the numbers from the paper ticket." };
    if (e instanceof AiError) return { ai: "failed", message: `The AI reading did not work: ${publicMessage(e)} Type the numbers from the paper ticket.` };
    return { ai: "failed", message: "The AI reading did not work. Type the numbers from the paper ticket." };
  }
}
