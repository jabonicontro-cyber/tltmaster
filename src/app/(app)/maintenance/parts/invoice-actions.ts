"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { isOperationalDate } from "@/lib/dates";
import { can } from "@/lib/permissions";
import { uuid } from "@/lib/schemas/common";
import { assertPermission } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// Scan a parts invoice (PINV1). Each action calls one database function, which checks the permission, the company,
// bases, parts, trucks and work orders again. Prices go only with maintenance.costs: a person without it (or a role
// preview without it) sends with_prices false, which the database can only narrow, never widen.

const cents = z.number().int().min(0).max(10_000_000_000).nullable().optional();
const line = z.object({
  part_id: uuid.optional(),
  part_name: z.string().max(160).optional(),
  part_number: z.string().max(60).optional(),
  description: z.string().max(200).default(""),
  quantity: z.string().regex(/^\d{1,7}(\.\d{1,2})?$/, "Enter how many came."),
  disposition: z.enum(["stock", "truck", "work_order"]),
  truck_id: uuid.nullable().optional(),
  work_order_id: uuid.nullable().optional(),
  reading_line: z.number().int().min(0).max(59).nullable().optional(),
  unit_cost_cents: cents,
}).strict();
const payload = z.object({
  submission_key: uuid,
  supplier: z.string().trim().min(1, "Enter who the invoice is from.").max(120),
  invoice_number: z.string().trim().max(60).default(""),
  invoice_date: z.string().nullable().optional(),
  base_id: uuid.nullable().optional(),
  note: z.string().max(300).default(""),
  source: z.enum(["typed", "ai_reading", "sample_reading"]).default("typed"),
  reading_id: uuid.nullable().optional(),
  with_prices: z.boolean(),
  tax_cents: cents,
  total_cents: cents,
  lines: z.array(line).min(1, "Add at least one part line.").max(60, "An invoice can have at most 60 lines."),
}).strict();

export type SubmitResult = { invoiceId: string; status: "needs_price_check" | "complete"; lines: number };

export async function submitPartsInvoice(input: unknown): Promise<ActionResult<SubmitResult>> {
  return guard(async () => {
    const access = await assertPermission("maintenance.manage");
    const parsed = payload.safeParse(input);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the invoice.");
    const p = parsed.data;
    if (p.invoice_date && !isOperationalDate(p.invoice_date)) return fail("Enter the invoice date as a calendar date.");
    const withPrices = p.with_prices && can(access, "maintenance.costs");
    const body = withPrices
      ? { ...p, with_prices: true, reading_id: null }
      : { ...p, with_prices: false, tax_cents: null, total_cents: null, lines: p.lines.map((l) => ({ ...l, unit_cost_cents: null })) };
    const { data, error } = await (await createClient()).rpc("parts_invoice_submit", { p: body });
    // The same supplier's invoice number twice: the database names the earlier entry ("Invoice … from … was already
    // entered on …"), which says more than the generic duplicate message. Only that exact sentence is passed through.
    if (error?.code === "23505" && /^(Invoice .{1,200} was already entered on [A-Z][a-z]{2} \d{2}, \d{4}\. Nothing was saved again\.|This invoice was already entered\.)$/.test(error.message)) return fail(error.message);
    if (error) return fail(dbErrorMessage(error));
    const r = data as { invoice_id: string; status: SubmitResult["status"]; lines: number };
    revalidatePath("/maintenance/parts");
    revalidatePath("/maintenance/parts/invoices");
    for (const l of p.lines) if (l.work_order_id) revalidatePath(`/maintenance/work-orders/${l.work_order_id}`);
    return ok({ invoiceId: r.invoice_id, status: r.status, lines: r.lines },
      r.status === "complete" ? `${r.lines} ${r.lines === 1 ? "line" : "lines"} saved to parts, with prices.` : `${r.lines} ${r.lines === 1 ? "line" : "lines"} saved to parts. The prices wait for a price check.`);
  });
}

const confirm = z.object({
  lines: z.array(z.object({ line_id: uuid, unit_cost_cents: z.number().int().min(0).max(100_000_000), line_total_cents: cents }).strict()).min(1).max(60),
  tax_cents: cents,
  total_cents: cents,
}).strict();

export async function confirmInvoicePrices(invoiceId: string, input: unknown): Promise<ActionResult> {
  return guard(async () => {
    await assertPermission("maintenance.costs");
    if (!uuid.safeParse(invoiceId).success) return fail("Invoice not found.");
    const parsed = confirm.safeParse(input);
    if (!parsed.success) return fail("Enter the unit cost on every line (0 when it was free).");
    const { data, error } = await (await createClient()).rpc("parts_invoice_confirm_prices", { p_invoice: invoiceId, p: parsed.data });
    if (error) return fail(dbErrorMessage(error));
    revalidatePath("/maintenance/parts");
    revalidatePath("/maintenance/parts/invoices");
    revalidatePath(`/maintenance/parts/invoices/${invoiceId}`);
    const skipped = Number((data as { closed_work_orders_skipped?: number } | null)?.closed_work_orders_skipped ?? 0);
    return ok(undefined, skipped
      ? `Prices saved. ${skipped} ${skipped === 1 ? "line is" : "lines are"} for a closed work order, so no cost was added to it.`
      : "Prices saved. This invoice is done.");
  });
}
