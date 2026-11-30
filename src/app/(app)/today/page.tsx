import Link from "next/link";
import { CalendarOff, ChevronRight, ClipboardCheck, MessageSquareWarning, Siren, TrendingUp, Truck, UserCheck, Wallet } from "lucide-react";
import { percentLabel } from "@/lib/costs/calc";
import type { ReactNode } from "react";
import { Freshness } from "@/components/companion/freshness";
import { RefreshButton } from "@/components/command-center/refresh-button";
import { daysLateLabel, dollars } from "@/components/command-center/money-owed-tile";
import { TimeOffDecision } from "@/components/app-mode/today-actions";
import { OfficeScan } from "@/components/tickets/office-scan";
import { WebsiteLink } from "@/components/app-mode/website-link";
import { StatTile, type StatTone } from "@/components/ui/stat-tile";
import { EmptyState, ErrorState } from "@/components/ui/states";
import type { MoneyOwed } from "@/lib/billing/invoices";
import { urgentSummary } from "@/lib/command-center/urgent";
import { cn } from "@/lib/cn";
import { formatDateLong } from "@/lib/dates";
import { driverReadyCaption } from "@/lib/fleet/readiness";
import { greeting } from "@/lib/people/greeting";
import { can } from "@/lib/permissions";
import { requireAccess } from "@/server/auth";
import { shownName } from "@/server/data/profile";
import { loadToday } from "@/server/data/today";
import { getSay } from "@/server/industry";
import { moduleIsOn } from "@/server/modules";

export const metadata = { title: "Today" };

/**
 * Today (APP1, owner 2026-11-27, decisions 6–8): the store app's home for owners, office staff and dispatchers. The
 * Command Center's own figures at a glance (src/server/data/today.ts uses its loaders), each only for people who see it
 * on the website; tapping one opens its list, read-only. A few quick actions (time off here, urgent orders and driver
 * reports in their lists) use the website's server actions; bigger work opens the full website.
 */
export default async function TodayPage() {
  const access = await requireAccess();
  const [t, say, name, dispatchOn] = await Promise.all([loadToday(access), getSay(), shownName(access), moduleIsOn("dispatch")]);
  // Scan ticket (SCAN2): people who enter tickets, while loads are dispatched (the scan matches a load).
  const scan = can(access, "tickets.edit") && dispatchOn;
  const s = t.summary?.ok ? t.summary.data : null;
  const day = t.loads?.ok ? t.loads.data : null;
  const fleet = t.fleet?.ok ? t.fleet.data : null;
  const tiles: ReactNode[] = [];

  if (s) {
    const u = urgentSummary(s.urgent_by_kind);
    tiles.push(
      <Figure key="urgent" id="urgent" href="/today/urgent" icon={<Siren />} tone={s.exceptions.urgent > 0 ? "critical" : "neutral"} label="Urgent" value={s.exceptions.urgent} muted={s.exceptions.urgent === 0}>
        {s.exceptions.urgent > 0 ? <span className="font-semibold text-critical">{u && u.total === s.exceptions.urgent ? u.lead : `${s.exceptions.urgent} urgent`}</span> : <span className="text-muted">Nothing urgent</span>}
      </Figure>,
    );
  }
  if (t.loads) {
    tiles.push(
      !t.loads.ok ? <Unreadable key="loads" label="Loads today" /> : !day ? <Unreadable key="loads" label="Loads today" /> : (
        // Covered = every load not yet ended has a truck that can run today (owner 2026-11-09, WK1), as on the Command Center.
        <Figure key="loads" id="loads" href="/today/loads" icon={<Truck />} tone={day.conflicts ? "critical" : day.unassigned ? "amber" : "green"} label="Loads today" value={day.loads} muted={day.loads === 0}>
          {day.loads === 0 ? <span className="text-muted">Nothing planned today</span>
            : day.unassigned || day.conflicts ? (
              <span className="flex flex-col font-semibold" data-testid="today-loads-not-covered">
                {day.unassigned > 0 && <span className="text-amber-700">{day.unassigned} still need{day.unassigned === 1 ? "s" : ""} a truck</span>}
                {day.conflicts > 0 && <span className="text-critical">{day.conflicts} on {day.conflicts === 1 ? "a truck that cannot" : "trucks that cannot"} run</span>}
              </span>
            ) : <span className="font-semibold text-green-700">All covered</span>}
        </Figure>
      ),
    );
  }
  if (t.fleet) {
    if (!fleet) tiles.push(<Unreadable key="trucks" label="Trucks ready today" />);
    else {
      const tr = fleet.trucks;
      const down = tr.readyToday === null ? null : tr.active - tr.readyToday;
      tiles.push(
        tr.readyToday === null ? (
          <Figure key="trucks" id="trucks" href="/today/trucks" icon={<Truck />} label="Trucks in service" value={tr.inService} muted={tr.active === 0}>
            <span className="text-muted">of {tr.active} · shop work not checked</span>
          </Figure>
        ) : (
          <Figure key="trucks" id="trucks" href="/today/trucks" icon={<Truck />} tone={down ? "amber" : "green"} label="Trucks ready today" value={tr.readyToday} muted={tr.active === 0}>
            <span className="text-muted">of {tr.active}{down ? ` · ${down} cannot run today` : tr.active ? " · all can run" : " · no trucks yet"}</span>
          </Figure>
        ),
      );
      const d = fleet.drivers.today;
      // The shared driver rule (src/lib/fleet/readiness.ts): own drivers only; hired-truck drivers are a figure apart.
      tiles.push(
        <Figure key="drivers" id="drivers" href="/today/drivers" icon={<UserCheck />} tone={d.ready < d.total ? "amber" : "neutral"} label="Drivers ready today" value={d.ready} muted={d.total === 0}>
          <span className="text-muted">of {d.total} · {driverReadyCaption(d, fleet.drivers.timeOffChecked)}{d.hired.total ? ` · hired trucks: ${d.hired.ready} of ${d.hired.total} ready` : ""}</span>
        </Figure>,
      );
    }
  }
  if (s && s.driver_reports !== undefined && s.driver_reports !== null) {
    tiles.push(
      <Figure key="reports" id="reports" href="/today/reports" icon={<MessageSquareWarning />} tone={s.driver_reports > 0 ? "amber" : "neutral"} label="Driver reports not resolved" value={s.driver_reports} muted={s.driver_reports === 0}>
        <span className="text-muted">{s.driver_reports ? "Delays, breakdowns, inspection problems" : "Nothing reported"}</span>
      </Figure>,
    );
  }
  if (s && s.tickets_to_review !== null) {
    tiles.push(
      <Figure key="tickets" id="tickets" href="/today/tickets" icon={<ClipboardCheck />} tone={s.tickets_to_review > 0 ? "amber" : "neutral"} label={say("Tickets to review")} value={s.tickets_to_review} muted={s.tickets_to_review === 0}>
        <span className="text-muted">{s.tickets_to_review ? say("Submitted or flagged") : "Nothing waiting"}</span>
      </Figure>,
    );
  }
  // Money owed only with billing access (the loader asks for it only then): the Command Center's own figure.
  if (t.money) tiles.push(<MoneyFigure key="money" money={t.money.ok ? t.money.data : null} />);
  // Profit this week only with Costs and profit (FIN1, owner 2026-11-28): the Profit page's own figure.
  if (t.profit) tiles.push(<ProfitFigure key="profit" profit={t.profit.ok ? t.profit.data : null} />);

  const waiting = t.timeOff ?? [];
  const summaryFailed = t.summary !== null && !t.summary.ok;

  return (
    <div className="mx-auto max-w-xl">
      <p className="mb-0.5 text-[15px] font-medium text-muted">{greeting(name)}</p>
      <div className="mb-5 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[26px] leading-tight font-semibold tracking-[-0.025em] text-ink">Today</h1>
          <p className="mt-1 text-[15px] text-muted">{formatDateLong(t.today)}</p>
          <div className="mt-1"><Freshness renderedAt={t.readAt} timeZone={t.timezone} advice="refresh before relying on it" /></div>
        </div>
      </div>

      {scan && (
        <section aria-label="Scan ticket" className="mb-5">
          <OfficeScan big />
        </section>
      )}

      {!t.ops && !t.money && !t.profit ? (
        <div className="rounded-panel border border-line/70 bg-card shadow-card">
          <EmptyState
            as="h2"
            title="Nothing for your role here"
            description="Today shows loads, trucks, drivers, tickets and billing. Your role does not include them. Messages and your profile are in the tabs below."
            action={<WebsiteLink path="/dashboard">Open the full website</WebsiteLink>}
          />
        </div>
      ) : (
        <>
          {summaryFailed && (
            <div className="mb-4">
              <ErrorState title="Today's figures could not be loaded" description="This does not mean nothing needs attention. Try again in a moment." action={<RefreshButton />} />
            </div>
          )}
          {tiles.length > 0 && (
            <section aria-label="Today at a glance" className="grid grid-cols-2 gap-3">
              {tiles}
            </section>
          )}

          {waiting.length > 0 && (
            <section aria-label="Time off waiting for you" className="mt-6">
              <h2 className="mb-2 flex items-center gap-2 text-base font-semibold text-ink"><CalendarOff className="size-5 text-muted" aria-hidden />Time off waiting for you ({waiting.length})</h2>
              <ul className="space-y-3">
                {waiting.slice(0, 10).map((r) => (
                  <li key={r.id} className="rounded-panel border border-line/70 bg-card p-4 shadow-card" aria-label={`${r.name}, ${r.what}, ${r.when}`}>
                    <p className="font-semibold text-ink">{r.name}</p>
                    <p className="text-sm text-ink">{r.what}</p>
                    <p className="mb-3 text-sm text-muted">{r.when}</p>
                    <TimeOffDecision id={r.id} name={r.name} />
                  </li>
                ))}
              </ul>
              {waiting.length > 10 && <p className="mt-2 text-sm text-muted"><Link href="/time-off?status=pending" className="font-semibold text-brand-fg underline">All {waiting.length} requests</Link></p>}
            </section>
          )}

          <div className="mt-6 rounded-panel border border-line/70 bg-card p-4 shadow-card">
            <p className="mb-3 text-sm text-muted">{say(scan ? "Assigning trucks, typing in tickets without a photo, billing and everything else are on the full website." : "Assigning trucks, entering tickets, billing and everything else are on the full website.")}</p>
            <WebsiteLink path="/command-center">Open the full website</WebsiteLink>
          </div>
        </>
      )}
    </div>
  );
}

/** One figure, the whole tile a way into its list (44 px and more on a phone). */
function Figure({ id, href, children, ...tile }: { id: string; href: string; icon: ReactNode; tone?: StatTone; label: string; value: number; muted?: boolean; children?: ReactNode }) {
  return (
    <Link
      href={href}
      data-testid={`today-${id}`}
      data-value={tile.value}
      aria-label={`${tile.label}: ${tile.value}. Show the list`}
      className="group relative block min-w-0 rounded-panel focus-visible:outline-2 focus-visible:outline-strong [&>div]:h-full [&>div]:pr-8 active:[&>div]:bg-surface"
    >
      <StatTile {...tile}>{children}</StatTile>
      <ChevronRight className="absolute top-4 right-3 size-4 text-muted" aria-hidden />
    </Link>
  );
}

function Unreadable({ label }: { label: string }) {
  return (
    <StatTile icon={<Truck />} label={label} value="–" muted>
      <span className="text-muted">Could not be loaded. Refresh in a moment.</span>
    </StatTile>
  );
}

/**
 * Profit this week (Costs and profit only): complete loads from Monday to today; incomplete loads are counted beside it
 * and never guessed. The Profit page itself is on the full website.
 */
function ProfitFigure({ profit }: { profit: { from: string; profitCents: number; marginBp: number | null; complete: number; loads: number } | null }) {
  const wide = "col-span-2";
  if (!profit) return <StatTile icon={<TrendingUp />} label="Profit this week" value="–" muted className={wide}><span className="text-muted">Could not be loaded. Refresh in a moment.</span></StatTile>;
  const left = profit.loads - profit.complete;
  return (
    <div className={cn(wide, "min-w-0")} data-testid="today-profit" data-value={profit.profitCents}>
      <StatTile icon={<TrendingUp />} tone={profit.complete === 0 ? "neutral" : profit.profitCents < 0 ? "critical" : "green"} label="Profit this week" value={profit.complete === 0 ? "–" : dollars(profit.profitCents)} muted={profit.complete === 0} className="h-full">
        {profit.loads === 0 ? (
          <span className="text-muted">No delivered loads since Monday yet</span>
        ) : profit.complete === 0 ? (
          <span className="text-muted">{profit.loads} load{profit.loads === 1 ? "" : "s"} delivered, each missing a figure (material, fuel or rates): see Profit on the website</span>
        ) : (
          <span className="flex flex-col">
            <span className="text-muted">Estimated, {profit.complete} of {profit.loads} load{profit.loads === 1 ? "" : "s"} since Monday{profit.marginBp !== null ? ` · margin ${percentLabel(profit.marginBp)}` : ""}</span>
            {left > 0 && <span className="text-amber-700">{left} incomplete, left out</span>}
          </span>
        )}
      </StatTile>
    </div>
  );
}

/** Money owed (billing access only), as on the Command Center; Invoices themselves are on the full website. */
function MoneyFigure({ money }: { money: { installed: boolean; issuer: "quickbooks" | "taviron"; owed: MoneyOwed } | null }) {
  const wide = "col-span-2";
  if (!money) return <StatTile icon={<Wallet />} label="Money owed" value="–" muted className={wide}><span className="text-muted">Could not be loaded. Refresh in a moment.</span></StatTile>;
  if (!money.installed) return <StatTile icon={<Wallet />} label="Money owed" value="–" muted className={wide}><span className="text-muted">Invoicing needs a database update that has not been installed yet.</span></StatTile>;
  const o = money.owed;
  if (o.issuedCount === 0) {
    return (
      <StatTile icon={<Wallet />} label="Money owed" value="–" muted className={wide}>
        <span className="text-muted" data-testid="today-money-empty">{money.issuer === "quickbooks" ? "Your invoices are issued in QuickBooks, so Taviron does not see what is owed." : "No invoices yet: invoices appear here once orders are billed."}</span>
      </StatTile>
    );
  }
  return (
    <div className={cn(wide, "min-w-0")} data-testid="today-money" data-value={o.openCents}>
      <StatTile icon={<Wallet />} tone={o.overdueCents > 0 ? "amber" : "brand"} label="Money owed" value={dollars(o.openCents)} muted={o.openCents === 0} className="h-full">
        <span className="sr-only">{dollars(o.openCents)} owed in all. </span>
        {o.overdueCents > 0 ? (
          <span className="flex flex-col font-semibold" data-testid="today-money-overdue">
            <span className="text-amber-700">{dollars(o.overdueCents)} overdue on {o.overdueCount} invoice{o.overdueCount === 1 ? "" : "s"}</span>
            {o.oldestOverdueDays !== null && <span className="font-normal text-muted">Oldest {daysLateLabel(o.oldestOverdueDays)}</span>}
          </span>
        ) : o.openCents > 0 ? (
          <span className="text-muted">{o.openCount} open invoice{o.openCount === 1 ? "" : "s"} · nothing overdue</span>
        ) : <span className="text-muted">Every issued invoice is paid</span>}
      </StatTile>
    </div>
  );
}
