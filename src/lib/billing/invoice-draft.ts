// Invoice preparation (N14): a draft computed from what was actually
// delivered, priced with the order's approved prices. It is never stored,
// never issued and never sent: the separate states are
//   delivered → verified (accepted tickets) → billing ready → invoice draft
//   (this file) → handed off for billing (the handoff snapshot) → invoice
//   issued / paid.
//
// What each line is billed comes from the database (public.billing_charges, the
// same rule private.billing_line_charges applies to the handoff snapshot and so
// to the invoice, the handoff file, QuickBooks and the ticket shares; BILL1,
// owner 2026-11-30): per-ton and per-load lines charge what the accepted
// tickets delivered, a hauling line without tickets follows the order's one
// material line, a ticket-billed line with nothing delivered is billed 0, and
// discounts, charges without tickets and percentages keep their usual
// calculation. This file only adds the explanations and the totals, which
// follow private.billing_order_totals.

import { divRoundHalfAway } from "@/lib/money";
import type { CalcMethod, ChargeKind } from "@/lib/quotes/calc";
import type { Readiness } from "./rules";

export interface DraftOrderLine {
  id: string;
  line_no: number;
  kind: ChargeKind;
  calc_method: CalcMethod;
  description: string;
  unit_code: string | null;
  quantity: number | string | null;
  unit_rate_cents: number | null;
  percent_bp: number | null;
  taxable: boolean;
  amount_cents: number;
}

export interface DraftTicket {
  order_line_id: string | null;
  status: string;
  quantity: number | string | null;
  unit_code: string | null;
}

/** Where a line's billed quantity comes from (private.billing_line_charges.basis). */
export type QuantityBasis =
  | "delivered" // accepted tickets for this line, in the line's unit
  | "follows_material" // a hauling line without tickets: the delivered quantity of the order's material line
  | "not_delivered" // billed from tickets, but nothing delivered in its unit: billed 0
  | "as_ordered" // a discount, or a charge billed without a ticket: as entered on the order
  | "percentage"; // a percentage of the billed subtotal

export const QUANTITY_BASES: readonly QuantityBasis[] = ["delivered", "follows_material", "not_delivered", "as_ordered", "percentage"];

/** One line as the database bills it (public.billing_charges). */
export interface DraftCharge {
  line_id: string;
  basis: QuantityBasis;
  follows_line_id: string | null;
  billed_quantity: number | string | null;
  amount_cents: number | string;
}

export interface DraftLine {
  lineId: string;
  lineNo: number;
  description: string;
  unitCode: string | null;
  basis: QuantityBasis;
  /** Quantity charged (null for percentage lines). */
  quantity: number | null;
  orderedQuantity: number | null;
  rateCents: number | null;
  percentBp: number | null;
  amountCents: number;
  orderedAmountCents: number;
  /** The line number a hauling line follows (basis follows_material). */
  followsLineNo: number | null;
  /** Things a person must check before this line is invoiced. */
  warnings: string[];
}

export interface InvoiceDraft {
  /** Final draft only when billing readiness is "ready" (or already handed off); otherwise a preview. */
  stage: "draft" | "preview";
  lines: DraftLine[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  orderedTotalCents: number;
  /** Draft total minus the order's total (ordered quantities). */
  differenceCents: number;
  /** Reasons the draft cannot be relied on yet (empty when stage = draft and no line needs confirmation). */
  blockers: string[];
  needsConfirmation: number;
}

const num = (q: number | string | null | undefined): number | null => {
  if (q === null || q === undefined || q === "") return null;
  const n = Number(q);
  return Number.isFinite(n) ? n : null;
};

/** Totals from billed line amounts, as private.billing_order_totals (and private.recompute_order_totals) add them. */
export function billedTotals(lines: Array<{ kind: ChargeKind; taxable: boolean; amountCents: number }>, taxRateBp: number) {
  let subtotal = BigInt(0);
  let discount = BigInt(0);
  let taxable = BigInt(0);
  for (const l of lines) {
    const a = BigInt(l.amountCents);
    if (l.kind === "discount") discount -= a;
    else subtotal += a;
    if (l.taxable) taxable += a;
  }
  if (taxable < BigInt(0)) taxable = BigInt(0);
  const tax = divRoundHalfAway(taxable * BigInt(taxRateBp), BigInt(10000));
  return { subtotalCents: Number(subtotal), discountCents: Number(discount), taxCents: Number(tax), totalCents: Number(subtotal - discount + tax) };
}

/**
 * The draft for one order. Returns null when a line's billed figure is missing (the charges could not be read, or the
 * update that provides them is not installed): no draft is shown rather than one computed another way.
 */
export function buildInvoiceDraft(input: {
  lines: DraftOrderLine[];
  tickets: DraftTicket[];
  charges: DraftCharge[];
  taxRateBp: number;
  orderTotalCents: number;
  readiness: Readiness | null;
}): InvoiceDraft | null {
  const lines = [...input.lines].sort((a, b) => a.line_no - b.line_no);
  const charges = new Map(input.charges.map((c) => [c.line_id, c]));
  if (lines.some((l) => !charges.has(l.id))) return null;
  const lineNo = new Map(lines.map((l) => [l.id, l.line_no]));
  const byLine = new Map<string, DraftTicket[]>();
  for (const t of input.tickets) {
    if (!t.order_line_id || t.status === "voided" || t.status === "superseded") continue;
    byLine.set(t.order_line_id, [...(byLine.get(t.order_line_id) ?? []), t]);
  }

  const draftLines: DraftLine[] = lines.map((l) => {
    const c = charges.get(l.id)!;
    const warnings: string[] = [];
    const ts = byLine.get(l.id) ?? [];
    if (c.basis === "delivered" || c.basis === "not_delivered") {
      const pending = ts.filter((t) => t.status === "submitted" || t.status === "needs_review").length;
      const otherUnit = ts.filter((t) => t.status === "accepted" && t.unit_code !== l.unit_code).length;
      if (pending > 0) warnings.push(`${pending} ticket${pending === 1 ? " is" : "s are"} not accepted yet and ${pending === 1 ? "is" : "are"} not counted.`);
      if (otherUnit > 0) warnings.push(`${otherUnit} accepted ticket${otherUnit === 1 ? " is" : "s are"} in another unit and not counted.`);
    }
    if (c.basis === "not_delivered") {
      warnings.push("Nothing delivered on this line yet (no accepted ticket in its unit), so it is billed $0.00, not the ordered quantity. Add the tickets, or acknowledge it with a reason.");
    }
    if (l.calc_method === "per_unit" && l.kind !== "discount" && !l.unit_rate_cents) warnings.push("The line has no price (zero rate).");
    return {
      lineId: l.id,
      lineNo: l.line_no,
      description: l.description,
      unitCode: l.unit_code,
      basis: c.basis,
      quantity: c.basis === "percentage" ? null : num(c.billed_quantity),
      orderedQuantity: c.basis === "percentage" ? null : num(l.quantity),
      rateCents: l.unit_rate_cents,
      percentBp: l.percent_bp,
      amountCents: Number(c.amount_cents),
      orderedAmountCents: l.amount_cents,
      followsLineNo: c.follows_line_id ? lineNo.get(c.follows_line_id) ?? null : null,
      warnings,
    };
  });

  const totals = billedTotals(lines.map((l, i) => ({ kind: l.kind, taxable: l.taxable, amountCents: draftLines[i].amountCents })), input.taxRateBp);
  const blockers: string[] = [];
  if (input.readiness === null) blockers.push("Billing readiness could not be determined.");
  else if (input.readiness !== "ready" && input.readiness !== "handed_off") blockers.push("The order is not ready for billing yet; this is a preview of what has been verified so far.");
  const needsConfirmation = draftLines.filter((l) => l.warnings.length > 0).length;

  return {
    stage: input.readiness === "ready" || input.readiness === "handed_off" ? "draft" : "preview",
    lines: draftLines,
    ...totals,
    orderedTotalCents: input.orderTotalCents,
    differenceCents: totals.totalCents - input.orderTotalCents,
    blockers,
    needsConfirmation,
  };
}
