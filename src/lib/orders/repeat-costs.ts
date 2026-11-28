import type { LineWarning } from "@/lib/costs/calc";

// Cost check before confirming a repeated order or a standing job's draft (RO1 with FIN1, owner decision 4 of FIN1:
// warn, never reprice). The warnings come from FIN1's cost_warnings (src/server/data/costs.ts costWarningsForLines),
// with each copied line's rate and the date that rate was set on the source order.

/** One material line's cost check, as shown next to the line. */
export interface RepeatCostLine {
  lineNo: number;
  description: string;
  text: string;
}

/**
 * What a person sees for an order's copied lines: `unchecked` when the costs could not be read (never "no warnings"
 * then), otherwise the lines that need attention (empty when none do).
 */
export type RepeatCostCheck = { state: "unchecked" } | { state: "checked"; lines: RepeatCostLine[] };

export const COULD_NOT_CHECK = "Could not check costs";
export const PRICE_TO_CHECK = "Price to be checked";

/**
 * The text for one line: with Costs and profit the cost-increase, below-cost or below-markup wording; without it only
 * "Price to be checked"; a line the check did not answer for is "Could not check costs"; null when nothing to say.
 */
export function repeatCostLineText(warning: LineWarning | undefined, seesCosts: boolean): string | null {
  if (!warning) return COULD_NOT_CHECK;
  if (warning.kind === "none") return null;
  if (warning.kind === "check") return PRICE_TO_CHECK;
  // A cost figure only ever reaches someone with Costs and profit (the server sends detail only to them).
  return seesCosts ? warning.text : PRICE_TO_CHECK;
}

/** The order's check from the warnings map (null = could not be read) and its material lines. */
export function repeatCostCheck(
  warnings: Map<string, LineWarning> | null,
  lines: Array<{ key: string; lineNo: number; description: string }>,
  seesCosts: boolean,
): RepeatCostCheck {
  if (warnings === null) return { state: "unchecked" };
  const out: RepeatCostLine[] = [];
  for (const l of lines) {
    const text = repeatCostLineText(warnings.get(l.key), seesCosts);
    if (text) out.push({ lineNo: l.lineNo, description: l.description, text });
  }
  return { state: "checked", lines: out };
}
