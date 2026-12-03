"use client";

import Link from "next/link";
import { PanelLeftClose, PanelLeftOpen, Pin, PinOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { PoweredByTaviron } from "./powered-by-taviron";
import { SidebarLogo } from "./sidebar-logo";
import { SidebarNav } from "./sidebar-nav";
import type { Permission } from "@/lib/permissions";
import { SIDEBAR_COOKIE, SIDEBAR_WIDE_COOKIE, SIDEBAR_WIDE_MIN_PX } from "./sidebar-cookie";

// Hover intent: a pointer passing over the rail on its way elsewhere does not
// open it, and a brief exit does not close it — no flicker.
const OPEN_DELAY = 120;
const CLOSE_DELAY = 250;

/**
 * Navigation from the lg breakpoint (1024 px) up — laptops, desktops and tablets in landscape: a compact icon rail.
 * It expands over the page with the toggle at its top (the touch way: tap to open, tap again, tap outside, Escape or
 * choosing a page closes it), while a mouse rests on it, or while keyboard focus is inside it; pinned, it stays open
 * and the page makes room. Hover is only a mouse convenience — every label is reachable without it. Narrower screens
 * (phones, tablets in portrait) use the menu button (MobileNav).
 */
export function DesktopSidebar({ permissions, companyName, logoUrl, initiallyPinned, auto: initiallyAuto = false, labels, modulesOff, homeHref = "/command-center" }: { permissions: Permission[]; companyName: string | null; logoUrl: string; initiallyPinned: boolean; /** No choice made yet: open on wide windows, the icon rail on narrower ones. */ auto?: boolean; labels?: Record<string, string>; /** Workflow modules switched off (src/lib/modules.ts). */ modulesOff?: string[]; /** Where the logo leads: the person's own start page (P13). */ homeHref?: string }) {
  const [pinned, setPinned] = useState(initiallyPinned);
  // Until the person presses the pin button, the window decides (owner 2026-12-03); their choice then wins.
  const [auto, setAuto] = useState(initiallyAuto);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Opened with the toggle (touch, pen or mouse): stays open until closed on purpose, never by scrolling.
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  const expanded = pinned || hovered || focused || open;

  const schedule = useCallback((next: boolean, delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setHovered(next), delay);
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  useEffect(() => {
    if (!auto) return;
    const wide = window.matchMedia(`(min-width: ${SIDEBAR_WIDE_MIN_PX}px)`);
    const follow = () => {
      setPinned(wide.matches);
      document.cookie = `${SIDEBAR_WIDE_COOKIE}=${wide.matches ? "wide" : "narrow"}; path=/; max-age=31536000; samesite=lax`;
    };
    follow();
    wide.addEventListener("change", follow);
    return () => wide.removeEventListener("change", follow);
  }, [auto]);

  // The page content makes room only when the sidebar is pinned.
  useEffect(() => {
    asideRef.current?.closest(".app-root")?.setAttribute("data-sidebar", pinned ? "pinned" : "rail");
  }, [pinned]);

  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    setAuto(false);
    setOpen(false);
    if (!next) setHovered(false);
    document.cookie = `${SIDEBAR_COOKIE}=${next ? "pinned" : "rail"}; path=/; max-age=31536000; samesite=lax`;
  };

  const toggle = () => {
    if (pinned) togglePin(); // "Collapse navigation" on a pinned sidebar unpins it
    else if (expanded) {
      setOpen(false);
      setHovered(false);
      setFocused(false);
    } else setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setHovered(false);
  };

  return (
    <>
    {open && !pinned && (
      // Tap outside closes the opened rail; it covers the page only while the rail is open over it.
      <div className="no-print fixed inset-0 z-[25] hidden bg-black/20 lg:block" aria-hidden onClick={close} data-testid="sidebar-backdrop" />
    )}
    <aside
      ref={asideRef}
      aria-label="Sidebar"
      data-expanded={expanded ? "true" : "false"}
      onPointerEnter={(e) => { if (e.pointerType === "mouse") schedule(true, OPEN_DELAY); }}
      // A mouse leaving also ends a focus hold: a dismissed dialog (unsaved-changes prompt) hands focus back to the link
      // as keyboard focus, which must not keep the rail open over the page the person is working on.
      onPointerLeave={(e) => {
        if (e.pointerType !== "mouse") return;
        schedule(false, CLOSE_DELAY);
        setFocused(false);
      }}
      // Keyboard focus only: a mouse click leaves focus on the link or button, and that must not hold the rail open.
      onFocus={(e) => { if (e.target.matches(":focus-visible")) setFocused(true); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !pinned) {
          setHovered(false);
          setOpen(false);
          document.getElementById("main")?.focus();
        }
      }}
      className={cn(
        "no-print fixed inset-y-3 left-3 z-30 hidden flex-col overflow-x-hidden rounded-[1.5rem] bg-nav shadow-card ring-1 ring-nav-fg/[0.06] lg:flex",
        "transition-[width,box-shadow] duration-200 ease-out motion-reduce:transition-none",
        expanded ? "w-64" : "w-[4.5rem]",
        expanded && !pinned && "shadow-float",
      )}
    >
      {/* Collapsed, the mark sits on the rail's icon line (36px from the edge, like every icon below). */}
      <Link href={homeHref} className={cn("flex h-[5rem] shrink-0 items-center", expanded ? "px-3" : "px-4")}>
        <SidebarLogo name={companyName} logoUrl={logoUrl} compact={!expanded} />
        {/* The name comes from what is shown (company name or its mark), so voice control matches it (WCAG 2.5.3). */}
        <span className="sr-only">, home</span>
      </Link>
      <div className="shrink-0 px-3 pt-3">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          aria-controls="sidebar-nav"
          title={!expanded ? "Expand navigation" : undefined}
          className="flex min-h-11 w-full items-center gap-3 rounded-xl px-[15px] py-2 text-sm font-medium whitespace-nowrap text-nav-fg/70 transition-colors hover:bg-nav-fg/[0.07] hover:text-nav-fg focus-visible:outline-2 focus-visible:outline-nav-fg/60"
        >
          {expanded ? <PanelLeftClose className="size-[18px] shrink-0" aria-hidden /> : <PanelLeftOpen className="size-[18px] shrink-0" aria-hidden />}
          <span className={cn("transition-opacity duration-150 motion-reduce:transition-none", !expanded && "sr-only")}>{expanded ? "Collapse navigation" : "Expand navigation"}</span>
        </button>
      </div>
      {/* A full-size scrollbar (macOS with a mouse, Windows) would take 15px of the 72px rail and push the icons off
          centre; collapsed, it is hidden (wheel, trackpad and keyboard still scroll), and open it is thin. */}
      <div id="sidebar-nav" className={cn("relative flex-1 overflow-x-hidden overflow-y-auto py-3", expanded ? "[scrollbar-width:thin]" : "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden")}>
        <SidebarNav permissions={permissions} collapsed={!expanded} onNavigate={close} labels={labels} modulesOff={modulesOff} />
      </div>
      <div className="shrink-0 px-3 pt-1 pb-3">
        <button
          type="button"
          onClick={togglePin}
          aria-pressed={pinned}
          title={!expanded ? "Keep sidebar open" : undefined}
          className="flex min-h-10 w-full items-center gap-3 rounded-xl px-[15px] py-2 text-sm font-medium whitespace-nowrap text-nav-fg/60 transition-colors hover:bg-nav-fg/[0.07] hover:text-nav-fg focus-visible:outline-2 focus-visible:outline-nav-fg/60"
        >
          {pinned ? <PinOff className="size-[18px] shrink-0" aria-hidden /> : <Pin className="size-[18px] shrink-0" aria-hidden />}
          <span className={cn("transition-opacity duration-150 motion-reduce:transition-none", !expanded && "opacity-0")}>{pinned ? "Unpin sidebar" : "Keep sidebar open"}</span>
        </button>
        <PoweredByTaviron labelHidden={!expanded} className="px-[15px] py-2" />
      </div>
    </aside>
    </>
  );
}
