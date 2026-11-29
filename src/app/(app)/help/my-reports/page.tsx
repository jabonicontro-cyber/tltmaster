import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { OpenFeedbackButton } from "@/components/feedback/open-feedback-button";
import { formatDateTime } from "@/lib/dates";
import { FEEDBACK_KIND_LABELS, FEEDBACK_STATUS_FOR_REPORTER, FEEDBACK_STATUS_TONES } from "@/lib/feedback";
import { requireAccess } from "@/server/auth";
import { myFeedbackReports } from "@/server/feedback";

export const metadata = { title: "Your Reports" };

/**
 * The person's own "Something's wrong / Suggest something" reports (FB1) with their status and Taviron's reply. Their
 * own rows only (row-level security); nobody else in the company sees them here.
 */
export default async function MyReportsPage() {
  await requireAccess();
  const mine = await myFeedbackReports();
  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Your Reports"
        description="What you sent with Something's wrong or a suggestion, and what Taviron did with it. Only you see this list."
        crumbs={[{ label: "Help Center", href: "/help" }, { label: "Your Reports" }]}
        actions={<OpenFeedbackButton />}
      />
      {mine === null ? (
        <Notice tone="info" title="Not available yet">Reports need a database update that has not been installed yet.</Notice>
      ) : mine.length === 0 ? (
        <EmptyState title="No reports yet" description="When something is wrong or you have an idea, use Something's wrong? Suggest in your profile menu (or the Feedback button at the top on a computer). Your reports and their status appear here." />
      ) : (
        <ul className="divide-y divide-line rounded-panel border border-line/70 bg-card text-sm shadow-card" aria-label="Your reports">
          {mine.map((r) => (
            <li key={r.id} className="px-4 py-3">
              <p className="flex flex-wrap items-center gap-2">
                <Badge tone={FEEDBACK_STATUS_TONES[r.status]}>{FEEDBACK_STATUS_FOR_REPORTER[r.status]}</Badge>
                <span className="font-semibold text-ink">{FEEDBACK_KIND_LABELS[r.kind]}</span>
                <span className="ml-auto text-xs text-muted">{formatDateTime(r.created_at)}</span>
              </p>
              <p className="mt-1 whitespace-pre-wrap text-ink">{r.message}</p>
              <p className="mt-1 text-xs text-muted">
                {r.page ? `Sent from ${r.page}` : "Page not known"}
                {r.has_screenshot ? (
                  <> · <a href={`/api/feedback/screenshot/${r.id}`} target="_blank" rel="noreferrer" className="font-semibold text-brand-fg hover:underline">Screenshot</a></>
                ) : null}
              </p>
              {r.reply ? (
                <div className="mt-2 rounded-xl bg-surface px-3 py-2">
                  <p className="text-xs font-semibold text-muted">Reply from Taviron</p>
                  <p className="whitespace-pre-wrap text-ink">{r.reply}</p>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
