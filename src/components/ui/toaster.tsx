"use client";

import { useSyncExternalStore } from "react";
import { Toaster as Sonner } from "sonner";
import { isQuiet, subscribeQuiet } from "@/lib/driver/quiet";
import { useResolvedTheme } from "./theme-sync";

/**
 * Top centre, just below the app header: page actions sit at the top right and the form action bars at the bottom,
 * so toasts there would cover the very buttons people reach for next (hovering a toast also pauses it).
 * Not shown while a driver's phone is moving (src/lib/driver/quiet.ts): the toasts wait and appear once stopped.
 */
export function Toaster() {
  const theme = useResolvedTheme();
  const quiet = useSyncExternalStore(subscribeQuiet, isQuiet, () => false);
  if (quiet) return null;
  return <Sonner theme={theme} position="top-center" offset={{ top: 64 }} mobileOffset={{ top: 64 }} richColors closeButton toastOptions={{ duration: 5000 }} />;
}

export { toast } from "sonner";
