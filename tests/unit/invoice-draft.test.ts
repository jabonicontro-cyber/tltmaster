import { describe, expect, it } from "vitest";
import { billedTotals, buildInvoiceDraft, type DraftCharge, type DraftOrderLine } from "@/lib/billing/invoice-draft";

const line = (o: Partial<DraftOrderLine> & Pick<DraftOrderLine, "id" | "line_no">): DraftOrderLine => ({
  kind: "material", calc_method: "per_unit", description: "Gravel", unit_code: "ton", quantity: "44", unit_rate_cents: 1000, percent_bp: null, taxable: true, amount_cents: 44000, ...o,
});
const charge = (line_id: string, basis: DraftCharge["basis"], billed_quantity: string | null, amount_cents: number, follows_line_id: string | null = null): DraftCharge =>
  ({ line_id, basis, billed_quantity, amount_cents, follows_line_id });

// The billed figures come from the database (public.billing_charges; tests/db/bill-delivered.test.ts checks they equal
// the handoff snapshot). These tests cover what the draft adds: explanations, warnings and the totals.
describe("invoice draft", () => {
  const lines = [
    line({ id: "gravel", line_no: 1 }),
    line({ id: "haul", line_no: 2, kind: "hauling", description: "Hauling per ton", unit_rate_cents: 500, taxable: false, amount_cents: 22000 }),
    line({ id: "fuel", line_no: 3, kind: "surcharge", calc_method: "percent_of_subtotal", description: "Fuel surcharge", unit_code: null, quantity: null, unit_rate_cents: null, percent_bp: 500, taxable: false, amount_cents: 3300 }),
  ];
  const tickets = [
    { order_line_id: "gravel", status: "accepted", quantity: "21.5", unit_code: "ton" },
    { order_line_id: "gravel", status: "accepted", quantity: "22", unit_code: "ton" },
    { order_line_id: "gravel", status: "voided", quantity: "30", unit_code: "ton" },
  ];
  const charges = [
    charge("gravel", "delivered", "43.500", 43500),
    charge("haul", "follows_material", "43.500", 21750, "gravel"),
    charge("fuel", "percentage", null, 3263), // 5% of (435.00 + 217.50) = 32.625 → 32.63
  ];

  it("shows the delivered quantities the database bills, the hauling line on the material, and recomputes tax", () => {
    const d = buildInvoiceDraft({ lines, tickets, charges, taxRateBp: 700, orderTotalCents: 72380, readiness: "ready" })!;
    expect(d.stage).toBe("draft");
    const [g, h, f] = d.lines;
    expect(g).toMatchObject({ basis: "delivered", quantity: 43.5, orderedQuantity: 44, amountCents: 43500, warnings: [] });
    expect(h).toMatchObject({ basis: "follows_material", quantity: 43.5, amountCents: 21750, followsLineNo: 1, warnings: [] });
    expect(f).toMatchObject({ basis: "percentage", quantity: null, amountCents: 3263 });
    expect(d.subtotalCents).toBe(43500 + 21750 + 3263);
    expect(d.taxCents).toBe(3045); // 7% of the taxable 435.00
    expect(d.totalCents).toBe(43500 + 21750 + 3263 + 3045);
    expect(d.differenceCents).toBe(d.totalCents - 72380);
    expect(d.needsConfirmation).toBe(0);
    expect(d.blockers).toEqual([]);
  });

  it("a line with nothing delivered is billed $0 and says so; pending and other-unit tickets are not counted", () => {
    const d = buildInvoiceDraft({
      lines: [line({ id: "gravel", line_no: 1 })],
      tickets: [
        { order_line_id: "gravel", status: "needs_review", quantity: "22", unit_code: "ton" },
        { order_line_id: "gravel", status: "accepted", quantity: "1", unit_code: "load" },
      ],
      charges: [charge("gravel", "not_delivered", "0", 0)],
      taxRateBp: 0,
      orderTotalCents: 44000,
      readiness: "needs_review",
    })!;
    expect(d.stage).toBe("preview");
    expect(d.lines[0]).toMatchObject({ quantity: 0, amountCents: 0 });
    expect(d.lines[0].warnings).toEqual([
      "1 ticket is not accepted yet and is not counted.",
      "1 accepted ticket is in another unit and not counted.",
      expect.stringMatching(/billed \$0\.00, not the ordered quantity/),
    ]);
    expect(d.totalCents).toBe(0);
    expect(d.blockers[0]).toMatch(/not ready for billing/);
  });

  it("keeps discounts as entered and flags a zero rate", () => {
    const d = buildInvoiceDraft({
      lines: [line({ id: "g", line_no: 1, unit_rate_cents: 0 }), line({ id: "disc", line_no: 2, kind: "discount", description: "Discount", quantity: "1", unit_code: "each", unit_rate_cents: 2500, taxable: false })],
      tickets: [{ order_line_id: "g", status: "accepted", quantity: "10", unit_code: "ton" }],
      charges: [charge("g", "delivered", "10", 0), charge("disc", "as_ordered", "1", -2500)],
      taxRateBp: 0,
      orderTotalCents: 0,
      readiness: null,
    })!;
    expect(d.lines[0].warnings).toContain("The line has no price (zero rate).");
    expect(d.lines[1]).toMatchObject({ basis: "as_ordered", amountCents: -2500 });
    expect(d.discountCents).toBe(2500);
    expect(d.blockers).toEqual(["Billing readiness could not be determined."]);
  });

  it("shows no draft when a line's billed figure is missing, never one computed another way", () => {
    expect(buildInvoiceDraft({ lines, tickets, charges: charges.slice(0, 2), taxRateBp: 0, orderTotalCents: 0, readiness: "ready" })).toBeNull();
  });

  it("adds totals as the database does: taxable never below zero, tax rounded half away from zero", () => {
    expect(billedTotals([{ kind: "material", taxable: true, amountCents: 32480 }, { kind: "hauling", taxable: false, amountCents: 13440 }], 0))
      .toEqual({ subtotalCents: 45920, discountCents: 0, taxCents: 0, totalCents: 45920 });
    expect(billedTotals([{ kind: "material", taxable: true, amountCents: 50 }], 1000).taxCents).toBe(5);
    expect(billedTotals([{ kind: "material", taxable: true, amountCents: 1000 }, { kind: "discount", taxable: true, amountCents: -2000 }], 700))
      .toEqual({ subtotalCents: 1000, discountCents: 2000, taxCents: 0, totalCents: -1000 });
  });
});
