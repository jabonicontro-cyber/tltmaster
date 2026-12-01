import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toast } from "sonner";
import { afterEach, describe, expect, it } from "vitest";
import { isQuiet, setQuiet, subscribeQuiet } from "@/lib/driver/quiet";

// No pop-ups while driving (PHONE1): the driver pages make the app quiet while the phone moves; the toaster is not shown
// then, and the notes raised meanwhile are still waiting (active) when it shows again.

// Sonner schedules dismissals on the next frame; the unit tests run without a browser.
const g = globalThis as { requestAnimationFrame?: (cb: () => void) => number; cancelAnimationFrame?: (id: number) => void };
g.requestAnimationFrame ??= (cb) => setTimeout(cb, 0) as unknown as number;
g.cancelAnimationFrame ??= (id) => clearTimeout(id);

afterEach(() => { setQuiet(false); toast.dismiss(); });

describe("quiet while driving", () => {
  it("tells subscribers once per change and stops after unsubscribing", () => {
    const seen: boolean[] = [];
    const off = subscribeQuiet(() => seen.push(isQuiet()));
    setQuiet(true);
    setQuiet(true);
    setQuiet(false);
    off();
    setQuiet(true);
    expect(seen).toEqual([true, false]);
  });

  it("a note raised while quiet waits as an active toast, so it shows once the toaster is back", () => {
    setQuiet(true);
    const id = toast.success("Arrived at Pit 3, 7:42 AM", { description: "Recorded by your phone's location." });
    expect(toast.getToasts().some((t) => t.id === id)).toBe(true);
    // A toast leaves only when dismissed (by the person, or its timer while it is on screen).
    toast.dismiss(id);
    expect(toast.getToasts().some((t) => t.id === id)).toBe(false);
  });

  it("the toaster renders nothing while quiet", () => {
    const src = readFileSync(join(__dirname, "../../src/components/ui/toaster.tsx"), "utf8");
    expect(src).toMatch(/useSyncExternalStore\(subscribeQuiet, isQuiet/);
    expect(src).toMatch(/if \(quiet\) return null;/);
  });

  it("Sonner still replays waiting toasts to a toaster that subscribes again", () => {
    // The guarantee lives in Sonner's Observer.subscribe; fail loudly if an upgrade drops it.
    const dist = readFileSync(join(__dirname, "../../node_modules/sonner/dist/index.mjs"), "utf8");
    expect(dist).toMatch(/this\.getActiveToasts\(\)\.forEach\(\(toast\)=>subscriber\(toast\)\)/);
  });
});
