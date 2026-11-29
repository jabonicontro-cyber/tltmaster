import Link from "next/link";
import { cn } from "@/lib/cn";

const TABS = [
  { href: "/fleet", label: "Overview" },
  { href: "/fleet/trucks", label: "Trucks" },
  { href: "/fleet/trailers", label: "Trailers" },
  { href: "/fleet/drivers", label: "Drivers" },
  { href: "/fleet/locations", label: "Locations and hours" },
  { href: "/fleet/inspections", label: "Driver inspections" },
  { href: "/fleet/fuel", label: "Fuel and IFTA" },
  { href: "/fleet/yard-fuel", label: "Yard fuel" },
  { href: "/fleet/compliance", label: "Compliance calendar" },
] as const;

export type FleetTab = (typeof TABS)[number]["label"];

/** Section tabs shown at the top of every fleet page. */
export function FleetNav({ active }: { active: FleetTab }) {
  return (
    <nav aria-label="Fleet sections" className="mb-5 flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-ink/[0.05] p-1">
      {TABS.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.label === active ? "page" : undefined}
          className={cn(
            "flex h-8 pointer-coarse:h-11 items-center gap-1.5 rounded-full px-4 text-sm font-semibold whitespace-nowrap transition-colors duration-150",
            t.label === active ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink",
          )}
        >
          <span className="pill-text">{t.label}</span>
        </Link>
      ))}
    </nav>
  );
}
