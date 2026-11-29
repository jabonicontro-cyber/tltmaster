import Link from "next/link";
import { CircleDollarSign, Percent, Receipt, TrendingDown, Wallet } from "lucide-react";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { EmptyState, ErrorState, Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { cn } from "@/lib/cn";
import {
  fuelPriceLabel, groupProfit, missingLabel, milesLabel, percentLabel, profitTotals, PROFIT_GROUP_LABELS, PROFIT_GROUPS, sortLoadsByMargin, weekStart,
  type ProfitGroupBy, type ProfitLoad,
} from "@/lib/costs/calc";
import { addDays, formatDate } from "@/lib/dates";
import { fuelPriceShortLabel } from "@/lib/fuel/yard";
import { formatCents } from "@/lib/money";
import { plural } from "@/lib/plural";
import { canManageCosts } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { ordersBelowMarkup, profitLoads } from "@/server/data/costs";
import { businessToday } from "@/server/data/settings";
import { truckFuelTypes } from "@/server/data/yard-fuel";

export const metadata = { title: "Profit" };

// Profit per load (FIN1 decision 7, owner 2026-11-28): revenue − material cost − truck and driver time − fuel − fixed cost
// per load = profit and margin; grouped by customer, material, truck, driver and week; lowest margins first; every
// figure marked actual or estimated; missing shown as missing. Costs and profit only (server and database).

const PERIODS = [
  { key: "week", label: "This week" },
  { key: "30", label: "Last 30 days" },
  { key: "90", label: "Last 90 days" },
] as const;

const money = (c: number | null) => (c === null ? null : formatCents(c));

function Figure({ value, missing = "Missing" }: { value: string | null; missing?: string }) {
  return value === null ? <span className="text-muted">{missing}</span> : <span className="tabular">{value}</span>;
}

function Basis({ kind }: { kind: "actual" | "estimated" }) {
  return <span className={cn("ml-1 text-[11px] font-medium", kind === "actual" ? "text-green-700" : "text-amber-700")}>{kind === "actual" ? "actual" : "est."}</span>;
}

export default async function ProfitPage({ searchParams }: { searchParams: Promise<{ period?: string; by?: string }> }) {
  const access = await requirePagePermission("costs.view");
  const sp = await searchParams;
  const { today } = await businessToday();
  const period = PERIODS.find((p) => p.key === sp.period)?.key ?? "30";
  const by: ProfitGroupBy = (PROFIT_GROUPS as readonly string[]).includes(sp.by ?? "") ? (sp.by as ProfitGroupBy) : "load";
  const from = period === "week" ? weekStart(today) : addDays(today, -(Number(period) - 1));
  const to = today;
  const [loads, below, fuelTypes] = await Promise.all([profitLoads(access, from, to), ordersBelowMarkup(access, 20), truckFuelTypes().catch(() => null)]);
  const href = (p: { period?: string; by?: string }) => {
    const q = new URLSearchParams();
    const pp = p.period ?? period;
    const bb = p.by ?? by;
    if (pp !== "30") q.set("period", pp);
    if (bb !== "load") q.set("by", bb);
    const s = q.toString();
    return `/reports/profit${s ? `?${s}` : ""}`;
  };
  const edit = canManageCosts(access);

  return (
    <>
      <PageHeader
        title="Profit"
        crumbs={[{ label: "Reports", href: "/reports" }, { label: "Profit" }]}
        description="Profit per delivered load: revenue minus material cost, truck and driver time, fuel and your fixed cost per load. Each figure says whether it is actual or estimated; a load with a figure missing is shown as incomplete and left out of the totals, never guessed."
      />

      <div className="mb-5 flex flex-wrap items-center gap-3">
        <nav aria-label="Period" className="flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-ink/[0.05] p-1">
          {PERIODS.map((p) => (
            <Link key={p.key} href={href({ period: p.key })} aria-current={p.key === period ? "page" : undefined}
              className={cn("flex h-8 pointer-coarse:h-11 items-center rounded-full px-4 text-sm font-semibold whitespace-nowrap", p.key === period ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink")}>
              <span className="pill-text">{p.label}</span>
            </Link>
          ))}
        </nav>
        <span className="text-sm text-muted">{formatDate(from)} to {formatDate(to)}</span>
      </div>

      {loads.state === "not_installed" ? (
        <Notice title="Needs a database update">Profit per load with material and fuel needs a database update that has not been installed yet.</Notice>
      ) : loads.state !== "ok" ? (
        <ErrorState title="Profit could not be loaded" description="No figures are shown rather than guessed. Try again in a moment." />
      ) : (
        <ProfitBody loads={loads.data} by={by} href={href} edit={edit} fuelTypes={fuelTypes} />
      )}

      {below.state === "ok" && (
        <section id="below-markup" aria-label="Open orders below your markup after a cost increase" className="mt-6">
          <Card>
            <CardHeader
              title="Open orders below your markup after a cost increase"
              description="Orders priced before a material cost went up, whose rate is now below cost + markup. Nothing is repriced: change a rate on the order if you decide to."
            />
            {below.data.items.length === 0 ? (
              <CardBody><p className="text-sm text-muted">None: every open order&apos;s material rate is at or above cost + markup, or was set after the last cost increase.</p></CardBody>
            ) : (
              <TableWrap>
                <Table aria-label="Orders below markup">
                  <thead><tr><Th>Order</Th><Th>Customer</Th><Th>Material</Th><Th align="right">Rate</Th><Th align="right">Cost went up</Th><Th align="right">Cost + markup</Th><Th align="right">Margin now</Th></tr></thead>
                  <tbody>
                    {below.data.items.map((i) => (
                      <Tr key={i.key}>
                        <Td><Link href={`/orders/${i.order_id}`} className="font-semibold text-brand-fg hover:underline">{i.order_number}</Link></Td>
                        <Td>{i.customer_name ?? ""}</Td>
                        <Td>{i.description}</Td>
                        <Td align="right" className="whitespace-nowrap tabular">{formatCents(i.rate_cents)} / {i.unit_code}</Td>
                        <Td align="right" className="whitespace-nowrap tabular text-amber-800">+{formatCents(i.increase_cents)}</Td>
                        <Td align="right" className="whitespace-nowrap tabular">{formatCents(i.price_cents)}</Td>
                        <Td align="right" className="whitespace-nowrap tabular">{percentLabel(i.margin_bp)} <span className="text-muted">(markup {percentLabel(i.markup_bp)})</span></Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </TableWrap>
            )}
            {below.data.lines > below.data.items.length && <CardBody><p className="text-sm text-muted">Showing {below.data.items.length} of {below.data.lines} lines on {below.data.orders} orders.</p></CardBody>}
          </Card>
        </section>
      )}
    </>
  );
}

function ProfitBody({ loads, by, href, edit, fuelTypes }: { loads: ProfitLoad[]; by: ProfitGroupBy; href: (p: { by?: string }) => string; edit: boolean; fuelTypes: Map<string, "diesel" | "gasoline"> | null }) {
  const t = profitTotals(loads);
  const incomplete = loads.filter((l) => !l.complete);
  const incompleteLoads = t.loads - t.complete;
  const reasons = new Map<string, number>();
  for (const l of incomplete) for (const m of l.missing) reasons.set(m, (reasons.get(m) ?? 0) + l.loadCount);
  const settings = (tab: string, label: string) => (edit ? <Link href={`/settings?tab=${tab}`} className="font-semibold underline">{label}</Link> : label);

  return (
    <div className="space-y-5">
      <section aria-label="Profit totals" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile icon={<CircleDollarSign />} tone="brand" label="Revenue" value={formatCents(t.revenueCents).replace(/\.\d\d$/, "")}>
          <span className="text-muted">{t.complete} of {plural(t.loads, "load")} complete</span>
        </StatTile>
        <StatTile icon={<Receipt />} label="Costs" value={formatCents(t.costCents).replace(/\.\d\d$/, "")}>
          <span className="text-muted">material, time, fuel, per load</span>
        </StatTile>
        <StatTile icon={<Wallet />} tone={t.profitCents < 0 ? "critical" : "green"} label="Profit" value={formatCents(t.profitCents).replace(/\.\d\d$/, "")}>
          <span className="text-muted" data-testid="profit-total" data-value={t.profitCents}>estimated (time and fuel are estimates)</span>
        </StatTile>
        <StatTile icon={<Percent />} label="Margin" value={percentLabel(t.marginBp)}>
          <span className="text-muted">of revenue on complete loads</span>
        </StatTile>
      </section>

      {incomplete.length > 0 && (
        <Notice tone="warning" title={`${plural(incompleteLoads, "load")} incomplete, left out of the totals`}>
          <ul className="mt-1 list-disc pl-5">
            {[...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([code, n]) => (
              <li key={code}>
                {n} × {missingLabel(code)}
                {code === "material_cost" && <> · {settings("material-costs", "Settings → Material costs")}</>}
                {(code === "fuel_price" || code === "mpg") && <> · {settings("fuel", "Settings → Fuel cost")}</>}
                {code === "cost_rates" && <> · {settings("costs", "Settings → Cost rates")}</>}
              </li>
            ))}
          </ul>
        </Notice>
      )}

      <nav aria-label="Group profit by" className="flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-ink/[0.05] p-1">
        {PROFIT_GROUPS.map((g) => (
          <Link key={g} href={href({ by: g })} aria-current={g === by ? "page" : undefined}
            className={cn("flex h-8 pointer-coarse:h-11 items-center rounded-full px-4 text-sm font-semibold whitespace-nowrap", g === by ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink")}>
            <span className="pill-text">{g === "load" ? "Each load" : `By ${PROFIT_GROUP_LABELS[g].toLowerCase()}`}</span>
          </Link>
        ))}
      </nav>

      {loads.length === 0 ? (
        <Card><CardBody><EmptyState title="No delivered loads in this period" description="Profit appears here once tickets for delivered loads are accepted. Choose a longer period above." icon={<TrendingDown />} /></CardBody></Card>
      ) : by === "load" ? (
        <LoadTable loads={sortLoadsByMargin(loads)} fuelTypes={fuelTypes} />
      ) : (
        <GroupTable by={by} groups={groupProfit(loads, by)} />
      )}

      <p className="text-xs text-muted">
        Revenue: accepted tickets × the agreed rate (actual). Material: delivered quantity × your cost on the delivery day at the order&apos;s pickup location (actual).
        A ticket written in loads counts as that many loads: cost per load is counted for each, and so are the planned hours and straight-line miles of a trip; a truck-day slot&apos;s hours and GPS miles already cover every trip and count once.
        Time: planned hours × your truck and driver rates (estimated). Fixed: your cost per load (estimated). Fuel: miles × the fuel price ÷ the truck&apos;s miles per gallon
        (estimated); the fuel price is your entered price, or the 14-day average of your fuel receipts and yard-tank fills (each fill at its tank&apos;s average cost); miles are GPS miles when a GPS provider is connected, otherwise straight-line from the pickup to the job site to the truck&apos;s next pickup (or back to the yard after its last load), with no padding.
      </p>
    </div>
  );
}

function LoadTable({ loads, fuelTypes }: { loads: ProfitLoad[]; fuelTypes: Map<string, "diesel" | "gasoline"> | null }) {
  return (
    <Card>
      <CardHeader title="Each load" description="Lowest margin first; incomplete loads after them." />
      <TableWrap>
        <Table stack aria-label="Profit per load">
          <thead>
            <tr>
              <Th>Load</Th><Th>Customer</Th><Th className="hidden lg:table-cell">Material</Th><Th className="hidden md:table-cell">Truck</Th>
              <Th align="right">Revenue<Basis kind="actual" /></Th><Th align="right">Material<Basis kind="actual" /></Th>
              <Th align="right" className="hidden md:table-cell">Time<Basis kind="estimated" /></Th><Th align="right" className="hidden md:table-cell">Per load<Basis kind="estimated" /></Th>
              <Th align="right">Fuel<Basis kind="estimated" /></Th><Th align="right">Profit</Th><Th align="right">Margin</Th>
            </tr>
          </thead>
          <tbody>
            {loads.map((l) => (
              <Tr key={l.key} data-testid="profit-load" data-complete={l.complete ? "yes" : "no"}>
                <Td primary className="whitespace-nowrap">
                  {l.orderId ? <Link href={`/orders/${l.orderId}`} className="font-semibold text-brand-fg hover:underline">{l.orderNumber}</Link> : l.orderNumber}
                  <span className="block text-xs text-muted tabular">{formatDate(l.deliveredOn)}</span>
                  {l.loadCount !== 1 && <span className="block text-xs font-medium text-ink tabular" data-testid="profit-load-count">{plural(l.loadCount, "load")} on {plural(l.tickets, "ticket")}</span>}
                </Td>
                <Td label="Customer">{l.customerName ?? ""}</Td>
                <Td label="Material" className="hidden lg:table-cell">{l.materials ?? <span className="text-muted">Hauling only</span>}</Td>
                <Td label="Truck" className="hidden md:table-cell">{l.truckUnit ?? <span className="text-muted">No truck</span>}{l.hired && <span className="block text-xs text-muted">hired</span>}</Td>
                <Td align="right" label="Revenue"><Figure value={money(l.revenueCents)} missing="Not priced" /></Td>
                <Td align="right" label="Material cost"><Figure value={money(l.materialCostCents)} missing="Not entered" /></Td>
                <Td align="right" label="Time" className="hidden md:table-cell"><Figure value={money(l.timeCostCents)} />{l.hours !== null && <span className="block text-xs text-muted tabular">{l.timeLoads !== 1 ? `${l.hours} h × ${l.timeLoads}` : `${l.hours} h`}</span>}</Td>
                <Td align="right" label="Per load" className="hidden md:table-cell"><Figure value={money(l.fixedCents)} /></Td>
                <Td align="right" label="Fuel">
                  <Figure value={money(l.fuelCents)} missing="Not known" />
                  <span className="block max-w-48 text-xs text-muted">{l.miles !== null ? `${l.miles} mi${l.milesLoads !== 1 ? ` per load × ${l.milesLoads}` : ""}, ${milesLabel(l)}` : milesLabel(l)}</span>
                  {l.fuelPriceMills !== null && fuelPriceShortLabel(l.fuelPriceSource) && (
                    <span className="block max-w-48 text-xs text-muted" data-testid="profit-fuel-price">{fuelPriceLabel(l.fuelPriceMills)}/gal{fuelTypes && l.truckId ? ` ${fuelTypes.get(l.truckId) ?? "diesel"}` : ""}, {fuelPriceShortLabel(l.fuelPriceSource)}</span>
                  )}
                </Td>
                <Td align="right" label="Profit" className={cn("font-semibold", (l.profitCents ?? 0) < 0 && "text-critical")}>
                  {l.complete ? <span className="tabular">{formatCents(l.profitCents!)}</span> : <span className="font-normal text-muted">Incomplete</span>}
                </Td>
                <Td align="right" label="Margin">
                  {l.complete ? <span className="tabular">{percentLabel(l.marginBp)}</span> : <span className="block max-w-40 text-xs text-muted">{l.missing.map(missingLabel).join("; ")}</span>}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </TableWrap>
    </Card>
  );
}

function GroupTable({ by, groups }: { by: Exclude<ProfitGroupBy, "load">; groups: ReturnType<typeof groupProfit> }) {
  const label = PROFIT_GROUP_LABELS[by];
  return (
    <Card>
      <CardHeader title={`Profit by ${label.toLowerCase()}`} description="Lowest margin first. Totals add complete loads only; incomplete loads are counted beside them." />
      <TableWrap>
        <Table stack aria-label={`Profit by ${label.toLowerCase()}`}>
          <thead>
            <tr>
              <Th>{label}</Th><Th align="right">Loads</Th><Th align="right">Revenue<Basis kind="actual" /></Th><Th align="right" className="hidden md:table-cell">Material<Basis kind="actual" /></Th>
              <Th align="right" className="hidden md:table-cell">Time and per load<Basis kind="estimated" /></Th><Th align="right" className="hidden md:table-cell">Fuel<Basis kind="estimated" /></Th>
              <Th align="right">Profit</Th><Th align="right">Margin</Th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <Tr key={g.key} data-testid="profit-group">
                <Td primary className="font-medium">{g.label}</Td>
                <Td align="right" label="Loads" className="tabular">{g.loads}{g.incomplete ? <span className="block text-xs font-normal text-muted">+{g.incomplete} incomplete</span> : null}</Td>
                <Td align="right" label="Revenue" className="tabular">{g.loads ? formatCents(g.revenueCents) : "–"}</Td>
                <Td align="right" label="Material cost" className="hidden tabular md:table-cell">{g.loads ? formatCents(g.materialCostCents) : "–"}</Td>
                <Td align="right" label="Time and per load" className="hidden tabular md:table-cell">{g.loads ? formatCents(g.timeCostCents + g.fixedCents) : "–"}</Td>
                <Td align="right" label="Fuel" className="hidden tabular md:table-cell">{g.loads ? formatCents(g.fuelCents) : "–"}</Td>
                <Td align="right" label="Profit" className={cn("font-semibold tabular", g.profitCents < 0 && "text-critical")}>{g.loads ? formatCents(g.profitCents) : "–"}</Td>
                <Td align="right" label="Margin" className="tabular">{percentLabel(g.marginBp)}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </TableWrap>
    </Card>
  );
}
