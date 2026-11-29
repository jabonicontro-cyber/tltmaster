import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cashProjection, expectInvoice, habitLabel, type OpenInvoice, type PayingHabit } from "@/lib/billing/cash-projection";
import { parseSchedule, reminderEmail, reminderIdempotencyKey, stageLabel } from "@/lib/billing/reminders";

// Cash coming in (CASH1): the 30-day estimate by week from due dates and each customer's paying habit, and the reminder
// wording. The habit itself (median days late, unknown under 3 paid invoices) is computed and tested in the database
// (tests/db/cash-coming-in.test.ts).

const TODAY = "2026-11-29";
const inv = (id: string, customer: string, due: string, cents: number): OpenInvoice => ({ id, number: `INV-${id}`, customer_id: customer, customer_name: customer, due_date: due, balance_cents: cents });
const habit = (customer: string, typical: number | null, paid = 4): PayingHabit => ({ customer_id: customer, paid_count: paid, typical_days_late: typical });

describe("expected day of one invoice", () => {
  it("moves the due date by the customer's habit, or uses the due date and says so", () => {
    expect(expectInvoice(inv("1", "late", "2026-11-30", 100), habit("late", 12), TODAY)).toMatchObject({ basis: "habit", expected: "2026-12-12", typicalDaysLate: 12 });
    expect(expectInvoice(inv("2", "new", "2026-12-05", 100), undefined, TODAY)).toMatchObject({ basis: "due_date", expected: "2026-12-05", paidCount: 0 });
    expect(expectInvoice(inv("3", "few", "2026-12-05", 100), habit("few", null, 2), TODAY)).toMatchObject({ basis: "due_date", expected: "2026-12-05", paidCount: 2 });
  });

  it("gives no invented date to an overdue invoice already later than usual", () => {
    // 20 days late, usually pays 12 days late: the usual day has passed.
    expect(expectInvoice(inv("1", "late", "2026-11-09", 100), habit("late", 12), TODAY)).toMatchObject({ expected: null, basis: "habit" });
    // Overdue without history: the due date has passed, no date expected.
    expect(expectInvoice(inv("2", "new", "2026-11-20", 100), undefined, TODAY).expected).toBeNull();
    // 5 days late, usually 12 days late: still expected, in a week.
    expect(expectInvoice(inv("3", "late", "2026-11-24", 100), habit("late", 12), TODAY).expected).toBe("2026-12-06");
  });

  it("an early payer whose usual day passed before the due date is expected now, and labelled", () => {
    const e = expectInvoice(inv("1", "early", "2026-12-01", 100), habit("early", -5), TODAY);
    expect(e).toMatchObject({ expected: TODAY, dueSoonEarlyPayer: true });
  });
});

describe("30 days by week", () => {
  it("puts each invoice in its week, keeps late and later apart, and adds up exactly", () => {
    const p = cashProjection([
      inv("a", "late", "2026-11-30", 10000),  // +12 → Dec 12: week 2 (Dec 6–12)
      inv("b", "new", "2026-11-29", 2000),    // today by due date: week 1
      inv("c", "new", "2026-12-28", 3000),    // day 29: week 5 (Dec 27–29)
      inv("d", "new", "2026-12-29", 4000),    // day 30: a Net 30 invoice issued today is still inside (week 5)
      inv("g", "new", "2026-12-30", 6000),    // day 31: after the 30 days
      inv("e", "late", "2026-11-01", 5000),   // 28 days late, usually 12: later than usual
      inv("f", "late", "2026-11-30", 0),      // nothing owed: left out
    ], [habit("late", 12)], TODAY);
    expect(p.weeks.map((w) => [w.start, w.end])).toEqual([
      ["2026-11-29", "2026-12-05"], ["2026-12-06", "2026-12-12"], ["2026-12-13", "2026-12-19"], ["2026-12-20", "2026-12-26"], ["2026-12-27", "2026-12-29"],
    ]);
    expect(p.weeks.map((w) => w.cents)).toEqual([2000, 10000, 0, 0, 7000]);
    expect(p.weeks[1]).toMatchObject({ byHabitCents: 10000, byDueDateCents: 0 });
    expect(p.weeks[0]).toMatchObject({ byHabitCents: 0, byDueDateCents: 2000 });
    expect(p.horizonCents).toBe(19000);
    expect(p.late).toMatchObject({ cents: 5000 });
    expect(p.later).toMatchObject({ cents: 6000 });
    // The headline counts only what it adds up: the invoices expected in the 30 days.
    expect(p.counts).toEqual({ habit: 1, dueDate: 3 });
    // Every open dollar is in exactly one place.
    expect(p.horizonCents + p.late.cents + p.later.cents).toBe(10000 + 2000 + 3000 + 4000 + 5000 + 6000);
  });

  it("handles thousands of invoices without losing a cent", () => {
    const many = Array.from({ length: 2500 }, (_, i) => inv(String(i), `c${i % 7}`, i % 2 ? "2026-12-03" : "2026-12-20", 101));
    const p = cashProjection(many, [habit("c0", 3)], TODAY);
    expect(p.horizonCents + p.late.cents + p.later.cents).toBe(2500 * 101);
    expect(p.weeks.reduce((n, w) => n + w.invoices.length, 0) + p.late.invoices.length + p.later.invoices.length).toBe(2500);
  });
});

describe("labels", () => {
  it("says which basis was used", () => {
    expect(habitLabel({ typicalDaysLate: 12, paidCount: 5 })).toBe("Usually pays 12 days late (5 paid invoices)");
    expect(habitLabel({ typicalDaysLate: -1, paidCount: 3 })).toBe("Usually pays 1 day early (3 paid invoices)");
    expect(habitLabel({ typicalDaysLate: 0, paidCount: 3 })).toBe("Usually pays on the due date (3 paid invoices)");
    expect(habitLabel({ typicalDaysLate: null, paidCount: 0 })).toBe("Due date used: no payment history yet");
    expect(habitLabel({ typicalDaysLate: null, paidCount: 1 })).toBe("Due date used: only 1 paid invoice in the last year (needs 3)");
  });

  it("names the reminder steps and reads the schedule a person types", () => {
    expect(stageLabel(-3)).toBe("3 days before the due date");
    expect(stageLabel(0)).toBe("On the due date");
    expect(stageLabel(1)).toBe("1 day late");
    expect(parseSchedule("30, 7 ,15")).toEqual([7, 15, 30]);
    expect(parseSchedule("")).toEqual([]);
    expect(parseSchedule("7, 7")).toEqual([7]);
    expect(parseSchedule("7, x")).toBeNull();
    expect(parseSchedule("200")).toBeNull();
    expect(parseSchedule("1 2 3 4 5 6 7")).toBeNull();
  });
});

describe("reminder idempotency key", () => {
  it("is the same for the same invoice, step and mode (a retry after a failed recording is not emailed twice)", () => {
    const inv = "6f1c2a7e-0000-4000-8000-000000000001";
    expect(reminderIdempotencyKey(inv, 7, "live")).toBe(`payment-reminder-${inv}-7-live`);
    expect(reminderIdempotencyKey(inv, 7, "live")).toBe(reminderIdempotencyKey(inv, 7, "live"));
    // A different step, mode or invoice is a different email.
    expect(reminderIdempotencyKey(inv, 15, "live")).not.toBe(reminderIdempotencyKey(inv, 7, "live"));
    expect(reminderIdempotencyKey(inv, -3, "live")).toBe(`payment-reminder-${inv}--3-live`);
    expect(reminderIdempotencyKey(inv, 7, "test")).not.toBe(reminderIdempotencyKey(inv, 7, "live"));
    expect(reminderIdempotencyKey("6f1c2a7e-0000-4000-8000-000000000002", 7, "live")).not.toBe(reminderIdempotencyKey(inv, 7, "live"));
  });

  it("the send action uses it, not the reminder record's id", () => {
    const src = readFileSync(join(process.cwd(), "src/app/(app)/billing/cash/actions.ts"), "utf8");
    expect(src).toContain("idempotencyKey: reminderIdempotencyKey(d.invoice, d.stage, mode.mode)");
    expect(src).not.toMatch(/idempotencyKey: `payment-reminder-\$\{b\.id\}`/);
  });
});

describe("reminder email", () => {
  const base = {
    invoiceNumber: "INV-1042", orderNumber: "ORD-1001", customerPo: "PO-77", customerName: "Alder Paving", issueDate: "2026-10-20", dueDate: "2026-11-19",
    totalCents: 125000, balanceCents: 62500, daysFromDue: 10, companyName: "Northfield Aggregates", payLink: null,
  };
  it("is polite, gives the invoice details and the balance, and has no pay link until PAY2", () => {
    const e = reminderEmail(base);
    expect(e.subject).toBe("Invoice INV-1042 from Northfield Aggregates is past due");
    expect(e.text).toContain("Hello Alder Paving,");
    expect(e.text).toContain("If you have already sent the payment, thank you");
    expect(e.text).toContain("Order: ORD-1001");
    expect(e.text).toContain("PO: PO-77");
    expect(e.text).toContain("Invoice total: $1,250.00");
    expect(e.text).toContain("Balance due: $625.00");
    expect(e.text).not.toMatch(/Pay online/);
    expect(e.text.trim().endsWith("Northfield Aggregates")).toBe(true);
  });
  it("before the due date it is a friendly heads-up; a pay link shows only when one exists", () => {
    const e = reminderEmail({ ...base, daysFromDue: -3, payLink: "https://pay.example/inv" });
    expect(e.subject).toMatch(/^Reminder: invoice INV-1042 .* is due/);
    expect(e.text).toContain("friendly reminder");
    expect(e.text).toContain("Pay online: https://pay.example/inv");
    expect(reminderEmail({ ...base, customerPo: "" }).text).not.toContain("PO:");
  });
});
