import { describe, expect, it } from "vitest";
import {
  AREA_DWELL_MS, AREA_EXIT_M, AREA_LONG_DWELL_MS, AREA_RADIUS_M, AREA_START, LOCATION_MAX_ACCURACY_M, MOTION_START, MOVING_SPEED_MPS,
  STALE_FIX_MS, STOPPED_AFTER_MS, areaStep, autoMessage, currentLoad, destination, distanceM, drivingScreen, isSlow, keepNewest,
  motionStep, movingNow, shouldKeep, toPoint, toSent, watchTarget, type Fix, type LocationPlan, type PlanLoad, type PlanStop,
} from "@/lib/driver/location";

// Phone location (PHONE1): the area rules (Arrived / Left), moving and stopped, which place is watched, and what is
// kept for dispatch. The database checks the same things again (tests/db/phone-location.test.ts).

const PIT = { lat: 40.1, lng: -86.1 };
const SITE = { lat: 40.19, lng: -86.1 };
const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111_320, lng: p.lng });
const T0 = Date.UTC(2026, 11, 1, 13, 0, 0);
const fix = (p: { lat: number; lng: number }, s: number, extra: Partial<Fix> = {}): Fix => ({ ...p, at: T0 + s * 1000, accuracy: 10, speed: 0, ...extra });

const stop = (x: Partial<PlanStop> = {}): PlanStop => ({ arrived_at: null, departed_at: null, arrived_how: null, departed_how: null, ...x });
const load = (x: Partial<PlanLoad> = {}): PlanLoad => ({
  load_id: "L1", assignment_id: "A1", order_number: "SO-1", load_number: 1, start_time: "07:00:00", truck: "103", truck_day: false, released: false,
  has_stops: false, tickets: 0, pickup: { name: "Pit 3", ...PIT }, site: { name: "North job", ...SITE, address: "1 Main St, Carmel" }, stops: {}, ...x,
});
const plan = (loads: PlanLoad[], x: Partial<LocationPlan> = {}): LocationPlan => ({ sharing: true, store: true, radius_m: AREA_RADIUS_M, today: "2026-12-01", timezone: "America/Indiana/Indianapolis", window_open: false, loads, ...x });

describe("constants", () => {
  it("are the documented ones", () => {
    expect(AREA_RADIUS_M).toBe(300);
    expect(AREA_EXIT_M).toBe(450);
    expect(LOCATION_MAX_ACCURACY_M).toBe(100);
    expect(MOVING_SPEED_MPS).toBeCloseTo(4.5); // about 10 mph
    expect(STOPPED_AFTER_MS).toBe(60_000);
  });
});

describe("distance and points", () => {
  it("measures metres and rejects missing or 0,0 points", () => {
    expect(distanceM(PIT, north(PIT, 250))).toBeGreaterThan(245);
    expect(distanceM(PIT, north(PIT, 250))).toBeLessThan(255);
    expect(toPoint({ lat: "40.1", lng: "-86.1" })).toEqual(PIT);
    expect(toPoint({ lat: null, lng: -86 })).toBeNull();
    expect(toPoint({ lat: 0, lng: 0 })).toBeNull();
    expect(toPoint({ lat: 95, lng: 0 })).toBeNull();
  });
});

describe("which place is watched", () => {
  it("the pit first, then the job site, of the first open load", () => {
    expect(watchTarget(plan([load()]))).toMatchObject({ loadId: "L1", stop: "pickup", event: "arrive", name: "Pit 3" });
    expect(watchTarget(plan([load({ stops: { pickup: stop({ arrived_at: "x" }) } })]))).toMatchObject({ stop: "pickup", event: "depart" });
    expect(watchTarget(plan([load({ stops: { pickup: stop({ arrived_at: "x", departed_at: "y" }) } })]))).toMatchObject({ stop: "site", event: "arrive", name: "North job" });
    expect(watchTarget(plan([load({ stops: { pickup: stop({ arrived_at: "x", departed_at: "y" }), site: stop({ arrived_at: "z" }) } })]))).toMatchObject({ stop: "site", event: "depart" });
  });

  it("moves on to the next load once the job site is left or a ticket is in", () => {
    const done = load({ stops: { pickup: stop({ arrived_at: "a", departed_at: "b" }), site: stop({ arrived_at: "c", departed_at: "d" }) } });
    const next = load({ load_id: "L2", load_number: 2, start_time: "09:30:00" });
    expect(currentLoad(plan([next, done]))?.load_id).toBe("L2");
    expect(watchTarget(plan([done, next]))).toMatchObject({ loadId: "L2", stop: "pickup", event: "arrive" });
    expect(currentLoad(plan([load({ tickets: 1 }), next]))?.load_id).toBe("L2");
    expect(watchTarget(plan([done]))).toBeNull();
  });

  it("a declined automatic time is left to the driver; a place without a map location is skipped", () => {
    expect(watchTarget(plan([load({ stops: { pickup: stop({ arrived_how: "declined" }) } })]))).toMatchObject({ stop: "site", event: "arrive" });
    expect(watchTarget(plan([load({ pickup: { name: "Pit 3", lat: null, lng: null } })]))).toMatchObject({ stop: "site" });
    expect(watchTarget(plan([load({ pickup: null })]))).toMatchObject({ stop: "site" });
    expect(watchTarget(plan([load({ pickup: null, site: { name: "North job", lat: null, lng: null } })]))).toBeNull();
  });

  it("orders with their own stops and truck-day jobs are tapped, never automatic", () => {
    expect(watchTarget(plan([load({ has_stops: true })]))).toBeNull();
    expect(watchTarget(plan([load({ truck_day: true })]))).toBeNull();
    expect(currentLoad(plan([load({ truck_day: true, released: true })]))).toBeNull();
  });

  it("the driving screen shows the pit until it is left, then the job site", () => {
    expect(destination(load())).toMatchObject({ step: "pickup", place: { name: "Pit 3" } });
    expect(destination(load({ stops: { pickup: stop({ arrived_at: "a", departed_at: "b" }) } }))).toMatchObject({ step: "site", place: { name: "North job" } });
    expect(destination(load({ pickup: null }))).toMatchObject({ step: "site" });
  });
});

describe("Arrived and Left from the area", () => {
  const arrive = watchTarget(plan([load()]))!;
  const depart = watchTarget(plan([load({ stops: { pickup: stop({ arrived_at: "x" }) } })]))!;

  it("records Arrived after two fixes inside for the dwell time while slow, at the first fix inside", () => {
    let r = areaStep(AREA_START, fix(north(PIT, 900), 0), arrive, true);
    expect(r.due).toBeNull();
    r = areaStep(r.state, fix(north(PIT, 200), 5), arrive, true);
    expect(r.due).toBeNull();
    r = areaStep(r.state, fix(north(PIT, 120), 10), arrive, true);
    expect(r.due).toBeNull(); // 5 s inside: not yet
    r = areaStep(r.state, fix(north(PIT, 50), 5 + AREA_DWELL_MS / 1000), arrive, true);
    expect(r.due?.at).toBe(T0 + 5000);
    expect(r.state.count).toBe(0);
  });

  it("does not record Arrived when driving through the area fast, unless the truck stays inside long", () => {
    let r = areaStep(AREA_START, fix(north(PIT, -250), 0, { speed: 15 }), arrive, false);
    r = areaStep(r.state, fix(north(PIT, 100), 20, { speed: 15 }), arrive, false);
    expect(r.due).toBeNull();
    r = areaStep(r.state, fix(north(PIT, 400), 40, { speed: 15 }), arrive, false); // out the other side
    expect(r.due).toBeNull();
    expect(r.state.count).toBe(0);
    let s = areaStep(AREA_START, fix(PIT, 0, { speed: 6 }), arrive, false);
    s = areaStep(s.state, fix(PIT, AREA_LONG_DWELL_MS / 1000, { speed: 6 }), arrive, false);
    expect(s.due?.at).toBe(T0);
  });

  it("ignores imprecise fixes and starts over when the watched event changes", () => {
    let r = areaStep(AREA_START, fix(PIT, 0, { accuracy: 250 }), arrive, true);
    r = areaStep(r.state, fix(PIT, 30, { accuracy: 250 }), arrive, true);
    expect(r.due).toBeNull();
    expect(r.state.count).toBe(0);
    r = areaStep(AREA_START, fix(PIT, 0), arrive, true);
    const other = areaStep(r.state, fix(PIT, 30), depart, true);
    expect(other.due).toBeNull();
    expect(other.state.key).not.toBe(r.state.key);
  });

  it("records Left only beyond the wider exit circle, at the first fix outside it", () => {
    let r = areaStep(AREA_START, fix(north(PIT, 350), 0, { speed: 8 }), depart, false);
    r = areaStep(r.state, fix(north(PIT, 400), 30, { speed: 8 }), depart, false);
    expect(r.due).toBeNull(); // past the radius, not past the exit circle (no flapping at the edge)
    r = areaStep(r.state, fix(north(PIT, AREA_EXIT_M + 20), 40, { speed: 12 }), depart, false);
    r = areaStep(r.state, fix(north(PIT, 900), 40 + AREA_DWELL_MS / 1000, { speed: 12 }), depart, false);
    expect(r.due?.at).toBe(T0 + 40_000);
    // A larger radius from the server widens the exit too.
    const wide = areaStep(AREA_START, fix(north(PIT, 500), 0), depart, false, 400);
    expect(wide.state.count).toBe(0);
  });
});

describe("moving and stopped", () => {
  it("is moving after two fast fixes, and stopped after a minute slow", () => {
    let m = motionStep(MOTION_START, fix(PIT, 0, { speed: 12 }));
    expect(m.moving).toBe(false);
    m = motionStep(m, fix(PIT, 2, { speed: 13 }));
    expect(m.moving).toBe(true);
    m = motionStep(m, fix(PIT, 10, { speed: 0 }));
    expect(m.moving).toBe(true); // a red light
    m = motionStep(m, fix(PIT, 40, { speed: 0.5 }));
    expect(m.moving).toBe(true);
    m = motionStep(m, fix(PIT, 10 + STOPPED_AFTER_MS / 1000, { speed: 0 }));
    expect(m.moving).toBe(false);
  });

  it("works out the speed from positions when the phone gives none, and ignores imprecise fixes", () => {
    let m = motionStep(MOTION_START, fix(PIT, 0, { speed: null }));
    m = motionStep(m, fix(north(PIT, 100), 5, { speed: null })); // 20 m/s
    m = motionStep(m, fix(north(PIT, 200), 10, { speed: null }));
    expect(m.moving).toBe(true);
    const before = m;
    expect(motionStep(m, fix(PIT, 15, { speed: 0, accuracy: 500 }))).toBe(before);
  });

  it("a slow roll in a pit queue never starts it; a lost signal ends it", () => {
    let m = MOTION_START;
    for (let i = 0; i < 10; i++) m = motionStep(m, fix(PIT, i * 3, { speed: i % 2 ? 5 : 1 }));
    expect(m.moving).toBe(false);
    m = motionStep(motionStep(MOTION_START, fix(PIT, 0, { speed: 20 })), fix(PIT, 1, { speed: 20 }));
    expect(movingNow(m, T0 + 1000 + 10_000)).toBe(true);
    expect(movingNow(m, T0 + 1000 + STALE_FIX_MS)).toBe(false);
  });

  it("an arrival needs a slow fix", () => {
    expect(isSlow(null, fix(PIT, 0, { speed: 2 }))).toBe(true);
    expect(isSlow(null, fix(PIT, 0, { speed: 9 }))).toBe(false);
    expect(isSlow(null, fix(PIT, 0, { speed: null }))).toBe(false);
  });
});

describe("the driving screen and positions for dispatch", () => {
  it("shows only on the driver's pages while moving", () => {
    expect(drivingScreen(true, "/driver")).toBe(true);
    expect(drivingScreen(true, "/driver/assignments/x/ticket")).toBe(true);
    expect(drivingScreen(false, "/driver")).toBe(false);
    expect(drivingScreen(true, "/communications")).toBe(false);
    expect(drivingScreen(true, "/drivers")).toBe(false);
  });

  it("keeps a position every 30 seconds or 200 metres, and at most 240 waiting", () => {
    expect(shouldKeep(null, fix(PIT, 0))).toBe(true);
    expect(shouldKeep(fix(PIT, 0), fix(north(PIT, 50), 10))).toBe(false);
    expect(shouldKeep(fix(PIT, 0), fix(north(PIT, 50), 31))).toBe(true);
    expect(shouldKeep(fix(PIT, 0), fix(north(PIT, 250), 10))).toBe(true);
    expect(shouldKeep(null, fix(PIT, 0, { accuracy: 900 }))).toBe(false);
    expect(keepNewest(Array.from({ length: 300 }, (_, i) => i))).toHaveLength(240);
    expect(keepNewest([1, 2, 3])[0]).toBe(1);
    expect(toSent(fix({ lat: 40.1234567, lng: -86.7654321 }, 0, { speed: 12.345, accuracy: 9.6 }))).toEqual({ at: new Date(T0).toISOString(), lat: 40.123457, lng: -86.765432, accuracy: 10, speed: 12.3 });
  });

  it("says what was recorded in plain words", () => {
    expect(autoMessage("arrive", "Pit 3", T0, "America/Indiana/Indianapolis")).toBe("Arrived at Pit 3, 8:00 AM");
    expect(autoMessage("depart", "North job", T0, "UTC")).toBe("Left North job, 1:00 PM");
  });
});
