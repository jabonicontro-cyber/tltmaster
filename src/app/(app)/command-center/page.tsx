import { isAccountantOnly } from "@/lib/permissions";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft, CheckCircle2, ListChecks, Plus, Route, Siren, Truck, UserCheck } from "lucide-react";
import { StatTile } from "@/components/ui/stat-tile";
import { ExceptionCard } from "@/components/command-center/exception-card";
import { LiveOutlook } from "@/components/command-center/live-outlook";
import { AttentionGlance, type AttentionKindRow } from "@/components/command-center/attention-glance";
import { MetricGrid } from "@/components/command-center/metric-grid";
import { RefreshButton } from "@/components/command-center/refresh-button";
import { SalesSection } from "@/components/command-center/sales-section";
import { SpeedSection } from "@/components/command-center/speed-section";
import { WeatherStrip } from "@/components/command-center/weather-strip";
import { loadSiteWeather } from "@/server/weather";
import { SectionLayout, type Section, type SectionId } from "@/components/command-center/section-layout";
import { Badge } from "@/components/ui/badge";
import { ButtonLink, buttonClasses } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { supportOverdue } from "@/server/data/support";
import { greeting } from "@/lib/people/greeting";
import { shownName } from "@/server/data/profile";
import { Pagination } from "@/components/ui/pagination";
import { EmptyState, ErrorState, Notice } from "@/components/ui/states";
import { EXCEPTION_KINDS, KIND_LABELS, KIND_OWNERS, PRIORITY_RULES, exceptionAction, exceptionTitle, metricCards, type CommandSummary, type ExceptionKind, type MetricCard } from "@/lib/command-center/rules";
import { urgentSummary } from "@/lib/command-center/urgent";
import { cn } from "@/lib/cn";
import { addDays, formatDate, formatDateTime, isIsoDate } from "@/lib/dates";
import { formatTime } from "@/lib/orders/schedule";
import { fuelToCheckRow, tankCheckDueRow } from "@/lib/fuel/yard";
import { yardFuelOpenChecks, yardTanksDue } from "@/server/data/yard-fuel";
import { can, canConfirmPrices, canCreateOrders, canSeeCosts, type Permission } from "@/lib/permissions";
import { costIncreaseRow } from "@/lib/costs/command-center";
import { ordersBelowMarkup } from "@/server/data/costs";
import { pendingPriceChecks } from "@/server/data/orders";
import { priceCheckRow } from "@/lib/orders/price-check";
import { standingConfirmRow } from "@/lib/orders/standing-jobs";
import { standingDraftsToConfirm } from "@/server/data/standing-jobs";
import { closeOutRow } from "@/lib/close-out";
import { loadCloseOutGlance, runCloseOutReminder } from "@/server/data/close-out";
import { PrepareStandingJobs } from "@/components/orders/prepare-standing-jobs";
import { timeOffWaitingRow } from "@/lib/time-off-waiting";
import { timeOffWaitingForMe } from "@/server/data/time-off-waiting";
import { requireAccess } from "@/server/auth";
import { runLateCheck } from "@/server/data/trip-times";
import { appModeLanding, isAppMode } from "@/server/app-mode";
import { getModulesOff } from "@/server/modules";
import { permissionModuleOn } from "@/lib/modules";
import { ACTIVITY_PAGE_SIZE, QUEUE_PAGE_SIZE, loadActivity, loadAssigneeOptions, loadLayout, loadOverview, type Loaded, type QueuePage } from "@/server/data/command-center";
import { listCustomerOptions } from "@/server/data/customers";
import { loadQuoteDashboard } from "@/server/data/dashboard";
import { loadDriverHome } from "@/server/data/driver";
import { fleetOverview } from "@/server/data/fleet";
import { listLeaks } from "@/server/data/leaks";
import { formatCents } from "@/lib/money";
import { heldTotal, missedTotal } from "@/lib/billing/leaks";
import { loadMoneyOwed } from "@/server/data/invoices";
import { remindersReadyCount } from "@/server/data/cash";
import { GettingStarted } from "@/components/getting-started/getting-started";
import { MoneyOwedTile } from "@/components/command-center/money-owed-tile";
import { getUserNames } from "@/server/data/quotes";
import { businessToday, getSettings } from "@/server/data/settings";
import { loadOutlook } from "@/server/data/live";
import { loadSpeed } from "@/server/data/speed";
import { outlookTotals } from "@/lib/live/outlook";
import { driverReadyCaption } from "@/lib/fleet/readiness";
import { getSay } from "@/server/industry";

export const metadata = { title: "Command Center" };

type Search = { kind?: string; mine?: string; hidden?: string; page?: string; activity?: string; from?: string; to?: string; customer?: string; welcome?: string; all?: string; view?: string };

/** Drill-in views (owner 2026-10-28): the overview shows each area at a glance; these open one area in full. */
const VIEWS = { week: "Next 7 days", sales: "Sales and quotes", activity: "Recent activity" } as const;
type View = keyof typeof VIEWS;

/** Permissions that give a person operational responsibilities shown here (the database checks them again). */
const OPERATIONS: Permission[] = ["dispatch.view", "tickets.view", "billing.view", "fleet.view", "field_reports.view", "orders.view"];
const OFFICE: Permission[] = [...OPERATIONS, "quotes.view"];

const positive = (v: string | undefined, max = 500) => {
  const n = Number.parseInt(v ?? "1", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 1;
};

function activityHref(e: { entity_type: string; entity_id: string | null }) {
  if (!e.entity_id) return null;
  switch (e.entity_type) {
    case "order": return `/orders/${e.entity_id}`;
    case "quote": return `/quotes/${e.entity_id}`;
    case "customer": return `/customers/${e.entity_id}`;
    case "truck": return `/fleet/trucks/${e.entity_id}`;
    case "trailer": return `/fleet/trailers/${e.entity_id}`;
    case "driver": return `/fleet/drivers/${e.entity_id}`;
    default: return null;
  }
}

export default async function CommandCenterPage({ searchParams }: { searchParams: Promise<Search> }) {
  const [say, access] = await Promise.all([getSay(), requireAccess()]);
  const has = (p: Permission) => can(access, p);
  // The Taviron store app (APP1) has no Command Center: each person lands on their app home (My Day, My jobs or Today).
  if (await isAppMode()) redirect(await appModeLanding(access.permissions));
  // People whose only responsibility is driving start on their own day.
  if (has("driver.portal") && !OFFICE.some(has)) redirect("/driver");
  // An outside accountant (B134) starts on the accountant view.
  if (isAccountantOnly(access.permissions)) redirect("/accountant");
  const sp = await searchParams;
  const ops = OPERATIONS.some(has);
  // Workflow modules (MOD1): an area the company switched off shows nothing here (its permission stays as it is).
  const off = await getModulesOff();
  const uses = (p: Permission) => has(p) && permissionModuleOn(p, off);
  const kind = sp.kind && (EXCEPTION_KINDS as readonly string[]).includes(sp.kind) ? (sp.kind as ExceptionKind) : undefined;
  const mine = sp.mine === "1";
  const hidden = sp.hidden === "1";
  const page = positive(sp.page);
  const activityPage = positive(sp.activity, 20);
  // At a glance first (owner 2026-10-28): the overview summarises every area; a kind, "Assigned to me", "Hidden",
  // a later page or "all" opens the full queue, and ?view= opens the week, sales or activity in full.
  const view: View | undefined = sp.view && sp.view in VIEWS ? (sp.view as View) : undefined;
  const queueDrill = !view && (Boolean(kind || mine || hidden) || page > 1 || sp.all === "1");
  const overview = !view && !queueDrill;
  const GLANCE_ACTIVITY = 5;
  const canAssign = has("exceptions.assign");
  const [{ today, timezone }, settings] = await Promise.all([businessToday(), getSettings()]);
  const from = sp.from && isIsoDate(sp.from) ? sp.from : addDays(today, -30);
  const to = sp.to && isIsoDate(sp.to) ? sp.to : today;
  const customer = sp.customer && /^[0-9a-f-]{36}$/i.test(sp.customer) ? sp.customer : undefined;

  const none = Promise.resolve(null);
  // The greeting's name, started now so it is ready with the figures below (it was read only after them).
  const shownNameP = shownName(access);
  // Taviron Live: the next 7 days for people who see dispatch; estimated value only for people who see billing.
  const outlookP = uses("dispatch.view") ? loadOutlook(today, uses("billing.view")).then((d) => ({ ok: true as const, data: d }), () => ({ ok: false as const })) : none;
  const speedCan = { dispatch: uses("dispatch.view"), tickets: uses("tickets.view") };
  // "Price to check" (financial review M1): typed prices the office confirms. Listed here from the orders themselves
  // (the database queue has no such kind), only for people who confirm prices; nothing shown if it cannot be read.
  const priceChecksP = ops && canConfirmPrices(access) && !off.includes("orders") ? pendingPriceChecks() : Promise.resolve(null);
  // Time off waiting for this person's decision (O1): an app-level row in the queue for time_off.approve holders (the
  // database-built queue has no such kind); nothing shown if it cannot be read, or while Time Off is switched off.
  const timeOffP = ops && !off.includes("time_off") ? timeOffWaitingForMe(access).catch(() => null) : Promise.resolve(null);
  // Open orders below the markup after a cost increase (FIN1): an app-level row for people with Costs and profit only
  // (the database refuses everyone else); nothing shown if it cannot be read, or while Orders is switched off.
  const costsP = ops && canSeeCosts(access) && !off.includes("orders") ? ordersBelowMarkup(access, 1).then((r) => (r.state === "ok" ? r.data : null)).catch(() => null) : Promise.resolve(null);
  // "Fuel to check" (FUEL3): yard tank readings off the records by more than the threshold, Costs and profit only.
  const fuelCheckP = ops && canSeeCosts(access) ? yardFuelOpenChecks(access).catch(() => null) : Promise.resolve(null);
  // Yard tanks not read for 7 days (FUEL3 Q10): a quiet reminder for fleet.edit or Costs and profit holders.
  const tanksDueP = ops ? yardTanksDue(access).catch(() => null) : Promise.resolve(null);
  // "Standing jobs to confirm" (RO1): drafts prepared from standing jobs, for people who can create orders while Orders
  // is on; an app-level row like the two above. Nothing shown if it cannot be read (before the update).
  const standingOn = canCreateOrders(access) && !off.includes("orders");
  const standingP = ops && standingOn ? standingDraftsToConfirm().catch(() => null) : Promise.resolve(null);
  // "Payment reminders ready" (CASH1): reminder drafts the office can send, for people who send them; nothing shown if
  // it cannot be read (before the update) or nothing is ready.
  const remindersP = uses("billing.manage") ? remindersReadyCount() : Promise.resolve(null);
  // "Close today" (EOD1): from the company's set hour, while a base of this person is not closed today; for dispatch or
  // ticket review. Opening the page also runs the owners' reminder check (the daily jobs run once a day). An app-level
  // row like the ones above; nothing shown if it cannot be read (before the update).
  const closeOutP = ops && (has("dispatch.edit") || has("tickets.review")) ? runCloseOutReminder().then(() => loadCloseOutGlance()) : Promise.resolve(null);
  // Running-late notes (CYC1): the throttled check runs while dispatch uses the app; its notes appear in Alerts.
  const lateCheckP = has("dispatch.view") ? runLateCheck().catch(() => undefined) : Promise.resolve();
  const [attention, activity, people, names, layout, quotes, customers, fleet, driver, outlook, speed, weather, leaks, support, money] = await Promise.all([
    ops ? loadOverview({ kind, mine, page, hidden, mineLimit: 5 }) : Promise.resolve(null),
    loadActivity(access, activityPage),
    canAssign ? loadAssigneeOptions() : Promise.resolve([]),
    getUserNames(),
    loadLayout(),
    uses("quotes.view") ? loadQuoteDashboard({ from, to, customer }, today, settings.quote_followup_days).catch(() => null) : none,
    uses("quotes.view") ? listCustomerOptions() : Promise.resolve([]),
    has("fleet.view") ? fleetOverview().catch(() => null) : none,
    has("driver.portal") ? loadDriverHome() : none,
    outlookP,
    speedCan.dispatch || speedCan.tickets ? loadSpeed(timezone, speedCan).catch(() => null) : none,
    // Weather at job sites with loads (B92), for dispatch; a demo reads a sample forecast (DEMO_TENANTS §2).
    uses("dispatch.view") ? loadSiteWeather(today, Boolean(access.isDemo)).catch(() => null) : none,
    // Revenue check (B110): open findings for people who see billing; nothing shown if it cannot be loaded.
    uses("billing.view") ? listLeaks().catch(() => null) : none,
    // Support cases past the company's first-reply target (B138); off until the company sets a target.
    uses("customers.view") && !off.includes("support") ? supportOverdue() : none,
    // Money owed (owner first): open receivables from issued invoices, for people who see billing; the same records and
    // rules as Billing → Invoices. installed false before the invoicing update; null when it cannot be read.
    uses("billing.view") ? loadMoneyOwed(today) : none,
  ]);
  const summary: Loaded<CommandSummary> | null = attention?.summary ?? null;
  const queue: Loaded<QueuePage> | null = attention?.queue ?? null;
  const mineTop: Loaded<QueuePage> | null = attention?.mineTop ?? null;
  const now = new Date();
  const todayDay = outlook?.ok ? outlook.data.days.find((d) => d.date === today) ?? null : null;

  // The URL of exactly this view: records opened from here return to it.
  const href = (p: { kind?: ExceptionKind; mine?: boolean; hidden?: boolean; page?: number; activity?: number }, anchor = "#attention") => {
    const q = new URLSearchParams();
    if (p.kind) q.set("kind", p.kind);
    if (p.mine) q.set("mine", "1");
    if (p.hidden) q.set("hidden", "1");
    if (p.page && p.page > 1) q.set("page", String(p.page));
    if (p.activity && p.activity > 1) q.set("activity", String(p.activity));
    if (sp.from) q.set("from", from);
    if (sp.to) q.set("to", to);
    if (customer) q.set("customer", customer);
    const s = q.toString();
    return `/command-center${s ? `?${s}` : ""}${anchor}`;
  };
  const back = href({ kind, mine, hidden, page });
  const cardCan = { ticketsEdit: uses("tickets.edit"), dispatch: uses("dispatch.view"), assign: canAssign };
  const s = summary?.ok ? summary.data : null;
  // Tiles in the pinned strip: three always, Loads today with dispatch, Money owed with billing.
  const tileCount = 3 + (todayDay ? 1 : 0) + (uses("billing.view") ? 1 : 0);
  const linkedDriver = driver?.ok ? driver.data : null;

  // ---------------------------------------------------------------------------
  // Sections
  // ---------------------------------------------------------------------------
  const sections: Section[] = [];

  // What is coming: the next 7 days, first for everyone who dispatches.
  if (outlook) {
    const t = outlook.ok ? outlookTotals(outlook.data.days) : null;
    sections.push({
      id: "outlook",
      title: "Next 7 days",
      place: "full",
      collapsedSummary: t ? `${t.loads} loads · ${t.unassigned} without a truck${t.conflicts ? ` · ${t.conflicts} conflicts` : ""}` : "Could not be loaded",
      content: outlook.ok ? (
        <LiveOutlook outlook={outlook.data} today={today} compact={overview} moreHref="/command-center?view=week" />
      ) : (
        <ErrorState title="The next 7 days could not be loaded" description="No figures are shown rather than guessed. Open Dispatch directly or try again." action={<Link href={back} className={buttonClasses("secondary")}>Try again</Link>} />
      ),
    });
  }

  // Your work: what is assigned to you, and your own loads when you also drive.
  if (ops || linkedDriver) {
    const myItems = mineTop?.ok ? mineTop.data : null;
    const myLoads = linkedDriver?.assignments.filter((a) => a.load.date === today) ?? [];
    sections.push({
      id: "my_work",
      title: "Your work",
      place: "rail",
      collapsedSummary: [myItems?.total ? `${myItems.total} assigned to you` : null, linkedDriver ? `${myLoads.length} of your loads today` : null].filter(Boolean).join(" · ") || undefined,
      content: (
        <div className="flex flex-col gap-4 [&>*:last-child]:flex-1">
          {ops && (
            <Card>
              <CardHeader title="Assigned to you" />
              {!myItems ? (
                <div className="p-4"><ErrorState title="Your items could not be loaded" description="This does not mean nothing is assigned to you. Try again in a moment." /></div>
              ) : myItems.items.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted sm:px-6">Nothing is assigned to you right now.</p>
              ) : (
                <>
                  {/* One line each at a glance; the full cards (with assign and hide) open from "All assigned to you". */}
                  <ul className="divide-y divide-line/70 border-t border-line/70" aria-label="Assigned to you">
                    {myItems.items.slice(0, 3).map((item) => {
                      const action = exceptionAction(item, cardCan);
                      return (
                        <li key={item.exception_key} aria-label={say(exceptionTitle(item))}>
                          <Link href={action.href} className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-ink/[0.03] sm:px-6">
                            <span className={cn("size-2 shrink-0 rounded-full", item.priority === 1 ? "bg-critical" : "bg-amber-500")} aria-hidden />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium text-ink">{say(exceptionTitle(item))}</span>
                              <span className="block truncate text-xs text-muted">{say(KIND_LABELS[item.kind])}{item.customer_name ? ` · ${item.customer_name}` : ""}</span>
                            </span>
                            <span className="shrink-0 text-xs font-semibold text-brand-fg">{action.label}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="border-t border-line/70 px-5 py-3 text-sm sm:px-6"><Link href={href({ mine: true })} className="font-semibold text-brand-fg underline-offset-2 hover:underline">{myItems.total > 1 ? `All ${myItems.total} assigned to you` : "Open it in the queue"}</Link></p>
                </>
              )}
            </Card>
          )}
          {/* Someone who may drive (Dispatcher who also drives) but has no driver record here: say so plainly and how to
              add one, instead of an empty or missing card (dispatcher walkthrough 2026-11-29). */}
          {driver && !driver.ok && driver.notLinked && (access.preview === "multi" || access.role !== "owner") && (
            <Card>
              <CardHeader title="Your loads today" />
              <div className="space-y-2 px-5 py-4 text-sm sm:px-6" data-testid="no-driver-record">
                <p className="font-semibold text-ink">You have no driver record in {access.companyName ?? "this company"}, so no loads can be assigned to you or shown here.</p>
                <p className="text-muted">To drive here, someone who can edit the fleet adds you in Fleet, Drivers (Add a driver) and chooses your sign-in as the driver&apos;s linked user account. Then your loads appear here and in My Day.</p>
                {has("fleet.edit") && <ButtonLink href="/fleet/drivers/new" size="sm" variant="secondary">Add a driver</ButtonLink>}
              </div>
            </Card>
          )}
          {linkedDriver && (
            <Card>
              <CardHeader
                title="Your loads today"
                description={say("Because your account is linked to a driver record. Tickets and reports go through My Day.")}
                actions={<ButtonLink href="/driver" size="sm" variant="secondary" icon={<Route className="size-4" />}>Open My Day</ButtonLink>}
              />
              {myLoads.length === 0 ? (
                <p className="px-5 py-6 text-sm text-muted sm:px-6">No loads assigned to you today.</p>
              ) : (
                <ul className="divide-y divide-line" aria-label="Your loads today">
                  {myLoads.map((a) => (
                    <li key={a.assignment_id} className="px-5 py-3 text-sm sm:px-6">
                      <p className="font-semibold">{formatTime(a.load.start_time)} – {formatTime(a.load.end_time)} · {a.order.number} load {a.load.number}</p>
                      <p className="text-muted">{a.order.customer_name} · {a.site.label || a.site.line1} · Truck {a.truck ?? "–"}{a.trailer ? ` + ${a.trailer}` : ""}</p>
                      {a.tickets.length === 0 && a.can_submit_ticket && <Link href={`/driver/assignments/${a.assignment_id}/ticket`} className="font-semibold text-brand-fg hover:underline">{say("Send the ticket")}</Link>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}
        </div>
      ),
    });
  }

  if (ops) {
    const priceRow = priceCheckRow(await priceChecksP);
    const timeOffRow = timeOffWaitingRow((await timeOffP) ?? []);
    const costRow = costIncreaseRow(await costsP);
    const fuelRow = fuelToCheckRow(await fuelCheckP);
    const tanksDueRow = tankCheckDueRow(await tanksDueP);
    const standingRow = standingConfirmRow(await standingP);
    const closeRow = closeOutRow(await closeOutP);
    await lateCheckP;
    const appRows = [closeRow, standingRow, priceRow, costRow, fuelRow, tanksDueRow, timeOffRow].filter((r): r is AttentionKindRow => Boolean(r));
    const kindRows: AttentionKindRow[] = s
      ? EXCEPTION_KINDS.filter((k) => (s.by_kind[k] ?? 0) > 0)
          .map((k): AttentionKindRow => {
            const ex = queue?.ok ? queue.data.items.find((i) => i.kind === k) : undefined;
            return { kind: k, label: say(KIND_LABELS[k]), count: s.by_kind[k] ?? 0, urgent: s.urgent_by_kind?.[k] ?? 0, owner: say(KIND_OWNERS[k]), example: ex ? say(exceptionTitle(ex)) : undefined, href: href({ kind: k }) };
          })
          .sort((a, b) => b.urgent - a.urgent || b.count - a.count)
          .concat(appRows)
      : [];
    const urgentItems = queue?.ok ? queue.data.items.filter((i) => i.priority === 1).slice(0, 2) : [];
    const visibleKinds = s ? EXCEPTION_KINDS.filter((k) => (s.by_kind[k] ?? 0) > 0 || kind === k) : [];
    sections.push({
      id: "attention",
      title: "Attention queue",
      place: "main",
      collapsedSummary: s ? `${s.exceptions.total} open · ${s.exceptions.urgent} urgent` : "Could not be loaded",
      content: queueDrill ? (
        <Card>
          <CardHeader description="One item per underlying problem, most urgent and oldest first. An item leaves the queue only when its record is fixed in its own module." />
          <nav aria-label="Filter the queue" className="flex flex-wrap gap-2 border-b border-line/70 px-5 py-3 sm:px-6">
            <Chip href={href({})} active={!kind && !mine && !hidden} label="All" count={queue?.ok && !kind && !mine && !hidden ? queue.data.total : s ? s.exceptions.total - (s.exceptions.hidden ?? 0) : undefined} />
            {visibleKinds.map((k) => (
              <Chip key={k} href={href({ kind: k })} active={kind === k && !mine && !hidden} label={say(KIND_LABELS[k])} count={s?.by_kind[k] ?? 0} />
            ))}
            {appRows.map((r) => <Chip key={r.kind} href={r.href} active={false} label={r.kind === "time_off" ? "Time off waiting for you" : r.label} count={r.count} />)}
            {s && s.exceptions.mine > 0 && <Chip href={href({ mine: true })} active={mine && !hidden} label="Assigned to me" count={s.exceptions.mine} />}
            {s && (s.exceptions.hidden ?? 0) > 0 && <Chip href={href({ hidden: true })} active={hidden} label="Hidden by you" count={s.exceptions.hidden} />}
          </nav>
          <details className="border-b border-line/70 px-5 py-2.5 text-sm sm:px-6">
            <summary className="cursor-pointer font-semibold text-muted">How priority is decided</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
              {PRIORITY_RULES.map((r) => <li key={r}>{r}</li>)}
              <li>Within a priority, the oldest problem comes first. Age is shown only when it is known from the record.</li>
              <li>Hiding an item only removes it from your own view for a while; urgent items cannot be hidden.</li>
            </ul>
          </details>
          {!queue?.ok ? (
            <div className="p-4 sm:p-5">
              <ErrorState title="The attention queue could not be loaded" description="This does not mean nothing needs attention. Open the modules directly or try again." action={<Link href={back} className={buttonClasses("secondary")}>Try again</Link>} />
            </div>
          ) : queue.data.items.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className="size-6" />}
              title={hidden ? "Nothing hidden" : kind || mine ? "Nothing in this view" : "Nothing needs attention"}
              description={
                hidden ? "Items you hide come back here until they reappear in the queue."
                : kind || mine ? "Choose “All” to see every open item."
                : say(`No open items you can see${queue.data.hidden ? ` (${queue.data.hidden} hidden by you)` : ""}. Checked: urgent orders, loads today without a truck, assignment problems, missing tickets, tickets to review, billing blocks, equipment out of service and driver reports.`)
              }
            />
          ) : (
            <>
              {hidden && <p className="border-b border-line bg-surface px-5 py-2 text-sm sm:px-6">These are still open for everyone else. They return to your queue when the time runs out.</p>}
              <ul className="grid grid-cols-1 gap-4 bg-surface/60 p-4 sm:grid-cols-2 sm:p-5" aria-label="Attention items">
                {queue.data.items.map((item) => (
                  <ExceptionCard key={item.exception_key} item={item} can={cardCan} people={people} timezone={timezone} now={now} back={back} say={say} />
                ))}
              </ul>
              <Pagination page={page} pageSize={QUEUE_PAGE_SIZE} total={queue.data.total} hrefFor={(p) => href({ kind, mine, hidden, page: p })} />
            </>
          )}
        </Card>
      ) : (
        !s || !queue?.ok ? (
          <ErrorState title="The attention queue could not be loaded" description="This does not mean nothing needs attention. Open the modules directly or try again." action={<Link href={back} className={buttonClasses("secondary")}>Try again</Link>} />
        ) : s.exceptions.total - (s.exceptions.hidden ?? 0) === 0 && appRows.length === 0 ? (
          <Card>
            <EmptyState icon={<CheckCircle2 className="size-6" />} title="Nothing needs attention" description={say("Checked: urgent orders, loads today without a truck, assignment problems, missing tickets, tickets to review, billing blocks, equipment out of service and driver reports.")} />
          </Card>
        ) : (
          <Card>
            {/* Urgent items stay as full cards so they can be acted on here; everything else is one row per kind. */}
            {urgentItems.length > 0 && (
              <ul className={cn("grid grid-cols-1 gap-4 border-b border-line/70 bg-surface/60 p-4 sm:p-5", urgentItems.length > 1 && "sm:grid-cols-2")} aria-label="Attention items">
                {urgentItems.map((item) => (
                  <ExceptionCard key={item.exception_key} item={item} can={cardCan} people={people} timezone={timezone} now={now} back={back} say={say} />
                ))}
              </ul>
            )}
            <AttentionGlance rows={kindRows} />
            <p className="flex flex-wrap items-center gap-x-3 border-t border-line/70 px-5 py-3 text-sm sm:px-6">
              <Link href="/command-center?all=1#attention" className="font-semibold text-brand-fg underline-offset-2 hover:underline">Open the full queue</Link>
              <span className="text-muted">{queue.data.total} open · most urgent and oldest first</span>
            </p>
          </Card>
        )
      ),
    });

    const cards: MetricCard[] = s ? metricCards(s).map((c) => ({ ...c, label: say(c.label), sub: say(c.sub) })) : [];
    if (fleet) {
      // The shared driver rule (src/lib/fleet/readiness.ts): own drivers only; hired-truck drivers are a figure apart.
      const d = fleet.drivers.today;
      cards.push({
        key: "drivers_ready",
        label: "Drivers ready today",
        value: d.ready,
        sub: `of ${d.total} · ${driverReadyCaption(d, fleet.drivers.timeOffChecked)}${d.hired.total ? ` · hired trucks: ${d.hired.ready} of ${d.hired.total} ready` : ""}`,
        href: "/fleet/drivers",
        tone: d.ready < d.total ? "warn" : "default",
      });
    }
    if (leaks) {
      const missed = missedTotal(leaks);
      const held = heldTotal(leaks);
      cards.push({
        key: "revenue_check",
        label: "Revenue to check",
        value: leaks.length,
        sub: !leaks.length ? "Nothing slipping through" : missed > 0 ? `${formatCents(missed)} possibly missed (estimated)` : `${formatCents(held)} of billing held up (estimated)`,
        href: "/billing/leaks",
        tone: missed > 0 ? "warn" : "default",
      });
    }
    // Overdue but never sent (BL1): the office's next step is on the invoices list.
    if (money?.neverSent) {
      cards.push({
        key: "never_sent",
        label: "Overdue, never sent",
        value: money.neverSent,
        sub: "Invoices the customer may never have received: send now or mark as sent",
        href: "/billing/invoices?view=never_sent",
        tone: "warn",
      });
    }
    const remindersReady = await remindersP;
    if (remindersReady) {
      cards.push({
        key: "payment_reminders",
        label: "Payment reminders ready",
        value: remindersReady,
        sub: "Prepared for unpaid invoices: review and send them",
        href: "/billing/cash#reminders",
        tone: "default",
      });
    }
    sections.push({
      id: "operations",
      title: "Operations today",
      // Under the queue, two rows across (owner 2026-10-28): every figure in view without a long column beside it.
      place: "main",
      content: summary?.ok ? (
        <MetricGrid cards={cards} columns={2} />
      ) : (
        <ErrorState title="The overview could not be loaded" description="No figures are shown rather than guessed. Try again in a moment." action={<Link href={back} className={buttonClasses("secondary")}>Try again</Link>} />
      ),
    });
  }

  // B86: speed measured from recorded actions, for roles that see dispatch or tickets.
  if (speedCan.dispatch || speedCan.tickets) {
    sections.push({
      id: "speed",
      title: "Speed",
      place: "rail",
      content: speed ? <SpeedSection speed={speed} say={say} /> : <ErrorState title="Speed figures could not be loaded" description="No figures are shown rather than guessed. Try again in a moment." />,
    });
  }

  if (uses("quotes.view")) {
    sections.push({
      id: "sales",
      title: "Sales and quotes",
      place: "full",
      content: quotes ? (
        <SalesSection quotes={quotes} from={from} to={to} customer={customer} customers={customers} followupDays={settings.quote_followup_days} today={today} resetHref="/command-center?view=sales" compact={overview} moreHref="/command-center?view=sales" />
      ) : (
        <ErrorState title="Quote figures could not be loaded" description="Open Quotes directly or try again." />
      ),
    });
  }

  sections.push({
    id: "activity",
    title: "Recent activity",
    place: "full",
    content: (
      <Card>
        <CardHeader title="What changed" description={has("audit.view") ? "Everything recorded in this company's audit log." : say("Orders, quotes, dispatch, tickets and fleet, as your role allows.")} />
        {!activity.ok ? (
          <div className="p-4"><ErrorState title="Activity could not be loaded" /></div>
        ) : activity.data.rows.length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted sm:px-6">No activity yet.</p>
        ) : (
          <>
            <ul className="divide-y divide-line" aria-label="Recent activity">
              {(view === "activity" ? activity.data.rows : activity.data.rows.slice(0, GLANCE_ACTIVITY)).map((a) => {
                const link = activityHref(a);
                return (
                  <li key={a.id} className="px-5 py-2.5 text-sm sm:px-6">
                    {link ? <Link href={link} className="break-words hover:underline">{a.summary}</Link> : <span className="break-words">{a.summary}</span>}
                    <div className="text-xs text-muted">{formatDateTime(a.occurred_at, timezone)} · {a.actor_id ? names[a.actor_id] ?? "Former user" : "System"}</div>
                  </li>
                );
              })}
            </ul>
            {view !== "activity" ? (
              activity.data.rows.length > GLANCE_ACTIVITY || activity.data.hasMore ? (
                <p className="border-t border-line/70 px-5 py-3 text-sm sm:px-6"><Link href="/command-center?view=activity" className="font-semibold text-brand-fg underline-offset-2 hover:underline">All activity</Link></p>
              ) : null
            ) : (<>
            <div className="flex justify-between gap-2 px-5 py-3 sm:px-6">
              {activityPage > 1 ? <Link href={`/command-center?view=activity${activityPage > 2 ? `&activity=${activityPage - 1}` : ""}`} className={buttonClasses("secondary", "sm")}>Newer</Link> : <span />}
              {activity.data.hasMore && <Link href={`/command-center?view=activity&activity=${activityPage + 1}`} className={buttonClasses("secondary", "sm")}>Older</Link>}
            </div>
            <p className="px-5 pb-3 text-xs text-muted sm:px-6">{ACTIVITY_PAGE_SIZE} per page.</p>
            </>)}
          </>
        )}
      </Card>
    ),
  });

  return (
    <>
      {/* Standing jobs (RO1): next week's drafts are prepared when someone who can create orders opens this page on or after the company's day. */}
      {standingOn && <PrepareStandingJobs />}
      <p className="mb-0.5 text-[15px] font-medium text-muted" data-testid="greeting">{greeting(await shownNameP)}</p>
      <PageHeader
        title="Command Center"
        description={`Today is ${formatDate(today)}. What needs attention, what is yours, and where to fix it.`}
        actions={
          <>
            <RefreshButton />
            {/* The main button is the role's own main work (walkthrough 2026-11-29): the office checks tickets and bills
                (Billing), others who quote start a quote. A quote stays one click away for the office, as a secondary button. */}
            {access.role === "office" && uses("billing.view") ? (
              <>
                {uses("quotes.edit") && <ButtonLink href="/quotes/new" variant="secondary" icon={<Plus className="size-4" />}>New quote</ButtonLink>}
                <ButtonLink href="/billing">Open billing</ButtonLink>
              </>
            ) : (
              uses("quotes.edit") && <ButtonLink href="/quotes/new" icon={<Plus className="size-4" />}>New quote</ButtonLink>
            )}
          </>
        }
      />

      {/* Weather under the date (owner 2026-10-28): conditions now at the bases, alerts at today's delivery sites. */}
      {weather && <WeatherStrip weather={weather} today={today} timezone={timezone} />}

      {support && support.count > 0 && (
        <p role="alert" className="mb-5 rounded-panel border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          <span className="font-semibold">{support.count} support case{support.count === 1 ? "" : "s"} waiting longer than {support.targetHours} h for a first reply.</span>{" "}
          <Link href="/support?filter=open" className="font-semibold underline">Open Support</Link>
        </p>
      )}

      {/* First steps for owners, office staff and dispatchers (on the overview only, never in a drill-in view). */}
      {overview && <GettingStarted access={access} place="command-center" />}

      {sp.welcome === "1" && (
        <div className="mb-5">
          <Notice title={`${access.companyName ?? "Your company"} is ready`}>
            Next: check <Link href="/settings" className="font-semibold underline">Settings → Company</Link> (address, time zone, numbering), add your team in People, then add trucks and drivers in Fleet. Nothing from any other company was copied in.
          </Notice>
        </div>
      )}

      {/* Pinned status strip: not movable, not collapsible, urgent counts always visible. */}
      {ops &&
        (s ? (
          <section aria-label="Attention summary" className="mb-9">
            {/* Today at a glance (owner's references 2026-10-27): a figure per tile, each a way in. Urgent keeps the fixed
                critical red, never the brand. */}
            <div className={cn("grid grid-cols-2 gap-3 sm:gap-4", tileCount >= 5 ? "lg:grid-cols-3 2xl:grid-cols-5" : tileCount === 4 ? "lg:grid-cols-4" : "lg:grid-cols-3")}>
              <StatTile icon={<ListChecks />} tone="brand" label="Needs attention" value={s.exceptions.total} muted={s.exceptions.total === 0}>
                <p className="font-semibold text-ink">
                  {s.exceptions.total === 0 ? "Nothing needs attention" : s.exceptions.total === 1 ? "1 item needs attention" : `${s.exceptions.total} items need attention`}
                </p>
                {(s.exceptions.hidden ?? 0) > 0 && <Link href={href({ hidden: true })} className="text-muted underline-offset-2 hover:underline">{s.exceptions.hidden} hidden by you</Link>}
              </StatTile>
              <StatTile icon={<Siren />} tone={s.exceptions.urgent > 0 ? "critical" : "neutral"} label="Urgent" value={s.exceptions.urgent} muted={s.exceptions.urgent === 0}>
                {/* One urgent indicator: each urgent item counted once, under its own kind (no separate "urgent orders" label). */}
                {s.exceptions.urgent > 0 ? (() => {
                  const u = urgentSummary(s.urgent_by_kind);
                  if (!u || u.total !== s.exceptions.urgent) {
                    return <Link href={href({})} className="inline-flex h-[26px] items-center rounded-full bg-critical px-2.5 text-sm font-semibold text-white"><span className="pill-text">{s.exceptions.urgent} urgent</span></Link>;
                  }
                  return (
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="urgent-indicator">
                      <Link href={href(u.kind ? { kind: u.kind as ExceptionKind } : {})} className="inline-flex h-[26px] items-center rounded-full bg-critical px-2.5 text-sm font-semibold text-white"><span className="pill-text">{u.lead}</span></Link>
                      {u.parts.map((p, i) => (
                        <Link key={p.kind} href={href({ kind: p.kind as ExceptionKind })} className="text-sm font-semibold text-critical underline-offset-2 hover:underline">{i ? "· " : ""}{p.text}</Link>
                      ))}
                    </span>
                  );
                })() : <span className="text-muted">Nothing urgent</span>}
              </StatTile>
              <StatTile icon={<UserCheck />} tone={s.exceptions.mine > 0 ? "amber" : "neutral"} label="Assigned to you" value={s.exceptions.mine} muted={s.exceptions.mine === 0}>
                {s.exceptions.mine > 0 ? <Link href={href({ mine: true })} className="font-semibold text-brand-fg underline-offset-2 hover:underline">{s.exceptions.mine} assigned to you</Link> : <span className="text-muted">Nothing assigned to you</span>}
              </StatTile>
              {todayDay && (
                // Covered = every load not yet ended has a truck that can run today (owner 2026-11-09, WK1): a load on a
                // truck or trailer in the shop or out of service is not covered until it is moved.
                <StatTile icon={<Truck />} tone={todayDay.conflicts ? "critical" : todayDay.unassigned ? "amber" : "green"} label="Loads today" value={todayDay.loads} muted={todayDay.loads === 0}>
                  {todayDay.loads === 0 ? <span className="text-muted">Nothing planned today</span>
                    : todayDay.unassigned || todayDay.conflicts ? (
                      <Link href={`/dispatch?date=${today}`} className="flex flex-col font-semibold underline-offset-2 hover:underline" data-testid="loads-today-not-covered">
                        {todayDay.unassigned > 0 && <span className="text-amber-700">{todayDay.unassigned} still need{todayDay.unassigned === 1 ? "s" : ""} a truck</span>}
                        {todayDay.conflicts > 0 && <span className="text-critical">{todayDay.conflicts} on {todayDay.conflicts === 1 ? "a truck that cannot" : "trucks that cannot"} run</span>}
                      </Link>
                    )
                    : <span className="font-semibold text-green-700">All covered</span>}
                </StatTile>
              )}
              {uses("billing.view") && <MoneyOwedTile money={money} wide={tileCount % 2 === 1} />}
            </div>
            <p className="mt-3 px-1 text-xs text-muted">As of {formatDateTime(s.as_of, timezone)} · read live from the records</p>
          </section>
        ) : (
          <div className="mb-5">
            <ErrorState title="Priorities could not be loaded" description={say("This does not mean nothing needs attention. Open Dispatch, Delivery Tickets and Billing directly, or try again.")} action={<Link href={back} className={buttonClasses("secondary")}>Try again</Link>} />
          </div>
        ))}

      {!ops && !uses("quotes.view") && !linkedDriver ? (
        <EmptyState title="Nothing to coordinate for your role yet" description="Your role does not include orders, dispatch, tickets, billing, fleet or quotes. Use the menu for the modules you can open." />
      ) : (
        overview ? (
          <SectionLayout sections={sortSections(sections)} initial={layout} />
        ) : (
          <DrillIn title={queueDrill ? "Attention queue" : VIEWS[view!]} section={sections.find((x) => x.id === (queueDrill ? "attention" : view === "week" ? "outlook" : view))} />
        )
      )}
    </>
  );
}

/**
 * The default order (owner 2026-10-28: important information first): the attention queue with your work, today's
 * figures and speed beside it, then the week ahead, sales and activity. A saved order still wins.
 */
const DEFAULT_ORDER: SectionId[] = ["attention", "my_work", "operations", "speed", "outlook", "sales", "activity"];
function sortSections(list: Section[]) {
  return [...list].sort((a, b) => DEFAULT_ORDER.indexOf(a.id) - DEFAULT_ORDER.indexOf(b.id));
}

/** One area in full, opened from the overview; "Command Center" goes back to everything at a glance. */
function DrillIn({ title, section }: { title: string; section?: Section }) {
  return (
    <section aria-label={title} id={section?.id === "attention" ? "attention" : undefined}>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link href="/command-center" className="inline-flex items-center gap-1 text-sm font-semibold text-brand-fg underline-offset-2 hover:underline"><ArrowLeft className="size-4" aria-hidden />Command Center</Link>
        <h2 className="text-lg font-semibold tracking-[-0.01em] text-ink">{title}</h2>
      </div>
      {section ? section.content : <EmptyState title="Not available for your role" description="Go back to the Command Center for what your role covers." />}
    </section>
  );
}

function Chip({ href, active, label, count }: { href: string; active: boolean; label: string; count?: number }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn("inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium transition-colors", active ? "border-strong bg-strong text-white" : "border-line bg-card text-ink hover:border-strong/30")}
    >
      <span className="pill-text">{label}</span>
      {count !== undefined && <Badge tone={active ? "dark" : count > 0 ? "amber" : "gray"}>{count}</Badge>}
    </Link>
  );
}
