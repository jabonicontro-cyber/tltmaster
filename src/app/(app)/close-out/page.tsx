import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { ErrorState, Notice } from "@/components/ui/states";
import { CloseOutList } from "@/components/close-out/close-out-list";
import { cn } from "@/lib/cn";
import { addDays, isOperationalDate } from "@/lib/dates";
import { dayLabel } from "@/lib/close-out";
import { formatTime } from "@/lib/orders/schedule";
import { can } from "@/lib/permissions";
import { requireAnyPagePermission } from "@/server/auth";
import { loadCloseOut, runCloseOutReminder } from "@/server/data/close-out";

export const metadata = { title: "Close the day" };

type Search = { day?: string; base?: string };

/**
 * End-of-day close-out (EOD1, owner decisions 2026-11-28): what is still open at the end of the day, from the records
 * themselves. Each line has its fix (the screen that owns the record) or "Carry over" with a short note; then one main
 * action, "Close today". Dispatch or ticket review; each dispatch base is closed on its own, and the base choice shows
 * only with more than one. It never blocks drivers or billing.
 */
export default async function CloseOutPage({ searchParams }: { searchParams: Promise<Search> }) {
  const access = await requireAnyPagePermission("dispatch.edit", "tickets.review");
  const sp = await searchParams;
  const day = sp.day && isOperationalDate(sp.day) ? sp.day : null;
  const base = sp.base && /^[0-9a-f-]{36}$/i.test(sp.base) ? sp.base : null;
  // The owners' reminder needs a run after the set time; the daily jobs run once a day, so opening the page checks too.
  await runCloseOutReminder();
  const loaded = await loadCloseOut(day, base);

  if (loaded.state === "not_installed") {
    return (
      <>
        <PageHeader title="Close the day" />
        <Notice tone="warning" title="Not available yet">The close-out needs a database update that is not installed yet. Nothing else is affected.</Notice>
      </>
    );
  }
  if (loaded.state === "refused") {
    return (
      <>
        <PageHeader title="Close the day" />
        <ErrorState title="This day cannot be opened" description={loaded.message} action={<Link href="/close-out" className="font-semibold text-brand-fg underline">Open today</Link>} />
      </>
    );
  }

  const s = loaded.data;
  const isToday = s.day === s.today;
  const yesterday = addDays(s.today, -1);
  const href = (q: { day?: string; base?: string }) => {
    const p = new URLSearchParams();
    if (q.day && q.day !== s.today) p.set("day", q.day);
    if (q.base) p.set("base", q.base);
    const t = p.toString();
    return `/close-out${t ? `?${t}` : ""}`;
  };
  return (
    <>
      <PageHeader
        title={isToday ? "Close today" : `Close ${dayLabel(s.day)}`}
        description={`What is still open at the end of ${isToday ? "today" : dayLabel(s.day)}. Fix each line where it belongs, or carry it over to tomorrow with a short note. Then close the day. Nothing here stops drivers or billing.`}
        badges={s.closed ? <Badge tone="green">Closed</Badge> : s.open > 0 ? <Badge tone="amber">{`${s.open} open`}</Badge> : undefined}
        actions={
          <span className="text-sm text-muted">
            {isToday ? <Link href={href({ day: yesterday, base: s.base.id })} className="font-semibold text-brand-fg hover:underline">See yesterday</Link>
              : <Link href={href({ base: s.base.id })} className="font-semibold text-brand-fg hover:underline">Back to today</Link>}
          </span>
        }
      />
      {s.bases.length > 1 && (
        <nav aria-label="Dispatch base" className="mb-4 flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-ink/[0.05] p-1">
          {s.bases.map((b) => (
            <Link key={b.id} href={href({ day: s.day, base: b.id })} aria-current={b.id === s.base.id ? "page" : undefined}
              className={cn("flex h-8 items-center gap-1.5 rounded-full px-4 text-sm font-semibold whitespace-nowrap transition-colors duration-150", b.id === s.base.id ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink")}>
              <span className="pill-text">{b.name}</span>
              {b.closed && <Badge tone="green">Closed</Badge>}
            </Link>
          ))}
        </nav>
      )}
      <Card>
        <CloseOutList
          state={s}
          isToday={isToday}
          can={{ ticketsEdit: can(access, "tickets.edit"), dispatch: can(access, "dispatch.view"), reports: can(access, "field_reports.view") }}
        />
      </Card>
      <p className="mt-3 text-xs text-muted">
        {`Owners get one reminder if a base with work is not closed by ${formatTime(s.remind_at)}${can(access, "settings.manage") ? "" : " (set by an owner)"}.`}
        {can(access, "settings.manage") && <> <Link href="/settings?tab=company#close-out" className="font-semibold text-brand-fg hover:underline">Change the time</Link></>}
      </p>
    </>
  );
}
