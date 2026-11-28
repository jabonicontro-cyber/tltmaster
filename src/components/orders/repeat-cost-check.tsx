import { AlertTriangle } from "lucide-react";
import { COULD_NOT_CHECK, type RepeatCostCheck } from "@/lib/orders/repeat-costs";

/**
 * The cost check of a repeated order or a standing job's draft (RO1 with FIN1), next to its lines before it is
 * confirmed. Nothing when the lines are fine; "Could not check costs" when the check could not be read (never "no
 * warnings" then). Confirming still goes through the normal path; nothing is repriced.
 */
export function RepeatCostCheckList({ check, compact = false }: { check: RepeatCostCheck | undefined; compact?: boolean }) {
  if (check && check.state === "checked" && check.lines.length === 0) return null;
  const items = !check || check.state === "unchecked" ? null : check.lines;
  return (
    <div data-testid="repeat-cost-check" data-state={items ? "warnings" : "unchecked"} className={compact ? "mt-1 text-sm" : "rounded-panel border border-line/70 bg-card px-4 py-3 text-sm shadow-card"}>
      {!compact && <p className="mb-1 font-semibold text-ink">Cost check before you confirm</p>}
      {items ? (
        <ul className="space-y-0.5">
          {items.map((l) => (
            <li key={l.lineNo} className="flex gap-1.5 text-ink">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
              <span>Line {l.lineNo}, {l.description}: {l.text}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="flex gap-1.5 text-muted">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>{COULD_NOT_CHECK}. Check the rates before you confirm; nothing was changed.</span>
        </p>
      )}
      {!compact && items && <p className="mt-1 text-muted">Nothing is repriced: change a rate on the order before confirming if needed.</p>}
    </div>
  );
}
