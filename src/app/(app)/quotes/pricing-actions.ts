"use server";

import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { isOperationalDate } from "@/lib/dates";
import { uuid } from "@/lib/schemas/common";
import { assertAnyPermission } from "@/server/auth";
import { priceLines, type LinePricing } from "@/server/data/costs";
import { guard } from "@/server/errors";
import { businessToday } from "@/server/data/settings";

// Calculated material prices for the quote and order editor (FIN1 decision 3). Everyone who makes quotes or orders gets
// cost + markup as a price with a "calculated" mark; only people with Costs and profit also get the cost, markup and the
// cost when the rate was set (for the below-cost, below-markup and cost-increase warnings). The database checks again.

const date = z.string().refine(isOperationalDate);
const input = z.object({
  customerId: uuid.nullable(),
  pickupLocationId: uuid.nullable(),
  on: date,
  lines: z.array(z.object({ key: z.string().min(1).max(60), materialId: uuid, unitCode: z.string().min(1).max(20), rateDate: date.nullable() })).max(200),
});

export async function priceMaterialLines(raw: z.input<typeof input>): Promise<ActionResult<LinePricing[]>> {
  return guard(async () => {
    const access = await assertAnyPermission("quotes.edit", "orders.create", "orders.edit");
    const parsed = input.safeParse(raw);
    if (!parsed.success) return fail("The lines could not be priced.");
    // The cost in effect today (decision 2: "new quotes today's"), or on a later quote or order date; a quote dated in
    // the past is still priced and checked against today's cost (its rate date then shows any increase since).
    const { today } = await businessToday();
    const on = parsed.data.on > today ? parsed.data.on : today;
    const r = await priceLines(access, { customerId: parsed.data.customerId, pickupLocationId: parsed.data.pickupLocationId, on }, parsed.data.lines);
    if (!r) return fail("Calculated prices could not be loaded. Prices you type are saved as usual.");
    return ok(r);
  });
}
