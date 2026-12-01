import { describe, expect, it } from "vitest";
import { firstInvalidFieldId } from "@/lib/quotes/field-focus";

describe("quote editor: the field to focus after a failed save (walkthrough 2026-11-30)", () => {
  const lines = ["a1", "b2", "c3"];

  it("nothing to place: the error banner is shown instead", () => {
    expect(firstInvalidFieldId({}, lines)).toBeNull();
    expect(firstInvalidFieldId({ somethingElse: "x" }, lines)).toBeNull();
  });

  it("goes top to bottom: header fields, then the lines, then notes and tax", () => {
    expect(firstInvalidFieldId({ taxRate: "x", validUntil: "y" }, lines)).toBe("validUntil");
    expect(firstInvalidFieldId({ terms: "x", "lines.1.rate": "y" }, lines)).toBe("line-b2-rate");
    expect(firstInvalidFieldId({ "lines.2.quantity": "x", "lines.0.description": "y" }, lines)).toBe("line-a1-desc");
    expect(firstInvalidFieldId({ internalNotes: "x" }, lines)).toBe("internalNotes");
  });

  it("maps error keys to the element ids the editor uses", () => {
    expect(firstInvalidFieldId({ customerId: "Choose a customer." }, lines)).toBe("customer");
    expect(firstInvalidFieldId({ creditReason: "x" }, lines)).toBe("credit-reason");
    expect(firstInvalidFieldId({ orderDate: "x" }, lines)).toBe("quoteDate");
    expect(firstInvalidFieldId({ "lines.0.unitCode": "x" }, lines)).toBe("line-a1-unit");
    expect(firstInvalidFieldId({ "lines.0.percent": "x" }, lines)).toBe("line-a1-pct");
    // A whole-line error goes to the line's first field.
    expect(firstInvalidFieldId({ "lines.2": "x" }, lines)).toBe("line-c3-item");
  });
});
