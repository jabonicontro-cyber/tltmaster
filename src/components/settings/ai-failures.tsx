import type { AiFailureLine } from "@/lib/ai/failures";

/** AI requests that did not work in the last 7 days, why, and what to do (Settings → Company; settings.manage). */
export function AiFailures({ lines, timeZone }: { lines: AiFailureLine[]; timeZone?: string }) {
  const when = (iso: string) => new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(iso));
  return (
    <section id="ai-problems" className="space-y-3 p-5 sm:p-6" aria-label="AI problems in the last 7 days" data-testid="ai-failures">
      <h2 className="text-base font-semibold text-ink">AI problems in the last 7 days</h2>
      <p className="max-w-2xl text-sm text-muted">Requests to the AI service that did not work. Nothing was changed by them: the person typed the values instead.</p>
      <ul className="divide-y divide-line rounded-xl ring-1 ring-line">
        {lines.map((l) => (
          <li key={`${l.capability}|${l.reason}`} className="space-y-1 px-4 py-3 text-sm">
            <p className="font-semibold text-ink">{l.capability}: {l.reason}</p>
            <p className="text-muted">{l.count === 1 ? "Once" : `${l.count} times`}, last {when(l.last)}. {l.next}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
