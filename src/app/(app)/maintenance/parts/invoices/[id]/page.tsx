import Link from "next/link";
import { notFound } from "next/navigation";
import { MaintenanceTabs } from "@/components/maintenance/tabs";
import { InvoicePriceCheck } from "@/components/maintenance/invoice-price-check";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatDate, formatDateTime } from "@/lib/dates";
import { DISPOSITION_LABEL, SOURCE_LABEL, STATUS_LABEL } from "@/lib/maintenance/parts-invoice";
import { formatCents } from "@/lib/money";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { getInvoice, type InvoiceLine } from "@/server/data/parts-invoices";
import { getUserNames } from "@/server/data/quotes";
import { businessToday } from "@/server/data/settings";

export const metadata = { title: "Parts invoice" };

const qty = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

function Where({ l }: { l: InvoiceLine }) {
  if (l.disposition === "truck") return <span>Used on truck {l.truck_unit ?? ""}</span>;
  if (l.disposition === "work_order") return l.work_order_id ? <Link href={`/maintenance/work-orders/${l.work_order_id}`} className="text-brand-fg hover:underline">For work order {l.work_order_number ?? ""}</Link> : <span>{DISPOSITION_LABEL.work_order}</span>;
  return <span>{DISPOSITION_LABEL.stock}</span>;
}

/**
 * One parts invoice (PINV1): its lines and where each part went, for maintenance.view. People with maintenance.costs
 * also see the photo and the prices, and confirm the prices of an invoice waiting for them.
 */
export default async function PartsInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const access = await requirePagePermission("maintenance.view");
  const canCosts = can(access, "maintenance.costs");
  const { id } = await params;
  const [found, names, { timezone }] = await Promise.all([getInvoice(id, canCosts), getUserNames(), businessToday()]);
  if (!found) notFound();
  const { invoice: inv, lines, prices } = found;
  const byLine = new Map(prices.filter((p) => p.line_id).map((p) => [p.line_id!, p]));
  const totals = prices.find((p) => !p.line_id) ?? null;
  const who = (u: string | null) => (u ? names[u] ?? "Former user" : "Unknown");
  const waiting = inv.status === "needs_price_check";

  return (
    <>
      <PageHeader title={inv.supplier} crumbs={[{ label: "Parts", href: "/maintenance/parts" }, { label: "Invoices", href: "/maintenance/parts/invoices" }, { label: inv.invoice_number || "Invoice" }]}
        badges={<Badge tone={waiting ? "amber" : "green"}>{STATUS_LABEL[inv.status]}</Badge>}
        description={`${inv.invoice_number ? `Invoice ${inv.invoice_number}` : "No invoice number"}${inv.invoice_date ? ` · ${formatDate(inv.invoice_date)}` : ""} · entered by ${who(inv.created_by)}, ${formatDateTime(inv.created_at, timezone)} · ${SOURCE_LABEL[inv.source]}`} />
      <MaintenanceTabs active="parts" />
      {waiting && !canCosts && <div className="mb-5"><Notice title="Waiting for prices">The parts are in. Someone who handles costs checks the prices.</Notice></div>}
      {canCosts && waiting ? (
        <InvoicePriceCheck invoiceId={inv.id} hasPhoto={inv.has_photo}
          lines={lines.map((l) => ({ id: l.id, position: l.position, name: l.part_name, partNumber: l.part_number, unit: l.unit, printed: l.description, quantity: l.quantity, where: l.disposition === "truck" ? `Used on truck ${l.truck_unit ?? ""}` : l.disposition === "work_order" ? `For work order ${l.work_order_number ?? ""}` : DISPOSITION_LABEL.stock, price: byLine.get(l.id) ?? null }))}
          totals={totals} />
      ) : (
        <div className="grid gap-5 lg:grid-cols-[1fr_auto]">
          <Card>
            <CardHeader title="Parts on the invoice" />
            <TableWrap>
              <Table stack aria-label="Invoice lines">
                <thead><tr><Th>Part</Th><Th align="right">How many</Th><Th>Where it went</Th>{canCosts && <Th align="right">Price each</Th>}</tr></thead>
                <tbody>
                  {lines.map((l) => {
                    const p = byLine.get(l.id);
                    return (
                      <Tr key={l.id}>
                        <Td primary><span className="font-medium">{l.part_name}</span>{l.part_number && <span className="ml-2 text-sm text-muted tabular">{l.part_number}</span>}{l.description && <span className="block text-xs text-muted">On the invoice: {l.description}</span>}</Td>
                        <Td label="How many" align="right" className="tabular whitespace-nowrap">{qty(l.quantity)} <span className="text-muted">{l.unit}</span></Td>
                        <Td label="Where it went" className="text-sm"><Where l={l} /></Td>
                        {canCosts && <Td label="Price each" align="right" className="tabular">{p?.unit_cost_cents != null ? formatCents(p.unit_cost_cents) : <span className="text-muted">Not entered</span>}</Td>}
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
            </TableWrap>
            {canCosts && totals && (
              <dl className="flex flex-wrap justify-end gap-x-8 gap-y-1 border-t border-line px-5 py-3 text-sm sm:px-6">
                {totals.tax_cents !== null && <div className="flex gap-2"><dt className="text-muted">Sales tax</dt><dd className="font-semibold tabular">{formatCents(totals.tax_cents)}</dd></div>}
                {totals.total_cents !== null && <div className="flex gap-2"><dt className="text-muted">Invoice total</dt><dd className="font-semibold tabular">{formatCents(totals.total_cents)}</dd></div>}
              </dl>
            )}
          </Card>
          {canCosts && inv.has_photo && (
            <Card className="p-4 lg:w-72">
              <a href={`/maintenance/parts/invoices/${inv.id}/photo`} target="_blank" rel="noreferrer" className="block">
                {/* eslint-disable-next-line @next/next/no-img-element -- a private photo behind a one-minute signed link */}
                <img src={`/maintenance/parts/invoices/${inv.id}/photo`} alt="Photo of the invoice" className="max-h-96 w-full rounded-control border border-line object-contain" />
                <span className="mt-2 block text-sm font-semibold text-brand-fg">Open the photo</span>
              </a>
            </Card>
          )}
        </div>
      )}
      {inv.priced_at && canCosts && <p className="mt-4 text-sm text-muted">Prices checked by {who(inv.priced_by)}, {formatDateTime(inv.priced_at, timezone)}.</p>}
    </>
  );
}
