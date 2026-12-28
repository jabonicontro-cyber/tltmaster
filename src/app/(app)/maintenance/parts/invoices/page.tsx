import Link from "next/link";
import { ScanLine } from "lucide-react";
import { MaintenanceTabs } from "@/components/maintenance/tabs";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatDate, formatDateTime } from "@/lib/dates";
import { STATUS_LABEL } from "@/lib/maintenance/parts-invoice";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { listInvoices, type InvoiceRow } from "@/server/data/parts-invoices";
import { getUserNames } from "@/server/data/quotes";
import { businessToday } from "@/server/data/settings";

export const metadata = { title: "Parts invoices" };

/**
 * PINV1: supplier invoices entered into parts. People who see maintenance costs get "Invoices to price-check" first:
 * invoices entered without (all) prices, oldest first. Everyone with maintenance.view sees the recent invoices
 * (supplier, number, lines; never prices).
 */
export default async function PartsInvoicesPage() {
  const access = await requirePagePermission("maintenance.view");
  const canCosts = can(access, "maintenance.costs");
  const manage = can(access, "maintenance.manage");
  const [waiting, recent, names, { timezone }] = await Promise.all([
    canCosts ? listInvoices({ status: "needs_price_check", limit: 100 }) : Promise.resolve({ installed: true, invoices: [] as InvoiceRow[] }),
    listInvoices({ limit: 50 }), getUserNames(), businessToday(),
  ]);
  const who = (id: string | null) => (id ? names[id] ?? "Former user" : "Unknown");

  const list = (rows: InvoiceRow[], label: string, action: boolean) => (
    <TableWrap>
      <Table stack aria-label={label}>
        <thead><tr><Th>Invoice</Th><Th className="hidden md:table-cell">Entered by</Th><Th align="right">Lines</Th><Th>Status</Th>{action && <Th align="right"><span className="sr-only">Action</span></Th>}</tr></thead>
        <tbody>
          {rows.map((i) => (
            <Tr key={i.id}>
              <Td primary>
                <Link href={`/maintenance/parts/invoices/${i.id}`} className="font-medium text-ink hover:underline">{i.supplier}</Link>
                <span className="block text-sm text-muted tabular">{i.invoice_number ? `No. ${i.invoice_number}` : "No invoice number"}{i.invoice_date ? ` · ${formatDate(i.invoice_date)}` : ""}</span>
              </Td>
              <Td label="Entered by" className="hidden text-sm md:table-cell">{who(i.created_by)}<span className="block text-xs whitespace-nowrap text-muted">{formatDateTime(i.created_at, timezone)}</span></Td>
              <Td label="Lines" align="right" className="tabular">{i.lines}</Td>
              <Td label="Status"><Badge tone={i.status === "complete" ? "green" : "amber"}>{STATUS_LABEL[i.status]}</Badge></Td>
              {action && <Td align="right"><ButtonLink href={`/maintenance/parts/invoices/${i.id}`} size="sm">Check prices</ButtonLink></Td>}
            </Tr>
          ))}
        </tbody>
      </Table>
    </TableWrap>
  );

  return (
    <>
      <PageHeader title="Parts invoices" crumbs={[{ label: "Parts", href: "/maintenance/parts" }, { label: "Invoices" }]}
        description={canCosts ? "Invoices entered into parts. Check the prices of the ones waiting." : "Invoices entered into parts."}
        actions={manage && recent.installed && <ButtonLink href="/maintenance/parts/scan" icon={<ScanLine className="size-4" aria-hidden />}>Scan invoice</ButtonLink>} />
      <MaintenanceTabs active="parts" />
      {!recent.installed ? (
        <Notice title="Not available yet">Parts invoices need a database update that has not been installed yet.</Notice>
      ) : (
        <div className="space-y-5">
          {canCosts && (
            <Card>
              <CardHeader title="Invoices to price-check" description="Entered by someone who does not handle costs, or saved with prices missing. Compare each line with the photo and confirm the prices." />
              {waiting.invoices.length === 0 ? <EmptyState title="Nothing to price-check" description="Invoices entered without prices appear here." /> : list(waiting.invoices, "Invoices to price-check", true)}
            </Card>
          )}
          <Card>
            <CardHeader title="Recent invoices" />
            {recent.invoices.length === 0
              ? <EmptyState title="No invoices yet" description={manage ? "Use Scan invoice to add the parts from a supplier's invoice." : "Invoices appear here when the shop scans them."} />
              : list(recent.invoices, "Recent invoices", false)}
          </Card>
        </div>
      )}
    </>
  );
}
