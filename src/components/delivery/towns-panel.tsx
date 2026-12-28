"use client";

import Link from "next/link";
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { saveDeliveryTown, saveDeliveryTrip, setSiteDeliveryTown, setUpDelivery } from "@/app/(app)/settings/delivery-actions";
import { Badge, SampleBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CardBody, CardHeader } from "@/components/ui/card";
import { Field, FormError, Input, Select } from "@/components/ui/form";
import { EmptyState } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { useFormAction } from "@/components/ui/use-form-action";
import { formatMiles, type Trip } from "@/lib/billing/delivery";
import { formatCents } from "@/lib/money";
import type { DeliverySetup, TownRow } from "@/server/data/delivery";

/**
 * Settings → Delivery towns and miles (DLV1, owner 2026-12-28: "not able to add towns in for pricing yet"). How delivery
 * is charged, one way or round trip, the towns with their one-way miles from each dispatch base, and which town each
 * job site is in. The rate per mile stays in the price lists (one place for prices).
 */
export function TownsPanel({ data, canEditTowns, canSetTrip, canSetUp, money }: {
  data: DeliverySetup;
  canEditTowns: boolean;
  canSetTrip: boolean;
  canSetUp: boolean;
  money: boolean;
}) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const bases = data.bases.filter((b) => b.active);
  const refresh = (message?: string) => { if (message) toast.success(message); router.refresh(); };

  if (!data.installed) {
    return (
      <CardBody>
        <EmptyState title="Delivery per mile is not available yet" description="It needs a database update that is not installed yet. Nothing is charged until then." />
      </CardBody>
    );
  }

  const setUp = () => start(async () => {
    const r = await setUpDelivery();
    if (!r.ok) return void toast.error(r.error);
    refresh(r.message);
  });

  return (
    <>
      <CardHeader
        title="Delivery towns and miles"
        description="Delivery is charged per load: the miles from the dispatch base to the job site times your rate per mile. Add the towns you deliver to with their miles from each base, then choose the town for each job site."
      />
      <CardBody className="space-y-6 border-t border-line">
        <section aria-labelledby="dl-how" className="space-y-2">
          <h3 id="dl-how" className="font-semibold text-ink">Rate per mile</h3>
          {!data.item ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-muted">Delivery per mile is not set up yet. Setting it up adds the charge &ldquo;Delivery (per mile)&rdquo; to your catalog; you then put its rate in your price list.</p>
              {canSetUp ? <Button onClick={setUp} loading={busy}>Set up delivery per mile</Button> : <p className="text-sm text-muted">Someone who edits the catalog (an owner or the office) sets it up.</p>}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <p className="text-ink">
                &ldquo;{data.item.name}&rdquo; in the standard price list:{" "}
                {money
                  ? data.standardRateCents != null ? <span className="font-semibold tabular">{formatCents(data.standardRateCents)} per mile</span> : <Badge tone="amber">No rate yet</Badge>
                  : <span className="text-muted">shown to people who see prices</span>}
              </p>
              {data.standardListId && <Link href={`/materials/price-lists/${data.standardListId}`} className="font-semibold text-brand-fg underline">{money && data.standardRateCents == null ? "Add the rate per mile" : "Open the price list"}</Link>}
              <p className="w-full text-muted">A customer with their own price list can have their own rate per mile there. {!data.item.active && "The charge is turned off in Rates and pricing, so nothing is charged."}</p>
            </div>
          )}
        </section>

        <TripForm trip={data.trip} canEdit={canSetTrip} onSaved={refresh} />

        <section aria-labelledby="dl-towns" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 id="dl-towns" className="font-semibold text-ink">Towns</h3>
              <p className="text-sm text-muted">One-way miles from each dispatch base. A job site in a town uses these miles.</p>
            </div>
            {canEditTowns && !adding && <Button onClick={() => { setAdding(true); setEditing(null); }}>Add a town</Button>}
          </div>
          {adding && <TownForm bases={bases} onDone={(m) => { setAdding(false); refresh(m); }} onCancel={() => setAdding(false)} />}
          {data.towns.length === 0 && !adding ? (
            <EmptyState
              title="No towns yet"
              description={canEditTowns
                ? "Add the towns you deliver to and the miles from each base. Then choose the town for each job site below, and the delivery charge is worked out for you."
                : "No towns are on the list yet. Someone who sets prices (an owner or the office) adds them."}
              action={canEditTowns ? <Button onClick={() => setAdding(true)}>Add a town</Button> : undefined}
            />
          ) : data.towns.length > 0 && (
            <TableWrap>
              <Table stack aria-label="Towns and miles from each base">
                <thead>
                  <tr>
                    <Th>Town</Th>
                    {bases.map((b) => <Th key={b.id} align="right">Miles from {b.name}</Th>)}
                    <Th align="right">Job sites</Th>
                    {canEditTowns && <Th><span className="sr-only">Change</span></Th>}
                  </tr>
                </thead>
                <tbody>
                  {data.towns.map((t) => editing === t.id ? (
                    <tr key={t.id}><td colSpan={bases.length + 3} className="p-0"><TownForm town={t} bases={bases} onDone={(m) => { setEditing(null); refresh(m); }} onCancel={() => setEditing(null)} /></td></tr>
                  ) : (
                    <Tr key={t.id}>
                      <Td primary>
                        <span className="font-semibold">{t.name}</span>{t.state ? <span className="text-muted">, {t.state}</span> : null}
                        {!t.active && <Badge className="ml-2">Turned off</Badge>}
                        <SampleBadge show={t.is_sample} />
                      </Td>
                      {bases.map((b) => (
                        <Td key={b.id} label={`Miles from ${b.name}`} align="right" className="tabular whitespace-nowrap">
                          {t.miles[b.id] != null ? `${formatMiles(t.miles[b.id])} mi` : <span className="text-muted">Missing</span>}
                        </Td>
                      ))}
                      <Td label="Job sites" align="right" className="tabular">{t.sites}</Td>
                      {canEditTowns && <Td label="" align="right"><Button variant="secondary" size="sm" onClick={() => { setEditing(t.id); setAdding(false); }}>Change</Button></Td>}
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </TableWrap>
          )}
        </section>

        <SiteTowns sites={data.sites} towns={data.towns} canEdit={canEditTowns} onSaved={refresh} />

        <p className="text-sm text-muted">
          Which miles are used, most specific first: miles typed on an order by the office, then the job site&apos;s town above, then truck road miles from the base to the job site (when both have a location on the map and road routing is switched on). With none of these the order shows &ldquo;Miles missing&rdquo; and no delivery is charged.
        </p>
      </CardBody>
    </>
  );
}

function TripForm({ trip, canEdit, onSaved }: { trip: Trip; canEdit: boolean; onSaved: (m?: string) => void }) {
  const f = useFormAction(saveDeliveryTrip, { onSuccess: (r) => onSaved(r.message) });
  return (
    <section aria-labelledby="dl-trip" className="space-y-2">
      <h3 id="dl-trip" className="font-semibold text-ink">One way or round trip</h3>
      <form onSubmit={f.onSubmit} className="flex flex-wrap items-end gap-3">
        <FormError message={f.formError} />
        <fieldset className="flex flex-wrap gap-4" disabled={!canEdit}>
          <legend className="sr-only">Miles charged</legend>
          <label className="flex min-h-11 items-center gap-2 text-[15px]"><input type="radio" name="trip" value="one_way" defaultChecked={trip === "one_way"} className="size-4" />One way (the miles to the job site)</label>
          <label className="flex min-h-11 items-center gap-2 text-[15px]"><input type="radio" name="trip" value="round_trip" defaultChecked={trip === "round_trip"} className="size-4" />Round trip (there and back, twice the miles)</label>
        </fieldset>
        {canEdit ? <Button type="submit" variant="secondary" loading={f.pending}>Save</Button> : <p className="text-sm text-muted">An owner changes this.</p>}
      </form>
    </section>
  );
}

function TownForm({ town, bases, onDone, onCancel }: { town?: TownRow; bases: DeliverySetup["bases"]; onDone: (m?: string) => void; onCancel: () => void }) {
  const f = useFormAction(saveDeliveryTown, { onSuccess: (r) => onDone(r.message) });
  const key = town?.id ?? "new";
  return (
    <form onSubmit={f.onSubmit} className="space-y-3 rounded-xl border border-line bg-surface p-4" aria-label={town ? `Change ${town.name}` : "Add a town"}>
      <FormError message={f.formError} />
      <input type="hidden" name="id" value={town?.id ?? ""} />
      <div className="flex flex-wrap gap-3">
        <Field label="Town" htmlFor={`tn-${key}`} error={f.fieldError("name")} required>
          <Input id={`tn-${key}`} name="name" defaultValue={town?.name ?? ""} maxLength={80} className="w-56" autoFocus />
        </Field>
        <Field label="State" htmlFor={`ts-${key}`} error={f.fieldError("state")}>
          <Input id={`ts-${key}`} name="state" defaultValue={town?.state ?? ""} maxLength={40} className="w-24" />
        </Field>
        {bases.map((b) => (
          <Field key={b.id} label={`Miles from ${b.name}`} htmlFor={`tm-${key}-${b.id}`} error={f.fieldError(`miles_${b.id}`)} hint="One way">
            <Input id={`tm-${key}-${b.id}`} name={`miles_${b.id}`} inputMode="decimal" defaultValue={town?.miles[b.id] != null ? formatMiles(town.miles[b.id]) : ""} className="w-28" />
          </Field>
        ))}
      </div>
      {bases.length === 0 && <p className="text-sm text-muted">Add a dispatch base first (Settings, Dispatch Bases): miles are counted from a base.</p>}
      <details className="text-sm">
        <summary className="cursor-pointer text-muted">More: location on the map, turn off</summary>
        <div className="mt-2 flex flex-wrap gap-3">
          <Field label="Latitude" htmlFor={`tla-${key}`} error={f.fieldError("latitude")}>
            <Input id={`tla-${key}`} name="latitude" inputMode="decimal" defaultValue={town?.latitude ?? ""} className="w-32" />
          </Field>
          <Field label="Longitude" htmlFor={`tlo-${key}`} error={f.fieldError("longitude")}>
            <Input id={`tlo-${key}`} name="longitude" inputMode="decimal" defaultValue={town?.longitude ?? ""} className="w-32" />
          </Field>
          {town && (
            <Field label="On the list" htmlFor={`tac-${key}`}>
              <Select id={`tac-${key}`} name="active" defaultValue={town.active ? "on" : "off"}>
                <option value="on">On: used for miles</option>
                <option value="off">Turned off: not used</option>
              </Select>
            </Field>
          )}
        </div>
      </details>
      <div className="flex gap-2">
        <Button type="submit" loading={f.pending}>{town ? "Save town" : "Add town"}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function SiteTowns({ sites, towns, canEdit, onSaved }: { sites: DeliverySetup["sites"]; towns: TownRow[]; canEdit: boolean; onSaved: (m?: string) => void }) {
  const [busy, start] = useTransition();
  const [query, setQuery] = useState("");
  const without = sites.filter((s) => !s.townId).length;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (q ? sites.filter((s) => `${s.label} ${s.customer}`.toLowerCase().includes(q)) : sites).slice(0, 50);
  }, [sites, query]);
  if (sites.length === 0) return null;
  const set = (siteId: string, townId: string) => start(async () => {
    const r = await setSiteDeliveryTown({ siteId, townId });
    if (!r.ok) return void toast.error(r.error);
    onSaved(r.message);
  });
  return (
    <section aria-labelledby="dl-sites" className="space-y-3">
      <div>
        <h3 id="dl-sites" className="font-semibold text-ink">Job sites and their town</h3>
        <p className="text-sm text-muted">{without === 0 ? "Every job site has a town." : `${without} of ${sites.length} job sites have no town yet.`} A job site without a town uses road miles or miles typed on the order.</p>
      </div>
      <Input aria-label="Find a job site" placeholder="Find a job site or customer" value={query} onChange={(e) => setQuery(e.target.value)} className="max-w-sm" />
      <TableWrap>
        <Table stack aria-label="Job sites and their town">
          <thead><tr><Th>Job site</Th><Th>Customer</Th><Th>Town</Th></tr></thead>
          <tbody>
            {shown.map((s) => (
              <Tr key={s.id}>
                <Td primary className="font-medium">{s.label}</Td>
                <Td label="Customer">{s.customer}</Td>
                <Td label="Town">
                  {canEdit ? (
                    <Select aria-label={`Town for ${s.label}`} value={s.townId ?? ""} disabled={busy || towns.every((t) => !t.active)} onChange={(e) => set(s.id, e.target.value)} className="min-w-44">
                      <option value="">{towns.every((t) => !t.active) ? "Add a town first" : "No town"}</option>
                      {towns.map((t) => <option key={t.id} value={t.id} disabled={!t.active}>{t.name}{t.state ? `, ${t.state}` : ""}{t.active ? "" : " (turned off)"}</option>)}
                    </Select>
                  ) : (towns.find((t) => t.id === s.townId)?.name ?? <span className="text-muted">No town</span>)}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </TableWrap>
      {sites.length > shown.length && <p className="text-sm text-muted">Showing {shown.length} of {sites.length}. Type above to find another job site.</p>}
    </section>
  );
}
