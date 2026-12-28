import { TickChecklistStep } from "@/components/getting-started/getting-started-card";
import { checklistStorageKey } from "@/lib/getting-started";
import { Sparkles } from "lucide-react";
import { OptimizationPlanner } from "@/components/dispatch/optimization-planner";
import { DateInput } from "@/components/ui/date-input";
import { PageHeader } from "@/components/ui/page-header";
import { ReturnLink } from "@/components/ui/return-link";
import { returnTarget } from "@/lib/safe-redirect";
import { addDays, formatDateLong, isIsoDate } from "@/lib/dates";
import { PRESETS, PRIORITY_KEYS, PRIORITY_LABELS, parsePriorities } from "@/lib/optimization/plan";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { GATE_LABELS } from "@/lib/ai/capabilities";
import { capabilityGate } from "@/server/ai/gates";
import { getOptimizationPlan, getUpcomingOpenLoadDays } from "@/server/data/optimization";
import { businessToday } from "@/server/data/settings";
import { rolesPhrase } from "@/lib/permission-words";
import { rolesWith } from "@/server/permission-holders";
import { TripTimesForDay, type DayJob } from "@/components/dispatch/trip-times-day";
import { tripEstimates } from "@/server/data/trip-times";
import { createClient } from "@/server/supabase/server";
import type { SmartLoad } from "@/lib/dispatch/smart";

export const metadata = { title: "Plan the day" };

type Search = { date?: string; preset?: string; back?: string } & Partial<Record<(typeof PRIORITY_KEYS)[number], string>>;

export default async function PlanTheDayPage({ searchParams }: { searchParams: Promise<Search> }) {
  const access = await requirePagePermission("dispatch.view");
  const params = await searchParams;
  const { today, timezone } = await businessToday();
  const date = params.date && isIsoDate(params.date) && params.date >= today && params.date <= addDays(today, 14) ? params.date : addDays(today, 1);
  // A day outside today … 14 days ahead (an old link, a typed URL) is replaced by tomorrow — and the page says so.
  const dateReplaced = Boolean(params.date) && params.date !== date;
  const preset = params.preset && params.preset in PRESETS ? params.preset : PRIORITY_KEYS.some((k) => params[k] !== undefined) ? null : "balanced";
  const priorities = parsePriorities(params, PRESETS[preset ?? "balanced"].priorities);
  const [plan, gate] = await Promise.all([
    getOptimizationPlan(date, priorities, preset).catch((e: unknown) => {
      // The details stay in the server log; the dispatcher gets a plain message (no table or query names).
      console.error("Plan the day failed", e);
      return { error: "The plan could not be built right now. Nothing was changed; try again in a moment, or use the Dispatch board." };
    }),
    capabilityGate("plan_explanation", access),
  ]);
  // Empty day: point to the days that do have open loads instead of a dead end.
  const upcoming = !("error" in plan) && plan.input.loads.length === 0
    ? await getUpcomingOpenLoadDays(today, addDays(today, 14)).then((d) => d.filter((x) => x.date !== date)).catch(() => null)
    : [];
  // Learned trip times for the day's jobs (CYC1): estimates to plan with, never an assignment.
  const { jobs, trips } = "error" in plan ? { jobs: [] as DayJob[], trips: {} } : await dayJobs(plan.input.loads).catch(() => ({ jobs: [] as DayJob[], trips: {} }));
  const otherBack = params.back && returnTarget(params.back) && !/^\/dispatch(?:[?#]|$)/.test(params.back) ? params.back : null;
  const ai = { state: gate.state, label: GATE_LABELS[gate.state], canRun: gate.canRun, reasons: can(access, "settings.manage") ? gate.reasons : null };

  return (
    <>
      {/* Getting started: "Open tomorrow's plan" ticks when tomorrow's plan is opened, however it was reached. */}
      {date === addDays(today, 1) && access.companyId && <TickChecklistStep storageKey={checklistStorageKey(access.companyId, access.userId)} step="plan" />}
      {/* Back to the board on the day being planned (owner walkthrough 2026-11-30: the link dropped the day); another
          page the person came from (the Command Center) is kept, through the form too. */}
      <ReturnLink back={otherBack ?? `/dispatch?date=${date}`} />
      <PageHeader
        title="Plan the day"
        description={`${formatDateLong(date)}. Taviron proposes an assignment for each open load it can plan, checking hard rules first, and lists the loads that need your decision. Nothing is assigned until you approve it.`}
      />
      <form method="get" className="mb-5 rounded-panel border border-line/70 bg-card shadow-card px-4 py-3" aria-label="Plan settings">
        {otherBack && <input type="hidden" name="back" value={otherBack} />}
        <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
          <label className="text-sm">
            <span className="mb-1 block font-semibold text-ink">Day</span>
            <DateInput name="date" defaultValue={date} min={today} max={addDays(today, 14)} />
          </label>
          <fieldset className="text-sm">
            <legend className="mb-1 font-semibold text-ink">Planning mode</legend>
            {/* Each mode reloads the plan for the chosen day with that preset's priorities. */}
            <div className="inline-flex flex-wrap gap-1 rounded-xl border border-line bg-surface p-1">
              {Object.entries(PRESETS).map(([key, p]) => (
                <button key={key} name="preset" value={key} aria-pressed={preset === key}
                  className={`h-8 rounded px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand ${preset === key ? "bg-strong text-white" : "text-muted hover:bg-card hover:text-ink"}`}>
                  {p.label}
                </button>
              ))}
            </div>
          </fieldset>
          {/* Changing the day keeps the current preset or custom priorities. */}
          <button name="preset" value={preset ?? ""} className="h-10 rounded-xl bg-brand px-4 text-sm font-semibold text-white hover:bg-brand-dark focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
            Show plan
          </button>
        </div>
        <details className="mt-3 border-t border-line pt-3" open={preset === null}>
          <summary className="cursor-pointer text-sm font-semibold text-ink">Adjust priorities{preset === null ? " · custom" : ""}</summary>
          <p className="mt-1 text-xs text-muted">0 = ignore, 5 = most important. Priorities rank feasible options only: safety, legal, qualification, capacity and maintenance rules always come first.</p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
            {PRIORITY_KEYS.map((k) => (
              <label key={k} className="text-sm">
                <span className="flex justify-between font-medium text-ink">{PRIORITY_LABELS[k]} <span className="tabular text-muted">{priorities[k]}</span></span>
                <input type="range" name={k} min={0} max={5} step={1} defaultValue={priorities[k]} className="mt-1 w-full accent-brand" />
              </label>
            ))}
          </div>
          <button className="mt-3 h-10 rounded-xl bg-brand px-4 text-sm font-semibold text-white hover:bg-brand-dark">
            <Sparkles className="mr-1.5 inline size-4" aria-hidden />Plan with these priorities
          </button>
        </details>
      </form>
      {dateReplaced && (
        <p role="status" className="mb-4 rounded-xl border border-line bg-surface px-3 py-2 text-sm text-ink">
          Plans cover today through 14 days ahead, so this shows {formatDateLong(date)} instead of the day in the link.
        </p>
      )}
      {"error" in plan ? (
        <p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">{plan.error}</p>
      ) : (
        <OptimizationPlanner
          key={`${date}|${JSON.stringify(priorities)}`}
          date={date}
          timezone={timezone}
          loads={plan.input.loads}
          held={plan.input.held ?? []}
          hoursLink={can(access, "fleet.view")}
          approvers={can(access, "dispatch.edit") ? undefined : rolesPhrase(await rolesWith("dispatch.edit"))}
          // Money only with billing access (walkthrough D11): the server did not estimate it otherwise.
          revenueCents={plan.input.revenueHidden ? null : plan.input.revenueCents}
          result={plan.result}
          canEdit={can(access, "dispatch.edit")}
          ai={ai}
          explanations={plan.explanations}
          unavailable={plan.unavailable}
          upcoming={upcoming}
          preset={preset}
          priorities={{ ...priorities }}
        />
      )}
      <div className="mt-5"><TripTimesForDay jobs={jobs} trips={trips} /></div>
    </>
  );
}

/** The day's open loads grouped by order, with each order's delivery hours and its learned trip times. */
async function dayJobs(loads: SmartLoad[]) {
  const byOrder = new Map<string, DayJob>();
  for (const l of loads) {
    const j = byOrder.get(l.order_id);
    if (j) j.loads += 1;
    else byOrder.set(l.order_id, { orderId: l.order_id, orderNumber: l.order_number, customerName: l.customer_name, site: l.site, loads: 1, windowStart: null, windowEnd: null });
  }
  const ids = [...byOrder.keys()];
  if (!ids.length) return { jobs: [] as DayJob[], trips: {} };
  const [trips, windows] = await Promise.all([
    tripEstimates(ids),
    (await createClient()).from("orders").select("id, window_start, window_end").in("id", ids),
  ]);
  for (const w of (windows.data ?? []) as Array<{ id: string; window_start: string | null; window_end: string | null }>) {
    const j = byOrder.get(w.id);
    if (j) { j.windowStart = w.window_start; j.windowEnd = w.window_end; }
  }
  return { jobs: [...byOrder.values()], trips };
}
