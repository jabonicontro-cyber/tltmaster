"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";
import { portalWords, type PortalFeatures } from "@/lib/portal";

/** Customer portal sections; only the ones the company turned on. */
export function PortalNav({ slug, features, industry }: { slug: string; features: PortalFeatures; industry?: string }) {
  const path = usePathname();
  const words = portalWords(industry);
  const base = `/portal/${slug}`;
  const items = [
    { href: base, label: "Overview", on: true },
    { href: `${base}/orders`, label: "Orders", on: features.orders },
    { href: `${base}/book`, label: "Book loads", on: Boolean(features.booking) },
    { href: `${base}/quotes`, label: "Quotes", on: features.quotes },
    { href: `${base}/tickets`, label: words.tickets, on: features.documents },
    { href: `${base}/sites`, label: words.sites, on: features.orders },
    { href: `${base}/invoices`, label: "Invoices", on: Boolean(features.invoices) },
    { href: `${base}/support`, label: "Support", on: features.support },
    { href: `${base}/help`, label: "Help", on: features.help },
  ].filter((i) => i.on);
  // One row on a phone (portal walkthrough 2026-11-29: wrapped tabs took three rows). The row scrolls sideways; its
  // right edge fades while more tabs follow, so a customer can tell Job sites, Invoices, Support and Help are there,
  // and the current tab is scrolled into view. From 640px every tab fits on one line.
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    // Only the row scrolls (never the page): centre the current tab in it.
    const ul = list.current;
    const el = ul?.querySelector<HTMLElement>('[aria-current="page"]');
    if (ul && el && ul.scrollWidth > ul.clientWidth) ul.scrollLeft = el.offsetLeft - (ul.clientWidth - el.offsetWidth) / 2;
  }, [path]);
  return (
    <nav aria-label="Portal" className="mx-auto w-full max-w-5xl px-4">
      <ul ref={list} className="relative -mx-1 flex gap-x-1 overflow-x-auto px-1 [scrollbar-width:none] [mask-image:linear-gradient(to_right,black_85%,transparent)] sm:flex-wrap sm:overflow-visible sm:[mask-image:none] [&::-webkit-scrollbar]:hidden">
        {items.map((i) => {
          const active = i.href === base ? path === base : path === i.href || path.startsWith(`${i.href}/`);
          return (
            <li key={i.href} className="shrink-0">
              <Link
                href={i.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex h-11 items-center border-b-2 px-2.5 sm:px-3 text-sm font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-strong",
                  active ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink",
                )}
              >
                {i.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
