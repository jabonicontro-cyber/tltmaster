// Which field of the quote / order editor to scroll to and focus when saving fails (owner walkthrough 2026-11-30:
// the error showed at the top while the field at fault was off screen). Keys are the server's field error paths
// (zod paths joined with "."); the result is the element id in the editor, in the order the fields appear on screen.

const BEFORE_LINES = [
  "customerId", "creditReason", "orderDate", "quoteDate", "requestedDate", "validUntil", "contactName", "contactEmail",
  "projectName", "customerPo", "siteLabel", "siteLine1", "siteCity", "siteState", "sitePostalCode",
] as const;
const AFTER_LINES = ["jobInstructions", "terms", "internalNotes", "taxRate"] as const;
/** Field error key → element id, where they differ. */
const IDS: Record<string, string> = { customerId: "customer", creditReason: "credit-reason", orderDate: "quoteDate" };
/** Line field → the suffix of its element id (`line-<key>-<suffix>`), in on-screen order. */
const LINE_FIELDS: Array<[string, string]> = [["materialId", "item"], ["description", "desc"], ["quantity", "qty"], ["unitCode", "unit"], ["rate", "rate"], ["percent", "pct"]];

/** The element id of the first field with an error, top to bottom; null when none can be placed (show the banner). */
export function firstInvalidFieldId(errors: Record<string, string>, lineKeys: readonly string[]): string | null {
  const keys = Object.keys(errors);
  if (keys.length === 0) return null;
  for (const k of BEFORE_LINES) if (errors[k]) return IDS[k] ?? k;
  for (let i = 0; i < lineKeys.length; i++) {
    const prefix = `lines.${i}`;
    if (!keys.some((k) => k === prefix || k.startsWith(`${prefix}.`))) continue;
    const field = LINE_FIELDS.find(([name]) => errors[`${prefix}.${name}`]);
    return `line-${lineKeys[i]}-${field ? field[1] : "item"}`;
  }
  for (const k of AFTER_LINES) if (errors[k]) return k;
  return null;
}
