import { Badge } from "@/components/ui/badge";
import { Field, Select, Textarea } from "@/components/ui/form";
import { EmptyState } from "@/components/ui/states";
import { SubmitButton } from "@/components/ui/submit-button";
import { formatDateTime } from "@/lib/dates";
import {
  APP_MODE_LABELS, FEEDBACK_FILTERS, FEEDBACK_KIND_LABELS, FEEDBACK_REPLY_MAX, FEEDBACK_STATUSES, FEEDBACK_STATUS_LABELS, FEEDBACK_STATUS_TONES,
  type FeedbackFilter,
} from "@/lib/feedback";
import { PREVIEW_LABELS, parsePreviewRole } from "@/lib/platform/preview";
import { ROLE_LABELS } from "@/lib/permissions";
import type { FeedbackInbox, FeedbackItem } from "@/server/feedback";
import { updateFeedbackReport } from "@/app/staff/feedback-actions";
import { ConsoleTabs, Panel, PanelBody, PanelHeader } from "@/components/admin/ui";

// Feedback from the app (FB1): the same list for Admins (/admin/support) and Support staff (/staff/support). Each report
// shows who sent it, from where, the screenshot and how the email went; staff set the status and a short reply that the
// person reads under Help. Reports from demo companies are labelled Demo and were never emailed.

const EMAIL_LABELS: Record<FeedbackItem["email_status"], string> = { pending: "Email not sent yet", sent: "Emailed", failed: "Email failed", not_sent: "Not emailed" };

function roleLabel(r: FeedbackItem): string {
  if (r.role === "taviron_support") return "Taviron support visit";
  const role = (ROLE_LABELS as Record<string, string>)[r.role] ?? r.role;
  const view = parsePreviewRole(r.viewing_as);
  return [role || "No role", view ? `viewing as ${PREVIEW_LABELS[view]}` : ""].filter(Boolean).join(", ");
}

export function FeedbackList({ inbox, filter, base, saved, error }: { inbox: FeedbackInbox; filter: FeedbackFilter; base: string; saved?: boolean; error?: string }) {
  const count = (k: FeedbackFilter) => (k === "open" ? inbox.counts.new + inbox.counts.looking : inbox.counts[k]);
  return (
    <Panel id="feedback" aria-labelledby="feedback-title" className="scroll-mt-20">
      <PanelHeader title={<span id="feedback-title">Feedback from the app</span>} description="Sent with Something's wrong / Suggest from any app screen. Set the status and write a short reply: the person sees both under Help, Your reports." />
      <PanelBody className="border-b border-line">
        <ConsoleTabs label="Filter feedback" items={FEEDBACK_FILTERS.map((f) => ({ href: f.key === "open" ? `${base}#feedback` : `${base}?feedback=${f.key}#feedback`, label: f.label, count: count(f.key), current: filter === f.key }))} />
        {saved ? <p role="status" className="mt-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm text-ink">Saved. The person sees the status and reply under Help.</p> : null}
        {error ? <p role="alert" className="mt-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm text-critical">Not saved: {error}</p> : null}
      </PanelBody>
      {inbox.items.length === 0 ? (
        <EmptyState title={filter === "open" ? "No open reports" : "No reports here"} description={filter === "open" ? "Nothing is waiting. New reports appear here as soon as someone sends one from the app." : "Try another filter."} className="py-8" />
      ) : (
        <ul className="divide-y divide-line" aria-label="Feedback reports">
          {inbox.items.map((r) => (
            <li key={r.id} className="px-5 py-3 sm:px-6" data-testid="feedback-item">
              <p className="flex flex-wrap items-center gap-2">
                <Badge tone={FEEDBACK_STATUS_TONES[r.status]}>{FEEDBACK_STATUS_LABELS[r.status]}</Badge>
                <span className="text-sm font-semibold text-ink">{FEEDBACK_KIND_LABELS[r.kind]}</span>
                <span className="text-sm text-ink">{r.company}</span>
                {r.is_demo ? <Badge>Demo</Badge> : null}
                <span className="ml-auto text-xs text-muted">{formatDateTime(r.created_at)}</span>
              </p>
              <p className="mt-1 text-sm whitespace-pre-wrap text-ink">{r.message}</p>
              <p className="mt-1 text-xs text-muted">
                {r.from_name}{r.from_email ? ` (${r.from_email})` : ""} · {roleLabel(r)} · {r.page || "page not known"} · {APP_MODE_LABELS[r.app_mode]} · version {r.app_version || "not known"}
              </p>
              <p className="mt-0.5 text-xs text-muted">
                {r.has_screenshot ? <><a href={`/api/feedback/screenshot/${r.id}`} target="_blank" rel="noreferrer" className="font-semibold text-brand-fg hover:underline">Open the screenshot</a> · </> : "No screenshot · "}
                <span title={r.email_detail || undefined}>{EMAIL_LABELS[r.email_status]}{r.email_detail ? ` (${r.email_detail})` : ""}</span>
                {r.handled_by ? ` · last handled by ${r.handled_by}` : ""}
              </p>
              {r.reply ? <p className="mt-1 rounded-xl bg-surface px-3 py-1.5 text-sm text-ink"><span className="text-xs font-semibold text-muted">Reply: </span>{r.reply}</p> : null}
              <details className="mt-2">
                <summary className="cursor-pointer text-sm font-semibold text-brand-fg">Update</summary>
                <form action={updateFeedbackReport} className="mt-2 grid gap-3 sm:grid-cols-[12rem_minmax(0,1fr)_auto] sm:items-end" aria-label={`Update the report from ${r.from_name}`}>
                  <input type="hidden" name="id" value={r.id} />
                  <input type="hidden" name="base" value={base} />
                  <input type="hidden" name="filter" value={filter} />
                  <Field label="Status" htmlFor={`fb-status-${r.id}`}>
                    <Select id={`fb-status-${r.id}`} name="status" defaultValue={r.status}>
                      {FEEDBACK_STATUSES.map((s) => <option key={s} value={s}>{FEEDBACK_STATUS_LABELS[s]}</option>)}
                    </Select>
                  </Field>
                  <Field label="Reply (the person sees it)" htmlFor={`fb-reply-${r.id}`}>
                    <Textarea id={`fb-reply-${r.id}`} name="reply" defaultValue={r.reply} maxLength={FEEDBACK_REPLY_MAX} rows={2} />
                  </Field>
                  <SubmitButton pendingLabel="Saving…">Save</SubmitButton>
                </form>
              </details>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
