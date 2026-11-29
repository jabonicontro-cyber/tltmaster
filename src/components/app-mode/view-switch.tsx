"use client";

import { MonitorSmartphone } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { viewSwitchHref, type ViewChoice } from "@/lib/app-mode";
import { cn } from "@/lib/cn";

/** The page the person is on, with its filters: the switch opens the same page in the other view. */
export function useHere(): string {
  const path = usePathname();
  const search = useSearchParams().toString();
  return `${path}${search ? `?${search}` : ""}`;
}

/**
 * Phones (MOB1): "Full website" in the phone view's header, one tap from every screen. It remembers the choice on this
 * phone and opens the same page on the full website; "Phone view" in the profile menu comes back. A plain link, not a
 * prefetched one: following it is what sets the choice.
 */
export function ViewSwitchLink({ to, className }: { to: ViewChoice; className?: string }) {
  const here = useHere();
  return (
    <a
      href={viewSwitchHref(to, here)}
      data-testid="view-switch"
      className={cn("inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-sm font-semibold text-ink transition-colors hover:bg-card focus-visible:outline-2 focus-visible:outline-strong", className)}
    >
      <MonitorSmartphone className="size-4 shrink-0 text-muted" aria-hidden />
      <span>{to === "full" ? "Full website" : "Phone view"}</span>
    </a>
  );
}
