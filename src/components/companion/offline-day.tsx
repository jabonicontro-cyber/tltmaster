"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type SyntheticEvent } from "react";
import { DriverTicketForm } from "@/components/driver/driver-ticket-form";
import { FieldReportForm } from "@/components/driver/field-report-form";
import { TicketMistakeForm } from "@/components/driver/ticket-mistake-form";
import { StopButtons } from "@/components/driver/stop-buttons";
import { InspectionForm } from "@/components/fleet/inspection-form";
import { TavironEmblem } from "@/components/layout/brand";
import { brandingStyle } from "@/lib/branding";
import { cn } from "@/lib/cn";
import { rawStored, readDay, readOutbox, sentSummary } from "@/lib/offline/store";
import { OutboxList, useOutbox, useOutboxFlush } from "./offline-support";

/** How long to wait before trying again when the signal is back but Taviron still cannot be reached. */
const RECONNECT_RETRY_MS = 5_000;

const fmtTime = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, h, m));
};

/** The phone's saved day, read in the browser (undefined while rendering on the server, null when none is kept). */
function useSavedDay() {
  const raw = useSyncExternalStore(() => () => undefined, () => rawStored("day") ?? "", () => undefined);
  // eslint-disable-next-line react-hooks/purity -- the age check needs the current time when the saved day is read
  return useMemo(() => (raw === undefined ? undefined : raw ? readDay(Date.now()) : null), [raw]);
}

/**
 * The load whose form was asked for when the signal dropped: the service worker shows this page under the address that
 * failed, so "Enter delivery ticket" (/driver/assignments/{id}/ticket) opens that ticket form here directly (driver
 * walkthrough 2026-11-29). Only an id of a load saved on this phone is ever used.
 */
function requestedForm(kind: "ticket" | "report"): string | null {
  if (typeof window === "undefined") return null;
  const m = window.location.pathname.match(/^\/driver\/assignments\/([0-9a-f-]{36})\/(ticket|report)\/?$/i);
  return m && m[2] === kind ? m[1].toLowerCase() : null;
}

/**
 * The whole offline page: the company's name and colour when this phone kept them with the day (the logo needs
 * signal); otherwise the neutral default look. Nothing here comes from the network.
 */
export function OfflineScreen() {
  const day = useSavedDay();
  const brand = day?.brand;
  const style = brand?.color ? brandingStyle({ logo: "", color: brand.color, sidebarColor: "" }) : {};
  return (
    <main id="main" className="app-root flex min-h-dvh flex-col items-center justify-center gap-5 bg-surface px-6 py-8 text-center" style={style}>
      {brand?.name ? <p className="text-lg font-bold text-ink" data-testid="offline-company">{brand.name}</p> : <TavironEmblem className="size-12" />}
      <h1 className="text-2xl font-bold text-ink">No connection</h1>
      <OfflineDay />
      <a href="/dashboard" className={cn("inline-flex min-h-12 items-center rounded-xl px-6 text-base font-semibold text-white", brand?.color ? "bg-brand" : "bg-action")}>Try again</a>
    </main>
  );
}

/**
 * The offline page's content (B133): today's loads as last read from Taviron on this phone, plainly marked with the
 * time they were read, and the forms that can be saved on the phone (ticket without photos, inspection, Arrived/Left).
 * Nothing here is current; the driver is told to check with dispatch before acting on it.
 */
export function OfflineDay() {
  // undefined while rendering on the server (the page itself holds nothing); the phone's saved day once in the browser.
  const day = useSavedDay();
  // The ticket or report form asked for when the signal dropped opens directly (it shows only for a saved load).
  const [ticketFor, setTicketFor] = useState<string | null>(() => requestedForm("ticket"));
  // A problem report without signal (walkthrough P1): a breakdown where there is no coverage waits on the phone too.
  const [reportFor, setReportFor] = useState<string | null>(() => requestedForm("report"));
  // "Mistake on my ticket" without signal (TM1): the ticket chosen, waiting on the phone like a report.
  const [mistakeFor, setMistakeFor] = useState<{ id: string; number: string } | null>(null);
  const items = useOutbox(day?.userId ?? null);
  const { flush, sending } = useOutboxFlush(day?.userId ?? null);
  const [back, setBack] = useState<null | "connecting" | "ready">(null);
  // Something half filled in on this page (an open ticket, a started inspection): never thrown away by leaving.
  const busyWithForm = useRef(false);
  const editingRef = useRef(false);
  useEffect(() => { editingRef.current = ticketFor !== null || reportFor !== null || mistakeFor !== null; }, [ticketFor, reportFor, mistakeFor]);
  const markBusy = (e: SyntheticEvent) => {
    if (e.type === "input" || (e.target as HTMLElement).closest?.("button[aria-pressed]")) busyWithForm.current = true;
  };

  // Signal back (B133): send what is waiting through the same sync as My Day, then open My Day (or, when something is
  // being filled in here, offer to). If Taviron still cannot be reached the page stays and tries again shortly; it never
  // reports anything as sent that was not.
  useEffect(() => {
    let retry: number | undefined;
    let stopped = false;
    const attempt = async () => {
      if (stopped || navigator.onLine === false) return;
      setBack("connecting");
      const userId = readDay(Date.now())?.userId ?? null;
      const before = userId ? readOutbox(userId).filter((i) => i.status === "waiting") : [];
      const r = await flush();
      // Another attempt is already sending (two "online" events), or the phone went offline again: that one decides.
      if (stopped || r.skipped) return;
      if (r.network) { retry = window.setTimeout(() => void attempt(), RECONNECT_RETRY_MS); return; }
      if (busyWithForm.current || editingRef.current) { setBack("ready"); return; }
      // What went out is said on My Day (walkthrough P3): the items that were waiting and are no longer on the phone.
      const left = new Set(userId ? readOutbox(userId).map((i) => i.id) : []);
      const sent = sentSummary(before.filter((i) => !left.has(i.id)).map((i) => i.label));
      // A full load on purpose: the service worker serves this page under whatever address failed (often /driver
      // itself), so a client-side navigation could treat it as the same page and never fetch My Day.
      // Leaving: a later "online" event must not start again and replace this address with a plain one.
      stopped = true;
      window.location.assign(sent ? `/driver?sent=${encodeURIComponent(sent)}` : "/driver");
    };
    const online = () => { window.clearTimeout(retry); void attempt(); };
    window.addEventListener("online", online);
    return () => { stopped = true; window.clearTimeout(retry); window.removeEventListener("online", online); };
  }, [flush]);

  if (day === undefined) return null;
  const backNote = back === "ready" ? (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl bg-card px-4 py-3 text-left ring-1 ring-line">
      <p className="min-w-0 flex-1 text-[15px] font-semibold text-ink">Signal is back. Finish what you are filling in, then open My Day.</p>
      <a href="/driver" className="inline-flex min-h-12 items-center rounded-xl bg-action px-5 text-base font-semibold text-white">Open My Day</a>
    </div>
  ) : back === "connecting" ? (
    <p role="status" className="text-[15px] font-semibold text-ink">{sending ? "Signal is back. Sending what was waiting…" : "Signal is back. Reaching Taviron…"}</p>
  ) : null;
  if (!day) {
    return backNote ?? (
      <p className="max-w-sm text-[15px] text-muted">
        Taviron could not be reached and this phone has no saved day, so nothing is shown here. Your loads appear again once
        you are back online. If you need something now, call dispatch.
      </p>
    );
  }
  const saved = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: day.timezone }).format(new Date(day.savedAt));
  const editing = day.loads.find((l) => l.assignmentId === ticketFor && l.canSubmitTicket);
  const reporting = day.loads.find((l) => l.assignmentId === reportFor);
  return (
    <div className="w-full max-w-xl space-y-4 text-left">
      <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-[15px] font-semibold text-amber-950 ring-1 ring-amber-200">
        Your day as of {saved}. No connection: this may be out of date. Check with dispatch before acting on it.
      </p>
      {backNote}
      <OutboxList items={items} timeZone={day.timezone} sending={sending} />
      {mistakeFor ? (
        <section aria-label="Mistake on my ticket" className="rounded-panel bg-card p-4 ring-1 ring-line">
          <h2 className="mb-1 text-xl font-black">Mistake on ticket {mistakeFor.number}</h2>
          <p className="mb-4 text-muted">Saved on this phone until you have signal</p>
          <TicketMistakeForm ticketId={mistakeFor.id} ticketNumber={mistakeFor.number} queue={{ userId: day.userId, timeZone: day.timezone }}
            onQueued={() => window.setTimeout(() => setMistakeFor(null), 2500)} onBack={() => setMistakeFor(null)} />
        </section>
      ) : reporting ? (
        <section aria-label="Report a problem" className="rounded-panel bg-card p-4 ring-1 ring-line">
          <h2 className="mb-1 text-xl font-black">Report a problem</h2>
          <p className="mb-4 text-muted">{reporting.orderNumber} · load {reporting.loadNumber} · saved on this phone until you have signal</p>
          <FieldReportForm
            assignmentId={reporting.assignmentId} truck={reporting.truck} trailer={reporting.trailer}
            queue={{ userId: day.userId, label: `${reporting.orderNumber} load ${reporting.loadNumber}`, timeZone: day.timezone }}
            onQueued={() => window.setTimeout(() => setReportFor(null), 2500)}
            onBack={() => setReportFor(null)}
          />
        </section>
      ) : editing ? (
        <section aria-label="Delivery ticket" className="rounded-panel bg-card p-4 ring-1 ring-line">
          <h2 className="mb-1 text-xl font-black">Delivery ticket</h2>
          <p className="mb-4 text-muted">{editing.orderNumber} · load {editing.loadNumber} · saved on this phone until you have signal</p>
          <DriverTicketForm
            assignmentId={editing.assignmentId} loadDate={editing.date}
            defaultTime={editing.date === day.today ? new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: day.timezone }).format(new Date()) : ""} lines={editing.lines} units={day.units}
            existing={editing.tickets.map((n) => ({ number: n }))}
            queue={{ userId: day.userId, label: `Ticket for ${editing.orderNumber} load ${editing.loadNumber}` }}
            onQueued={() => window.setTimeout(() => setTicketFor(null), 1500)}
          />
        </section>
      ) : (
        <>
          {/* Folded, as on My Day: the long list no longer pushes the loads down (driver walkthrough 2026-11-29). */}
          {day.inspectionTrucks.length > 0 && (
            <details aria-label="Inspection" className="rounded-panel bg-card ring-1 ring-line" onInputCapture={markBusy} onClickCapture={markBusy}>
              <summary className="flex min-h-14 cursor-pointer items-center justify-between gap-3 px-4 py-3 text-base font-semibold text-ink">
                <span>{day.inspectionTrucks.some((t) => t.pending.includes("pre_trip")) ? `Pre-trip inspection: ${day.inspectionTrucks.filter((t) => t.pending.includes("pre_trip")).map((t) => t.label).join(", ")}` : "Post-trip inspection"}</span>
                <span className="text-sm font-medium text-brand-fg">Open</span>
              </summary>
              <div className="border-t border-line px-4 pt-3 pb-4">
                <InspectionForm trucks={day.inspectionTrucks} queue={{ userId: day.userId, day: day.today }} />
              </div>
            </details>
          )}
          <section aria-label="Saved loads">
            <h2 className="mb-2 text-lg font-bold">Today</h2>
            {day.loads.length === 0 ? <p className="text-muted">No loads were assigned to you when this was saved.</p> : (
              <ul className="space-y-3">
                {day.loads.map((l) => (
                  <li key={l.assignmentId} className="space-y-2 rounded-panel bg-card p-4 ring-1 ring-line" aria-label={`Load ${l.loadNumber}, ${l.orderNumber}`}>
                    <p className="font-bold">{l.orderNumber} · load {l.loadNumber} · {fmtTime(l.start)}–{fmtTime(l.end)}</p>
                    <p className="text-sm text-muted">{[l.customer, l.project].filter(Boolean).join(" · ")}</p>
                    {l.site && <p className="text-sm"><span className="font-semibold">Site:</span> {l.site}</p>}
                    {(l.truck || l.trailer) && <p className="text-sm"><span className="font-semibold">Truck:</span> {[l.truck, l.trailer].filter(Boolean).join(" + ")}</p>}
                    {l.instructions && <p className="whitespace-pre-line rounded-lg bg-surface px-3 py-2 text-sm">{l.instructions}</p>}
                    <StopButtons load={l.loadId} stops={l.stops} timeZone={day.timezone} queue={{ userId: day.userId, label: `${l.orderNumber} load ${l.loadNumber}` }} />
                    {l.canSubmitTicket && (
                      <button type="button" onClick={() => setTicketFor(l.assignmentId)} className="min-h-12 w-full rounded-xl bg-action px-4 text-base font-semibold text-white">
                        {day.enterLabel ?? "Enter delivery ticket"}
                      </button>
                    )}
                    <button type="button" onClick={() => setReportFor(l.assignmentId)} className="min-h-12 w-full rounded-xl bg-card px-4 text-base font-semibold text-ink ring-1 ring-line">
                      Report a problem
                    </button>
                    {(l.ticketRefs ?? []).map((t) => (
                      <button key={t.id} type="button" onClick={() => setMistakeFor({ id: t.id, number: t.number })} className="min-h-12 w-full rounded-xl bg-card px-4 text-base font-semibold text-ink ring-1 ring-line">
                        Mistake on ticket {t.number}{t.paper ? ` (paper ${t.paper})` : ""}
                      </button>
                    ))}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
