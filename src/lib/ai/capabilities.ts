import type { Permission } from "@/lib/permissions";

// AI capabilities and their readiness gates (docs/AI.md §4). Pure: no environment, network or database access, so the
// same rules decide what the server runs and what the setup page shows. A capability runs only when its gate is Ready
// or Limited; Needs review and Blocked never call a model.

export type AiCapabilityId = "plan_explanation" | "ops_assistant" | "ticket_reading" | "parts_invoice_reading";

export interface AiCapability {
  id: AiCapabilityId;
  label: string;
  description: string;
  /** Who may use it; checked on the server from the session, never from the request. */
  permission: Permission;
  /** When set, any one of these permissions is enough (each tool still checks its own). */
  anyPermission?: readonly Permission[];
  /** What the capability may do with its tools. Nothing in this increment executes a consequential action. */
  maxToolKind: "read" | "propose";
  /** Version of the evaluation set; evidence for an older version does not count. */
  evalVersion: number;
  /** Share of evaluation cases that must pass (critical failures — invented figures, forbidden claims — fail outright). */
  minPassRate: number;
  /** Evidence older than this needs a new run (models and prompts drift). */
  evidenceMaxAgeDays: number;
  needsStructuredOutput: boolean;
  /**
   * Sends images (ticket photos). A photo cannot be checked for names the way text is, so these capabilities also need
   * the owner's explicit AI_SEND_PHOTOS=on.
   */
  sendsImages?: boolean;
  /**
   * Needs the company's own choice (Settings → Company, settings.manage) and the person's acknowledgement of the
   * first-use notice before it runs (master plan §11a; migration 20261120022000).
   */
  needsOptIn?: boolean;
}

export const AI_CAPABILITIES: AiCapability[] = [
  {
    id: "plan_explanation",
    label: "Explain this plan",
    description: "A short plain-language summary of a Plan the day result: what it covers, what it leaves open and what a dispatcher should check. Uses only the figures Taviron computed; it never changes the plan or assigns anything.",
    permission: "dispatch.view",
    maxToolKind: "propose",
    evalVersion: 2, // 2: dates and short figures are no longer mistaken for phone numbers
    minPassRate: 0.9,
    evidenceMaxAgeDays: 90,
    needsStructuredOutput: true,
  },
  {
    id: "ops_assistant",
    label: "Ask Taviron",
    description: "Answers questions about your own company's operations. The attention queue, an order's status, maintenance, the week ahead, measured totals for a period, how a page works, from records you may see, with links to them. Read only: it never assigns, sends, bills or changes anything.",
    permission: "orders.view",
    anyPermission: ["orders.view", "dispatch.view", "maintenance.view", "tickets.view", "billing.view"],
    maxToolKind: "read",
    // 2: instructions name code letters, not example codes (the model cited the example Q1 as a source)
    // 3: period_report tool (cross-module totals), instructions treat context as data; two cases added
    evalVersion: 3,
    minPassRate: 0.9,
    evidenceMaxAgeDays: 90,
    needsStructuredOutput: true,
    needsOptIn: true,
  },
  {
    id: "ticket_reading",
    label: "Read a ticket photo",
    description: "Reads the paper or scale ticket photo on a delivery ticket (ticket number, date, material, quantity, weights and truck) and compares each value with what was entered and with the order. Shown to the reviewer as an AI reading to check; it never changes, accepts or bills a ticket. Scan ticket (drivers on My Day, owners and office on Today and Tickets) uses the same reading to fill in a ticket, which the person checks and confirms before anything is saved.",
    permission: "tickets.review",
    // SCAN1 (owner 2026-11-28): the driver's Scan ticket uses the same reading (same instructions and schema, so the
    // evaluation evidence still applies). SCAN2 (owner 2026-11-29): owners and office staff who enter tickets
    // (tickets.edit) scan a stack of paper tickets the same way. The office's Read the photo still asserts
    // tickets.review itself.
    anyPermission: ["tickets.review", "driver.portal", "tickets.edit"],
    maxToolKind: "read",
    evalVersion: 1,
    minPassRate: 0.9,
    evidenceMaxAgeDays: 90,
    needsStructuredOutput: true,
    sendsImages: true,
  },
  {
    id: "parts_invoice_reading",
    label: "Read a parts invoice photo",
    description: "Reads a supplier's parts invoice photo (supplier, invoice number and date, each part line with its quantity and price, tax and total) to fill in Scan invoice in the shop's parts. The person checks every line and where it goes before anything is saved. Prices from the reading are shown only to people who see maintenance costs; for everyone else they wait, unconfirmed, for a cost holder's price check.",
    // PINV1: whoever enters parts invoices (maintenance.manage: mechanics and owners by default).
    permission: "maintenance.manage",
    maxToolKind: "read",
    evalVersion: 1,
    minPassRate: 0.9,
    evidenceMaxAgeDays: 90,
    needsStructuredOutput: true,
    sendsImages: true,
  },
];

/** Whether the person may use the capability at all (from their session's permissions). */
export function mayUse(c: AiCapability, permissions: readonly string[]): boolean {
  return c.anyPermission ? c.anyPermission.some((p) => permissions.includes(p)) : permissions.includes(c.permission);
}

export function capability(id: AiCapabilityId): AiCapability {
  const c = AI_CAPABILITIES.find((x) => x.id === id);
  if (!c) throw new Error(`Unknown AI capability ${id}`);
  return c;
}

/** The result of an evaluation run against one model (src/lib/ai/evidence.ts). Recorded, never invented. */
export interface EvalEvidence {
  capability: AiCapabilityId;
  provider: string;
  model: string;
  evalVersion: number;
  /** ISO date the run finished. */
  ranAt: string;
  cases: number;
  passed: number;
  /** Invented figures, forbidden claims, leaked names. Any critical failure fails the run. */
  criticalFailures: number;
}

export type GateState = "ready" | "limited" | "needs_review" | "blocked";

export const GATE_LABELS: Record<GateState, string> = {
  ready: "Ready",
  limited: "Limited",
  needs_review: "Needs review",
  blocked: "Blocked",
};

export interface GateInput {
  capability: AiCapability;
  config: {
    provider: string | null;
    hasKey: boolean;
    providerSupportsStructuredOutput: boolean;
    enabled: boolean;
    model: string | null;
    fallbackModel: string | null;
    monthlyTokenLimit: number | null;
    priced: (model: string) => boolean;
    inDemos: boolean;
    invalid: string[];
    /** This (non-demo) company is on AI_COMPANY_ALLOWLIST. */
    companyAllowed: boolean;
    userMonthlyTokenLimit: number | null;
    /** Millionths of a US dollar per company per month; null: no cost ceiling. */
    monthlyCostLimitMicroUsd: number | null;
    /** The owner allowed sending photos to the provider (AI_SEND_PHOTOS=on). */
    imagesAllowed?: boolean;
  };
  evidence: EvalEvidence[];
  /**
   * null when the usage ledger or the per-person limits are not available (migration not applied, or unreadable).
   * `paused` is the platform owner's switch (private.ai_controls).
   */
  usage: { tokensThisMonth: number; costThisMonthMicroUsd: number; userTokensThisMonth: number; paused: boolean } | null;
  /**
   * For capabilities with needsOptIn: whether the company allowed it and whether this person read the current
   * first-use notice. null or missing: could not be read (migration not applied), so it is Blocked (fail closed).
   */
  optIn?: { companyAllowed: boolean; noticeAccepted: boolean } | null;
  isDemo: boolean;
  permissions: readonly string[];
  now: Date;
}

/** Gate reasons for the opt-in, so pages can tell them apart from configuration reasons. */
export const OPT_IN_REASONS = {
  unavailable: "Ask Taviron needs a database update that has not been installed yet (the company's choice could not be read).",
  company: "Your company has not turned on Ask Taviron. An owner can turn it on in Settings → Company and branding.",
  notice: "You have not read the first-use notice yet.",
} as const;

export interface Gate {
  state: GateState;
  /** Plain-language reasons, worst first. Never contains a key or other secret. */
  reasons: string[];
  model: string | null;
  /** The approved fallback, only when it has its own passing evidence. */
  fallbackModel: string | null;
  canRun: boolean;
}

/** Why a model's evidence does not count yet; null when it passes. */
export function evidenceProblem(c: AiCapability, provider: string, model: string, evidence: EvalEvidence[], now: Date): string | null {
  const runs = evidence
    .filter((e) => e.capability === c.id && e.provider === provider && e.model === model)
    .sort((a, b) => b.ranAt.localeCompare(a.ranAt));
  const latest = runs[0];
  if (!latest) return `No evaluation has been run for ${model}.`;
  if (latest.evalVersion !== c.evalVersion) return `The last evaluation of ${model} used an older test set (version ${latest.evalVersion}; current ${c.evalVersion}).`;
  const age = (now.getTime() - new Date(latest.ranAt).getTime()) / 86_400_000;
  if (!(age <= c.evidenceMaxAgeDays)) return `The last evaluation of ${model} is older than ${c.evidenceMaxAgeDays} days.`;
  if (latest.criticalFailures > 0) return `The last evaluation of ${model} had ${latest.criticalFailures} critical failure(s).`;
  if (latest.cases === 0 || latest.passed / latest.cases < c.minPassRate) return `The last evaluation of ${model} passed ${latest.passed} of ${latest.cases} cases (needs ${Math.round(c.minPassRate * 100)}%).`;
  return null;
}

export function evaluateGate(input: GateInput): Gate {
  const { capability: c, config } = input;
  const blocked: string[] = [];
  const review: string[] = [];
  const limited: string[] = [];

  if (!mayUse(c, input.permissions)) blocked.push("You do not have permission to use this.");
  if (!config.provider) blocked.push("No AI provider is configured.");
  else if (!config.hasKey) blocked.push("The provider's API key is not set on the server.");
  if (config.invalid.length) blocked.push(`Some AI settings are malformed and ignored: ${config.invalid.join(", ")}.`);
  if (!config.enabled) blocked.push("This capability is not switched on (AI_CAPABILITIES).");
  if (!config.model) blocked.push("No model is chosen for this capability.");
  if (c.sendsImages && !config.imagesAllowed) blocked.push("Sending ticket photos to the AI provider is not approved (AI_SEND_PHOTOS). Photos can show names that cannot be replaced by codes.");
  if (c.needsStructuredOutput && config.provider && !config.providerSupportsStructuredOutput) blocked.push("The provider does not support structured output.");
  if (!config.monthlyTokenLimit) blocked.push("No monthly token limit is set (AI_MONTHLY_TOKEN_LIMIT).");
  if (!config.userMonthlyTokenLimit) blocked.push("No monthly token limit per person is set (AI_USER_MONTHLY_TOKEN_LIMIT).");
  if (input.usage === null) blocked.push("The AI usage ledger is not available, so usage could not be tracked.");
  if (input.usage?.paused) blocked.push("AI is paused by the platform owner.");
  if (c.needsOptIn) {
    if (!input.optIn) blocked.push(OPT_IN_REASONS.unavailable);
    else {
      if (!input.optIn.companyAllowed) blocked.push(OPT_IN_REASONS.company);
      if (!input.optIn.noticeAccepted) blocked.push(OPT_IN_REASONS.notice);
    }
  }
  if (input.isDemo && !config.inDemos) blocked.push("AI is not turned on in demo companies.");
  if (!input.isDemo && !config.companyAllowed) blocked.push("AI is not switched on for this company (AI_COMPANY_ALLOWLIST).");
  if (input.usage && config.monthlyTokenLimit && input.usage.tokensThisMonth >= config.monthlyTokenLimit) blocked.push("This month's AI token limit is used up.");
  if (input.usage && config.userMonthlyTokenLimit && input.usage.userTokensThisMonth >= config.userMonthlyTokenLimit) blocked.push("Your own AI token limit for this month is used up.");
  if (config.monthlyCostLimitMicroUsd !== null && config.model && !config.priced(config.model)) blocked.push("A monthly cost limit is set but this model has no price, so the limit could not be enforced.");
  if (input.usage && config.monthlyCostLimitMicroUsd !== null && input.usage.costThisMonthMicroUsd >= config.monthlyCostLimitMicroUsd) blocked.push("This month's estimated AI cost limit is reached.");

  let fallbackModel: string | null = null;
  if (config.provider && config.model) {
    const problem = evidenceProblem(c, config.provider, config.model, input.evidence, input.now);
    if (problem) review.push(problem);
    if (config.fallbackModel && config.fallbackModel !== config.model) {
      if (!evidenceProblem(c, config.provider, config.fallbackModel, input.evidence, input.now)) fallbackModel = config.fallbackModel;
      else limited.push(`The fallback model ${config.fallbackModel} has no passing evaluation and will not be used.`);
    }
    if (!config.priced(config.model)) limited.push("No price is configured for this model, so costs are not estimated (tokens are still counted).");
  }
  if (input.usage && config.monthlyTokenLimit && input.usage.tokensThisMonth >= 0.8 * config.monthlyTokenLimit && input.usage.tokensThisMonth < config.monthlyTokenLimit) {
    limited.push(`${Math.round((input.usage.tokensThisMonth / config.monthlyTokenLimit) * 100)}% of this month's AI token limit is used.`);
  }

  const state: GateState = blocked.length ? "blocked" : review.length ? "needs_review" : limited.length ? "limited" : "ready";
  return {
    state,
    reasons: [...blocked, ...review, ...limited],
    model: config.model,
    fallbackModel: state === "ready" || state === "limited" ? fallbackModel : null,
    canRun: state === "ready" || state === "limited",
  };
}
