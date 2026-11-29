import Link from "next/link";
import { Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { formatDateTime } from "@/lib/dates";
import { REPORT_KIND_LABELS } from "@/lib/driver/rules";
import type { FieldReportRow } from "@/server/data/field-reports";

/**
 * A driver's breakdown or equipment report with no work order yet, on My jobs (mechanic walkthrough, 2026-11-29).
 * "Create work order" opens the same new-work-order form the report page offers (prefilled from the report, linked to
 * it); a trailer report opens the report, which offers a trailer work order when those are installed.
 */
export function DriverReportCard({ report: r, timezone }: { report: FieldReportRow; timezone: string }) {
  const truck = r.equipment !== "trailer" && r.truck_id;
  const unit = r.equipment === "trailer" ? (r.snapshot.trailer_unit ? `Trailer ${r.snapshot.trailer_unit}` : "Trailer") : r.snapshot.truck_unit ? `Truck ${r.snapshot.truck_unit}` : "Truck not recorded";
  const reportHref = `/field-reports/${r.id}?back=${encodeURIComponent("/maintenance/my-jobs")}`;
  return (
    <li className="rounded-panel border border-line/70 bg-card p-4 shadow-card">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={r.kind === "breakdown" ? "critical-soft" : "amber"}>{REPORT_KIND_LABELS[r.kind]}</Badge>
        <span className="text-sm font-semibold text-ink">{unit}</span>
        <span className="text-xs text-muted">{r.snapshot.driver_name} · {formatDateTime(r.created_at, timezone)}</span>
      </div>
      <p className="mt-2 line-clamp-3 text-sm whitespace-pre-line text-ink">{r.description || "No description given."}</p>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {truck ? (
          <ButtonLink size="lg" variant="secondary" className="min-h-12" href={`/maintenance/work-orders/new?truck=${r.truck_id}&report=${r.id}&driver=${r.driver_id}`} icon={<Wrench className="size-4" aria-hidden />}>
            Create work order
          </ButtonLink>
        ) : null}
        <Link href={reportHref} className="inline-flex min-h-11 items-center text-sm font-semibold text-brand-fg underline">
          {truck ? "Open the report" : "Open the report to make a work order"}
        </Link>
      </div>
    </li>
  );
}
