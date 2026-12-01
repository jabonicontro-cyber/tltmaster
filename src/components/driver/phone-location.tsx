"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { toast } from "sonner";
import { LocateFixed, MapPin } from "lucide-react";
import { locationPlan, markStopAuto, recordPositions, setLocationSharing, undoStopAuto } from "@/app/(app)/driver/location-actions";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import {
  AREA_START, MOTION_START, SEND_BATCH, SEND_EVERY_MS, areaStep, autoMessage, currentLoad, destination, drivingScreen, isSlow, keepNewest,
  motionStep, movingNow, shouldKeep, targetKey, toSent, watchTarget, type Fix, type LocationPlan, type PlanLoad, type WatchTarget,
} from "@/lib/driver/location";
import { setQuiet } from "@/lib/driver/quiet";
import { announceOutbox, enqueue, isNetworkError } from "@/lib/offline/store";

// Phone location for drivers (PHONE1, owner 2026-11-30; docs/COMPANION_APP.md §4b). While the driver has a load today
// and turned location on, the phone watches its position (navigator.geolocation.watchPosition) and keeps the screen on
// (Screen Wake Lock). A web page gets no location once Taviron is closed or the screen is off: nothing here works in the
// background, and the UI says so. On the phone:
//   - Arrived / Left at the pit and the job site are recorded by themselves (src/lib/driver/location.ts decides, the
//     database checks again), shown as "Arrived at Pit 3, 7:42 AM" with "Not right" to take it back;
//   - while the truck moves, every driver page shows only the calm driving screen and no pop-ups (the toaster is
//     paused through src/lib/driver/quiet.ts; the notes wait and show once stopped);
//   - from the first arrival of the day until the last delivery, positions are sent to dispatch (none in a demo).
// Without consent, or when the phone refuses location, nothing changes: the Arrived and Left buttons work as before.

type Status = "idle" | "off" | "watching" | "blocked" | "unsupported";
type How = "location" | "declined" | null;

interface LocationContextValue {
  plan: LocationPlan | null;
  status: Status;
  moving: boolean;
  busy: boolean;
  /** How the pit's or job site's times of a load were recorded ("location" = automatically). */
  how: (load: string, stop: string) => { arrived: How; departed: How };
  setSharing: (on: boolean) => Promise<void>;
  undoAuto: (load: string, stop: "pickup" | "site", event: "arrive" | "depart") => Promise<void>;
}

const LocationContext = createContext<LocationContextValue | null>(null);

/** The phone-location state on driver pages; null outside them (or before the update is installed). */
export const useDriverLocation = () => useContext(LocationContext);

type Pending = { load: string; point: ReturnType<typeof toSent> };

const noSubscribe = () => () => undefined;

export function DriverLocation({ initial, userId, children }: { initial: LocationPlan | null; userId: string | null; children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  // The plan read again by this component, until a fresh one comes from the server (router.refresh, a navigation).
  const [fetched, setFetched] = useState<{ base: LocationPlan | null; plan: LocationPlan } | null>(null);
  const plan = fetched && fetched.base === initial ? fetched.plan : initial;
  const initialRef = useRef(initial);
  useEffect(() => { initialRef.current = initial; });
  const [blocked, setBlocked] = useState(false);
  const [rawMoving, setMoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const supported = useSyncExternalStore(noSubscribe, () => "geolocation" in navigator, () => false);

  const current = currentLoad(plan);
  const target = watchTarget(plan);
  const active = plan?.sharing === true && current !== null;
  const status: Status = !active ? (plan?.sharing === false ? "off" : blocked ? "blocked" : "idle") : !supported ? "unsupported" : blocked ? "blocked" : "watching";
  const moving = status === "watching" && rawMoving;

  // What the location callbacks need, kept current without restarting the watch.
  const latest = useRef({ plan, target, current, userId });
  useEffect(() => { latest.current = { plan, target, current, userId }; });
  const motion = useRef(MOTION_START);
  const area = useRef(AREA_START);
  const prevFix = useRef<Fix | null>(null);
  const lastKept = useRef<Fix | null>(null);
  const pending = useRef<Pending[]>([]);
  const lastSent = useRef(0);
  const sending = useRef(false);
  const fired = useRef(new Set<string>());

  const refreshPlan = useCallback(async () => {
    try {
      const p = await locationPlan();
      if (p) setFetched({ base: initialRef.current, plan: p });
    } catch { /* no signal: keep the plan held here */ }
  }, []);

  const undoAuto = useCallback(async (load: string, stop: "pickup" | "site", event: "arrive" | "depart") => {
    try {
      const r = await undoStopAuto({ load, stop, event });
      if (!r.ok) { toast.error(r.error); return; }
      toast.success(r.message ?? "Taken back.");
      await refreshPlan();
      router.refresh();
    } catch {
      toast.error("No connection, so it was not taken back. Try again when you have signal.");
    }
  }, [refreshPlan, router]);

  const record = useCallback(async (t: WatchTarget, fix: Fix) => {
    const at = new Date(fix.at).toISOString();
    const { plan: p, current: l, userId: uid } = latest.current;
    const tz = p?.timezone ?? "UTC";
    const input = { load: t.loadId, stop: t.stop, event: t.event, at, lat: fix.lat, lng: fix.lng, accuracy: Math.round(fix.accuracy) };
    try {
      const r = await markStopAuto(input);
      if (r.ok && r.data === "recorded") {
        toast.success(autoMessage(t.event, t.name, at, tz), {
          description: "Recorded by your phone's location.",
          duration: 15_000,
          action: { label: "Not right", onClick: () => void undoAuto(t.loadId, t.stop, t.event) },
        });
      }
      // Refused (an order of events, a place without a map location): the buttons stay, nothing is retried.
    } catch (e) {
      // No signal: kept on the phone like a tap and sent later with this time (it then shows as a tap).
      if (isNetworkError(e) && uid) {
        const label = `${t.event === "arrive" ? "Arrived" : "Left"} ${t.stop === "pickup" ? "pit" : "job site"} (by location)${l ? ` · ${l.order_number} load ${l.load_number}` : ""}`;
        if (enqueue({ id: `auto:${targetKey(t)}`, userId: uid, kind: "stop", label, payload: { load: t.loadId, stop: t.stop, event: t.event, at } })) {
          announceOutbox();
          toast.warning(`${autoMessage(t.event, t.name, at, tz)}. Saved on this phone; it sends when you have signal.`, { duration: 15_000 });
        }
      }
    }
    await refreshPlan();
    router.refresh();
  }, [refreshPlan, router, undoAuto]);

  const flush = useCallback(async (force = false) => {
    if (sending.current || pending.current.length === 0) return;
    if (!force && Date.now() - lastSent.current < SEND_EVERY_MS && pending.current.length < SEND_BATCH) return;
    sending.current = true;
    const load = pending.current[0].load;
    const batch = pending.current.filter((x) => x.load === load).slice(0, SEND_BATCH);
    try {
      await recordPositions({ load, points: batch.map((x) => x.point) });
      // Stored or refused (outside the working window, location turned off): either way not sent again.
      pending.current = pending.current.filter((x) => !batch.includes(x));
      lastSent.current = Date.now();
    } catch {
      pending.current = keepNewest(pending.current);
    } finally {
      sending.current = false;
    }
  }, []);

  const onFix = useCallback((fix: Fix) => {
    const { plan: p, target: t, current: l } = latest.current;
    const prev = prevFix.current;
    prevFix.current = fix;
    motion.current = motionStep(motion.current, fix);
    setMoving(movingNow(motion.current, Date.now()));
    if (t) {
      const r = areaStep(area.current, fix, t, isSlow(prev, fix), p?.radius_m);
      area.current = r.state;
      const key = targetKey(t);
      if (r.due && !fired.current.has(key)) {
        fired.current.add(key);
        void record(t, r.due);
      }
    }
    if (p?.store && p.window_open && l && shouldKeep(lastKept.current, fix)) {
      lastKept.current = fix;
      pending.current = keepNewest([...pending.current, { load: l.load_id, point: toSent(fix) }]);
      void flush();
    }
  }, [flush, record]);

  // The watch: only while location is on and a load is left today. The screen stays on meanwhile (Wake Lock).
  useEffect(() => {
    if (!active || !supported) return;
    let lock: { release: () => Promise<void> } | null = null;
    let live = true;
    const wake = async () => {
      try {
        if ("wakeLock" in navigator && document.visibilityState === "visible") lock = await navigator.wakeLock.request("screen");
      } catch { /* not offered (low battery, older phone): the screen may turn off and location stops with it */ }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void wake();
      else void flush(true);
    };
    void wake();
    document.addEventListener("visibilitychange", onVisible);
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        if (!live) return;
        onFix({ at: pos.timestamp || Date.now(), lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, speed: pos.coords.speed ?? null });
      },
      (err) => { if (live && err.code === err.PERMISSION_DENIED) setBlocked(true); else if (live) setBlocked(false); },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    // Moving ends when fixes stop coming; positions go out every two minutes; the plan is read again every two minutes.
    const tick = setInterval(() => { setMoving(movingNow(motion.current, Date.now())); void flush(); }, 15_000);
    const reread = setInterval(() => void refreshPlan(), 120_000);
    return () => {
      live = false;
      navigator.geolocation.clearWatch(id);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(tick);
      clearInterval(reread);
      void lock?.release().catch(() => undefined);
      motion.current = MOTION_START;
      setMoving(false);
    };
  }, [active, supported, onFix, flush, refreshPlan]);

  // No pop-ups while moving on the driver's pages; they show once stopped.
  const driving = drivingScreen(moving, path);
  useEffect(() => { setQuiet(driving); }, [driving]);
  useEffect(() => () => setQuiet(false), []);

  const setSharing = useCallback(async (on: boolean) => {
    setBusy(true);
    try {
      const r = await setLocationSharing(on);
      if (!r.ok) { toast.error(r.error); return; }
      if (on && typeof navigator !== "undefined" && "geolocation" in navigator) {
        // Ask the phone now, while the driver is looking at the question.
        navigator.geolocation.getCurrentPosition(() => setBlocked(false), (err) => { if (err.code === err.PERMISSION_DENIED) setBlocked(true); }, { enableHighAccuracy: true, timeout: 15_000 });
      }
      toast.success(r.message ?? "Saved.");
      await refreshPlan();
      router.refresh();
    } catch {
      toast.error("No connection. Try again when you have signal.");
    } finally {
      setBusy(false);
    }
  }, [refreshPlan, router]);

  const how = useCallback((load: string, stop: string) => {
    const s = plan?.loads.find((l) => l.load_id === load)?.stops[stop as "pickup" | "site"];
    return { arrived: s?.arrived_how ?? null, departed: s?.departed_how ?? null };
  }, [plan]);

  return (
    <LocationContext.Provider value={{ plan, status, moving, busy, how, setSharing, undoAuto }}>
      {status === "watching" && <LocationOnBar plan={plan} onOff={() => void setSharing(false)} busy={busy} />}
      {/* While driving the page behind cannot be used or read out; only the driving screen. */}
      <div inert={driving}>{children}</div>
      {driving && <DrivingScreen load={current} watching={target !== null} />}
    </LocationContext.Provider>
  );
}

/** The clear "Location on" line at the top of the driver's pages while the phone uses its location. */
function LocationOnBar({ plan, onOff, busy }: { plan: LocationPlan | null; onOff: () => void; busy: boolean }) {
  const text = !plan?.store
    ? "Used on this phone for Arrived and Left. This is a demo: positions are not saved."
    : plan.window_open
      ? "Dispatch sees where your truck is until your last delivery today."
      : "Used on this phone for Arrived and Left. Dispatch sees your truck from your first arrival.";
  return (
    <div className="mx-auto mb-3 flex max-w-2xl flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-card px-3 py-2 text-sm ring-1 ring-line" role="status" data-testid="location-on">
      <span className="inline-flex items-center gap-1.5 font-semibold text-ink"><span className="size-2.5 rounded-full bg-green-600" aria-hidden /> Location on</span>
      <span className="min-w-0 flex-1 text-muted">{text} Keep Taviron open on the screen.</span>
      <Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={onOff} loading={busy}>Turn off</Button>
    </div>
  );
}

/** While the truck moves: the stop and where it goes, nothing to type or tap. */
function DrivingScreen({ load, watching }: { load: PlanLoad | null; watching: boolean }) {
  const dest = load ? destination(load) : null;
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="driving-title" data-testid="driving-screen"
      className="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-3 bg-surface px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center text-ink">
      {dest && load ? (
        <>
          <p className="text-lg text-muted">{dest.step === "pickup" ? "Pick up at" : "Deliver to"}</p>
          <p id="driving-title" className="text-4xl leading-tight font-semibold tracking-[-0.03em] text-balance">{dest.place.name}</p>
          {dest.place.address ? <p className="text-lg text-muted">{dest.place.address}</p> : null}
          <p className="text-base text-muted tabular">{load.order_number} · load {load.load_number}{load.truck ? ` · Truck ${load.truck}` : ""}</p>
        </>
      ) : (
        <p id="driving-title" className="text-4xl font-semibold tracking-[-0.03em]">Drive safely</p>
      )}
      <p className="mt-8 inline-flex items-center gap-2 rounded-full bg-card px-6 py-3 text-lg font-semibold shadow-card ring-1 ring-line">Pull over to use Taviron</p>
      {watching && <p className="max-w-xs text-sm text-muted">Arrived and Left are recorded by your phone&apos;s location.</p>}
    </div>
  );
}

/**
 * My Day: ask once whether the phone may use its location while on a load, say what that means in plain words, and
 * offer it again when it is off. Nothing changes without it: the Arrived and Left buttons stay.
 */
export function LocationChoice({ hasLoadToday }: { hasLoadToday: boolean }) {
  const loc = useDriverLocation();
  if (!loc?.plan) return null;
  const { plan, status, busy, setSharing } = loc;
  if (status === "blocked") {
    return (
      <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-950 ring-1 ring-amber-200" role="status" data-testid="location-blocked">
        Your phone does not let Taviron use its location. Allow it for this site in the phone&apos;s settings, or tap Arrived and Left yourself.
      </p>
    );
  }
  if (status === "unsupported") return null;
  if (plan.sharing === null && hasLoadToday) {
    return (
      <section className="space-y-3 rounded-panel bg-card p-4 shadow-card ring-1 ring-line/60" aria-labelledby="location-ask" data-testid="location-ask">
        <h2 id="location-ask" className="flex items-center gap-2 text-lg font-semibold"><LocateFixed className="size-5 shrink-0 text-brand-fg" aria-hidden /> Arrive and leave without tapping</h2>
        <p className="text-[15px]">With location on, Taviron records <strong>Arrived</strong> and <strong>Left</strong> at the pit and the job site by itself, and shows the road screen while you drive.</p>
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
          <li>Only while you are on a load. Dispatch sees where your truck is from your first arrival at the pit to your last delivery of the day, never off duty.</li>
          <li>Keep Taviron open on the screen (for example on a dash mount). Your phone gives no location once Taviron is closed or the screen is off.</li>
          <li>Positions are kept 90 days, then only the miles of each day.</li>
        </ul>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button type="button" className="min-h-12 text-base" loading={busy} onClick={() => void setSharing(true)}><MapPin className="size-5" aria-hidden /> Turn on location</Button>
          <Button type="button" variant="secondary" className="min-h-12 text-base" disabled={busy} onClick={() => void setSharing(false)}>Not now</Button>
        </div>
        <p className="text-sm text-muted">Everything works without it: tap Arrived and Left yourself.</p>
      </section>
    );
  }
  if (plan.sharing === false) {
    return (
      <p className={cn("flex flex-wrap items-center gap-x-2 text-sm text-muted")} data-testid="location-off">
        Location is off: tap Arrived and Left yourself.
        <Button type="button" variant="ghost" size="sm" className="min-h-11" loading={busy} onClick={() => void setSharing(true)}>Turn on location</Button>
      </p>
    );
  }
  return null;
}
