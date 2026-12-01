/**
 * Phone location for drivers (PHONE1, owner 2026-11-30; GPS1 rules 2026-11-28). Pure rules, unit tested in
 * tests/unit/driver-location.test.ts; the phone side is src/components/driver/phone-location.tsx and the database
 * checks everything again (migration 20261120027500).
 *
 *   - Areas: a circle of AREA_RADIUS_M around the pit (the order's pickup location) and the job site. Arrived when the
 *     phone has been inside for AREA_DWELL_MS (two fixes) and is slow, or inside for AREA_LONG_DWELL_MS; Left when it
 *     has been beyond AREA_EXIT_M for AREA_DWELL_MS (a wider circle, so a fix wobbling at the edge does not record
 *     Left and Arrived again).
 *   - Moving: above MOVING_SPEED_MPS on two fixes in a row; stopped again once below STOPPED_SPEED_MPS for
 *     STOPPED_AFTER_MS (a red light or a creeping pit queue does not open the full app), or when no fix came for
 *     STALE_FIX_MS.
 *   - Only fixes at least as precise as LOCATION_MAX_ACCURACY_M count for areas and speed.
 */

/** Radius of the pit and job-site areas, metres. The database uses the same value (private.location_area_radius_m). */
export const AREA_RADIUS_M = 300;
/** Left is recorded only beyond this distance (1.5 times the radius). */
export const AREA_EXIT_M = 450;
/** Fixes less precise than this are not used (private.location_max_accuracy_m). */
export const LOCATION_MAX_ACCURACY_M = 100;
/** How long the phone must be inside (Arrived) or outside (Left) before it is recorded. */
export const AREA_DWELL_MS = 15_000;
/** Inside this long counts as Arrived even while still rolling (a large pit driven around slowly). */
export const AREA_LONG_DWELL_MS = 90_000;
/** Moving: above about 10 mph. */
export const MOVING_SPEED_MPS = 4.5;
/** Stopped: below about 3 mph... */
export const STOPPED_SPEED_MPS = 1.5;
/** ...for this long. */
export const STOPPED_AFTER_MS = 60_000;
/** No fix for this long: not treated as moving any more (no signal must never lock the driver out). */
export const STALE_FIX_MS = 90_000;
/** A position is kept for dispatch every 30 seconds or 200 metres, whichever comes first, and sent every 2 minutes. */
export const POSITION_EVERY_MS = 30_000;
export const POSITION_EVERY_M = 200;
export const SEND_EVERY_MS = 120_000;
/** At most this many positions per send (the database takes 60) and kept on the phone while there is no signal. */
export const SEND_BATCH = 60;
export const KEEP_AT_MOST = 240;

export interface Point { lat: number; lng: number }
export interface Fix extends Point {
  /** Milliseconds since the epoch. */
  at: number;
  /** Metres. */
  accuracy: number;
  /** Metres per second, when the phone reports it. */
  speed: number | null;
}

type Num = number | string | null | undefined;
export interface PlanStop { arrived_at: string | null; departed_at: string | null; arrived_how: "location" | "declined" | null; departed_how: "location" | "declined" | null }
export interface PlanPlace { name: string; lat: Num; lng: Num; address?: string }
export interface PlanLoad {
  load_id: string;
  assignment_id: string;
  order_number: string;
  load_number: number;
  start_time: string;
  truck: string | null;
  truck_day: boolean;
  released: boolean;
  /** An order with its own stops (freight): those are tapped, never recorded from the location. */
  has_stops: boolean;
  tickets: number;
  pickup: PlanPlace | null;
  site: PlanPlace;
  stops: Partial<Record<"pickup" | "site", PlanStop>>;
}
export interface LocationPlan {
  /** null: the driver has not been asked yet. */
  sharing: boolean | null;
  /** false in a demo company: positions are not stored. */
  store: boolean;
  radius_m: number;
  today: string;
  timezone: string;
  /** Positions are sent now: from the first arrival of the day until the last delivery is done. */
  window_open: boolean;
  loads: PlanLoad[];
}

/** A valid map point, or null (missing, out of range, or the 0,0 that means "not set"). */
export function toPoint(p: { lat: Num; lng: Num } | null | undefined): Point | null {
  if (!p) return null;
  const lat = p.lat === null || p.lat === undefined || p.lat === "" ? NaN : Number(p.lat);
  const lng = p.lng === null || p.lng === undefined || p.lng === "" ? NaN : Number(p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

/** Great-circle distance in metres. */
export function distanceM(a: Point, b: Point): number {
  const r = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

const stopOf = (l: PlanLoad, s: "pickup" | "site"): PlanStop => l.stops[s] ?? { arrived_at: null, departed_at: null, arrived_how: null, departed_how: null };

/** A load the driver still has to do today: no ticket yet, not delivered (job site left), not released (truck day). */
export function loadOpen(l: PlanLoad): boolean {
  if (l.truck_day) return !l.released;
  return l.tickets === 0 && !stopOf(l, "site").departed_at;
}

/** The load the driver is on or goes to next: the first open one of today, in the order they start. */
export function currentLoad(plan: Pick<LocationPlan, "loads"> | null): PlanLoad | null {
  if (!plan) return null;
  return [...plan.loads].sort((a, b) => a.start_time.localeCompare(b.start_time) || a.load_number - b.load_number).find(loadOpen) ?? null;
}

/** Where the current load goes now: the pit until it is left (when the order names one), then the job site. */
export function destination(l: PlanLoad): { step: "pickup" | "site"; place: PlanPlace } {
  if (l.pickup && !stopOf(l, "pickup").departed_at) return { step: "pickup", place: l.pickup };
  return { step: "site", place: l.site };
}

/** What the phone watches for now: one place and one event of the current load. */
export interface WatchTarget { loadId: string; stop: "pickup" | "site"; event: "arrive" | "depart"; place: Point; name: string }

/** The next event of a place, or null when both are recorded or the automatic one was declined (a tap still works). */
function pending(s: PlanStop): "arrive" | "depart" | null | "declined" {
  if (!s.arrived_at) return s.arrived_how === "declined" ? "declined" : "arrive";
  if (!s.departed_at) return s.departed_how === "declined" ? "declined" : "depart";
  return null;
}

/**
 * The place and event the phone records next, or null. Only the pit and the job site of an ordinary load (orders with
 * their own stops and truck-day jobs are tapped). The pit comes first while it is still to do and has a map location;
 * when the driver declined an automatic time there, the phone moves on to the job site.
 */
export function watchTarget(plan: LocationPlan | null): WatchTarget | null {
  const l = currentLoad(plan);
  if (!l || l.truck_day || l.has_stops) return null;
  const pit = l.pickup ? toPoint(l.pickup) : null;
  if (pit && l.pickup) {
    const p = pending(stopOf(l, "pickup"));
    if (p === "arrive" || p === "depart") return { loadId: l.load_id, stop: "pickup", event: p, place: pit, name: l.pickup.name };
  }
  const site = toPoint(l.site);
  if (!site) return null;
  const s = pending(stopOf(l, "site"));
  if (s === "arrive" || s === "depart") return { loadId: l.load_id, stop: "site", event: s, place: site, name: l.site.name };
  return null;
}

export const targetKey = (t: Pick<WatchTarget, "loadId" | "stop" | "event">) => `${t.loadId}:${t.stop}:${t.event}`;

/** Progress toward one event: when the phone was first inside (Arrived) or outside (Left), and how many fixes since. */
export interface AreaState { key: string | null; since: Fix | null; count: number }
export const AREA_START: AreaState = { key: null, since: null, count: 0 };

/**
 * One fix against the watched place. Returns the new state and, when the event is due, the time to record (when the
 * phone was first inside, or first outside) with that fix. `slow`: the truck is not moving fast (see `motionStep`).
 */
export function areaStep(state: AreaState, fix: Fix, target: WatchTarget, slow: boolean, radius = AREA_RADIUS_M): { state: AreaState; due: Fix | null } {
  const key = targetKey(target);
  const s = state.key === key ? state : { ...AREA_START, key };
  if (fix.accuracy > LOCATION_MAX_ACCURACY_M) return { state: s, due: null };
  const d = distanceM(fix, target.place);
  const exit = Math.max(AREA_EXIT_M, radius * 1.5);
  const counts = target.event === "arrive" ? d <= radius : d >= exit;
  if (!counts) return { state: { key, since: null, count: 0 }, due: null };
  const since = s.since ?? fix;
  const next = { key, since, count: s.count + 1 };
  const held = fix.at - since.at;
  const due = next.count >= 2 && held >= AREA_DWELL_MS && (target.event === "depart" || slow || held >= AREA_LONG_DWELL_MS);
  return { state: due ? { key, since: null, count: 0 } : next, due: due ? since : null };
}

/** Moving or not, from the speeds of the last fixes. */
export interface MotionState { moving: boolean; last: Fix | null; fast: number; slowSince: number | null }
export const MOTION_START: MotionState = { moving: false, last: null, fast: 0, slowSince: null };

/** The fix's speed: as the phone reports it, else worked out from the previous fix (null when it cannot be). */
export function speedOf(fix: Fix, prev: Fix | null): number | null {
  if (fix.speed !== null && Number.isFinite(fix.speed) && fix.speed >= 0) return fix.speed;
  if (!prev) return null;
  const dt = (fix.at - prev.at) / 1000;
  if (dt < 1) return null;
  return distanceM(prev, fix) / dt;
}

export function motionStep(state: MotionState, fix: Fix): MotionState {
  if (fix.accuracy > LOCATION_MAX_ACCURACY_M) return state;
  const v = speedOf(fix, state.last);
  const base = { ...state, last: fix };
  if (v === null) return base;
  if (v >= MOVING_SPEED_MPS) {
    const fast = state.fast + 1;
    return { ...base, fast, slowSince: null, moving: state.moving || fast >= 2 };
  }
  if (v < STOPPED_SPEED_MPS) {
    const slowSince = state.slowSince ?? fix.at;
    return { ...base, fast: 0, slowSince, moving: state.moving && fix.at - slowSince < STOPPED_AFTER_MS };
  }
  // Between the two: keep what it was (rolling slowly), but a new start needs two fast fixes again.
  return { ...base, fast: 0 };
}

/** Moving right now: the state says so and its last fix is recent. */
export function movingNow(state: MotionState, now: number): boolean {
  return state.moving && !!state.last && now - state.last.at < STALE_FIX_MS;
}

/** Slow enough for an arrival: below the moving speed at this fix (`prev` is the fix before it). Unknown is not slow. */
export function isSlow(prev: Fix | null, fix: Fix): boolean {
  const v = speedOf(fix, prev);
  return v !== null && v < MOVING_SPEED_MPS;
}

/** Keep this fix for dispatch: the first, or 30 seconds or 200 metres after the last one kept. */
export function shouldKeep(lastKept: Fix | null, fix: Fix): boolean {
  if (fix.accuracy > LOCATION_MAX_ACCURACY_M * 2) return false;
  if (!lastKept) return true;
  return fix.at - lastKept.at >= POSITION_EVERY_MS || distanceM(lastKept, fix) >= POSITION_EVERY_M;
}

/** A position as the database takes it. */
export const toSent = (f: Fix) => ({ at: new Date(f.at).toISOString(), lat: Math.round(f.lat * 1e6) / 1e6, lng: Math.round(f.lng * 1e6) / 1e6, accuracy: Math.round(f.accuracy), speed: f.speed === null ? null : Math.round(f.speed * 10) / 10 });

/** Positions waiting on the phone: the newest KEEP_AT_MOST. */
export function keepNewest<T>(list: T[], max = KEEP_AT_MOST): T[] {
  return list.length > max ? list.slice(list.length - max) : list;
}

/** "Arrived at Pit 3, 7:42 AM" / "Left North job, 9:05 AM". */
export function autoMessage(event: "arrive" | "depart", name: string, at: string | number, timeZone: string): string {
  const t = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(new Date(at));
  return `${event === "arrive" ? "Arrived at" : "Left"} ${name}, ${t}`;
}

/** The driving screen shows only on the driver's own pages, while the phone is moving. */
export function drivingScreen(moving: boolean, path: string | null): boolean {
  return moving && !!path && (path === "/driver" || path.startsWith("/driver/"));
}
