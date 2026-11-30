import { describe, expect, it } from "vitest";
import { capability, evaluateGate, mayUse, type GateInput } from "@/lib/ai/capabilities";
import { EVAL_EVIDENCE } from "@/lib/ai/evidence";
import { READING_JSON_SCHEMA, TICKET_READING_INSTRUCTIONS, type TicketReading } from "@/lib/ai/ticket-reading";
import { matchOfficeScan, type OfficeScanLoad } from "@/lib/tickets/office-scan-match";
import type { RunSettings, UsageLedger, UsageRecord } from "@/server/ai/run";
import { ticketReadingRequest } from "@/server/ai/ticket-reading";
import { readScannedTicket } from "@/server/ai/ticket-scan";
import type { AiProvider, CompletionRequest, CompletionResponse } from "@/server/ai/types";

// SCAN2 "Scan ticket" for owners and the office, with a mocked provider only (CLAUDE.md: core tests never call a
// model). The office's scan uses the B84 capability unchanged, under the person's own gate, budget and ledger; Taviron
// matches the load from the reading across the company's loads.

const READ: TicketReading = { readable: true, ticket_number: "40123", date: "2026-11-30", material: "3/4 Clean Rock", quantity: 22.4, unit: "TN", gross_weight: 37.5, tare_weight: 15.1, net_weight: 22.4, weight_unit: "TN", truck: "104" };
const SETTINGS: RunSettings = { monthlyTokenLimit: 100_000, requestsPerMinute: 6, timeoutMs: 5000, pricing: {}, userMonthlyTokenLimit: 50_000, userRequestsPerMinute: 6, userDailyRequests: 150, monthlyCostLimitMicroUsd: null, maxRequestChars: 40_000 };
const IMAGE = { mediaType: "image/jpeg" as const, base64: "/9j/4AAQSkZJRgABAQ==" };
// Office staff who enter tickets but do not review them (a dispatcher with tickets.edit, for example).
const OFFICE = ["tickets.view", "tickets.edit", "orders.view"] as const;

const gate = (over: Partial<GateInput> = {}, config: Partial<GateInput["config"]> = {}) =>
  evaluateGate({
    capability: capability("ticket_reading"),
    config: { provider: "openai", hasKey: true, providerSupportsStructuredOutput: true, enabled: true, model: "vision-2030", fallbackModel: null, monthlyTokenLimit: 100_000, priced: () => true, inDemos: false, invalid: [], companyAllowed: true, userMonthlyTokenLimit: 50_000, monthlyCostLimitMicroUsd: null, imagesAllowed: true, ...config },
    evidence: [{ capability: "ticket_reading", provider: "openai", model: "vision-2030", evalVersion: capability("ticket_reading").evalVersion, ranAt: "2030-03-30T00:00:00Z", cases: 5, passed: 5, criticalFailures: 0 }],
    usage: { tokensThisMonth: 0, costThisMonthMicroUsd: 0, userTokensThisMonth: 0, paused: false },
    isDemo: false,
    permissions: [...OFFICE],
    now: new Date("2030-04-01T00:00:00Z"),
    ...over,
  });

function ledger(): UsageLedger & { events: UsageRecord[]; reserved: number } {
  const l = {
    events: [] as UsageRecord[], reserved: 0,
    summary: async () => ({ tokensThisMonth: 0, callsLastMinute: 0, costThisMonthMicroUsd: 0, paused: false, user: { tokensThisMonth: 0, callsLastMinute: 0, callsToday: 0 } }),
    reserve: async () => { l.reserved++; return { ok: true as const }; },
    record: async (e: UsageRecord) => void l.events.push(e),
  };
  return l;
}
function scripted(answer: unknown): AiProvider & { requests: CompletionRequest[] } {
  const requests: CompletionRequest[] = [];
  return {
    name: "openai", capabilities: { structuredOutputs: true, toolCalls: true }, requests,
    async complete(req): Promise<CompletionResponse> {
      requests.push(req);
      return { id: "r", model: "vision-2030", text: JSON.stringify(answer), toolCalls: [], usage: { inputTokens: 1200, outputTokens: 90 }, refusal: null };
    },
  };
}
const deps = (provider: AiProvider | null, g = gate(), l = ledger()) => ({ gate: g, provider, ledger: l, settings: SETTINGS, permissions: [...OFFICE] });

describe("the office uses the B84 reading unchanged", () => {
  it("same instructions, schema and evaluation version, so the recorded evidence still applies", () => {
    const req = ticketReadingRequest(IMAGE);
    expect(req.instructions).toBe(TICKET_READING_INSTRUCTIONS);
    expect(req.output.schema).toBe(READING_JSON_SCHEMA);
    expect(capability("ticket_reading").evalVersion).toBe(1);
    expect(EVAL_EVIDENCE.some((e) => e.capability === "ticket_reading" && e.evalVersion === 1 && e.criticalFailures === 0)).toBe(true);
  });

  it("tickets.edit holders may use it; tickets.view alone, dispatch or billing may not", () => {
    const c = capability("ticket_reading");
    expect(mayUse(c, ["tickets.edit"])).toBe(true);
    expect(mayUse(c, ["tickets.view"])).toBe(false);
    expect(mayUse(c, ["tickets.view", "dispatch.view", "dispatch.edit", "billing.view"])).toBe(false);
    expect(gate().state).not.toBe("blocked");
    expect(gate({ permissions: ["tickets.view", "dispatch.edit"] }).state).toBe("blocked");
  });
});

describe("readScannedTicket for the office (mocked provider)", () => {
  it("reads through the gate, reserves and records usage, and sends only the photo and fixed text (no names)", async () => {
    const p = scripted(READ);
    const l = ledger();
    expect(await readScannedTicket(IMAGE, deps(p, gate(), l))).toEqual({ ai: "read", reading: READ });
    expect(l.reserved).toBe(1);
    expect(l.events[0]).toMatchObject({ capability: "ticket_reading", outcome: "ok" });
    const req = p.requests[0];
    const text = JSON.stringify({ ...req, input: req.input.filter((c) => c.kind !== "image") });
    expect(text).not.toMatch(/Sample Builders|Omar|ORD-|@/);
  });

  it("company allowlist, AI_SEND_PHOTOS, AI_IN_DEMOS and budgets close it: nothing is sent, the person types", async () => {
    for (const g of [gate({}, { enabled: false }), gate({}, { companyAllowed: false }), gate({}, { imagesAllowed: false }), gate({ isDemo: true }), gate({ usage: { tokensThisMonth: 100_000, costThisMonthMicroUsd: 0, userTokensThisMonth: 0, paused: false } })]) {
      const p = scripted(READ);
      expect(await readScannedTicket(IMAGE, deps(p, g))).toEqual({ ai: "off" });
      expect(p.requests).toHaveLength(0);
    }
    expect((await readScannedTicket(IMAGE, deps(scripted(READ), gate({ isDemo: true }, { inDemos: true })))).ai).toBe("read");
  });
});

describe("the flow: the AI reads, Taviron matches across the company", () => {
  const base: Omit<OfficeScanLoad, "loadId" | "loadNumber" | "truck" | "driver"> = {
    date: "2026-11-30", start: "08:00:00", end: "10:00:00", orderId: "o", orderNumber: "ORD-1042", customer: "Sample Builders", project: "", baseId: null,
    lines: [{ id: "y", description: "3/4 Clean Rock", unit_code: "ton" }], planned: { quantity: 22, unit: "ton" }, pickupId: null, pickup: null, tickets: [], perTrip: false, refs: [],
  };
  const loads: OfficeScanLoad[] = [
    { ...base, loadId: "l1", loadNumber: 1, truck: "103", driver: "Driver A" },
    { ...base, loadId: "l3", loadNumber: 3, truck: "104", driver: "Driver B" },
    { ...base, loadId: "l4", loadNumber: 4, truck: "105", driver: "Driver C" },
  ];

  it("the reading's truck, date and material feed the fixed rules; the AI never names a load", async () => {
    const r = await readScannedTicket(IMAGE, deps(scripted(READ)));
    if (r.ai !== "read") throw new Error("expected a reading");
    const m = matchOfficeScan({ loads, today: "2026-11-30", bases: null, facts: { paper: r.reading.ticket_number, truck: r.reading.truck, material: r.reading.material, date: r.reading.date } });
    expect(m.kind).toBe("pick");
    expect(m.pick?.load.loadNumber).toBe(3);
    expect(m.pick?.lineId).toBe("y");
  });

  it("AI off: the numbers typed by the person find the same load", () => {
    const m = matchOfficeScan({ loads, today: "2026-11-30", bases: null, facts: { paper: "40123", truck: "104" } });
    expect(m.pick?.load.loadNumber).toBe(3);
  });

  it("an unreadable truck on the photo: the person chooses from the list, nothing is guessed", async () => {
    const r = await readScannedTicket(IMAGE, deps(scripted({ ...READ, truck: null })));
    if (r.ai !== "read") throw new Error("expected a reading");
    const m = matchOfficeScan({ loads, today: "2026-11-30", bases: null, facts: { paper: r.reading.ticket_number, truck: r.reading.truck, material: r.reading.material, date: r.reading.date } });
    expect(m.kind).toBe("choose");
    expect(m.pick).toBeNull();
    expect(m.candidates).toHaveLength(3);
  });
});
