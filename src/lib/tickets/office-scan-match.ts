import { normalizeRef } from "@/lib/ai/ticket-reading";
import { materialMatches } from "@/lib/driver/scan-match";
import { formatDate } from "@/lib/dates";
import { formatTime } from "@/lib/orders/schedule";

// SCAN2 "Scan ticket" for owners and the office (owner 2026-11-29: "If I'm the owner or office I should just be able to
// do a quick scan and ai takes care of rest"). Which of the company's loads a scanned paper ticket belongs to, across
// every driver and truck. Taviron decides with fixed rules, never the AI: the AI (when it is on) only supplies what is
// printed on the ticket, or the person types it. Pure (no network, storage or clock of its own), so the same rules run
// in the unit tests (tests/unit/office-scan-match.test.ts). The driver's own Scan ticket keeps its rules
// (src/lib/driver/scan-match.ts): a driver's loads are few and their taps say where they are; the office has neither.
//
// Which loads: the planned loads of today and of the day the ticket shows, with an active truck and driver, at the
// person's dispatch bases (the database already limits what a base-limited person can read; `bases` repeats it), and
// without a live ticket (a truck-day job takes one ticket per trip, so it stays in).
//
// The evidence, each scored and explained in plain words (a contradiction counts against the load and is shown):
//   number   the ticket number is a known reference of the load (an order stop's reference)      +100
//   truck    the truck printed on the ticket is the load's truck                                  +50 / -50
//   date     the date on the ticket is the load's day                                             +20 / -20
//   pickup   the pit's own file lists this ticket number at the order's pickup                    +15 / -15
//   material the material on the ticket is on the order                                           +15 / -15
//   time     the delivery time typed is inside the load's window (within 30 minutes)                +10 / -10 (over 1 h out)
// Taviron picks a load only when it clearly wins: a number match, or the truck matches with nothing against it, and
// 20 points ahead of the next; or it is the only load waiting with nothing against it. Otherwise the person chooses
// from a short ranked list. A ticket number already on a live ticket is a possible second copy: warned, whatever load.

export interface OfficeScanLoad {
  loadId: string;
  loadNumber: number;
  /** ISO date of the load. */
  date: string;
  /** "HH:MM:SS" planned window, local business time. */
  start: string;
  end: string;
  orderId: string;
  orderNumber: string;
  customer: string | null;
  project: string;
  /** The order's dispatch base (null: no base). */
  baseId: string | null;
  truck: string | null;
  driver: string | null;
  lines: Array<{ id: string; description: string; unit_code: string }>;
  planned: { quantity: number | string | null; unit: string | null };
  /** The order's pickup (one of the company's locations). */
  pickupId: string | null;
  pickup: string | null;
  /** Live tickets of the load (voided and superseded left out). */
  tickets: Array<{ id: string; number: string }>;
  /** A truck-day job: one ticket per trip, so an earlier ticket does not finish the load. */
  perTrip: boolean;
  /** Numbers known for the load before its ticket: the order's stop references. */
  refs: Array<{ number: string; label: string }>;
}

/** What is known from the ticket: read by AI from the photo, or typed. All optional. */
export interface OfficeScanFacts {
  /** The paper / scale ticket number. */
  paper?: string | null;
  /** The company's printed pad number (TKP1). */
  pad?: string | null;
  truck?: string | null;
  material?: string | null;
  /** The date on the ticket (ISO). */
  date?: string | null;
  /** The delivery time as the person typed it ("HH:MM"); left out while it is only a default. */
  time?: string | null;
  /** The pit's own file (PT1) lists this ticket number at this location. */
  pit?: { locationId: string; name: string } | null;
}

/** A live ticket that already carries the scanned number. */
export interface ExistingTicket {
  id: string;
  number: string;
  paper: string | null;
  pad: string | null;
  /** "ORD-1042 load 2 for Sample Builders". */
  where: string;
}

export interface OfficeCandidate {
  load: OfficeScanLoad;
  score: number;
  /** Why this load, in plain words, most important first. */
  why: string[];
  /** What speaks against it (the truck or the date differs, another material). */
  warnings: string[];
  /** The order line the ticket is for; null when the person must choose. */
  lineId: string | null;
}

export interface OfficeScanMatch {
  /** "pick": Taviron's pick, with its reasons; "choose": the person picks from `candidates`; "none": nothing fits. */
  kind: "pick" | "choose" | "none";
  pick: OfficeCandidate | null;
  /** Every load that takes the ticket, best first. */
  candidates: OfficeCandidate[];
  /** How many of `candidates` the short list shows first: those that fit about as well as the best (at most SHORT_LIST). */
  shortList: number;
  /** Live tickets that already carry this number: a possible second copy. */
  duplicates: Array<{ ticket: ExistingTicket; message: string }>;
  /** When nothing fits or the person must choose: what to do, in plain words. */
  message?: string;
}

/** The short list: never more than this many loads to choose from. */
export const SHORT_LIST = 5;
/** How far ahead the first load must be to be picked by Taviron. */
export const CLEAR_LEAD = 20;

/** A truck unit as compared: "Truck 104", "#104", "T-104" and "104" are the same unit; "T104" and "T-104" too. */
export function truckKey(s: string | null | undefined): string {
  const k = normalizeRef(s ?? "");
  return k.replace(/^(TRUCK|TRK|UNIT|NO)(?=\d)/, "");
}
const sameTruck = (a: string, b: string) => {
  const x = truckKey(a);
  const y = truckKey(b);
  if (!x || !y) return false;
  // "T104" on the ticket for unit "104" (and the other way round): a letter in front of the same digits.
  return x === y || x.replace(/^[A-Z](?=\d)/, "") === y || y.replace(/^[A-Z](?=\d)/, "") === x;
};
const sameRef = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && normalizeRef(a) && normalizeRef(a) === normalizeRef(b));

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : NaN;
};

/** "Load 3 for Sample Builders" (the customer left out when unknown). */
export const loadName = (l: Pick<OfficeScanLoad, "loadNumber" | "customer">) => `Load ${l.loadNumber}${l.customer ? ` for ${l.customer}` : ""}`;

/** The order line the ticket is for: the only one, or the one whose material matches; otherwise the person chooses. */
export function officeLineFor(load: Pick<OfficeScanLoad, "lines">, material: string | null | undefined): string | null {
  if (load.lines.length === 1) return load.lines[0].id;
  const hits = load.lines.filter((l) => materialMatches(material, l.description));
  return hits.length === 1 ? hits[0].id : null;
}

/** Live tickets that carry the scanned pad or paper number, or whose Taviron number it is (a printed copy). */
export function duplicateWarnings(facts: OfficeScanFacts, existing: readonly ExistingTicket[]): OfficeScanMatch["duplicates"] {
  const out: OfficeScanMatch["duplicates"] = [];
  for (const t of existing) {
    if (facts.pad && t.pad && facts.pad.trim() === t.pad.trim()) {
      out.push({ ticket: t, message: `Pad ticket ${facts.pad.trim()} is already on ticket ${t.number} (${t.where}). This may be a second copy of the same ticket.` });
    } else if (facts.paper && sameRef(facts.paper, t.paper)) {
      out.push({ ticket: t, message: `Paper ticket ${facts.paper.trim()} is already on ticket ${t.number} (${t.where}). This may be a second copy of the same ticket.` });
    } else if (facts.paper && sameRef(facts.paper, t.number)) {
      out.push({ ticket: t, message: `${facts.paper.trim()} is Taviron's own ticket ${t.number} (${t.where}), already entered. This looks like a printed copy of it.` });
    }
  }
  return out;
}

/**
 * Taviron's pick for a scanned ticket among the company's loads. `bases` is the person's dispatch bases (null: every
 * base). `today` is the company's business day.
 */
export function matchOfficeScan(input: {
  loads: readonly OfficeScanLoad[];
  today: string;
  bases: readonly string[] | null;
  facts?: OfficeScanFacts;
  existing?: readonly ExistingTicket[];
}): OfficeScanMatch {
  const facts = input.facts ?? {};
  const duplicates = duplicateWarnings(facts, input.existing ?? []);
  const days = new Set([input.today, ...(facts.date ? [facts.date] : [])]);
  const open = input.loads.filter((l) =>
    days.has(l.date)
    // Records without a base stay visible to everyone, as in the database's base rule (20261120000200).
    && (input.bases === null || l.baseId === null || input.bases.includes(l.baseId))
    && (l.perTrip || l.tickets.length === 0));
  if (!open.length) {
    const when = facts.date && facts.date !== input.today ? `today or on ${formatDate(facts.date)}` : "today";
    return { kind: "none", pick: null, candidates: [], shortList: 0, duplicates, message: `No load ${when} is waiting for a ticket. Check the date on the ticket, or enter it from the load on the Tickets page.` };
  }
  const typed = facts.time ? minutes(facts.time) : NaN;
  const number = facts.paper?.trim() || facts.pad?.trim() || "";

  const scored: Array<OfficeCandidate & { against: number; distance: number }> = open.map((load) => {
    const why: string[] = [];
    const warnings: string[] = [];
    let score = 0;
    let against = 0;

    const ref = number ? load.refs.find((r) => sameRef(r.number, number)) : undefined;
    if (ref) { score += 100; why.push(`The ticket number ${number} is ${ref.label} on this load.`); }

    if (facts.truck?.trim() && load.truck) {
      if (sameTruck(facts.truck, load.truck)) { score += 50; why.push(`Truck ${load.truck} on the ticket is this load's truck${load.driver ? ` (${load.driver} driving)` : ""}.`); }
      else { score -= 50; against++; warnings.push(`The ticket shows truck ${facts.truck.trim()}; this load is on truck ${load.truck}.`); }
    }

    if (facts.date) {
      if (facts.date === load.date) { score += 20; why.push(`The ticket is dated ${formatDate(facts.date)}, this load's day.`); }
      else { score -= 20; against++; warnings.push(`The ticket is dated ${formatDate(facts.date)}; this load is on ${formatDate(load.date)}.`); }
    }

    if (facts.pit && load.pickupId) {
      if (facts.pit.locationId === load.pickupId) { score += 15; why.push(`The file from ${facts.pit.name} lists this ticket, and the order loads at ${facts.pit.name}.`); }
      else { score -= 15; against++; warnings.push(`The file from ${facts.pit.name} lists this ticket; this order loads at ${load.pickup ?? "another pickup"}.`); }
    }

    if (facts.material?.trim() && load.lines.length) {
      if (load.lines.some((l) => materialMatches(facts.material, l.description))) { score += 15; why.push(`The material on the ticket (${facts.material.trim()}) is on this order.`); }
      else { score -= 15; against++; warnings.push(`The ticket shows ${facts.material.trim()}; this order carries ${load.lines.map((l) => l.description).join(", ")}.`); }
    }

    const s = minutes(load.start);
    const e = minutes(load.end);
    let distance = Number.isFinite(s) ? s : Infinity;
    if (Number.isFinite(typed) && Number.isFinite(s) && Number.isFinite(e)) {
      distance = typed < s ? s - typed : typed > e ? typed - e : 0;
      if (distance <= 30) { score += 10; why.push(`Delivered at ${formatTime(facts.time!)}, within this load's planned ${formatTime(load.start)} to ${formatTime(load.end)}.`); }
      else if (distance > 60) { score -= 10; warnings.push(`Delivered at ${formatTime(facts.time!)}; this load was planned for ${formatTime(load.start)} to ${formatTime(load.end)}.`); }
    }
    if (load.perTrip && load.tickets.length) why.push(`A truck-day job: ${load.tickets.length === 1 ? "1 trip has" : `${load.tickets.length} trips have`} a ticket so far, one ticket per trip.`);

    return { load, score, why, warnings, lineId: officeLineFor(load, facts.material), against, distance };
  });

  scored.sort((a, b) => b.score - a.score || a.distance - b.distance || a.load.orderNumber.localeCompare(b.load.orderNumber) || a.load.loadNumber - b.load.loadNumber);
  const candidates: OfficeCandidate[] = scored.map((c) => ({ load: c.load, score: c.score, why: c.why, warnings: c.warnings, lineId: c.lineId }));
  const [first, second] = scored;
  const shortList = Math.min(SHORT_LIST, Math.max(2, scored.filter((c) => c.score > first.score - CLEAR_LEAD).length), scored.length);
  const lead = !second || first.score - second.score >= CLEAR_LEAD;
  const numberWin = first.why.some((w) => w.startsWith("The ticket number"));
  const truckWin = first.why.some((w) => w.startsWith("Truck ")) && first.against === 0;
  const onlyOne = scored.length === 1 && first.against === 0;
  if (onlyOne) {
    first.why.push(`It is the only load ${first.load.date === input.today ? "today" : `on ${formatDate(first.load.date)}`} still waiting for its ticket.`);
    return { kind: "pick", pick: candidates[0], candidates, shortList, duplicates };
  }
  if ((numberWin || truckWin) && lead) return { kind: "pick", pick: candidates[0], candidates, shortList, duplicates };
  return {
    kind: "choose",
    pick: null,
    candidates,
    shortList,
    duplicates,
    message: facts.truck?.trim() || number
      ? "More than one load could be this ticket. Choose the right one."
      : "Taviron needs the truck or the ticket number to find the load. Type the truck number from the ticket, or choose the load.",
  };
}

/** "Truck 104 · Load 3 for Sample Builders · 22.4 t · ticket 40123", from what is on the screen now. */
export function officeScanSummary(v: { truck: string | null; loadNumber: number; customer: string | null; quantity: string; unitLabel?: string | null; ticketNumber: string }): string {
  const parts = [...(v.truck ? [`Truck ${v.truck}`] : []), loadName(v)];
  if (v.quantity.trim()) parts.push(`${v.quantity.trim()}${v.unitLabel ? ` ${v.unitLabel}` : ""}`);
  if (v.ticketNumber.trim()) parts.push(`ticket ${v.ticketNumber.trim()}`);
  return parts.join(" · ");
}
