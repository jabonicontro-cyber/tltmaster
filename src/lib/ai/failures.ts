// Why recent AI requests failed, in plain words, from the usage ledger (public.ai_usage_events: capability, outcome,
// error_kind; never prompts or answers). Shown in Settings → Company to people who manage settings, so a failed photo
// reading or answer can be traced without guessing (owner 2026-11-30, after "The AI service is not available right now").
// Pure: the unit tests check every kind.

export interface AiFailureRow {
  capability: string;
  error_kind: string | null;
  created_at: string;
}

export interface AiFailureLine {
  capability: string;
  reason: string;
  /** What to do next, in plain words. */
  next: string;
  count: number;
  last: string;
}

const CAPABILITY: Record<string, string> = {
  ticket_reading: "Ticket photo reading",
  parts_invoice_reading: "Parts invoice reading",
  ops_assistant: "Ask Taviron",
  plan_explanation: "Plan explanations",
};

const REASON: Record<string, { reason: string; next: string }> = {
  auth: { reason: "The AI provider refused Taviron's access key.", next: "Contact Taviron support: the key or its project needs checking." },
  bad_request: { reason: "The AI provider refused the request.", next: "Contact Taviron support: the model or the request needs checking." },
  provider: { reason: "The AI provider was unavailable.", next: "Usually passes on its own. Try again later." },
  rate_limit: { reason: "The AI provider was busy or its usage limit was reached.", next: "Try again in a minute. If it keeps happening, contact Taviron support." },
  timeout: { reason: "The AI provider took too long to answer.", next: "Try again. A clearer, smaller photo can help." },
  invalid_output: { reason: "The answer did not pass Taviron's checks, so it was not used.", next: "Nothing to fix. Retake the photo or type the values." },
  not_configured: { reason: "AI usage could not be recorded, so nothing was sent.", next: "Contact Taviron support." },
  budget: { reason: "This month's AI limit was reached.", next: "Contact Taviron support to raise the limit." },
  user_limit: { reason: "A person's own AI limit was reached.", next: "It resets by itself (each minute, day or month)." },
};

/** One line per capability and reason, most recent first. */
export function aiFailureLines(rows: readonly AiFailureRow[]): AiFailureLine[] {
  const by = new Map<string, AiFailureLine>();
  for (const r of [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    const kind = r.error_kind ?? "provider";
    const key = `${r.capability}|${kind}`;
    const hit = by.get(key);
    if (hit) { hit.count++; continue; }
    const words = REASON[kind] ?? { reason: "The AI request did not work.", next: "Contact Taviron support if it keeps happening." };
    by.set(key, { capability: CAPABILITY[r.capability] ?? "AI", reason: words.reason, next: words.next, count: 1, last: r.created_at });
  }
  return [...by.values()];
}
