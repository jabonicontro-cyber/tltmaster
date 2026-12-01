/**
 * "No pop-ups while driving" (PHONE1, owner 2026-11-30): while the phone is moving on a driver's page, the toaster is
 * not shown (src/components/ui/toaster.tsx). Notes raised meanwhile are kept by Sonner as active toasts and appear once
 * the truck has stopped: Sonner replays every active toast to a toaster that (re)subscribes, and a toast only times out
 * while it is on screen. Set by src/components/driver/phone-location.tsx; tested in tests/unit/driver-quiet.test.ts.
 */

let quiet = false;
const listeners = new Set<() => void>();

export function setQuiet(value: boolean): void {
  if (quiet === value) return;
  quiet = value;
  for (const l of listeners) l();
}

export function isQuiet(): boolean {
  return quiet;
}

/** For useSyncExternalStore. */
export function subscribeQuiet(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
