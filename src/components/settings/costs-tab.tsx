import "server-only";
import { CardBody } from "@/components/ui/card";
import { Notice } from "@/components/ui/states";
import { FuelPanel, MarkupsPanel, MaterialCostsPanel, type FuelView, type MarkupView, type MaterialCostView } from "@/components/settings/costs-settings";
import { canManageCosts, type Access } from "@/lib/permissions";
import { listMaterials, listUnits } from "@/server/data/catalog";
import { currentMarkups, fuelHistory, fuelStatus, listMarkups, listMaterialCosts, type CostsLoad } from "@/server/data/costs";
import { listCustomerOptions } from "@/server/data/customers";
import { getUserNames } from "@/server/data/quotes";
import { listLocations } from "@/server/data/route-planner";

// The three Settings tabs of FIN1 (material costs, markups, fuel cost). Read with the person's own session; the page
// shows them only with Costs and profit and the loaders read nothing without it.

export const COST_TABS = ["material-costs", "markups", "fuel"] as const;
export type CostTab = (typeof COST_TABS)[number];

function unavailable(r: CostsLoad<unknown>) {
  if (r.state === "not_installed") return <CardBody><Notice title="Needs a database update">Costs and markups need a database update that has not been installed yet.</Notice></CardBody>;
  if (r.state === "error") return <CardBody><Notice tone="warning" title="Could not be loaded">Nothing is shown rather than guessed. Try again in a moment.</Notice></CardBody>;
  return <CardBody><Notice title="Costs and profit">This page is for people with Costs and profit. Ask an owner (Settings → Roles and permissions).</Notice></CardBody>;
}

export async function CostsTab({ tab, access, today, timeZone }: { tab: CostTab; access: Access; today: string; timeZone: string }) {
  const canEdit = canManageCosts(access);
  const nameOf = (names: Record<string, string>, id: string | null) => (id ? names[id] ?? "Someone" : "Someone");

  if (tab === "material-costs") {
    const [costs, materials, locations, units, names] = await Promise.all([
      listMaterialCosts(access), listMaterials().catch(() => []), listLocations().catch(() => ({ installed: false, locations: [] })), listUnits().catch(() => []), getUserNames(),
    ]);
    if (costs.state !== "ok") return unavailable(costs);
    const mat = new Map(materials.map((m) => [m.id, m.name]));
    const loc = new Map(locations.locations.map((l) => [l.id, l.name]));
    // In effect today: per material, place and unit, the latest entry from today or earlier (later ones start later).
    const live = costs.data.filter((c) => !c.removed_at);
    const currentIds = new Set<string>();
    const seen = new Set<string>();
    for (const c of [...live].filter((c) => c.effective_from <= today).sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1))) {
      const k = `${c.material_id}|${c.location_id ?? ""}|${c.unit_code}`;
      if (!seen.has(k)) { seen.add(k); currentIds.add(c.id); }
    }
    for (const c of live.filter((c) => c.effective_from > today)) currentIds.add(c.id);
    const view: MaterialCostView[] = costs.data.map((c) => ({
      id: c.id, materialId: c.material_id, material: mat.get(c.material_id) ?? "Material", location: c.location_id ? loc.get(c.location_id) ?? "Location" : null,
      unit: c.unit_code, costCents: c.cost_cents, from: c.effective_from, note: c.note, enteredBy: nameOf(names, c.entered_by), enteredAt: c.entered_at,
      removed: c.removed_at ? { at: c.removed_at, by: nameOf(names, c.removed_by), reason: c.removed_reason } : null, current: currentIds.has(c.id),
    }));
    return (
      <MaterialCostsPanel
        costs={view}
        materials={materials.map((m) => ({ id: m.id, name: m.name, unit: m.default_unit_code }))}
        locations={locations.locations.filter((l) => l.kind !== "yard").map((l) => ({ id: l.id, name: l.name, kind: l.kind }))}
        units={units.map((u) => ({ code: u.code, label: u.label }))}
        canEdit={canEdit}
        today={today}
        timeZone={timeZone}
      />
    );
  }

  if (tab === "markups") {
    const [markups, materials, customers, names] = await Promise.all([listMarkups(access), listMaterials().catch(() => []), listCustomerOptions().catch(() => []), getUserNames()]);
    if (markups.state !== "ok") return unavailable(markups);
    const live = currentMarkups(markups.data);
    const mat = (id: string | null) => materials.find((m) => m.id === id)?.name ?? "a material";
    const cust = (id: string | null) => customers.find((c) => c.id === id)?.name ?? "a customer";
    const scope = (m: string | null, c: string | null) => (m && c ? `${mat(m)} for ${cust(c)}` : c ? `${cust(c)}, all materials` : m ? mat(m) : "Company default");
    const history: MarkupView[] = markups.data.map((h) => ({
      id: h.id, scope: scope(h.material_id, h.customer_id), materialId: h.material_id, customerId: h.customer_id, markupBp: h.markup_bp,
      enteredBy: nameOf(names, h.entered_by), enteredAt: h.entered_at,
    }));
    return (
      <MarkupsPanel
        companyDefault={live.get("|")?.markup_bp ?? null}
        materials={materials.map((m) => ({ id: m.id, name: m.name }))}
        customers={customers.map((c) => ({ id: c.id, name: c.name }))}
        current={[...live.values()].filter((r) => r.material_id || r.customer_id).map((r) => ({ materialId: r.material_id, customerId: r.customer_id, markupBp: r.markup_bp! }))}
        history={history}
        canEdit={canEdit}
        timeZone={timeZone}
      />
    );
  }

  const [status, history, names] = await Promise.all([fuelStatus(access), fuelHistory(access), getUserNames()]);
  if (status.state !== "ok") return unavailable(status);
  if (history.state !== "ok") return unavailable(history);
  const typed = new Map<string, number | null>();
  for (const e of history.data.mpg) if (!typed.has(e.truck_id)) typed.set(e.truck_id, e.mpg);
  const fuel: FuelView = {
    // One price per fuel type once 20261120026500 is in (FUEL3 Q1); the company's one price before.
    prices: status.data.prices
      ? (["diesel", "gasoline"] as const).map((type) => {
        const p = status.data.prices![type];
        return { type, trucks: Number(p.trucks), mills: p.price_mills, source: p.source, receipts: p.receipts, gallons: p.gallons, from: p.entered_from };
      })
      : [{ type: null, trucks: null, mills: status.data.price.price_mills, source: status.data.price.source, receipts: status.data.price.receipts, gallons: status.data.price.gallons, from: status.data.price.entered_from }],
    trucks: status.data.trucks.map((t) => ({
      id: t.truck_id, unit: t.unit_number, fuelType: t.fuel_type ?? null, mpg: t.mpg === null ? null : Number(t.mpg), source: t.source, miles: t.miles === null ? null : Number(t.miles),
      gallons: t.gallons === null ? null : Number(t.gallons), reason: t.reason, typed: typed.get(t.truck_id) ?? null,
    })),
    history: history.data.prices.map((p) => ({ id: p.id, mills: p.price_mills, from: p.effective_from, note: p.note, enteredBy: nameOf(names, p.entered_by), enteredAt: p.entered_at, type: status.data.prices ? p.fuel_type ?? "diesel" : null })),
  };
  return <FuelPanel fuel={fuel} canEdit={canEdit} today={today} timeZone={timeZone} />;
}
