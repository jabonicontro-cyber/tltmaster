"use client";

import { Fragment } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";
import { NAV_ITEMS, regroupFinance } from "./nav";
import { hrefShown } from "@/lib/modules";
import { isAccountantOnly, type Permission } from "@/lib/permissions";

/**
 * `collapsed`: the desktop icon rail. Labels stay in the page (screen readers
 * and the hover/focus expansion use them) but are faded out; group headings
 * become thin dividers. The phone menu never collapses.
 */
export function SidebarNav({ permissions, onNavigate, collapsed = false, labels, modulesOff = [] }: { permissions: Permission[]; onNavigate?: () => void; collapsed?: boolean; /** Labels that follow what the company hauls, by path. */ labels?: Record<string, string>; /** Workflow modules the company switched off (MOD1). */ modulesOff?: string[] }) {
  const pathname = usePathname();
  const accountant = isAccountantOnly(permissions);
  const items = regroupFinance(NAV_ITEMS.filter((i) => hrefShown(i.href, modulesOff)).map((i) => (labels?.[i.href] ? { ...i, label: labels[i.href] } : i)).filter((i) => (!i.permission || permissions.includes(i.permission)) && (!i.anyOf || i.anyOf.some((p) => permissions.includes(p))) && (!accountant || i.accountant) && (!i.showFor || i.showFor(permissions))), permissions);
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5 px-3">
      {items.map((item, i) => {
        // A quiet heading where a new group starts, so a long menu scans in sections.
        const heading = item.group && item.group !== items[i - 1]?.group ? item.group : null;
        const active = pathname === item.href || pathname.startsWith(item.href + "/");
        const Icon = item.icon;
        return (
          <Fragment key={item.href}>
          {heading && (
            <p className={cn("relative mt-5 mb-1.5 h-4 px-[15px] text-[11px] font-medium tracking-[0.06em] whitespace-nowrap text-nav-fg/65 uppercase")}>
              <span className={cn("transition-opacity duration-150 motion-reduce:transition-none", collapsed ? "opacity-0" : "opacity-100")}>{heading}</span>
              <span className={cn("absolute inset-x-3 top-1/2 h-px bg-nav-fg/10 transition-opacity duration-150 motion-reduce:transition-none", collapsed ? "opacity-100" : "opacity-0")} aria-hidden />
            </p>
          )}
          <Link
            href={item.href}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            // Tooltip on the collapsed rail (the accessible name is the visible label either way).
            title={collapsed ? item.label + (item.planned ? " (planned)" : "") : undefined}
            className={cn(
              "group relative flex min-h-10 items-center gap-3 rounded-xl px-[15px] py-2 text-sm font-medium whitespace-nowrap transition-colors duration-150",
              // The current page is a solid light pill: the clearest "you are here" on any navigation colour.
              active ? "bg-nav-active text-nav-active-fg shadow-xs" : "text-nav-fg/70 hover:bg-nav-fg/[0.07] hover:text-nav-fg",
            )}
          >
                        <Icon className={cn("size-[18px] shrink-0", active ? "text-nav-active-fg" : "text-nav-fg/55 group-hover:text-nav-fg/85")} aria-hidden />
            <span className={cn("flex-1 truncate transition-opacity duration-150 motion-reduce:transition-none", collapsed && "opacity-0")}>{item.label}</span>
            {item.planned && !collapsed && (
              <span className={cn("rounded-full border px-1.5 py-px text-[10px] font-medium tracking-wide uppercase", active ? "border-nav-active-fg/30 text-nav-active-fg/70" : "border-nav-fg/15 text-nav-fg/65")}>
                Coming soon
              </span>
            )}
          </Link>
          </Fragment>
        );
      })}
    </nav>
  );
}
