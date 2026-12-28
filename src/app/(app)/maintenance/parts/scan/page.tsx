import { MaintenanceTabs } from "@/components/maintenance/tabs";
import { PartsInvoiceScan } from "@/components/maintenance/parts-invoice-scan";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { listInvoices, scanOptions } from "@/server/data/parts-invoices";

export const metadata = { title: "Scan invoice" };

/**
 * PINV1 "Scan invoice": add the parts from a supplier's invoice (maintenance.manage; mechanics and owners by default).
 * Prices only for people with maintenance.costs; for everyone else they wait for a cost holder's price check.
 */
export default async function ScanInvoicePage() {
  const access = await requirePagePermission("maintenance.manage");
  const canCosts = can(access, "maintenance.costs");
  const [{ installed }, options] = await Promise.all([listInvoices({ limit: 1 }), scanOptions()]);
  return (
    <>
      <PageHeader title="Scan invoice" crumbs={[{ label: "Parts", href: "/maintenance/parts" }, { label: "Scan invoice" }]}
        description="Add the parts from a supplier's invoice to your parts list." />
      <MaintenanceTabs active="parts" />
      {installed ? <PartsInvoiceScan options={options} canCosts={canCosts} /> : <Notice title="Not available yet">Scanning invoices needs a database update that has not been installed yet.</Notice>}
    </>
  );
}
