import { CalendarX2 } from "lucide-react";
import type { ClosedDay } from "@/lib/closed-days";

/**
 * The shown day is a closed day (CD1): said once above the board, in amber (a planning matter, not a safety alert).
 * Work already on it stays where it is; the Command Center lists it until it is moved or kept.
 */
export function ClosedDayBanner({ closures, canKeep, keepers }: { closures: ClosedDay[]; canKeep: boolean; /** Who may keep a closed day, for people who cannot. */ keepers?: string }) {
  const companyWide = closures.find((c) => c.base_id === null);
  const bases = closures.filter((c) => c.base_id !== null);
  return (
    <section role="status" aria-label="Closed day" data-closed-day-banner className="mb-4 flex items-start gap-3 rounded-panel border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
      <CalendarX2 className="mt-0.5 size-5 shrink-0 text-amber-700" aria-hidden />
      <div className="space-y-0.5">
        <p className="font-semibold">
          {companyWide ? `Closed: ${companyWide.name}` : `Closed at ${bases.map((b) => `${b.base_name ?? "one base"} (${b.name})`).join(", ")}`}
          {companyWide && bases.length > 0 ? `; also ${bases.map((b) => `${b.base_name ?? "one base"} (${b.name})`).join(", ")}` : ""}
        </p>
        <p>
          New loads and trucks are not scheduled on a closed day{companyWide ? "" : " at that base"}. Work already here stays as it is and is listed on the Command Center until it is moved or kept.{" "}
          {canKeep ? "To schedule on it anyway, give a reason when asked; it is recorded in the order's history." : `People with ${keepers ?? "the owner's role"} can still schedule on it, with a reason.`}
        </p>
      </div>
    </section>
  );
}
