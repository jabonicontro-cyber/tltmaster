// Yard fuel tanks (FUEL3, owner decisions 2026-11-28; migration 20261120026500). The database computes everything that
// is stored or shown as a fact (private.yard_tank_recost, private.yard_fuel_check_rows, private.fuel_price_at); these
// mirror its rules so the screens can explain them and the rules are unit-tested in plain code.

export type YardEvent =
  | { kind: "delivery"; at: string; gallons: number; totalCents: number }
  | { kind: "fill"; at: string; gallons: number; id: string };

/**
 * The tank's moving weighted average cost (cents per gallon) and each fill's charge, in time order (a delivery before a
 * fill at the same moment). Fuel of unknown cost (before the first delivery) is never priced: those fills get null.
 *   delivery: known gallons += delivered, value += total, average = value / known gallons
 *   fill:     charge = gallons x average (rounded to the cent); known gallons -= gallons (not below 0), average unchanged
 */
export function tankLedger(events: readonly YardEvent[]): { avgCentsPerGallon: number | null; charges: Map<string, number | null> } {
  const sorted = [...events].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.kind === b.kind ? 0 : a.kind === "delivery" ? -1 : 1));
  let known = 0;
  let value = 0;
  let avg: number | null = null;
  const charges = new Map<string, number | null>();
  for (const e of sorted) {
    if (e.kind === "delivery") {
      known += e.gallons;
      value += e.totalCents;
      avg = value / known;
    } else {
      charges.set(e.id, avg === null ? null : Math.round(e.gallons * avg));
      known = Math.max(0, known - e.gallons);
      value = avg === null ? 0 : known * avg;
    }
  }
  return { avgCentsPerGallon: avg, charges };
}

/** Cents per gallon as mills (a tenth of a cent), as pumps and invoices show $3.459. */
export const centsPerGallonToMills = (cents: number | null): number | null => (cents === null ? null : Math.round(cents * 10));

/** A delivery's total from a price per gallon in mills, to the cent. */
export function deliveryTotalCents(gallons: number, priceMills: number): number {
  return Math.round((gallons * priceMills) / 10);
}

/** Gallons typed on a phone ("1,082.4", "84.6"): one decimal at most, above 0; null when it is not that. */
export function parseGallons(input: string, max = 100_000): number | null {
  const v = input.replace(/[,\s]/g, "");
  if (!/^\d{1,6}(\.\d)?$/.test(v)) return null;
  const n = Number(v);
  return n > 0 && n <= max ? n : null;
}

/** A tank reading typed as a percent of the tank, converted with its capacity (one decimal of a gallon). */
export function percentToGallons(capacity: number, percent: number): number {
  return Math.round(capacity * percent * 10 / 100) / 10;
}

export interface CheckRow {
  gallons: number;
  prevGallons: number | null;
  delivered: number;
  pumped: number;
  expected: number | null;
  gap: number | null;
}

/** Expected = previous reading + delivered - pumped; gap = read - expected (negative: less fuel than the records say). */
export function tankGap(prev: number | null, delivered: number, pumped: number, read: number): { expected: number | null; gap: number | null } {
  if (prev === null) return { expected: null, gap: null };
  const expected = Math.round((prev + delivered - pumped) * 10) / 10;
  return { expected, gap: Math.round((read - expected) * 10) / 10 };
}

/** On Fuel to check only when the company set a threshold and the gap (either way) is larger than it. */
export function gapOverThreshold(gap: number | null, threshold: number | null): boolean {
  return gap !== null && threshold !== null && Math.abs(gap) > threshold;
}

const gal = (n: number) => `${n.toLocaleString("en-US", { maximumFractionDigits: 1 })} gal`;

/**
 * The reason in plain words, never naming or blaming a person: what the records say, what the tank read, and (only for
 * a gap over the company's threshold, owner default 2026-11-28 Q9) the usual causes to look at.
 */
export function gapReason(c: CheckRow, since: string, causes = true): string {
  if (c.gap === null || c.expected === null) return "First reading of this tank: the starting point for the next check.";
  const head = `${gal(c.prevGallons ?? 0)} at the reading on ${since}, plus ${gal(c.delivered)} delivered, minus ${gal(c.pumped)} pumped: ${gal(c.expected)} expected. The tank read ${gal(c.gallons)}.`;
  if (c.gap === 0) return `${head} Matches the records.`;
  if (!causes) return `${head} ${gal(Math.abs(c.gap))} ${c.gap < 0 ? "less" : "more"} than the records.`;
  if (c.gap < 0) {
    return `${head} ${gal(-c.gap)} less than the records. Things to check: a fill that was not recorded, a delivery that came up short, the reading itself, or a leak.`;
  }
  return `${head} ${gal(c.gap)} more than the records. Things to check: a delivery that was not recorded, a fill recorded twice or too high, or the reading itself.`;
}

/** Where the fuel price per gallon comes from (FIN1 + FUEL3, private.fuel_price_at). */
export function fuelPriceSourceText(source: string, purchases: number): string {
  const n = `${purchases} purchase${purchases === 1 ? "" : "s"}`;
  switch (source) {
    case "entered": return "Entered price";
    case "receipts": return `Average of your own fuel receipts over the last 14 days (${n}, by gallons)`;
    case "yard": return `Average of your yard-tank fills over the last 14 days, at each tank's average cost (${n}, by gallons)`;
    case "receipts_yard": return `Average of your fuel receipts and yard-tank fills over the last 14 days (${n}, by gallons; yard fills at each tank's average cost)`;
    default: return "Not known";
  }
}

/** Short label for a load's fuel figure on the Profit page. */
export function fuelPriceShortLabel(source: string | null): string | null {
  switch (source) {
    case "entered": return "entered price";
    case "receipts": return "receipts";
    case "yard": return "yard tank";
    case "receipts_yard": return "receipts and yard tank";
    default: return null;
  }
}

/** Where a truck's miles per gallon comes from. */
export function mpgSourceText(source: string, miles: number | null, gallons: number | null): string {
  const figures = `${Math.round(miles ?? 0).toLocaleString("en-US")} miles on ${Math.round(gallons ?? 0).toLocaleString("en-US")} gallons`;
  switch (source) {
    case "typed": return "Typed in";
    case "receipts": return `Receipts: ${figures}`;
    case "yard": return `Yard-tank fills: ${figures}`;
    case "receipts_yard": return `Receipts and yard-tank fills: ${figures}`;
    default: return "";
  }
}

export const FUEL_TYPE_LABELS: Record<"diesel" | "gasoline", string> = { diesel: "Diesel", gasoline: "Gasoline" };

export const TANK_CHECK_DUE_HREF = "/fleet/yard-fuel#tank-check";

/**
 * The Command Center's quiet reminder (normal priority; owner default 2026-11-28 Q10): yard tanks in use without a
 * reading for 7 days, for fleet.edit or Costs and profit holders; none when every tank was read this week.
 */
export function tankCheckDueRow(due: number | null): { kind: string; label: string; count: number; urgent: number; owner: string; href: string } | null {
  if (!due) return null;
  return {
    kind: "tank_check_due",
    label: "Yard tanks to read this week",
    count: due,
    urgent: 0,
    owner: "Whoever reads the yard tanks: record a reading (gallons or percent full)",
    href: TANK_CHECK_DUE_HREF,
  };
}

export const FUEL_TO_CHECK_LABEL = "Fuel to check";
export const FUEL_TO_CHECK_HREF = "/fleet/yard-fuel#fuel-to-check";

/**
 * The Command Center row "Fuel to check" (FUEL3 decision 5): tank readings off the records by more than the company's
 * threshold, for owners and Costs and profit holders only (the database refuses everyone else); none when nothing waits.
 */
export function fuelToCheckRow(open: number | null): { kind: string; label: string; count: number; urgent: number; owner: string; href: string } | null {
  if (!open) return null;
  return {
    kind: "fuel_to_check",
    label: FUEL_TO_CHECK_LABEL,
    count: open,
    urgent: 0,
    owner: "Owner (costs and profit): look at the records, then mark OK or Needs follow-up; nobody is blamed automatically",
    href: FUEL_TO_CHECK_HREF,
  };
}
