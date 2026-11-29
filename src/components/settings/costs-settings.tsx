"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CardBody, CardHeader } from "@/components/ui/card";
import { DateInput } from "@/components/ui/date-input";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, FormError, Input, Select } from "@/components/ui/form";
import { EmptyState } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { useFormAction } from "@/components/ui/use-form-action";
import { calcPriceCents, fuelPriceLabel, percentLabel } from "@/lib/costs/calc";
import { formatDate, formatDateTime } from "@/lib/dates";
import { bpToInput, formatCents } from "@/lib/money";
import { fuelPriceSourceText, mpgSourceText } from "@/lib/fuel/yard";
import { removeMaterialCost, saveFuelPrice, saveMarkup, saveMaterialCost, saveTruckMpg } from "@/app/(app)/settings/cost-actions";

// Settings → Material costs, Markups and Fuel cost (FIN1, owner decisions 2026-11-28). Plain words, the next step shown
// where it is needed, history visible. Only people with Costs and profit reach these pages; costs.manage changes them.

type Option = { id: string; name: string };

/**
 * A fuel price entry's note in plain words: the demo's sample entries (20261120025420, 20261120026500) carry internal
 * wording; every other note is shown as typed.
 */
export function fuelNoteText(note: string): string {
  if (/^Sample: back to receipts/i.test(note)) return "sample entry (fictional)";
  if (/^Sample price \(fictional\)$/i.test(note)) return "sample price (fictional)";
  return note;
}

/** Materials & Pricing, with a way back to Settings → Material costs (owner walkthrough 2026-11-29). */
const MATERIALS_FROM_COSTS = "/materials?from=material-costs";

function useSaved() {
  const router = useRouter();
  return (r: { message?: string }) => {
    toast.success(r.message ?? "Saved.");
    router.refresh();
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Material costs
// ---------------------------------------------------------------------------------------------------------------------

export interface MaterialCostView {
  id: string;
  materialId: string;
  material: string;
  location: string | null;
  unit: string;
  costCents: number;
  from: string;
  note: string;
  enteredBy: string;
  enteredAt: string;
  removed: { at: string; by: string; reason: string } | null;
  /** In effect today for its material, place and unit. */
  current: boolean;
}

export function MaterialCostsPanel({ costs, materials, locations, units, canEdit, today, timeZone }: {
  costs: MaterialCostView[];
  materials: Array<Option & { unit: string }>;
  locations: Array<Option & { kind: string }>;
  units: Array<{ code: string; label: string }>;
  canEdit: boolean;
  today: string;
  timeZone: string;
}) {
  const saved = useSaved();
  const [materialId, setMaterialId] = useState(materials[0]?.id ?? "");
  const [unit, setUnit] = useState(materials[0]?.unit ?? "");
  const [removing, setRemoving] = useState<MaterialCostView | null>(null);
  const [reason, setReason] = useState("");
  const router = useRouter();
  const { pending, onSubmit, formError, fieldError } = useFormAction(saveMaterialCost, { onSuccess: saved });
  const current = costs.filter((c) => c.current);
  const history = costs;

  return (
    <>
      <CardHeader
        title="Material costs"
        description="What each material costs you per unit, at each pit or supplier, from a date. Past loads use the cost in effect on their delivery day; new quotes use today's. A cost for every location applies wherever a location has no cost of its own."
      />
      {canEdit && (
        <CardBody className="border-b border-line">
          {materials.length === 0 ? (
            <EmptyState
              title="Add your materials first"
              description={<>Material costs are entered per material. Add them in <Link href={MATERIALS_FROM_COSTS} className="font-semibold text-brand-fg underline">Materials &amp; Pricing</Link>; a link there brings you back here.</>}
            />
          ) : (
            <>
            <p className="mb-3 text-sm text-muted">Material not in the list? Add it in <Link href={MATERIALS_FROM_COSTS} className="font-semibold text-brand-fg underline">Materials &amp; Pricing</Link>, then come back.</p>
            <form onSubmit={onSubmit} className="grid grid-cols-1 gap-3 sm:grid-cols-6" noValidate data-guard-unsaved aria-label="Add a material cost">
              <div className="sm:col-span-6"><FormError message={formError} /></div>
              <div className="sm:col-span-2">
                <Field label="Material" htmlFor="mc-material" error={fieldError("material_id")}>
                  <Select id="mc-material" name="material_id" value={materialId} onChange={(e) => { setMaterialId(e.target.value); setUnit(materials.find((m) => m.id === e.target.value)?.unit ?? unit); }}>
                    {materials.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </Select>
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="Pit or supplier" htmlFor="mc-location" error={fieldError("location_id")} hint={locations.length ? undefined : "Add pits and suppliers in Route Planner → Locations to enter a cost per place."}>
                  <Select id="mc-location" name="location_id" defaultValue="">
                    <option value="">Every location</option>
                    {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </Select>
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="Unit" htmlFor="mc-unit" error={fieldError("unit_code")}>
                  <Select id="mc-unit" name="unit_code" value={unit} onChange={(e) => setUnit(e.target.value)}>
                    {units.map((u) => <option key={u.code} value={u.code}>{u.label}</option>)}
                  </Select>
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="Cost per unit ($)" htmlFor="mc-cost" error={fieldError("cost")} hint="What you pay, not what you charge.">
                  <Input id="mc-cost" name="cost" inputMode="decimal" placeholder="e.g. 8.50" />
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="From" htmlFor="mc-from" error={fieldError("effective_from")}>
                  <DateInput id="mc-from" name="effective_from" defaultValue={today} />
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="Note (optional)" htmlFor="mc-note" hint="For example the supplier's price letter.">
                  <Input id="mc-note" name="note" maxLength={300} />
                </Field>
              </div>
              <div className="sm:col-span-6"><Button type="submit" loading={pending}>Save cost</Button></div>
            </form>
            </>
          )}
        </CardBody>
      )}
      <CardBody>
        <h3 className="mb-2 text-sm font-semibold text-ink">In effect today</h3>
        {current.length === 0 ? (
          <EmptyState
            title="No material costs yet"
            description={canEdit
              ? "Add what a material costs you per unit above. Quotes then fill cost + markup as the price, and profit per load subtracts it."
              : "An owner adds what each material costs per unit. Until then, profit per load says the material cost is not entered."}
          />
        ) : (
          <TableWrap>
            <Table aria-label="Material costs in effect today">
              <thead><tr><Th>Material</Th><Th>Pit or supplier</Th><Th align="right">Cost</Th><Th>From</Th></tr></thead>
              <tbody>
                {current.map((c) => (
                  <Tr key={c.id}>
                    <Td className="font-medium">{c.material}</Td>
                    <Td>{c.location ?? "Every location"}</Td>
                    <Td align="right" className="whitespace-nowrap tabular">{formatCents(c.costCents)} / {c.unit}</Td>
                    <Td className="whitespace-nowrap tabular">{formatDate(c.from)}{c.from > today ? " (starts later)" : ""}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </TableWrap>
        )}
      </CardBody>
      {history.length > 0 && (
        <CardBody className="border-t border-line">
          <h3 className="mb-2 text-sm font-semibold text-ink">History</h3>
          <TableWrap>
            <Table aria-label="Material cost history">
              <thead><tr><Th>Material</Th><Th>Pit or supplier</Th><Th align="right">Cost</Th><Th>From</Th><Th className="hidden md:table-cell">Entered</Th><Th>{canEdit ? "" : "Status"}</Th></tr></thead>
              <tbody>
                {history.map((c) => (
                  <Tr key={c.id}>
                    <Td className={c.removed ? "text-muted line-through" : "font-medium"}>{c.material}</Td>
                    <Td className={c.removed ? "text-muted" : undefined}>{c.location ?? "Every location"}</Td>
                    <Td align="right" className={c.removed ? "whitespace-nowrap text-muted line-through tabular" : "whitespace-nowrap tabular"}>{formatCents(c.costCents)} / {c.unit}</Td>
                    <Td className="whitespace-nowrap tabular">{formatDate(c.from)}</Td>
                    <Td className="hidden text-sm text-muted md:table-cell">{c.enteredBy}, {formatDateTime(c.enteredAt, timeZone)}{c.note ? ` · ${c.note}` : ""}</Td>
                    <Td className="text-sm">
                      {c.removed ? (
                        <span className="text-muted">Removed by {c.removed.by}: {c.removed.reason}</span>
                      ) : canEdit ? (
                        <Button size="sm" variant="ghost" onClick={() => { setRemoving(c); setReason(""); }}>Remove</Button>
                      ) : c.current ? "In effect" : ""}
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </TableWrap>
        </CardBody>
      )}
      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={(o) => !o && setRemoving(null)}
        title="Remove this cost?"
        description={removing ? `${removing.material}, ${removing.location ?? "every location"}: ${formatCents(removing.costCents)} per ${removing.unit} from ${formatDate(removing.from)}. It stays in the history with your reason; loads on those days then use the cost before it.` : undefined}
        confirmLabel="Remove cost"
        tone="danger"
        onConfirm={async () => {
          if (!removing) return null;
          const r = await removeMaterialCost(removing.id, reason);
          if (!r.ok) return r.error;
          toast.success(r.message ?? "Removed.");
          router.refresh();
          return null;
        }}
      >
        <Field label="Why is it removed?" htmlFor="mc-reason">
          <Input id="mc-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Typed in the wrong pit" />
        </Field>
      </ConfirmDialog>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Markups
// ---------------------------------------------------------------------------------------------------------------------

export interface MarkupView {
  id: string;
  scope: string;
  materialId: string | null;
  customerId: string | null;
  markupBp: number | null;
  enteredBy: string;
  enteredAt: string;
}

function MarkupForm({ label, materialId, customerId, value, canEdit, id }: { label: string; materialId: string | null; customerId: string | null; value: number | null; canEdit: boolean; id: string }) {
  const saved = useSaved();
  const { pending, onSubmit, fieldError, formError } = useFormAction(saveMarkup, { onSuccess: saved });
  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-2" noValidate aria-label={label}>
      <input type="hidden" name="material_id" value={materialId ?? ""} />
      <input type="hidden" name="customer_id" value={customerId ?? ""} />
      <Field label="Markup (%)" htmlFor={id} error={fieldError("markup") ?? formError ?? undefined}>
        <Input id={id} name="markup" inputMode="decimal" className="w-28 text-right tabular" defaultValue={bpToInput(value)} disabled={!canEdit} placeholder="–" />
      </Field>
      {canEdit && <Button type="submit" size="sm" variant="secondary" loading={pending}>Save</Button>}
    </form>
  );
}

export function MarkupsPanel({ companyDefault, materials, customers, current, history, canEdit, timeZone }: {
  companyDefault: number | null;
  materials: Option[];
  customers: Option[];
  /** "material|customer" → markup in force (company default excluded). */
  current: Array<{ materialId: string | null; customerId: string | null; markupBp: number }>;
  history: MarkupView[];
  canEdit: boolean;
  timeZone: string;
}) {
  const saved = useSaved();
  const [customerId, setCustomerId] = useState("");
  const [materialId, setMaterialId] = useState("");
  const add = useFormAction(saveMarkup, { onSuccess: saved });
  const byMaterial = new Map(current.filter((c) => c.materialId && !c.customerId).map((c) => [c.materialId!, c.markupBp]));
  const forCustomers = current.filter((c) => c.customerId);
  const name = (list: Option[], id: string | null) => list.find((x) => x.id === id)?.name ?? "Removed";
  const example = companyDefault === null ? null : calcPriceCents(1000, companyDefault);

  return (
    <>
      <CardHeader
        title="Markups"
        description="The markup on your cost that quotes use to fill the material price (cost + markup, to the cent). The most specific one applies: a customer's markup for a material, then the customer's, then the material's, then the company default. Prices stay editable; nothing already priced changes."
      />
      <CardBody className="border-b border-line">
        <h3 className="mb-1 text-sm font-semibold text-ink">Company default</h3>
        <p className="mb-3 text-sm text-muted">
          {companyDefault === null
            ? "Not set. Without a markup, quotes do not fill a calculated price."
            : `${percentLabel(companyDefault)}: a cost of $10.00 becomes a price of ${formatCents(example!)}.`}
        </p>
        <MarkupForm label="Company default markup" id="mk-default" materialId={null} customerId={null} value={companyDefault} canEdit={canEdit} />
      </CardBody>
      <CardBody className="border-b border-line">
        <h3 className="mb-1 text-sm font-semibold text-ink">By material</h3>
        <p className="mb-3 text-sm text-muted">Leave empty to use the company default.</p>
        {materials.length === 0 ? <EmptyState title="No materials yet" description={<>Add materials in <Link href="/materials?from=markups" className="font-semibold text-brand-fg underline">Materials &amp; Pricing</Link> first.</>} /> : (
          <ul className="divide-y divide-line/70" aria-label="Markups by material">
            {materials.map((m) => (
              <li key={m.id} className="grid grid-cols-1 items-end gap-2 py-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                <span className="text-sm font-medium text-ink">{m.name}</span>
                <MarkupForm label={`Markup for ${m.name}`} id={`mk-m-${m.id}`} materialId={m.id} customerId={null} value={byMaterial.get(m.id) ?? null} canEdit={canEdit} />
              </li>
            ))}
          </ul>
        )}
      </CardBody>
      <CardBody className="border-b border-line">
        <h3 className="mb-1 text-sm font-semibold text-ink">For a customer (optional)</h3>
        <p className="mb-3 text-sm text-muted">A customer you price differently, for all materials or one material.</p>
        {forCustomers.length > 0 && (
          <TableWrap>
            <Table aria-label="Customer markups">
              <thead><tr><Th>Customer</Th><Th>Material</Th><Th align="right">Markup</Th><Th>{canEdit ? "Change" : ""}</Th></tr></thead>
              <tbody>
                {forCustomers.map((c) => (
                  <Tr key={`${c.customerId}|${c.materialId ?? ""}`}>
                    <Td className="font-medium">{name(customers, c.customerId)}</Td>
                    <Td>{c.materialId ? name(materials, c.materialId) : "All materials"}</Td>
                    <Td align="right" className="tabular">{percentLabel(c.markupBp)}</Td>
                    <Td><MarkupForm label="Change the customer's markup" id={`mk-c-${c.customerId}-${c.materialId ?? "all"}`} materialId={c.materialId} customerId={c.customerId} value={c.markupBp} canEdit={canEdit} /></Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </TableWrap>
        )}
        {canEdit && (
          <form onSubmit={add.onSubmit} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4" noValidate aria-label="Add a customer markup">
            <div className="sm:col-span-4"><FormError message={add.formError} /></div>
            <Field label="Customer" htmlFor="mk-customer">
              <Select id="mk-customer" name="customer_id" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">Choose a customer…</option>
                {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label="Material" htmlFor="mk-material">
              <Select id="mk-material" name="material_id" value={materialId} onChange={(e) => setMaterialId(e.target.value)}>
                <option value="">All materials</option>
                {materials.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </Select>
            </Field>
            <Field label="Markup (%)" htmlFor="mk-customer-markup" error={add.fieldError("markup")}>
              <Input id="mk-customer-markup" name="markup" inputMode="decimal" placeholder="e.g. 20" />
            </Field>
            <div className="flex items-end"><Button type="submit" variant="secondary" loading={add.pending} disabled={!customerId}>Add customer markup</Button></div>
          </form>
        )}
      </CardBody>
      <CardBody>
        <h3 className="mb-2 text-sm font-semibold text-ink">History</h3>
        {history.length === 0 ? <p className="text-sm text-muted">No markups set yet.</p> : (
          <ul className="space-y-1 text-sm" aria-label="Markup history">
            {history.slice(0, 50).map((h) => (
              <li key={h.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-3">
                <span className="text-ink">{h.scope}: {h.markupBp === null ? "removed" : percentLabel(h.markupBp)}</span>
                <span className="whitespace-nowrap text-muted tabular">{h.enteredBy}, {formatDateTime(h.enteredAt, timeZone)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Fuel
// ---------------------------------------------------------------------------------------------------------------------

export type FuelPriceView = { mills: number | null; source: "entered" | "receipts" | "yard" | "receipts_yard" | "unknown"; receipts: number; gallons: number | null; from: string | null };

export interface FuelView {
  /** One price per fuel type (FUEL3 Q1, 20261120026500); before that update, one company price (`type` null). */
  prices: Array<FuelPriceView & { type: "diesel" | "gasoline" | null; trucks: number | null }>;
  trucks: Array<{ id: string; unit: string; fuelType: "diesel" | "gasoline" | null; mpg: number | null; source: "typed" | "receipts" | "yard" | "receipts_yard" | "unknown"; miles: number | null; gallons: number | null; reason: string | null; typed: number | null }>;
  history: Array<{ id: string; mills: number | null; from: string; note: string; enteredBy: string; enteredAt: string; type: "diesel" | "gasoline" | null }>;
}

const MPG_REASONS: Record<string, string> = {
  too_few_readings: "needs two fuel receipts or yard fills with odometer readings in the last 90 days",
  odometer_backwards: "the odometer readings go backwards",
  no_miles: "the odometer readings show no miles",
};

function TruckMpgForm({ truck, canEdit }: { truck: FuelView["trucks"][number]; canEdit: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState(truck.typed === null ? "" : String(truck.typed));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  if (!canEdit) return null;
  return (
    <form
      className="flex items-center gap-2"
      aria-label={`Miles per gallon for truck ${truck.unit}`}
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        const r = await saveTruckMpg(truck.id, value).catch(() => ({ ok: false as const, error: "The server could not be reached." }));
        setPending(false);
        if (!r.ok) return setError(r.error);
        setError(null);
        toast.success(r.message ?? "Saved.");
        router.refresh();
      }}
    >
      <label htmlFor={`mpg-${truck.id}`} className="sr-only">Typed miles per gallon for truck {truck.unit}</label>
      <Input id={`mpg-${truck.id}`} value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" className="w-20 text-right tabular" placeholder="e.g. 6.5" aria-invalid={Boolean(error) || undefined} />
      <Button type="submit" size="sm" variant="secondary" loading={pending}>Save</Button>
      {error && <span className="text-sm text-red-700" role="alert">{error}</span>}
    </form>
  );
}

export function FuelPanel({ fuel, canEdit, today, timeZone }: { fuel: FuelView; canEdit: boolean; today: string; timeZone: string }) {
  const saved = useSaved();
  const { pending, onSubmit, formError, fieldError } = useFormAction(saveFuelPrice, { onSuccess: saved });
  const typed = fuel.prices.some((p) => p.type !== null);
  return (
    <>
      <CardHeader
        title="Fuel cost"
        description={typed
          ? "Profit per load subtracts fuel: the load's miles × the price per gallon of the truck's fuel ÷ the truck's miles per gallon. Diesel and gasoline have their own price: receipts count for their truck's fuel, yard fills for their tank's. Without enough data a load says “fuel cost not known”; nothing is guessed."
          : "Profit per load subtracts fuel: the load's miles × the price per gallon ÷ the truck's miles per gallon. Without enough data a load says “fuel cost not known”; nothing is guessed."}
      />
      <CardBody className="border-b border-line">
        <div className={typed ? "grid gap-5 sm:grid-cols-2" : ""}>
          {fuel.prices.map((p) => (
            <div key={p.type ?? "one"} data-testid={p.type ? `fuel-price-${p.type}` : undefined}>
              <h3 className="mb-1 text-sm font-semibold text-ink">{p.type === "diesel" ? "Diesel price per gallon today" : p.type === "gasoline" ? "Gasoline price per gallon today" : "Price per gallon today"}</h3>
              <p className="text-[1.875rem] leading-tight font-semibold tracking-[-0.03em] tabular" data-testid="fuel-price">{fuelPriceLabel(p.mills)}</p>
              <p className="mt-1 text-sm text-muted" data-testid="fuel-price-source">
                {p.source === "entered" && `Entered price, from ${formatDate(p.from)}. Clear it below to use your receipts and yard-tank fills again.`}
                {p.source === "receipts" && `Average of your own ${p.receipts} fuel receipt${p.receipts === 1 ? "" : "s"} over the last 14 days (by gallons).`}
                {(p.source === "yard" || p.source === "receipts_yard") && `${fuelPriceSourceText(p.source, p.receipts)}.`}
                {p.source === "unknown" && (p.trucks === 0
                  ? <>None of your trucks run on {p.type}. Set each truck&apos;s fuel in <Link href="/fleet/yard-fuel#fuel-by-truck" className="font-semibold text-brand-fg underline">Fleet → Yard fuel → Fuel by truck</Link>.</>
                  : <>Not known: no fuel receipts or yard-tank fills with a known cost in the last 14 days. Enter a price below, or record fuel receipts in <Link href="/fleet/fuel" className="font-semibold text-brand-fg underline">Fleet → Fuel</Link> and yard tank deliveries in <Link href="/fleet/yard-fuel" className="font-semibold text-brand-fg underline">Fleet → Yard fuel</Link>.</>)}
              </p>
            </div>
          ))}
        </div>
        {canEdit && (
          <form onSubmit={onSubmit} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-5" noValidate data-guard-unsaved aria-label="Enter a fuel price">
            <div className="sm:col-span-5"><FormError message={formError} /></div>
            {typed && (
              <Field label="Fuel" htmlFor="fuel-type">
                <Select id="fuel-type" name="fuel_type" defaultValue="diesel"><option value="diesel">Diesel</option><option value="gasoline">Gasoline</option></Select>
              </Field>
            )}
            <Field label="Price per gallon ($)" htmlFor="fuel-price-input" error={fieldError("price")} hint="Leave empty to use the average of your receipts and yard-tank fills.">
              <Input id="fuel-price-input" name="price" inputMode="decimal" placeholder="e.g. 3.459" />
            </Field>
            <Field label="From" htmlFor="fuel-from" error={fieldError("effective_from")}>
              <DateInput id="fuel-from" name="effective_from" defaultValue={today} />
            </Field>
            <Field label="Note (optional)" htmlFor="fuel-note">
              <Input id="fuel-note" name="note" maxLength={300} />
            </Field>
            <div className="flex items-end"><Button type="submit" loading={pending}>Save fuel price</Button></div>
          </form>
        )}
        {fuel.history.length > 0 && (
          <ul className="mt-4 space-y-1 text-sm" aria-label="Fuel price history">
            {fuel.history.map((h) => (
              <li key={h.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-3">
                <span className="text-ink">{h.type ? `${h.type === "diesel" ? "Diesel" : "Gasoline"} from` : "From"} {formatDate(h.from)}: {h.mills === null ? "back to the average of your fuel receipts and yard-tank fills" : `${fuelPriceLabel(h.mills)} per gallon`}{h.note ? ` · ${fuelNoteText(h.note)}` : ""}</span>
                <span className="whitespace-nowrap text-muted tabular">{h.enteredBy}, {formatDateTime(h.enteredAt, timeZone)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
      <CardBody>
        <h3 className="mb-1 text-sm font-semibold text-ink">Miles per gallon by truck</h3>
        <p className="mb-3 text-sm text-muted">From each truck&apos;s fuel receipts and yard-tank fills with their odometer readings (last 90 days): the miles between the first and last reading over the gallons put in after the first one. Unless you type a figure. Hired trucks burn their own fuel and are not listed.</p>
        {fuel.trucks.length === 0 ? <EmptyState title="No trucks yet" description="Add your trucks in Fleet; their miles per gallon then shows here." /> : (
          <TableWrap>
            <Table aria-label="Miles per gallon by truck">
              <thead><tr><Th>Truck</Th>{typed && <Th>Fuel</Th>}<Th align="right">Miles per gallon</Th><Th>Where it comes from</Th>{canEdit && <Th>Type a figure</Th>}</tr></thead>
              <tbody>
                {fuel.trucks.map((t) => (
                  <Tr key={t.id}>
                    <Td className="font-medium">{t.unit}</Td>
                    {typed && <Td className="text-sm">{t.fuelType === "gasoline" ? "Gasoline" : "Diesel"}</Td>}
                    <Td align="right" className="tabular" data-testid={`mpg-${t.unit}`}>{t.mpg === null ? "Not known" : t.mpg.toFixed(1)}</Td>
                    <Td className="text-sm text-muted">
                      {t.source === "typed" && "Typed in"}
                      {t.source !== "typed" && t.source !== "unknown" && mpgSourceText(t.source, t.miles, t.gallons)}
                      {t.source === "unknown" && `Fuel cost not known: ${MPG_REASONS[t.reason ?? ""] ?? "not enough data"}`}
                    </Td>
                    {canEdit && <Td><TruckMpgForm truck={t} canEdit={canEdit} /></Td>}
                  </Tr>
                ))}
              </tbody>
            </Table>
          </TableWrap>
        )}
      </CardBody>
    </>
  );
}
