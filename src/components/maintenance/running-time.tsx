"use client";

import { useEffect, useState } from "react";
import { Timer } from "lucide-react";
import { Badge } from "@/components/ui/badge";

/**
 * A running job timer outside the Labor tab (mechanic walkthrough, 2026-11-29): the work order's header and its totals
 * show that the clock is running and the time so far, so it is never forgotten. Display only; the Labor tab starts and
 * stops it. Updated every 30 seconds, like the timer on My jobs.
 */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const since = (iso: string, now: number) => Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
const hm = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;

/** "Timer running · 0:42" in the page header; with several people clocked in, the longest-running one. */
export function RunningTimerBadge({ startedAt, count }: { startedAt: string; count: number }) {
  const now = useNow();
  return (
    <Badge tone="brand">
      <Timer className="size-3.5" aria-hidden />
      {count > 1 ? `${count} timers running` : "Timer running"} · <span className="tabular">{hm(since(startedAt, now))}</span>
    </Badge>
  );
}

/** The work order's total time, with the running timers' minutes so far added in. */
export function LiveTotalTime({ recordedMinutes, runningStarts }: { recordedMinutes: number; runningStarts: string[] }) {
  const now = useNow();
  const running = runningStarts.reduce((s, x) => s + since(x, now), 0);
  return (
    <>
      <span className="tabular">{hm(recordedMinutes + running)}</span>
      {runningStarts.length > 0 && <span className="block text-[11px] font-medium text-brand-fg">running</span>}
    </>
  );
}
