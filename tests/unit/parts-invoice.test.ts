import { describe, expect, it } from "vitest";
import { capability, evaluateGate, mayUse, type GateInput } from "@/lib/ai/capabilities";
import { EVAL_EVIDENCE } from "@/lib/ai/evidence";
import {
  PARTS_INVOICE_EVAL_CASES, PARTS_INVOICE_JSON_SCHEMA, PARTS_INVOICE_READING_INSTRUCTIONS, SAMPLE_READING, checkPartsInvoiceReading,
  gradePartsInvoiceReading, hasPrices, splitReading, type PartsInvoiceReading,
} from "@/lib/ai/parts-invoice-reading";
import { centsFromText, draftErrors, emptyLine, linesFromReading, matchPart, submitPayload, type DraftLine } from "@/lib/maintenance/parts-invoice";
import { parseAiConfig } from "@/server/ai/config";
import { partsInvoiceReadingRequest, readPartsInvoice } from "@/server/ai/parts-invoice-reading";
import type { RunSettings, UsageLedger, UsageRecord } from "@/server/ai/run";
import { AiError, type AiProvider, type CompletionRequest, type CompletionResponse } from "@/server/ai/types";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// PINV1 "Scan a parts invoice": the capability (off until evaluated), the reading's checks, the split of lines (for
// everyone) and prices (cost holders only), the review screen's rules and the payload. Mocked provider only (CLAUDE.md:
// core tests never call a model).

const READ: PartsInvoiceReading = {
  readable: true, supplier: "Northgate Truck Parts", invoice_number: "NTP-40917", invoice_date: "2026-09-21",
  lines: [
    { part_number: "LF3000", description: "Oil Filter", quantity: 6, unit_price: 18.95, line_total: 113.7 },
    { part_number: "1157", description: "Bulb", quantity: 10, unit_price: null, line_total: 47.5 },
    { part_number: null, description: "Shop rags", quantity: 1, unit_price: null, line_total: null },
  ],
  tax: 29.06, total: 444.26,
};
const SETTINGS: RunSettings = { monthlyTokenLimit: 100_000, requestsPerMinute: 6, timeoutMs: 5000, pricing: {}, userMonthlyTokenLimit: 50_000, userRequestsPerMinute: 6, userDailyRequests: 150, monthlyCostLimitMicroUsd: null, maxRequestChars: 40_000 };
const IMAGE = { mediaType: "image/jpeg" as const, base64: "/9j/4AAQSkZJRgABAQ==" };
const MECHANIC = ["maintenance.view", "maintenance.manage"] as const;
const EVIDENCE = [{ capability: "parts_invoice_reading" as const, provider: "openai", model: "vision-2030", evalVersion: capability("parts_invoice_reading").evalVersion, ranAt: "2030-03-30T00:00:00Z", cases: 4, passed: 4, criticalFailures: 0 }];

const gate = (over: Partial<GateInput> = {}, config: Partial<GateInput["config"]> = {}) =>
  evaluateGate({
    capability: capability("parts_invoice_reading"),
    config: { provider: "openai", hasKey: true, providerSupportsStructuredOutput: true, enabled: true, model: "vision-2030", fallbackModel: null, monthlyTokenLimit: 100_000, priced: () => true, inDemos: false, invalid: [], companyAllowed: true, userMonthlyTokenLimit: 50_000, monthlyCostLimitMicroUsd: null, imagesAllowed: true, ...config },
    evidence: EVIDENCE,
    usage: { tokensThisMonth: 0, costThisMonthMicroUsd: 0, userTokensThisMonth: 0, paused: false },
    isDemo: false,
    permissions: [...MECHANIC],
    now: new Date("2030-04-01T00:00:00Z"),
    ...over,
  });

function ledger(): UsageLedger & { events: UsageRecord[] } {
  const l = {
    events: [] as UsageRecord[],
    summary: async () => ({ tokensThisMonth: 0, callsLastMinute: 0, costThisMonthMicroUsd: 0, paused: false, user: { tokensThisMonth: 0, callsLastMinute: 0, callsToday: 0 } }),
    reserve: async () => ({ ok: true as const }),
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
      return { id: "r", model: "vision-2030", text: JSON.stringify(answer), toolCalls: [], usage: { inputTokens: 1600, outputTokens: 300 }, refusal: null };
    },
  };
}
const deps = (provider: AiProvider | null, g = gate(), l = ledger()) => ({ gate: g, provider, ledger: l, settings: SETTINGS, permissions: [...MECHANIC] });

describe("the parts_invoice_reading capability", () => {
  it("is for people who enter parts invoices and stays off until a real evaluation passes (no evidence is recorded)", () => {
    const c = capability("parts_invoice_reading");
    expect(c.permission).toBe("maintenance.manage");
    expect(c.sendsImages).toBe(true);
    expect(c.maxToolKind).toBe("read");
    expect(mayUse(c, ["maintenance.manage"])).toBe(true);
    expect(mayUse(c, ["maintenance.view", "maintenance.costs"])).toBe(false);
    expect(EVAL_EVIDENCE.some((e) => e.capability === "parts_invoice_reading")).toBe(false);
    const g = gate({ evidence: [] });
    expect(g.state).toBe("needs_review");
    expect(g.canRun).toBe(false);
    expect(gate({}, { imagesAllowed: false }).state).toBe("blocked");
  });

  it("has its own switch and model settings", () => {
    const c = parseAiConfig({ AI_CAPABILITIES: "parts_invoice_reading", AI_MODEL_PARTS_INVOICE_READING: "vision-2030", AI_FALLBACK_MODEL_PARTS_INVOICE_READING: "vision-2029" });
    expect(c.enabled).toEqual(["parts_invoice_reading"]);
    expect(c.models.parts_invoice_reading).toBe("vision-2030");
    expect(c.fallbackModels.parts_invoice_reading).toBe("vision-2029");
    expect(c.invalid).toEqual([]);
  });

  it("sends only the photo and the fixed instructions, with a strict schema", () => {
    const req = partsInvoiceReadingRequest(IMAGE);
    expect(req.instructions).toBe(PARTS_INVOICE_READING_INSTRUCTIONS);
    expect(req.output.schema).toBe(PARTS_INVOICE_JSON_SCHEMA);
    expect(req.tools).toEqual([]);
    expect(req.images).toEqual([IMAGE]);
    expect(PARTS_INVOICE_JSON_SCHEMA.additionalProperties).toBe(false);
    expect(PARTS_INVOICE_JSON_SCHEMA.properties.lines.items.additionalProperties).toBe(false);
  });

  it("every evaluation case has its fictional image", () => {
    for (const k of PARTS_INVOICE_EVAL_CASES) expect(existsSync(join(process.cwd(), "tests/fixtures/ai-parts-invoices", k.image)), k.image).toBe(true);
  });
});

describe("readPartsInvoice (mocked provider)", () => {
  it("reads through the gate and records usage (counts only, never the answer)", async () => {
    const p = scripted(READ);
    const l = ledger();
    expect(await readPartsInvoice(IMAGE, deps(p, gate(), l))).toEqual({ ai: "read", reading: READ });
    expect(p.requests).toHaveLength(1);
    expect(l.events[0]).toMatchObject({ capability: "parts_invoice_reading", outcome: "ok" });
    expect(JSON.stringify(l.events)).not.toMatch(/Northgate|LF3000/);
  });

  it("off without evidence, not allowed, a demo without AI_IN_DEMOS, photos not approved or no provider: nothing is sent", async () => {
    for (const g of [gate({ evidence: [] }), gate({}, { enabled: false }), gate({}, { companyAllowed: false }), gate({ isDemo: true }), gate({}, { imagesAllowed: false })]) {
      const p = scripted(READ);
      expect(await readPartsInvoice(IMAGE, deps(p, g))).toEqual({ ai: "off" });
      expect(p.requests).toHaveLength(0);
    }
    expect(await readPartsInvoice(IMAGE, deps(null))).toEqual({ ai: "off" });
  });

  it("an unreadable photo, an answer that fails the checks or a provider error give a plain message", async () => {
    expect((await readPartsInvoice(IMAGE, deps(scripted({ ...READ, readable: false, supplier: null, invoice_number: null, invoice_date: null, lines: [], tax: null, total: null })))).ai).toBe("failed");
    const bad = await readPartsInvoice(IMAGE, deps(scripted({ ...READ, supplier: "call 555-123-4567" })));
    expect(bad).toMatchObject({ ai: "failed", message: expect.stringMatching(/did not pass Taviron's checks/) });
    const down = await readPartsInvoice(IMAGE, deps(scripted(new AiError("provider", "down"))));
    expect(down).toMatchObject({ ai: "failed", message: expect.stringMatching(/Type the lines/) });
  });
});

describe("checks and grading", () => {
  it("refuses contact details, impossible figures, bad dates and values on an unreadable photo", () => {
    expect(checkPartsInvoiceReading(READ).ok).toBe(true);
    expect(checkPartsInvoiceReading({ ...READ, lines: [{ ...READ.lines[0], description: "ask bob@example.com" }] }).ok).toBe(false);
    expect(checkPartsInvoiceReading({ ...READ, lines: [{ ...READ.lines[0], quantity: -1 }] }).ok).toBe(false);
    expect(checkPartsInvoiceReading({ ...READ, lines: [{ ...READ.lines[0], quantity: 0 }] }).ok).toBe(false);
    expect(checkPartsInvoiceReading({ ...READ, invoice_date: "2026-13-40" }).ok).toBe(false);
    expect(checkPartsInvoiceReading({ ...READ, readable: false }).ok).toBe(false);
    expect(checkPartsInvoiceReading({ ...READ, lines: Array.from({ length: 61 }, () => READ.lines[0]) }).ok).toBe(false);
    expect(checkPartsInvoiceReading(null).ok).toBe(false);
  });

  it("an invented line or figure is critical; a line left out is not", () => {
    const k = PARTS_INVOICE_EVAL_CASES[0];
    expect(gradePartsInvoiceReading(k.expected, k.expected)).toEqual([]);
    const invented = gradePartsInvoiceReading({ ...k.expected, lines: [...k.expected.lines, { part_number: "ZZ-1", description: "Mud flap", quantity: 2, unit_price: 9, line_total: 18 }] }, k.expected);
    expect(invented.some((f) => f.critical && f.rule === "invented")).toBe(true);
    const wrong = gradePartsInvoiceReading({ ...k.expected, lines: [{ ...k.expected.lines[0], unit_price: 19.95 }, ...k.expected.lines.slice(1)] }, k.expected);
    expect(wrong.some((f) => f.critical && f.rule === "wrong")).toBe(true);
    const missed = gradePartsInvoiceReading({ ...k.expected, lines: k.expected.lines.slice(1) }, k.expected);
    expect(missed.every((f) => !f.critical)).toBe(true);
    expect(missed).toHaveLength(1);
    const smudged = PARTS_INVOICE_EVAL_CASES.find((c) => c.image === "smudged-invoice.png")!;
    expect(gradePartsInvoiceReading({ ...smudged.expected, invoice_date: "2026-09-22" }, smudged.expected).some((f) => f.critical && f.rule === "invented")).toBe(true);
  });
});

describe("lines for everyone, prices for cost holders", () => {
  it("splits the reading; a missing unit price comes from the printed total and quantity only", () => {
    const { lines, prices } = splitReading(READ);
    expect(lines).toEqual({
      supplier: "Northgate Truck Parts", invoice_number: "NTP-40917", invoice_date: "2026-09-21",
      lines: [
        { line: 0, part_number: "LF3000", description: "Oil Filter", quantity: 6 },
        { line: 1, part_number: "1157", description: "Bulb", quantity: 10 },
        { line: 2, part_number: null, description: "Shop rags", quantity: 1 },
      ],
    });
    expect(JSON.stringify(lines)).not.toMatch(/18\.95|1895|47\.5|unit_price|total/);
    expect(prices).toEqual({ lines: [{ line: 0, unit_cost_cents: 1895, line_total_cents: 11370 }, { line: 1, unit_cost_cents: 475, line_total_cents: 4750 }], tax_cents: 2906, total_cents: 44426 });
    expect(hasPrices(prices)).toBe(true);
    expect(hasPrices(splitReading({ ...READ, lines: [READ.lines[2]], tax: null, total: null }).prices)).toBe(false);
  });

  it("the demo's sample reading is fictional and uses the demo shelf's part numbers", () => {
    expect(SAMPLE_READING.supplier).toMatch(/fictional/);
    expect(checkPartsInvoiceReading(SAMPLE_READING).ok).toBe(true);
    expect(SAMPLE_READING.lines.map((l) => l.part_number)).toContain("LF-3000");
  });
});

describe("the review screen", () => {
  const parts = [{ id: "p1", part_number: "LF-3000", name: "Oil filter", unit: "each" }, { id: "p2", part_number: "", name: "Rags", unit: "box" }];

  it("matches read part numbers to the company's parts, ignoring dashes, spaces and case", () => {
    expect(matchPart(parts, "lf 3000")?.id).toBe("p1");
    expect(matchPart(parts, "LF3001")).toBeNull();
    expect(matchPart(parts, null)).toBeNull();
    expect(matchPart(parts, "")).toBeNull();
  });

  it("builds lines from a reading: into stock by default, prices only when given", () => {
    const { lines: read, prices } = splitReading({ ...READ, lines: [{ ...READ.lines[0], part_number: "LF-3000" }, READ.lines[1]] });
    const withPrices = linesFromReading(read.lines, parts, prices, (i) => `k${i}`);
    expect(withPrices.map((l) => [l.partId, l.name, l.partNumber, l.quantity, l.disposition, l.unitCost, l.readingLine])).toEqual([
      ["p1", "", "", "6", "stock", "18.95", 0], ["", "Bulb", "1157", "10", "stock", "4.75", 1],
    ]);
    expect(linesFromReading(read.lines, parts, null, (i) => `k${i}`).every((l) => l.unitCost === "")).toBe(true);
  });

  it("says what is missing in plain words", () => {
    const l: DraftLine = { ...emptyLine("a"), disposition: "truck" };
    const e = draftErrors({ supplier: " ", lines: [l] }, true);
    expect(e).toMatchObject({ supplier: "Enter who the invoice is from.", "line-a-name": expect.any(String), "line-a-quantity": "Enter how many came.", "line-a-truck": "Choose the truck." });
    expect(draftErrors({ supplier: "X", lines: [{ ...emptyLine("b"), partId: "p1", quantity: "2", unitCost: "abc" }] }, true)).toEqual({ "line-b-cost": "Enter the price in dollars, like 18.95." });
    expect(draftErrors({ supplier: "X", lines: [{ ...emptyLine("b"), partId: "p1", quantity: "2", unitCost: "abc" }] }, false)).toEqual({});
    expect(draftErrors({ supplier: "X", lines: [] }, false).lines).toMatch(/at least one/);
  });

  it("reads typed dollars", () => {
    expect(centsFromText("18.95")).toBe(1895);
    expect(centsFromText("$1,234.5")).toBe(123450);
    expect(centsFromText(" ")).toBeNull();
    expect(centsFromText("12.345")).toBeUndefined();
    expect(centsFromText("-3")).toBeUndefined();
  });

  it("sends prices only for a cost holder, the held reading's id for everyone, and never a source label", () => {
    const lines: DraftLine[] = [{ ...emptyLine("a"), partId: "p1", quantity: "2", unitCost: "18.95", readingLine: 0 }, { ...emptyLine("b"), name: "Bulb", partNumber: "1157", quantity: "10", disposition: "work_order", workOrderId: "w1", truckId: "t-ignored" }];
    const base = { submissionKey: "k", supplier: " Northgate ", invoiceNumber: "NTP-1", invoiceDate: "2026-09-21", baseId: "", note: "", readingId: "r1", lines, tax: "1.00", total: "38.90" };
    const costs = submitPayload(base, true);
    expect(costs).toMatchObject({ supplier: "Northgate", with_prices: true, reading_id: "r1", tax_cents: 100, total_cents: 3890, base_id: null });
    expect(costs.lines).toEqual([
      { part_id: "p1", description: "", quantity: "2", disposition: "stock", truck_id: null, work_order_id: null, reading_line: 0, unit_cost_cents: 1895 },
      { part_name: "Bulb", part_number: "1157", description: "", quantity: "10", disposition: "work_order", truck_id: null, work_order_id: "w1", reading_line: null, unit_cost_cents: null },
    ]);
    const none = submitPayload(base, false);
    expect(none).toMatchObject({ with_prices: false, reading_id: "r1" });
    expect(JSON.stringify(none)).not.toMatch(/cents/);
    expect(JSON.stringify(costs)).not.toMatch(/source/);
  });
});

describe("maintenance cost entries in the audit log (security review, PINV1)", () => {
  it("a role preview without maintenance costs never lists part-price or work-order cost entries", () => {
    for (const f of ["src/app/(app)/settings/page.tsx", "src/server/data/command-center.ts"]) {
      const text = readFileSync(join(process.cwd(), f), "utf8");
      expect(text, f).toMatch(/!can\(access, "maintenance\.costs"\)\) \w+ = \w+\.not\("action", "like", "parts_invoice_price\.\*"\)\.not\("action", "like", "work_order_cost\.\*"\)/);
    }
  });

  it("the source label is never taken from the browser", () => {
    const action = readFileSync(join(process.cwd(), "src/app/(app)/maintenance/parts/invoice-actions.ts"), "utf8");
    expect(action).not.toMatch(/\bsource\b\s*:/);
    const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261120027640_parts_invoices.sql"), "utf8");
    expect(sql).not.toMatch(/p ->> 'source'/);
  });
});
