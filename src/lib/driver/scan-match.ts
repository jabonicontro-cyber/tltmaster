import { normalizeRef, unitCode } from "@/lib/ai/ticket-reading";
import { formatTime } from "@/lib/orders/schedule";
import type { SnapshotLoad } from "@/lib/offline/store";

// SCAN1 "Scan ticket" (owner 2026-11-28): which of today's loads a scanned paper ticket belongs to. Taviron decides
// with fixed rules, never the AI; the AI (when it is on) only supplies what is printed on the ticket, and the driver
// confirms or picks another load before anything is saved. Pure (no network, storage or clock of its own), so the same
// rules run on the phone without signal and in the unit tests (tests/unit/scan-match.test.ts).
//
// The rules, in order (the first one that tells the loads apart decides):
//   1. A known number for the load equals the ticket number: a pit or pad number recorded for the load before the
//      ticket (`refs`: stop references today; TKP1 pad numbers plug in here), or the paper number of a ticket the
//      driver already sent for it (then the driver is warned it may be a second copy).
//   2. Where the driver is (a load that has its ticket counts as finished, whatever its taps say): the load in progress (Arrived tapped, the last stop not left yet), then the load just left
//      today that has no ticket yet, then (no taps at all) the load planned closest to now, then loads that already
//      have their ticket.
//   3. Tie-breaks inside the same step: the truck printed on the ticket, then the material, then time (the latest tap,
//      or the planned start closest to now), then the load number.

/** What is known from the ticket: read by AI from the photo, or typed by the driver. All optional. */
export interface ScanFacts {
  ticketNumber?: string | null;
  material?: string | null;
  truck?: string | null;
}

/** A tap still waiting on the phone (B133 outbox), so the match is right without signal too. */
export interface QueuedTap {
  load: string;
  stop: string;
  event: "arrive" | "depart";
  at: string;
}

export type MatchStep = "number" | "duplicate" | "in_progress" | "just_left" | "planned" | "has_ticket";

export interface LoadMatch {
  load: SnapshotLoad;
  step: MatchStep;
  /** Why this load, in plain words, most important first. */
  why: string[];
  /** Things to check before confirming (the truck differs, the load already has a ticket, a possible second copy). */
  warnings: string[];
  /** The order line the ticket is most likely for; null when the driver must choose. */
  lineId: string | null;
}

export interface ScanMatch {
  /** Taviron's pick; null when no load today takes a ticket. */
  pick: LoadMatch | null;
  /** Another load fits just as well until the last tie-break: the screen asks the driver to check. */
  close: boolean;
  /** Today's other loads that take a ticket, best first (for "Pick another load"). */
  others: LoadMatch[];
  /** When there is no pick: what to do, in plain words. */
  none?: string;
}

const STEP_ORDER: MatchStep[] = ["number", "duplicate", "in_progress", "just_left", "planned", "has_ticket"];

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 /]/g, " ").split(/\s+/).filter((w) => w.length > 1));

/** Every word of the material read appears in the line, or every word of the line in what was read (as B84 checks). */
export function materialMatches(read: string | null | undefined, line: string): boolean {
  if (!read?.trim()) return false;
  const a = words(read);
  const b = words(line);
  return a.size > 0 && b.size > 0 && ([...a].every((w) => b.has(w)) || [...b].every((w) => a.has(w)));
}

const sameRef = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && normalizeRef(a) && normalizeRef(a) === normalizeRef(b));

/** "9:12 AM" in the company's time zone. */
function clock(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(d);
  } catch {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(d);
  }
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : NaN;
};

/** The load's stops with the taps still waiting on the phone laid over them. */
function stopsWithQueued(load: SnapshotLoad, queued: readonly QueuedTap[]): SnapshotLoad["stops"] {
  return load.stops.map((s) => {
    const mine = queued.filter((q) => q.load === load.loadId && q.stop === s.stop);
    const arrived = mine.find((q) => q.event === "arrive")?.at ?? null;
    const departed = mine.find((q) => q.event === "depart")?.at ?? null;
    return { ...s, arrivedAt: s.arrivedAt ?? arrived, departedAt: s.departedAt ?? departed };
  });
}

const stopName = (s: SnapshotLoad["stops"][number]) => s.label?.replace(/^\d+\.\s*/, "") ?? (s.stop === "pickup" ? "the pickup" : s.stop === "site" ? "the job site" : "the stop");

/** The order line the ticket is for: the only one, or the one whose material matches; otherwise the driver chooses. */
export function lineFor(load: SnapshotLoad, material: string | null | undefined): string | null {
  if (load.lines.length === 1) return load.lines[0].id;
  const hits = load.lines.filter((l) => materialMatches(material, l.description));
  return hits.length === 1 ? hits[0].id : null;
}

/** The unit to preselect: the printed unit when Taviron recognises it and the company offers it, else the line's unit. */
export function unitFor(printed: string | null | undefined, line: { unit_code: string } | undefined, units: ReadonlyArray<{ code: string }>): string {
  const read = unitCode(printed ?? null);
  if (read && units.some((u) => u.code === read)) return read;
  return line && units.some((u) => u.code === line.unit_code) ? line.unit_code : "";
}

interface Scored {
  m: LoadMatch;
  keys: number[];
}

/**
 * Taviron's pick for a scanned ticket among the driver's own loads today. `nowClock` is the moment of the scan as
 * "HH:MM" in the company's time zone (for planned windows); taps carry their own times.
 */
export function matchScan(input: {
  loads: readonly SnapshotLoad[];
  today: string;
  timeZone: string;
  nowClock: string;
  facts?: ScanFacts;
  queued?: readonly QueuedTap[];
}): ScanMatch {
  const facts = input.facts ?? {};
  const queued = input.queued ?? [];
  const loads = input.loads.filter((l) => l.date === input.today && l.canSubmitTicket);
  if (!loads.length) {
    return { pick: null, close: false, others: [], none: "You have no load today that takes a ticket. Enter it from the load on My Day, or call the office." };
  }
  const anyTap = loads.some((l) => stopsWithQueued(l, queued).some((s) => s.arrivedAt || s.departedAt));
  const now = minutes(input.nowClock);

  const scored: Scored[] = loads.map((load) => {
    const stops = stopsWithQueued(load, queued);
    const last = stops[stops.length - 1];
    const tickets = load.ticketRefs ?? load.tickets.map((n) => ({ id: "", number: n, paper: null }));
    const hasTicket = tickets.length > 0 && !load.perTrip;
    const why: string[] = [];
    const warnings: string[] = [];

    const ref = facts.ticketNumber ? (load.refs ?? []).find((r) => sameRef(r.number, facts.ticketNumber)) : undefined;
    const sentWithNumber = facts.ticketNumber ? tickets.find((t) => sameRef(t.paper, facts.ticketNumber)) : undefined;
    const lastTap = Math.max(0, ...stops.flatMap((s) => [s.arrivedAt, s.departedAt]).filter((x): x is string => Boolean(x)).map((x) => Date.parse(x)).filter(Number.isFinite));
    const started = stops.some((s) => s.arrivedAt || s.departedAt);
    const left = Boolean(last?.departedAt);

    let step: MatchStep;
    let timeKey: number;
    if (ref) {
      step = "number";
      why.push(`The ticket number ${facts.ticketNumber} matches ${ref.label} on this load.`);
      timeKey = 0;
    } else if (sentWithNumber) {
      step = "duplicate";
      why.push(`You already sent a ticket with number ${facts.ticketNumber} for this load (${sentWithNumber.number}).`);
      warnings.push(`This may be a second copy of ticket ${sentWithNumber.number}. Confirm only if it is a separate delivery.`);
      timeKey = 0;
    } else if (hasTicket) {
      // A load with its ticket is finished, even when its last stop was never tapped Left (driver walkthrough
      // 2026-11-29: the scan picked such a load as "you are on this load").
      step = "has_ticket";
      why.push(`This load already has ticket ${tickets.map((t) => t.number).join(", ")}.`);
      timeKey = lastTap ? -lastTap : Infinity;
    } else if (started && !left) {
      step = "in_progress";
      const firstArrived = stops.find((s) => s.arrivedAt);
      const inside = [...stops].reverse().find((s) => s.arrivedAt && !s.departedAt);
      why.push(inside
        ? `You are on this load: you arrived at ${stopName(inside)} at ${clock(inside.arrivedAt!, input.timeZone)} and have not left yet.`
        : firstArrived
          ? `You are on this load: you arrived at ${stopName(firstArrived)} at ${clock(firstArrived.arrivedAt!, input.timeZone)} and have not finished it.`
          : "You are on this load: it is started and not finished.");
      timeKey = -lastTap; // the most recent tap first
    } else if (started && left) {
      step = "just_left";
      why.push(`You left ${stopName(last)} at ${clock(last.departedAt!, input.timeZone)} and this load has no ticket yet.`);
      timeKey = -lastTap;
    } else if (!started && !anyTap) {
      step = "planned";
      const s = minutes(load.start);
      const e = minutes(load.end);
      const inWindow = Number.isFinite(s) && Number.isFinite(e) && now >= s && now <= e;
      why.push(inWindow
        ? `Planned for ${formatTime(load.start)} to ${formatTime(load.end)} today, which is now. No Arrived or Left taps today yet.`
        : `Planned for ${formatTime(load.start)} to ${formatTime(load.end)} today, the closest to now. No Arrived or Left taps today yet.`);
      timeKey = inWindow ? 0 : Math.min(Math.abs(now - s), Number.isFinite(e) ? Math.abs(now - e) : Infinity);
    } else {
      // Taps on other loads but not on this one: after the loads the driver is on or just left.
      step = "planned";
      why.push(`Planned for ${formatTime(load.start)} to ${formatTime(load.end)} today and has no ticket yet.`);
      const s = minutes(load.start);
      timeKey = Number.isFinite(s) ? Math.abs(now - s) : Infinity;
    }
    if (hasTicket && step !== "duplicate") warnings.push(`This load already has ticket ${tickets.map((t) => t.number).join(", ")}. Confirm only if this is a separate delivery.`);

    const truckMatch = facts.truck && load.truck ? sameRef(facts.truck, load.truck) : null;
    if (truckMatch === true) why.push(`The truck on the ticket (${facts.truck}) is this load's truck.`);
    if (truckMatch === false) warnings.push(`The ticket shows truck ${facts.truck}; this load is on truck ${load.truck}.`);
    const lineId = lineFor(load, facts.material);
    const materialHit = Boolean(facts.material) && load.lines.some((l) => materialMatches(facts.material, l.description));
    if (materialHit) why.push(`The material on the ticket (${facts.material}) is on this load.`);

    return {
      m: { load, step, why, warnings, lineId },
      keys: [STEP_ORDER.indexOf(step), truckMatch === true ? 0 : truckMatch === false ? 2 : 1, materialHit ? 0 : 1, timeKey, load.loadNumber],
    };
  });

  scored.sort((a, b) => {
    for (let i = 0; i < a.keys.length; i++) if (a.keys[i] !== b.keys[i]) return a.keys[i] - b.keys[i];
    return 0;
  });
  const [first, second] = scored;
  // Only a near time or the load number told the first two apart: say so, so the driver looks twice (planned starts
  // within an hour, taps within 15 minutes).
  const near = !second ? false : first.m.step === "planned" ? Math.abs(second.keys[3] - first.keys[3]) < 60 : first.m.step === "in_progress" || first.m.step === "just_left" ? Math.abs(second.keys[3] - first.keys[3]) < 15 * 60_000 : second.keys[3] === first.keys[3];
  const close = Boolean(second && first.keys.slice(0, 3).every((k, i) => k === second.keys[i]) && near);
  return { pick: first.m, close, others: scored.slice(1).map((s) => s.m) };
}

/** "Load 3 for Sample Builders · 22.4 t · ticket 40123", from what is on the screen now (parts left out when empty). */
export function scanSummary(v: { loadNumber: number; customer: string | null; quantity: string; unitLabel?: string | null; ticketNumber: string }): string {
  const parts = [`Load ${v.loadNumber}${v.customer ? ` for ${v.customer}` : ""}`];
  if (v.quantity.trim()) parts.push(`${v.quantity.trim()}${v.unitLabel ? ` ${v.unitLabel}` : ""}`);
  if (v.ticketNumber.trim()) parts.push(`ticket ${v.ticketNumber.trim()}`);
  return parts.join(" · ");
}

/** For My Day: whether a load today takes a ticket (the Scan ticket button is shown only then). */
export function scanEnabled(assignments: ReadonlyArray<{ load: { date: string }; can_submit_ticket: boolean }>, today: string): boolean {
  return assignments.some((a) => a.load.date === today && a.can_submit_ticket);
}

/** The taps waiting on the phone, from the outbox's stop items (B133). */
export function queuedTaps(items: ReadonlyArray<{ kind: string; status: string; payload: Record<string, unknown> }>): QueuedTap[] {
  return items
    .filter((i) => i.kind === "stop" && i.status === "waiting")
    .map((i) => ({ load: String(i.payload.load ?? ""), stop: String(i.payload.stop ?? ""), event: i.payload.event === "depart" ? ("depart" as const) : ("arrive" as const), at: String(i.payload.at ?? "") }))
    .filter((t) => t.load && t.stop && t.at);
}
