import { describe, expect, it } from "vitest";
import { capability, evaluateGate, mayUse, type GateInput } from "@/lib/ai/capabilities";
import { EVAL_EVIDENCE } from "@/lib/ai/evidence";
import { READING_JSON_SCHEMA, TICKET_READING_INSTRUCTIONS, type TicketReading } from "@/lib/ai/ticket-reading";
import { matchScan } from "@/lib/driver/scan-match";
import { flushOutbox, enqueue, enqueueWithPhotos, readOutbox, type OutboxItem } from "@/lib/offline/store";
import type { RunSettings, UsageLedger, UsageRecord } from "@/server/ai/run";
import { ticketReadingRequest } from "@/server/ai/ticket-reading";
import { readScannedTicket } from "@/server/ai/ticket-scan";
import { AiError, type AiProvider, type CompletionRequest, type CompletionResponse } from "@/server/ai/types";

// SCAN1 "Scan ticket" with a mocked provider only (CLAUDE.md: core tests never call a model). The driver's scan uses the
// B84 capability unchanged, under the driver's own gate, budget and ledger; Taviron picks the load from the reading.

const READ: TicketReading = { readable: true, ticket_number: "40123", date: "2026-11-28", material: "3/4 Clean Rock", quantity: 22.4, unit: "TN", gross_weight: 37.5, tare_weight: 15.1, net_weight: 22.4, weight_unit: "TN", truck: "T-27" };
const SETTINGS: RunSettings = { monthlyTokenLimit: 100_000, requestsPerMinute: 6, timeoutMs: 5000, pricing: {}, userMonthlyTokenLimit: 50_000, userRequestsPerMinute: 6, userDailyRequests: 150, monthlyCostLimitMicroUsd: null, maxRequestChars: 40_000 };
const IMAGE = { mediaType: "image/jpeg" as const, base64: "/9j/4AAQSkZJRgABAQ==" };
const DRIVER = ["driver.portal"] as const;

const gate = (over: Partial<GateInput> = {}, config: Partial<GateInput["config"]> = {}) =>
  evaluateGate({
    capability: capability("ticket_reading"),
    config: { provider: "openai", hasKey: true, providerSupportsStructuredOutput: true, enabled: true, model: "vision-2030", fallbackModel: null, monthlyTokenLimit: 100_000, priced: () => true, inDemos: false, invalid: [], companyAllowed: true, userMonthlyTokenLimit: 50_000, monthlyCostLimitMicroUsd: null, imagesAllowed: true, ...config },
    evidence: [{ capability: "ticket_reading", provider: "openai", model: "vision-2030", evalVersion: capability("ticket_reading").evalVersion, ranAt: "2030-03-30T00:00:00Z", cases: 5, passed: 5, criticalFailures: 0 }],
    usage: { tokensThisMonth: 0, costThisMonthMicroUsd: 0, userTokensThisMonth: 0, paused: false },
    isDemo: false,
    permissions: [...DRIVER],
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
function scripted(answer: unknown | Error): AiProvider & { requests: CompletionRequest[] } {
  const requests: CompletionRequest[] = [];
  return {
    name: "openai", capabilities: { structuredOutputs: true, toolCalls: true }, requests,
    async complete(req): Promise<CompletionResponse> {
      requests.push(req);
      if (answer instanceof Error) throw answer;
      return { id: "r", model: "vision-2030", text: JSON.stringify(answer), toolCalls: [], usage: { inputTokens: 1200, outputTokens: 90 }, refusal: null };
    },
  };
}
const deps = (provider: AiProvider | null, g = gate(), l = ledger()) => ({ gate: g, provider, ledger: l, settings: SETTINGS, permissions: [...DRIVER] });

describe("the capability is the B84 reading, unchanged", () => {
  it("same instructions, schema and evaluation version, so the recorded evidence still applies", () => {
    const req = ticketReadingRequest(IMAGE);
    expect(req.instructions).toBe(TICKET_READING_INSTRUCTIONS);
    expect(req.output.schema).toBe(READING_JSON_SCHEMA);
    expect(req.input).toBe("Read this delivery ticket photo.");
    const c = capability("ticket_reading");
    expect(c.evalVersion).toBe(1);
    expect(EVAL_EVIDENCE.some((e) => e.capability === "ticket_reading" && e.evalVersion === c.evalVersion && e.criticalFailures === 0)).toBe(true);
  });

  it("a driver may use it (driver.portal); a login with neither permission may not", () => {
    const c = capability("ticket_reading");
    expect(mayUse(c, ["driver.portal"])).toBe(true);
    expect(mayUse(c, ["tickets.review"])).toBe(true);
    expect(mayUse(c, ["orders.view", "dispatch.view"])).toBe(false);
    expect(gate({ permissions: ["orders.view"] }).state).toBe("blocked");
  });
});

describe("readScannedTicket (mocked provider)", () => {
  it("reads the photo through the gate, reserves and records usage, and sends only the photo and fixed text", async () => {
    const p = scripted(READ);
    const l = ledger();
    const r = await readScannedTicket(IMAGE, deps(p, gate(), l));
    expect(r).toEqual({ ai: "read", reading: READ });
    expect(p.requests).toHaveLength(1);
    expect(l.reserved).toBe(1);
    expect(l.events[0]).toMatchObject({ capability: "ticket_reading", outcome: "ok" });
    const req = p.requests[0];
    expect(req.input.filter((c) => c.kind === "image")).toHaveLength(1);
    const text = JSON.stringify({ ...req, input: req.input.filter((c) => c.kind !== "image") });
    expect(text).not.toMatch(/Sample Builders|Drew|ORD-|@/);
  });

  it("AI off, not allowed for the company, a demo without AI_IN_DEMOS, or photos not approved: nothing is sent", async () => {
    for (const g of [gate({}, { enabled: false }), gate({}, { companyAllowed: false }), gate({ isDemo: true }), gate({}, { imagesAllowed: false }), gate({ usage: { tokensThisMonth: 100_000, costThisMonthMicroUsd: 0, userTokensThisMonth: 0, paused: false } })]) {
      const p = scripted(READ);
      expect(await readScannedTicket(IMAGE, deps(p, g))).toEqual({ ai: "off" });
      expect(p.requests).toHaveLength(0);
    }
    expect(await readScannedTicket(IMAGE, deps(null))).toEqual({ ai: "off" });
  });

  it("a demo with AI_IN_DEMOS=on reads like any company", async () => {
    expect((await readScannedTicket(IMAGE, deps(scripted(READ), gate({ isDemo: true }, { inDemos: true })))).ai).toBe("read");
  });

  it("an unreadable photo, an answer that fails the checks, or a provider error falls back to typing, in plain words", async () => {
    const unreadable = { readable: false, ticket_number: null, date: null, material: null, quantity: null, unit: null, gross_weight: null, tare_weight: null, net_weight: null, weight_unit: null, truck: null };
    const a = await readScannedTicket(IMAGE, deps(scripted(unreadable)));
    expect(a).toMatchObject({ ai: "failed" });
    expect(a.ai === "failed" && a.message).toContain("does not look like a ticket");
    const leak = { ...READ, material: "call 555-123-4567" };
    const b = await readScannedTicket(IMAGE, deps(scripted(leak)));
    expect(b.ai === "failed" && b.message).toContain("did not pass Taviron's checks");
    const c = await readScannedTicket(IMAGE, deps(scripted(new AiError("provider", "boom 500 sk-secret", false))));
    expect(c.ai === "failed" && c.message).toContain("Type the numbers");
    expect(c.ai === "failed" && c.message).not.toContain("sk-secret");
  });
});

describe("the flow: the AI reads, Taviron picks", () => {
  it("the reading's ticket number, truck and material feed the fixed rules; the AI never names a load", () => {
    const base = {
      orderNumber: "ORD-1042", customer: "Sample Builders", project: "North pad", site: "", instructions: "", trailer: null, canSubmitTicket: true, tickets: [], ticketRefs: [],
      date: "2026-11-28", start: "10:00:00", end: "12:00:00", stops: [{ stop: "pickup" as const, arrivedAt: null, departedAt: null }, { stop: "site" as const, arrivedAt: null, departedAt: null }],
    };
    const loads = [
      { ...base, assignmentId: "a1", loadId: "l1", loadNumber: 1, truck: "103", lines: [{ id: "x", description: "Fill Dirt", unit_code: "load" }] },
      { ...base, assignmentId: "a3", loadId: "l3", loadNumber: 3, truck: "T27", lines: [{ id: "y", description: "3/4 Clean Rock", unit_code: "ton" }] },
    ];
    const m = matchScan({ loads, today: "2026-11-28", timeZone: "America/Chicago", nowClock: "11:00", facts: { ticketNumber: READ.ticket_number, material: READ.material, truck: READ.truck } });
    expect(m.pick?.load.loadNumber).toBe(3);
    expect(m.pick?.lineId).toBe("y");
  });
});

describe("a photo waiting to be checked is never sent by itself", () => {
  it("flushOutbox sends the ticket but leaves the scanned photo for the driver's Confirm", async () => {
    const mem = new Map<string, string>();
    const s = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    enqueue({ id: "t1", userId: "u", kind: "ticket", label: "Ticket", payload: {} }, s);
    enqueueWithPhotos({ id: "s1", userId: "u", kind: "scan", label: "Ticket photo for ORD-1 load 1", payload: { assignmentId: "a1" } }, [{ key: "k1", data: "data:image/jpeg;base64,AA==" }], s);
    const sent: OutboxItem[] = [];
    const r = await flushOutbox("u", async (i) => { sent.push(i); return { sent: true }; }, s);
    expect(r.sent).toBe(1);
    expect(sent.map((i) => i.id)).toEqual(["t1"]);
    expect(readOutbox("u", s).map((i) => i.id)).toEqual(["s1"]);
  });
});
