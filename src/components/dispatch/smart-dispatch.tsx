"use client";

import { Avatar } from "@/components/ui/avatar";
import type { Face } from "@/server/data/faces";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Lightbulb } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { formatCents } from "@/lib/money";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { HOS_CONFIRMATION } from "@/lib/hos";
import { approveRecommendation, reconsiderRecommendations, rejectRecommendation } from "@/app/(app)/dispatch/actions";
import type { BoardPlan, Candidate, ExclusionGroup } from "@/lib/dispatch/smart";
import { HOS_NOTE } from "@/lib/dispatch/smart";
import { addDays, formatDate } from "@/lib/dates";
import { withReturn } from "@/lib/safe-redirect";
import { HoursLink } from "./hours-link";

const time = (iso: string, tz: string) => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }).format(new Date(iso));

/** One line per reason: how many trucks or drivers it rules out, with a few of them named. */
function ExclusionList({ groups, className }: { groups: ExclusionGroup[]; className?: string }) {
  return (
    <ul className={className}>
      {groups.map((g) => (
        <li key={`${g.kind}:${g.reason}`}>
          <span className="font-medium text-ink">{g.count} {g.kind === "truck" ? (g.count === 1 ? "truck" : "trucks") : (g.count === 1 ? "driver" : "drivers")}:</span> {g.reason}{" "}
          <span className="text-xs">({g.kind === "truck" ? "truck " : ""}{g.examples.join(", ")}{g.count > g.examples.length ? `, and ${g.count - g.examples.length} more` : ""})</span>
        </li>
      ))}
    </ul>
  );
}

function PlanCard({ plan, canEdit, timezone, back, faces, hoursLink, approvers }: { plan: BoardPlan; canEdit: boolean; timezone: string; back: string; faces: Record<string, Face>; hoursLink: boolean; approvers: string }) {
  const router = useRouter();
  // Options the dispatcher just rejected leave at once (B6), before the board's recompute arrives; put back on error.
  const [rejected, setRejected] = useState<Set<string>>(() => new Set());
  const keyOf = (o: Pick<Candidate, "truckId" | "driverId">) => `${o.truckId}|${o.driverId}`;
  const options = (plan.proposal ? [plan.proposal, ...plan.alternatives] : []).filter((o) => !rejected.has(keyOf(o)));
  const [choice, setChoice] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  // Hidden as soon as the approval succeeds; the board's recompute (router.refresh) can take a few seconds.
  const [assigned, setAssigned] = useState(false);
  // Hours of service are not in Taviron: approving asks the dispatcher to confirm them (lib/hos).
  const [confirming, setConfirming] = useState(false);
  const chosen: Candidate | undefined = options[choice];
  const l = plan.load;

  async function approve(): Promise<string | void> {
    if (!chosen) return;
    setBusy("approve");
    setError(null);
    const r = await approveRecommendation({ loadId: l.id, truckId: chosen.truckId, trailerId: chosen.trailerId ?? null, driverId: chosen.driverId, loadDate: l.load_date, hosConfirmed: true });
    setBusy(null);
    if (!r.ok) {
      setError(r.error);
      router.refresh();
      return;
    }
    toast.success(`${l.order_number} load ${l.load_number}: assigned to truck ${chosen.truckLabel} and ${chosen.driverLabel}.${r.data.notice ? ` ${r.data.notice}` : ""}`);
    setAssigned(true);
    router.refresh();
  }
  async function reject() {
    if (!chosen || busy) return;
    const option = chosen;
    const key = keyOf(option);
    setBusy("reject");
    setError(null);
    setRejected((s) => new Set(s).add(key));
    setRejecting(false);
    setChoice(0);
    const r = await rejectRecommendation({ loadId: l.id, truckId: option.truckId, driverId: option.driverId, reason }).catch(() => null);
    setBusy(null);
    if (!r?.ok) {
      setRejected((s) => { const n = new Set(s); n.delete(key); return n; });
      const message = r ? r.error : "Could not be saved. Check the connection and try again.";
      setError(message);
      toast.error(message);
      return;
    }
    setReason("");
    toast.success(`${l.order_number} load ${l.load_number}: truck ${option.truckLabel} with ${option.driverLabel} rejected. ${options.length > 1 ? "The next option is shown." : "Looking for another option."}`);
    router.refresh();
  }
  async function reconsider() {
    setBusy("reconsider");
    const r = await reconsiderRecommendations(l.id);
    setBusy(null);
    if (!r.ok) return setError(r.error);
    setRejected(new Set());
    toast.success(r.message ?? "Rejected options will be proposed again.");
    router.refresh();
  }

  const time2 = `${formatDate(l.load_date)} · ${time(l.starts_at, timezone)}–${time(l.ends_at, timezone)}`;
  const urgentRank = plan.priority.rank;
  if (assigned) return null;
  return (
    <li className="px-5 py-3 sm:px-6" aria-label={`${l.order_number} load ${l.load_number}`}>
      {/* One line per load: what, when, for whom, and how urgent. */}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link href={withReturn(`/orders/${l.order_id}`, back)} className="font-semibold tabular text-ink hover:underline">{l.order_number}</Link>
        <span className="text-sm text-ink">Load {l.load_number}</span>
        <span className="text-sm text-muted tabular">{time2}</span>
        <span className="min-w-0 truncate text-sm text-muted">{l.customer_name}{l.planned_quantity !== null ? ` · ${l.planned_quantity} ${l.unit_code === "cu_yd" ? "cu yd" : l.unit_code ?? ""}` : ""}</span>
        {plan.priority.reasons.slice(0, 1).map((r) => (
          <Badge key={r} tone={urgentRank === 0 ? "red" : urgentRank === 1 ? "amber" : "gray"}>{r}</Badge>
        ))}
        {l.site_wait != null && l.site_wait >= 30 && <Badge tone="amber">Usually ~{l.site_wait} min wait on site</Badge>}
      </div>

      {plan.proposal && !options.length ? (
        <p role="status" className="mt-2.5 rounded-2xl border border-line bg-surface/60 p-3 text-sm text-muted">Option rejected. Updating the proposals for this load…</p>
      ) : plan.proposal ? (
        <div className="mt-2.5 rounded-2xl border border-line bg-surface/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm">
              <span className="text-muted">Proposed: </span>
              <span className="font-semibold text-ink">Truck {chosen?.truckLabel}</span>
              <span className="text-muted"> with </span>
              <span className="inline-flex items-center gap-1.5 align-middle font-semibold text-ink">{chosen && <Avatar name={chosen.driverLabel} size={22} {...faces[chosen.driverId]} />}{chosen?.driverLabel}</span>
              {chosen?.emptyMiles != null && (
                <span className="ml-2 inline-flex h-[22px] items-center rounded-full bg-ink/[0.06] px-2 align-middle text-xs font-medium text-ink/75" title="Straight-line estimate from the truck's previous drop (or the yard) to the job site">
                  <span className="pill-text">{chosen.emptyMiles < 0.5 ? "No empty miles" : `≈ ${Math.round(chosen.emptyMiles)} empty mi${chosen.emptyCostCents != null ? ` · ~${formatCents(chosen.emptyCostCents)}` : ""}`}</span>
                </span>
              )}
            </p>
            {canEdit ? (
              <div className="flex flex-wrap items-center gap-2">
                {rejecting ? (
                  <>
                    <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="Why not? (optional)" aria-label="Reason for rejecting" className="h-8 rounded-control border border-line bg-card px-2 text-sm" />
                    <Button size="sm" variant="secondary" loading={busy === "reject"} disabled={Boolean(busy)} onClick={reject}>Reject this option</Button>
                    <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setRejecting(false)}>Cancel</Button>
                  </>
                ) : (
                  <>
                    <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setRejecting(true)}>Reject…</Button>
                    <Button size="sm" loading={busy === "approve"} disabled={Boolean(busy)} onClick={() => setConfirming(true)}>Approve and assign</Button>
                  </>
                )}
                {chosen && (
                  <ConfirmDialog open={confirming} onOpenChange={setConfirming} title="Confirm hours of service"
                    description={`Assign ${l.order_number} load ${l.load_number} to ${chosen.driverLabel} with truck ${chosen.truckLabel}. ${HOS_CONFIRMATION}`}
                    confirmLabel="I checked, assign" onConfirm={approve}>
                    <HoursLink show={hoursLink} />
                  </ConfirmDialog>
                )}
              </div>
            ) : (
              <span className="text-xs text-muted">Viewing only: approving is part of {approvers}</span>
            )}
          </div>
          {chosen && chosen.warnings.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-sm text-amber-900">
              {chosen.warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          )}
          <details className="mt-1.5 text-sm">
            <summary className="cursor-pointer text-xs font-medium text-muted hover:text-ink">Why this option{options.length > 1 ? ` · ${options.length - 1} other option${options.length === 2 ? "" : "s"}` : ""}</summary>
            <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-muted">
              {chosen?.reasons.map((r) => <li key={r}>{r}</li>)}
            </ul>
            {options.length > 1 ? (
              <fieldset className="mt-2">
                <legend className="text-xs font-semibold text-ink">Choose another option</legend>
                {options.map((o, i) => (
                  <label key={`${o.truckId}-${o.driverId}`} className="mr-4 inline-flex items-center gap-1.5 text-sm">
                    <input type="radio" name={`opt-${l.id}`} checked={choice === i} onChange={() => setChoice(i)} className="accent-brand" />
                    {o.truckLabel} · {o.driverLabel}{i === 0 ? " (best)" : ""}
                  </label>
                ))}
              </fieldset>
            ) : null}
          </details>
        </div>
      ) : (
        <details className="group mt-2 rounded-2xl border border-line p-3 text-sm">
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2">
            <Badge tone="amber">{l.hold ? "Your decision" : "No option"}</Badge>
            <span className="text-ink">{plan.blocked?.why[0] ?? "No feasible truck and driver."}</span>
            {plan.blocked && plan.blocked.options.length > 0 && <span className="text-xs text-muted">· {plan.blocked.options.length} idea{plan.blocked.options.length === 1 ? "" : "s"}</span>}
            <span className="ml-auto text-xs font-medium text-muted group-open:hidden">Details</span>
          </summary>
          <div className="mt-2 space-y-2 border-t border-line pt-2">
            {plan.blocked && plan.blocked.why.length > 1 && (
              <ul className="list-disc pl-5 text-ink">{plan.blocked.why.slice(1).map((w) => <li key={w}>{w}</li>)}</ul>
            )}
            {plan.blocked && plan.blocked.options.length > 0 ? (
              <div>
                <p className="text-xs font-semibold text-ink">Ideas: each needs your decision; nothing is changed automatically</p>
                <ul className="list-disc pl-5 text-muted">{plan.blocked.options.map((o) => <li key={o}>{o}</li>)}</ul>
              </div>
            ) : null}
            {plan.excluded.groups.length > 0 && (
              <div>
                <p className="text-xs font-semibold text-ink">Why trucks and drivers were ruled out</p>
                <ExclusionList groups={plan.excluded.groups} className="mt-0.5 space-y-0.5 text-muted" />
              </div>
            )}
          </div>
        </details>
      )}

      {error ? <p role="alert" className="mt-2 text-sm text-critical">{error}</p> : null}
      {plan.rejectedPairs > 0 && canEdit ? (
        <p className="mt-1.5 text-xs text-muted">
          {plan.rejectedPairs} option{plan.rejectedPairs === 1 ? "" : "s"} rejected.{" "}
          <button type="button" className="font-semibold underline" onClick={reconsider} disabled={busy === "reconsider"}>Reconsider</button>
        </p>
      ) : null}
      {plan.proposal && plan.excluded.trucks + plan.excluded.drivers > 0 ? (
        <details className="mt-1.5 text-sm">
          <summary className="cursor-pointer text-xs text-muted hover:text-ink">Why not the others ({plan.excluded.trucks} trucks, {plan.excluded.drivers} drivers)</summary>
          <ExclusionList groups={plan.excluded.groups} className="mt-1 space-y-0.5 pl-4 text-muted" />
        </details>
      ) : null}
    </li>
  );
}

/**
 * Smart Dispatch on the dispatch board: proposals for every unassigned load in
 * the next few days, most urgent first. Proposals are suggestions only; each
 * one is assigned only when a dispatcher approves it.
 */
const FOLD_KEY = "taviron.smart-dispatch";

export function SmartDispatch({ plans, from, to, horizon, canEdit, timezone, back, faces = {}, hoursLink = false, approvers = "the Dispatcher role", defaultOpen = true, today = from }: { /** The company's business date: the period choices offer Today and Tomorrow. */ today?: string; plans: BoardPlan[]; from: string; to: string; horizon: number; canEdit: boolean; timezone: string; back: string; /** Driver pictures by driver id. */ faces?: Record<string, Face>; /** The viewer may open Fleet → Locations and hours: the hours confirmation links to it. */ hoursLink?: boolean; /** Who may approve, for viewers who cannot ("the Owner / Administrator and Dispatcher roles"). */ approvers?: string; /** Folded to its one-line summary unless asked for (walkthrough D6: today's loads first); a remembered choice wins. */ defaultOpen?: boolean }) {
  const feasible = plans.filter((p) => p.proposal).length;
  // Loads left to the dispatcher (credit hold, offered to a hired truck): listed with their reason, never proposed.
  const held = plans.filter((p) => p.load.hold).length;
  // The most urgent few first; the rest one click away, so the board below stays reachable.
  const [all, setAll] = useState(false);
  const FIRST = 6;
  const shown = all ? plans : plans.slice(0, FIRST);
  // Open or folded is remembered per browser (UX8): a dispatcher who works from the board's suggested crews can keep it
  // folded. Storage can be missing (private window); then the default applies: folded on the board (D6), open when the
  // dispatcher picked a period (a link inside the section).
  const fold = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(FOLD_KEY);
      if (fold.current && saved === "closed" && defaultOpen) fold.current.open = false;
      if (fold.current && saved === "open" && !defaultOpen) fold.current.open = true;
    } catch { /* storage unavailable */ }
  }, [defaultOpen]);
  return (
    <details open={defaultOpen} ref={fold} onToggle={(e) => { try { window.localStorage.setItem(FOLD_KEY, (e.currentTarget as HTMLDetailsElement).open ? "open" : "closed"); } catch { /* storage unavailable */ } }} className="mb-4 rounded-panel border border-line/70 bg-card shadow-card" aria-label="Smart Dispatch">
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <Lightbulb className="size-5 text-brand-fg" aria-hidden />
        <span className="font-bold">Smart Dispatch</span>
        <span className="text-sm text-muted">
          {plans.length === 0 ? "No unassigned loads" : `${plans.length} unassigned load${plans.length === 1 ? "" : "s"} · ${feasible} with a proposal${held ? ` · ${held} need your decision (credit hold or offered)` : ""}${plans.length - feasible - held ? ` · ${plans.length - feasible - held} without an option` : ""}`} · {from === to ? formatDate(from) : `${formatDate(from)}–${formatDate(to)}`}
        </span>
      </summary>
      {/* Outside the summary: links inside it would also toggle the section (nested interactive controls). */}
      <nav aria-label="Smart Dispatch period" className="flex justify-end border-b border-line/70 px-5 py-2 sm:px-6"><span className="flex gap-0.5 rounded-full bg-ink/[0.05] p-0.5 text-xs font-semibold">
        {/* The period starts on the day the board shows (dispatcher walkthrough 2026-11-29), with Today and Tomorrow one
            tap away; "3 days" and "7 days" run from the shown day. */}
        {[
          { key: "today", label: "Today", href: `/dispatch?date=${today}&horizon=1`, current: from === today && horizon === 1 },
          { key: "tomorrow", label: "Tomorrow", href: `/dispatch?date=${addDays(today, 1)}&horizon=1`, current: from === addDays(today, 1) && horizon === 1 },
          ...(from > addDays(today, 1) ? [{ key: "day", label: formatDate(from), href: `/dispatch?date=${from}&horizon=1`, current: horizon === 1 }] : []),
          { key: "3", label: "3 days", href: `/dispatch?date=${from}&horizon=3`, current: horizon === 3 },
          { key: "7", label: "7 days", href: `/dispatch?date=${from}&horizon=7`, current: horizon === 7 },
        ].map((c) => (
          <Link key={c.key} href={c.href} aria-current={c.current ? "page" : undefined}
            className={`inline-flex items-center rounded-full px-3 py-1 pointer-coarse:min-h-10 transition-colors ${c.current ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink"}`}>
            {c.label}
          </Link>
        ))}
      </span></nav>
      <details className="border-b border-line px-5 py-2 text-xs text-muted sm:px-6">
        <summary className="cursor-pointer">
          Proposals only: nothing is assigned until you approve. <span className="font-medium text-amber-900">Hours of service are not checked.</span> <span className="underline">About these proposals</span>
        </summary>
        <ul className="mt-1.5 list-disc space-y-0.5 pl-5" aria-label="Limits of these proposals">
          <li>Every approval is checked again against current availability, qualifications, capacity, bookings and the shop schedule.</li>
          {(plans[0]?.notes ?? []).map((n) => <li key={n}>{n}</li>)}
          {plans.length === 0 && <li>{HOS_NOTE}</li>}
        </ul>
      </details>
      {plans.length > 0 ? <ul className="divide-y divide-line">{shown.map((p) => <PlanCard key={p.load.id} plan={p} canEdit={canEdit} timezone={timezone} back={back} faces={faces} hoursLink={hoursLink} approvers={approvers} />)}</ul> : null}
      {plans.length > FIRST && (
        <div className="border-t border-line px-5 py-2.5 text-center sm:px-6">
          <button type="button" onClick={() => setAll((v) => !v)} className="text-sm font-medium text-brand-fg hover:underline">
            {all ? "Show fewer" : `Show all ${plans.length} loads`}
          </button>
        </div>
      )}
    </details>
  );
}
