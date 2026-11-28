import "server-only";
import { canSeeCosts, type Access } from "@/lib/permissions";
import { repeatCostCheck, type RepeatCostCheck } from "@/lib/orders/repeat-costs";
import { costWarningsForLines } from "@/server/data/costs";
import { createClient } from "@/server/supabase/server";

type Line = { id: string; order_id: string; line_no: number; description: string; kind: string; calc_method: string; material_id: string | null; unit_code: string | null; unit_rate_cents: number | string | null };
type Draft = { id: string; customer_id: string; pickup_location_id: string | null; repeated_from_order_id: string | null };

/**
 * The cost check for drafts made by Repeat this order or a standing job (RO1 with FIN1 decision 4), before a person
 * confirms them: each copied material line with its rate and the date that rate was set (the source order's quote
 * date, otherwise its order date), checked against today's cost and markup through FIN1's costWarningsForLines. Read
 * through the person's own session (the database decides what comes back). Nothing is repriced; confirming goes
 * through the normal path. An order missing from the map, or { state: "unchecked" }, means it could not be checked.
 */
export async function repeatCostChecks(access: Access, orderIds: string[], today: string): Promise<Map<string, RepeatCostCheck>> {
  const out = new Map<string, RepeatCostCheck>();
  const ids = [...new Set(orderIds)].slice(0, 200);
  if (!ids.length) return out;
  const unchecked = () => { for (const id of ids) out.set(id, { state: "unchecked" }); return out; };
  try {
    const supabase = await createClient();
    const [drafts, lines] = await Promise.all([
      supabase.from("orders").select("id, customer_id, pickup_location_id, repeated_from_order_id").in("id", ids),
      supabase.from("order_lines").select("id, order_id, line_no, description, kind, calc_method, material_id, unit_code, unit_rate_cents").in("order_id", ids).order("line_no"),
    ]);
    if (drafts.error || lines.error) return unchecked();
    const draftRows = (drafts.data ?? []) as Draft[];
    const sourceIds = [...new Set(draftRows.map((d) => d.repeated_from_order_id).filter((x): x is string => Boolean(x)))];
    const sources = sourceIds.length
      ? await supabase.from("orders").select("id, order_date, source_quote_version_id").in("id", sourceIds)
      : { data: [], error: null };
    if (sources.error) return unchecked();
    const sourceRows = (sources.data ?? []) as Array<{ id: string; order_date: string; source_quote_version_id: string | null }>;
    const versionIds = [...new Set(sourceRows.map((s) => s.source_quote_version_id).filter((x): x is string => Boolean(x)))];
    // A quote the person may not read leaves the source order's own date (the same fallback as private.order_rate_date).
    const versions = versionIds.length ? await supabase.from("quote_versions").select("id, quote_date").in("id", versionIds) : { data: [], error: null };
    const quoteDate = new Map(((versions.data ?? []) as Array<{ id: string; quote_date: string }>).map((v) => [v.id, v.quote_date]));
    const rateDate = new Map(sourceRows.map((s) => [s.id, (s.source_quote_version_id && quoteDate.get(s.source_quote_version_id)) || s.order_date]));
    const seesCosts = canSeeCosts(access);

    await Promise.all(draftRows.map(async (d) => {
      const material = ((lines.data ?? []) as Line[]).filter((l) => l.order_id === d.id && l.kind === "material" && l.calc_method === "per_unit" && l.material_id && l.unit_code && l.unit_rate_cents !== null);
      if (!material.length) { out.set(d.id, { state: "checked", lines: [] }); return; }
      const on = d.repeated_from_order_id ? rateDate.get(d.repeated_from_order_id) ?? null : null;
      const warnings = await costWarningsForLines(access, { customerId: d.customer_id, pickupLocationId: d.pickup_location_id, on: today },
        material.map((l) => ({ key: l.id, materialId: l.material_id!, unitCode: l.unit_code!, unitRateCents: Number(l.unit_rate_cents), rateDate: on }))).catch(() => null);
      out.set(d.id, repeatCostCheck(warnings, material.map((l) => ({ key: l.id, lineNo: l.line_no, description: l.description })), seesCosts));
    }));
    for (const id of ids) if (!out.has(id)) out.set(id, { state: "unchecked" });
    return out;
  } catch {
    return unchecked();
  }
}
