import { describe, expect, it } from "vitest";
import { FAR_FROM_PLAN, isLiveTicket, PLANNED_QUANTITY_HIGH, PLANNED_QUANTITY_LOW, plannedQuantityGap, quantityError, REVIEW_REASON_HELP, REVIEW_REASON_LABELS, reviewReasonLabel, TICKET_STATUS_LABELS, TICKET_STATUSES, unitRequiresWhole } from "@/lib/tickets/rules";
import { acceptedHref } from "@/lib/tickets/after-accept";

describe("a ticket far from the load's planned quantity (walkthrough 2026-11-30: 2.24 t on a 22 t load)", () => {
  it("is flagged under half or over one and a half times the plan, same unit only", () => {
    expect(PLANNED_QUANTITY_LOW).toBe(0.5);
    expect(PLANNED_QUANTITY_HIGH).toBe(1.5);
    expect(plannedQuantityGap("2.24", "ton", { quantity: "22", unit: "ton" })).toBe("under");
    expect(plannedQuantityGap(34, "ton", { quantity: 22, unit: "ton" })).toBe("over");
    expect(plannedQuantityGap("21.5", "ton", { quantity: 22, unit: "ton" })).toBeNull();
    expect(plannedQuantityGap("11", "ton", { quantity: 22, unit: "ton" })).toBeNull();
    expect(plannedQuantityGap("33", "ton", { quantity: 22, unit: "ton" })).toBeNull();
  });

  it("says nothing without a plan or in another unit (nothing is converted)", () => {
    expect(plannedQuantityGap("2", "ton", { quantity: null, unit: "ton" })).toBeNull();
    expect(plannedQuantityGap("2", "ton", { quantity: 0, unit: "ton" })).toBeNull();
    expect(plannedQuantityGap("2", "load", { quantity: 22, unit: "ton" })).toBeNull();
    expect(plannedQuantityGap("2", "ton", { quantity: 22, unit: null })).toBeNull();
  });

  it("is a page-only reason with a plain label and the next step, not a database reason or list filter", () => {
    expect(reviewReasonLabel(FAR_FROM_PLAN)).toMatch(/planned/);
    expect(REVIEW_REASON_HELP[FAR_FROM_PLAN].next).toMatch(/Correct/);
    expect(REVIEW_REASON_LABELS[FAR_FROM_PLAN]).toBeUndefined();
  });
});

describe("after a ticket is accepted (walkthrough 2026-11-30: no dead end)", () => {
  it("opens the ticket with the accepted notice, keeping its queue and return link and dropping one-off notices", () => {
    const href = acceptedHref("/tickets/abc", "?queue=new&back=%2Ftickets%3Fview%3Dcheck&saved=submitted&done=flagged", "abc", "TKT-1021");
    const url = new URL(href, "https://x.test");
    expect(url.pathname).toBe("/tickets/abc");
    expect(url.searchParams.get("queue")).toBe("new");
    expect(url.searchParams.get("back")).toBe("/tickets?view=check");
    expect(url.searchParams.get("saved")).toBeNull();
    expect(Object.fromEntries(["done", "doneId", "doneNo"].map((k) => [k, url.searchParams.get(k)]))).toEqual({ done: "accepted", doneId: "abc", doneNo: "TKT-1021" });
    expect(acceptedHref("/tickets/abc", "", "abc", "T-1")).toBe("/tickets/abc?done=accepted&doneId=abc&doneNo=T-1");
  });
});

describe("delivered quantity validation", () => {
  it("requires a finite positive number with at most 3 decimals and never defaults", () => {
    expect(quantityError("", "ton")).toMatch(/Enter the delivered quantity/);
    expect(quantityError("   ", "ton")).toMatch(/Enter the delivered quantity/);
    for (const bad of ["0", "0.000"]) expect(quantityError(bad, "ton"), bad).toMatch(/greater than 0/);
    for (const bad of ["-1", "abc", "1e3", "NaN", "Infinity", "1.2345", "1,000", "1.", ".5", "1234567"]) {
      expect(quantityError(bad, "ton"), bad).toMatch(/at most 3 decimals/);
    }
    expect(quantityError("21.47", "ton")).toBeNull();
    expect(quantityError("999999.999", "ton")).toBeNull();
    expect(quantityError(" 18 ", "cu_yd")).toBeNull();
  });

  it("requires whole numbers for loads and each", () => {
    expect(unitRequiresWhole("load")).toBe(true);
    expect(unitRequiresWhole("each")).toBe(true);
    expect(unitRequiresWhole("ton")).toBe(false);
    expect(quantityError("2.5", "load")).toMatch(/whole numbers/);
    expect(quantityError("2", "load")).toBeNull();
    expect(quantityError("2.000", "each")).toBeNull();
    // Without a unit the number itself can still be checked.
    expect(quantityError("2.5", null)).toBeNull();
  });
});

describe("statuses and reasons", () => {
  it("labels every status and treats voided and superseded as not live", () => {
    for (const s of TICKET_STATUSES) expect(TICKET_STATUS_LABELS[s]).toBeTruthy();
    expect(TICKET_STATUSES.filter(isLiveTicket)).toEqual(["submitted", "needs_review", "accepted"]);
  });

  it("explains review reasons and passes unknown codes through", () => {
    expect(reviewReasonLabel("unit_differs_from_order_line")).toMatch(/no conversion/);
    expect(reviewReasonLabel("something_new")).toBe("something_new");
  });
});
