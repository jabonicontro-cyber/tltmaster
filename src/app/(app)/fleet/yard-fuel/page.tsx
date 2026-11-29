import { Droplets, Fuel, Gauge, ShieldCheck } from "lucide-react";
import { FleetNav } from "@/components/fleet/fleet-nav";
import {
  AddPhotoButton, CorrectFillForm, DeliveryForm, OfficeFillForm, ReadingForm, ReviewForm, TankForm, ThresholdForm, TruckFuelSelect, VoidYardButton,
} from "@/components/fleet/yard-fuel-forms";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { EmptyState, ErrorState, Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { fuelPriceLabel } from "@/lib/costs/calc";
import { formatDate, formatDateTime } from "@/lib/dates";
import { FUEL_TYPE_LABELS, gapReason } from "@/lib/fuel/yard";
import { formatCents } from "@/lib/money";
import { can, canManageCosts, canSeeCosts } from "@/lib/permissions";
import { cn } from "@/lib/cn";
import { requireAnyPagePermission } from "@/server/auth";
import { driverOptions, truckOptions } from "@/server/data/fleet";
import { getUserNames } from "@/server/data/quotes";
import { listLocations } from "@/server/data/route-planner";
import { getSettings } from "@/server/data/settings";
import { loadYardFuel, truckFuelTypes } from "@/server/data/yard-fuel";

export const metadata = { title: "Yard fuel" };

const gal = (n: number | null) => (n === null ? "Not known" : `${n.toLocaleString("en-US", { maximumFractionDigits: 1 })} gal`);
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 1 })} gal`;

/**
 * Yard fuel tanks (FUEL3, owner decisions 2026-11-28): the company's own tanks, supplier deliveries in (each tank's
 * average cost per gallon), fills out to trucks (drivers on My Day, the office here) and the weekly tank check. Gallons
 * for everyone who sees the fleet; dollars and Fuel to check only with Costs and profit (the database refuses them to
 * everyone else as well).
 */
export default async function YardFuelPage() {
  const access = await requireAnyPagePermission("fleet.view", "costs.view");
  const money = canSeeCosts(access);
  const manageCosts = canManageCosts(access);
  const editFleet = can(access, "fleet.edit");
  const [data, trucks, drivers, locations, names, settings, fuelTypes] = await Promise.all([
    loadYardFuel(access, 30), truckOptions().catch(() => []), driverOptions().catch(() => []),
    listLocations().catch(() => ({ installed: false, locations: [] })), getUserNames().catch(() => ({} as Record<string, string>)), getSettings().catch(() => null),
    truckFuelTypes().catch(() => null),
  ]);
  const tz = (settings as { timezone?: string } | null)?.timezone ?? "America/Chicago";
  const header = (
    <>
      <PageHeader title="Fleet" description="Trucks, trailers and drivers, with what makes each one ready (or not ready) for work." />
      <FleetNav active="Yard fuel" />
    </>
  );
  if (data.state === "not_installed") return <>{header}<Notice title="Not available yet">Yard fuel tanks need a database update that has not been installed yet.</Notice></>;
  if (data.state === "error") return <>{header}<ErrorState title="Yard fuel could not be loaded" description="Reload the page to try again." /></>;
  const y = data.data;
  const tankName = new Map(y.tanks.map((t) => [t.id, t.name]));
  const truckName = new Map(trucks.map((t) => [t.id, t.unit_number]));
  const driverName = new Map(drivers.map((d) => [d.id, d.display_name]));
  const activeTanks = y.tanks.filter((t) => t.active);
  const tankOptions = activeTanks.map((t) => ({ id: t.id, label: t.name, capacity: t.capacity }));
  const truckList = trucks.filter((t) => t.active).map((t) => ({ id: t.id, label: `Truck ${t.unit_number}` }));
  const driverList = drivers.filter((d) => d.active).map((d) => ({ id: d.id, label: d.display_name }));
  const locationList = locations.locations.map((l) => ({ id: l.id, label: l.name }));
  const canRead = editFleet || manageCosts;
  const pumped = y.tanks.reduce((n, t) => n + t.pumpedPeriod, 0);
  const fills = y.tanks.reduce((n, t) => n + t.fillsPeriod, 0);

  return (
    <>
      {header}
      {y.tanks.length === 0 ? (
        <Card className="mb-5">
          <CardHeader title="Yard fuel tanks" description="If you keep diesel or gasoline in your own tank, add it here. Deliveries in then give the tank its average cost per gallon, drivers record what they pump on My Day, and a weekly reading checks the tank against the records." />
          <CardBody>
            {editFleet ? <TankForm locations={locationList} /> : <EmptyState title="No yard tanks yet" description="Someone who manages the fleet can add the company's tanks here." />}
          </CardBody>
        </Card>
      ) : (
        <>
          <div className="mb-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <StatTile icon={<Fuel />} label="Pumped, last 30 days" value={gal(pumped)} muted={!pumped}>{fills} fill{fills === 1 ? "" : "s"} from {activeTanks.length} tank{activeTanks.length === 1 ? "" : "s"}</StatTile>
            <StatTile icon={<Gauge />} label="Tank check gaps" value={String(y.checks.filter((c) => c.gap !== null && c.gap !== 0).length)} muted>
              {y.gapGallons === null ? "No threshold set: gaps are shown, not flagged" : `Gaps over ${gal(y.gapGallons)} go to Fuel to check`}
            </StatTile>
            {money && y.toCheck ? (
              <StatTile icon={<ShieldCheck />} label="Fuel to check" value={String(y.toCheck.open)} muted={!y.toCheck.open}>{y.toCheck.open ? "Waiting for an owner's decision" : "Nothing waiting"}</StatTile>
            ) : (
              <StatTile icon={<Droplets />} label="Tanks" value={String(activeTanks.length)} muted>In use</StatTile>
            )}
          </div>

          {money && y.toCheck && (
            <section id="fuel-to-check" className="scroll-mt-24">
              <Card className="mb-5">
                <CardHeader title="Fuel to check" description="Tank readings that differ from the deliveries and fills recorded since the reading before, by more than your threshold. A gap is a question, not an accusation: look at the records first. Mark it OK, or Needs follow-up (it stays here until it is marked OK)." />
                <CardBody className="space-y-4">
                  {manageCosts ? <ThresholdForm current={y.gapGallons} /> : <p className="text-sm text-muted">Threshold: {y.gapGallons === null ? "none set (gaps are only shown)" : gal(y.gapGallons)}.</p>}
                  {y.toCheck.items.length === 0 ? (
                    <EmptyState title={y.gapGallons === null ? "No threshold set" : "Nothing to check"} description={y.gapGallons === null ? "Set a threshold above to have large gaps listed here. Until then each reading still shows its gap below." : "Every tank reading is within your threshold of the records."} />
                  ) : (
                    <ul className="divide-y divide-line rounded-xl border border-line" aria-label="Fuel to check">
                      {y.toCheck.items.map((i) => (
                        <li key={i.readingId} className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_18rem]" data-testid="fuel-to-check-item">
                          <div className="min-w-0 space-y-1">
                            <p className="flex flex-wrap items-center gap-2 font-semibold">
                              {i.tankName}, reading {formatDateTime(i.readAt, tz)}
                              <Badge tone={i.status === "ok" ? "green" : i.status === "follow_up" ? "amber" : "gray"}>{i.status === "ok" ? "OK" : i.status === "follow_up" ? "Needs follow-up" : "To check"}</Badge>
                              <span className={cn("tabular", i.gap < 0 && "text-critical")}>{signed(i.gap)}</span>
                            </p>
                            <p className="text-sm text-muted">{gapReason({ gallons: i.gallons, prevGallons: i.prevGallons, delivered: i.delivered, pumped: i.pumped, expected: i.expected, gap: i.gap }, i.prevAt ? formatDate(i.prevAt.slice(0, 10)) : "")}</p>
                            {i.note && <p className="text-sm">Note: {i.note} <span className="text-muted">({i.reviewedBy ? names[i.reviewedBy] ?? "Someone" : "Someone"}, {formatDateTime(i.reviewedAt, tz)})</span></p>}
                          </div>
                          {manageCosts && <ReviewForm readingId={i.readingId} status={i.status} />}
                        </li>
                      ))}
                    </ul>
                  )}
                </CardBody>
              </Card>
            </section>
          )}

          <Card className="mb-5">
            <CardHeader title="Tanks" description={money ? "Estimated level: the latest reading plus deliveries minus fills since. Average cost: the gallons-weighted average of the deliveries, as fuel is pumped out." : "Estimated level: the latest reading plus deliveries minus fills since."} />
            <div className="grid gap-4 border-t border-line p-5 sm:grid-cols-2 sm:p-6 lg:grid-cols-3">
              {y.tanks.map((t) => {
                const pct = t.estimate === null ? null : Math.min(100, Math.round((t.estimate / t.capacity) * 100));
                return (
                  <div key={t.id} className={cn("space-y-2 rounded-xl border border-line p-4", !t.active && "opacity-70")} data-testid="yard-tank">
                    <p className="flex flex-wrap items-center gap-2 font-semibold">{t.name}<Badge tone="gray">{FUEL_TYPE_LABELS[t.fuelType]}</Badge>{!t.active && <Badge tone="gray">Not in use</Badge>}</p>
                    <p className="text-sm text-muted">{t.capacity.toLocaleString("en-US")} gal{t.locationName ? ` · ${t.locationName}` : ""}</p>
                    <div>
                      <div className="h-2 overflow-hidden rounded-full bg-ink/[0.08]" aria-hidden><div className="h-full rounded-full bg-strong" style={{ width: `${pct ?? 0}%` }} /></div>
                      <p className="mt-1 text-sm"><span className="font-semibold tabular">{t.estimate === null ? "Level not known" : `About ${gal(t.estimate)}`}</span>{pct !== null && <span className="text-muted"> ({pct}%)</span>}</p>
                      <p className="text-xs text-muted">{t.lastReading ? `Last reading ${gal(t.lastReading.gallons)} on ${formatDateTime(t.lastReading.readAt, tz)}` : "No reading yet: record one below to start the tank check."}</p>
                    </div>
                    {money && <p className="text-sm">Average cost <strong className="tabular" data-testid="tank-avg">{t.avgMills === null ? "not known (no delivery recorded)" : `${fuelPriceLabel(t.avgMills)} per gallon`}</strong></p>}
                    {editFleet && (
                      <details className="text-sm"><summary className="cursor-pointer font-semibold text-brand-fg">Change tank</summary>
                        <div className="pt-3"><TankForm initial={{ id: t.id, name: t.name, fuelType: t.fuelType, capacity: String(t.capacity), locationId: t.locationId ?? "", active: t.active }} locations={locationList} /></div>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
            {editFleet && (
              <CardBody className="border-t border-line">
                <details><summary className="cursor-pointer text-sm font-semibold text-brand-fg">Add another tank</summary><div className="pt-3"><TankForm locations={locationList} /></div></details>
              </CardBody>
            )}
          </Card>

          <div id="tank-check" className="scroll-mt-24" aria-hidden />
          <Card className="mb-5">
            <CardHeader title="Weekly tank check" description="Read each tank once a week (gauge or stick). Taviron compares the change with what was delivered and pumped since the reading before. The gap is always shown; nothing is decided automatically." />
            {canRead && activeTanks.length > 0 && <CardBody className="border-b border-line"><ReadingForm tanks={tankOptions} today={y.today} /></CardBody>}
            {y.checks.length === 0 ? <CardBody><EmptyState title="No readings yet" description="Record a reading of each tank; the next one is compared with it." /></CardBody> : (
              <TableWrap className="rounded-none border-0">
                <Table aria-label="Tank readings">
                  <thead><tr><Th>Reading</Th><Th>Tank</Th><Th align="right">Read</Th><Th align="right" className="hidden md:table-cell">Expected</Th><Th align="right">Gap</Th><Th className="hidden lg:table-cell">What the records say</Th>{canRead && <Th><span className="sr-only">Actions</span></Th>}</tr></thead>
                  <tbody>
                    {y.checks.map((c) => (
                      <Tr key={c.readingId} data-testid="tank-check-row">
                        <Td className="whitespace-nowrap">{formatDateTime(c.readAt, tz)}</Td>
                        <Td>{tankName.get(c.tankId) ?? "Tank"}</Td>
                        <Td align="right" className="tabular">{gal(c.gallons)}{c.percent !== null && <span className="block text-xs text-muted">{c.percent}% full</span>}</Td>
                        <Td align="right" className="hidden tabular md:table-cell">{c.expected === null ? "First reading" : gal(c.expected)}</Td>
                        <Td align="right" className={cn("tabular", c.gap !== null && c.gap < 0 && c.over && "font-semibold text-critical")}>{c.gap === null ? "–" : signed(c.gap)}{c.over && <span className="block text-xs">Over your threshold</span>}</Td>
                        <Td className="hidden max-w-md text-sm text-muted lg:table-cell">{gapReason(c, c.prevAt ? formatDate(c.prevAt.slice(0, 10)) : "", c.over)}</Td>
                        {canRead && <Td><VoidYardButton kind="reading" id={c.readingId} /></Td>}
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </TableWrap>
            )}
          </Card>

          <div className="mb-5 grid grid-cols-1 gap-5">
            <Card>
              <CardHeader title="Deliveries in" description={money ? "From the supplier's invoice. These give each tank its average cost per gallon. Setting up a tank that already holds fuel? Enter its last delivery, so that fuel has a cost too." : "Gallons delivered. Prices are shown to people with Costs and profit."} />
              {manageCosts && activeTanks.length > 0 && <CardBody className="border-b border-line"><DeliveryForm tanks={tankOptions} today={y.today} /></CardBody>}
              {y.deliveries.length === 0 ? <CardBody><EmptyState title="No deliveries recorded" description={money ? "Record the next supplier delivery from its invoice." : "Someone with Costs and profit records deliveries from the supplier's invoice."} /></CardBody> : (
                <ul className="divide-y divide-line" aria-label="Deliveries">
                  {y.deliveries.slice(0, 40).map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-sm sm:px-6" data-testid="yard-delivery">
                      <span className="w-24 text-muted">{formatDate(d.deliveredOn)}</span>
                      <span className="font-semibold">{tankName.get(d.tankId) ?? "Tank"}</span>
                      <span className="min-w-0 flex-1 tabular text-muted">
                        {gal(d.gallons)}
                        {money && d.totalCents !== null && <> · <span className="text-ink" data-testid="delivery-total">{formatCents(d.totalCents)}</span> ({fuelPriceLabel(d.priceMills ?? Math.round((d.totalCents * 10) / d.gallons))}/gal{d.priceMills === null ? ", from the total" : ""})</>}
                        {d.supplier ? ` · ${d.supplier}` : ""}{d.invoiceRef ? ` · Invoice ${d.invoiceRef}` : ""}
                      </span>
                      {money && (d.hasPhoto ? <a href={`/fleet/yard-fuel/photo/delivery/${d.id}`} target="_blank" rel="noopener noreferrer" className="font-semibold text-brand-fg hover:underline">Invoice photo</a> : manageCosts && !d.voided && <AddPhotoButton kind="delivery" id={d.id} />)}
                      {d.voided ? <Badge tone="gray">Void: {d.voidReason}</Badge> : manageCosts && <VoidYardButton kind="delivery" id={d.id} />}
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card>
              <CardHeader title="Fills out, last 30 days" description={money ? "Each fill is charged to its truck at the tank's average cost at that moment; before a tank's first delivery the cost is not known." : "Drivers record their fills on My Day; add one that was missed here."} />
              {editFleet && activeTanks.length > 0 && truckList.length > 0 && (
                <CardBody className="border-b border-line">
                  <details><summary className="cursor-pointer text-sm font-semibold text-brand-fg">Add a fill that was missed</summary><div className="pt-3"><OfficeFillForm tanks={tankOptions} trucks={truckList} drivers={driverList} today={y.today} /></div></details>
                </CardBody>
              )}
              {y.fills.length === 0 ? <CardBody><EmptyState title="No fills in the last 30 days" description="Drivers tap Filled from yard tank on My Day after they fuel." /></CardBody> : (
                <ul className="divide-y divide-line" aria-label="Fills">
                  {y.fills.slice(0, 60).map((f) => (
                    <li key={f.id} className="space-y-1 px-5 py-2.5 text-sm sm:px-6" data-testid="yard-fill">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="w-32 text-muted">{formatDateTime(f.filledAt, tz)}</span>
                        <span className="font-semibold">Truck {truckName.get(f.truckId) ?? ""}</span>
                        <span className="min-w-0 flex-1 tabular text-muted">
                          {gal(f.gallons)} from {tankName.get(f.tankId) ?? "a tank"}
                          {money && <> · <span className="text-ink" data-testid="fill-cost">{f.costCents === null ? "cost not known" : formatCents(f.costCents)}</span></>}
                          {f.odometer !== null ? ` · ${f.odometer.toLocaleString("en-US")} mi` : ""}
                          {` · ${f.driverId ? driverName.get(f.driverId) ?? "Driver" : "No driver recorded"}${f.source === "my_day" ? " (My Day)" : " (office)"}`}
                        </span>
                        {f.hasPhoto && <a href={`/fleet/yard-fuel/photo/fill/${f.id}`} target="_blank" rel="noopener noreferrer" className="font-semibold text-brand-fg hover:underline">Meter photo</a>}
                        {f.voided ? <Badge tone="gray">Void: {f.voidReason}</Badge> : editFleet && <VoidYardButton kind="fill" id={f.id} />}
                      </div>
                      {f.correctionNote && <p className="text-xs text-muted">Corrected: {f.correctionNote}</p>}
                      {editFleet && !f.voided && <CorrectFillForm fill={f} tanks={tankOptions} trucks={truckList} />}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          {fuelTypes && (
            <div id="fuel-by-truck" className="mb-5 scroll-mt-24">
            <Card>
              <CardHeader title="Fuel by truck" description="Diesel or gasoline. Each fuel has its own price for profit: receipts count for their truck's fuel, yard fills for their tank's fuel." />
              <ul className="grid gap-x-6 gap-y-2 border-t border-line px-5 py-4 sm:grid-cols-2 sm:px-6 lg:grid-cols-3" aria-label="Fuel by truck">
                {trucks.filter((t) => t.active).map((t) => {
                  const type = fuelTypes.get(t.id) ?? "diesel";
                  return (
                    <li key={t.id} className="flex items-center justify-between gap-3 text-sm">
                      <span className="font-semibold">Truck {t.unit_number}</span>
                      {editFleet ? <TruckFuelSelect truckId={t.id} unit={t.unit_number} value={type} /> : <span className="text-muted">{FUEL_TYPE_LABELS[type]}</span>}
                    </li>
                  );
                })}
              </ul>
            </Card>
            </div>
          )}

          <Card>
            <CardHeader title="Yard fuel by truck, last 30 days" description={money ? "Charged at each tank's average cost when pumped. These fills count in the fuel price and miles per gallon used for profit (Settings, Fuel cost)." : "Gallons pumped into each truck."} />
            {y.trucks.length === 0 ? <CardBody><EmptyState title="No fills in the last 30 days" /></CardBody> : (
              <TableWrap className="rounded-none border-0 border-t border-line">
                <Table aria-label="Yard fuel by truck">
                  <thead><tr><Th>Truck</Th><Th align="right">Fills</Th><Th align="right">Gallons</Th>{money && <Th align="right">Cost</Th>}</tr></thead>
                  <tbody>
                    {y.trucks.map((t) => (
                      <Tr key={t.truckId}>
                        <Td className="font-semibold">{t.unit}</Td>
                        <Td align="right" className="tabular">{t.fills}</Td>
                        <Td align="right" className="tabular">{gal(t.gallons)}</Td>
                        {money && <Td align="right" className="tabular" data-testid={`truck-yard-cost-${t.unit}`}>{t.costCents === null ? "Not known" : formatCents(t.costCents)}{t.unknownCostFills ? <span className="block text-xs text-muted">{t.unknownCostFills} fill{t.unknownCostFills === 1 ? "" : "s"} without a known cost</span> : null}</Td>}
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </TableWrap>
            )}
          </Card>
        </>
      )}
    </>
  );
}
