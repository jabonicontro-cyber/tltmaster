"use client";

import Link from "next/link";
import { Suspense } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { CalendarOff, ClipboardList, Gauge, LayoutGrid, MessageSquareWarning, MessagesSquare, Route, UserRound, Wrench } from "lucide-react";
import { cn } from "@/lib/cn";
import { dispatcherDriverTabs, driverTabs, mechanicTabs } from "@/lib/companion";
import { appTabs } from "@/lib/app-mode";
import { hrefShown } from "@/lib/modules";

const ICONS: Record<string, typeof Route> = { "/driver": Route, "/maintenance/my-jobs": Wrench, "/maintenance/work-orders": ClipboardList, "/communications": MessagesSquare, "/time-off": CalendarOff, "/profile": UserRound, "/dispatch": LayoutGrid, "/today": Gauge, "/field-reports": MessageSquareWarning };

/**
 * Bottom tabs for drivers on a phone (docs/COMPANION_APP.md). Large targets, no badges or counters that invite a
 * glance while driving; every page still checks its own permission on the server.
 */
type Props = {
  permissions: readonly string[];
  /** "app": the Taviron store app (APP1), with its own tabs (src/lib/app-mode.ts), shown at every screen width. */
  kind?: "driver" | "mechanic" | "dispatcher-driver" | "app";
  /** App tabs: the person has an employee record (Time off). */
  employee?: boolean;
  /** Workflow modules switched off (MOD1): their tabs are left out. */ modulesOff?: readonly string[];
};

export function DriverTabBar(props: Props) {
  // The search parameters only refine which tab is lit; until they are read, the bar shows from the path alone.
  return (
    <Suspense fallback={<Bar {...props} from={null} />}>
      <BarWithSearch {...props} />
    </Suspense>
  );
}

function BarWithSearch(props: Props) {
  const search = useSearchParams();
  return <Bar {...props} from={search?.get("from") ?? null} />;
}

function Bar({ permissions, kind = "driver", employee = false, modulesOff = [], from }: Props & { from: string | null }) {
  // Only ?from=my-jobs is passed on (a job opened from My jobs keeps that tab lit); other parameters never change the tab.
  const path = `${usePathname() ?? ""}${from === "my-jobs" ? "?from=my-jobs" : ""}`;
  const tabs = (kind === "app" ? appTabs(permissions, { employee }) : kind === "mechanic" ? mechanicTabs(permissions) : kind === "dispatcher-driver" ? dispatcherDriverTabs(permissions) : driverTabs(permissions)).filter((t) => hrefShown(t.href, modulesOff));
  return (
    // Docked to the bottom edge on a solid strip of the page colour (owner 2026-11-28: page content showed through and
    // below the floating bar): nothing scrolls visibly beneath or under it, and it clears the home indicator. The page
    // keeps room for it (app-shell.tsx TAB_BAR_ROOM); sticky Send/Save bars sit above it (STICKY_ACTIONS).
    <nav aria-label={kind === "app" ? "App tabs" : kind === "mechanic" ? "Mechanic tabs" : kind === "dispatcher-driver" ? "Dispatch and driving tabs" : "Driver tabs"} className={cn("fixed inset-x-0 bottom-0 z-30 border-t border-line/60 bg-surface pt-2 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[calc(env(safe-area-inset-bottom)+0.5rem)] pl-[max(0.75rem,env(safe-area-inset-left))]", kind !== "app" && "md:hidden")}>
      <ul className="mx-auto grid max-w-xl gap-1 rounded-full border border-line/70 bg-card p-1.5 shadow-float" style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
        {tabs.map((t) => {
          const Icon = ICONS[t.href] ?? Route;
          const active = t.match(path);
          return (
            <li key={t.href}>
              <Link href={t.href} aria-current={active ? "page" : undefined}
                className={cn("flex min-h-14 flex-col items-center justify-center gap-0.5 rounded-full px-1 text-[11px] leading-tight font-semibold transition-colors duration-150", active ? "bg-strong text-white" : "text-muted active:bg-surface")}>
                <Icon className="size-5" aria-hidden />
                {/* One line per label (labels are kept short: five tabs share a 360px phone). */}
                <span className="max-w-full truncate whitespace-nowrap">{t.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
