import "server-only";
import { aiFailureLines, type AiFailureLine, type AiFailureRow } from "@/lib/ai/failures";
import { createClient } from "@/server/supabase/server";

/**
 * AI requests that failed in the last 7 days for the person's company (the ledger's read rule: the company's own
 * rows, settings.manage only). Empty when nothing failed, the person may not read the ledger or it is not installed.
 */
export async function recentAiFailures(): Promise<AiFailureLine[]> {
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const { data, error } = await (await createClient())
    .from("ai_usage_events").select("capability, error_kind, created_at")
    .eq("outcome", "error").gte("created_at", since).order("created_at", { ascending: false }).limit(200);
  if (error) return [];
  return aiFailureLines((data ?? []) as AiFailureRow[]);
}
