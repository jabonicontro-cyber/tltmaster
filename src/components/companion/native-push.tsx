"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { BellRing } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { listenForNativePushInApp, listenForNativePushTaps, nativePushState, refreshNativePush, turnOnNativePush, type NativePushState, type Platform } from "@/lib/native-push";
import { registerPushDevice } from "@/app/(app)/push-actions";

// Lock-screen notifications in the Taviron store app (APP1, docs/COMPANION_APP.md). Nothing here shows or runs in a
// browser or the home-screen web app: the native check answers "unavailable" there.

/**
 * In the app shell: a tap on a notification opens its screen (allowlisted paths only); one arriving while the app is
 * open shows as a quiet banner (no sound); when notifications are already allowed, the phone's token is refreshed for
 * whoever is signed in. Never asks for permission.
 */
export function NativePush({ allowed, platforms }: { allowed: boolean; /** Phone types the server can send to now. */ platforms: Platform[] }) {
  const router = useRouter();
  const key = platforms.join(",");
  useEffect(() => {
    const stops: Array<() => void> = [];
    let alive = true;
    const keep = (s: () => void) => { if (alive) stops.push(s); else s(); };
    void listenForNativePushTaps((path) => router.push(path)).then(keep);
    void listenForNativePushInApp((title, path) => {
      toast(title, path ? { action: { label: "Open", onClick: () => router.push(path) } } : undefined);
    }).then(keep);
    if (allowed) void refreshNativePush(registerPushDevice, key ? (key.split(",") as Platform[]) : []);
    return () => { alive = false; for (const s of stops) s(); };
  }, [allowed, key, router]);
  return null;
}

const LATER_KEY = "taviron.push.offer";
const LATER_DAYS = 7;

function laterChosen(userId: string): boolean {
  try {
    const v = window.localStorage.getItem(`${LATER_KEY}:${userId}`);
    return v !== null && Date.now() - Number(v) < LATER_DAYS * 86400_000;
  } catch {
    return false;
  }
}
function chooseLater(userId: string) {
  try {
    window.localStorage.setItem(`${LATER_KEY}:${userId}`, String(Date.now()));
  } catch {
    // Not remembered: the card shows again next time.
  }
}

const WHAT: Record<"driver" | "mechanic" | "general", string> = {
  driver: "Your phone tells you when dispatch gives you a new load, changes its time or truck, adds a stop, cancels an assignment, or sends you a message.",
  mechanic: "Your phone tells you about a critical alert or a message from dispatch.",
  general: "Your phone tells you about a critical alert, a message from dispatch, and changes to your loads if you drive.",
};

/**
 * "Turn on notifications" (My Day, My jobs, Profile): only inside the store app, only while notifications are not
 * allowed yet, and only when the person taps it does the phone ask. Says what they will get and that nothing pops up
 * while they drive.
 */
export function PushOffer({ userId, allowed, platforms, audience = "general", always = false }: { userId: string; allowed: boolean; /** Phone types the server can send to now (none until the owner adds the keys). */ platforms: Platform[]; audience?: "driver" | "mechanic" | "general"; /** Profile: shown even after "Not now". */ always?: boolean }) {
  const [state, setState] = useState<NativePushState>("unavailable");
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const key = platforms.join(",");
  useEffect(() => {
    if (!allowed || !key) return;
    let alive = true;
    void nativePushState(key.split(",") as Platform[]).then((s) => { if (alive) { setState(s); setHidden(!always && laterChosen(userId)); } });
    return () => { alive = false; };
  }, [allowed, always, userId, key]);

  if (!allowed || !key || hidden || state === "unavailable" || state === "granted") return null;

  const turnOn = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await turnOnNativePush(registerPushDevice, platforms);
      setState(r.state);
      if (r.ok) toast.success("Notifications are on for this phone.");
      else if (r.error) setError(r.error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="push-offer-title" className="rounded-panel bg-card p-4 ring-1 ring-line" data-testid="push-offer">
      <div className="flex items-start gap-3">
        <BellRing className="mt-0.5 size-6 shrink-0 text-brand-fg" aria-hidden />
        <div className="min-w-0 space-y-2">
          <h2 id="push-offer-title" className="text-base font-semibold text-ink">Turn on notifications</h2>
          <p className="text-sm text-muted">
            {WHAT[audience]} The lock screen shows only what changed and when, never customer names or addresses. Nothing
            pops up while you are on a delivery: you get one reminder when it is over.
          </p>
          {state === "denied" ? (
            <p className="text-sm text-ink" data-testid="push-offer-denied">
              Notifications are off for Taviron on this phone. To get them, open your phone&apos;s Settings, find Taviron and turn on Notifications.
            </p>
          ) : null}
          {error ? <p role="alert" className="text-sm text-critical">{error}</p> : null}
          <div className="flex flex-wrap gap-2">
            {state === "prompt" ? <Button onClick={turnOn} loading={busy} className="min-h-12">Turn on notifications</Button> : null}
            {!always ? <Button variant="ghost" className="min-h-12" onClick={() => { chooseLater(userId); setHidden(true); }}>Not now</Button> : null}
          </div>
        </div>
      </div>
    </section>
  );
}
