import { AdminFlash } from "@/components/admin/flash";
import { TicketPicker } from "@/components/billing/ticket-picker";
import { ButtonLink } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DateInput } from "@/components/ui/date-input";
import { FilterBar, FilterSelect } from "@/components/ui/filter-bar";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { isIsoDate } from "@/lib/dates";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { invoicingSettings } from "@/server/data/invoices";
import { CANDIDATE_LIMIT, ticketCandidates } from "@/server/data/ticket-invoice";
import { createInvoiceFromTickets } from "../invoices/actions";

export const metadata = { title: "Tickets ready to invoice" };

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Tickets ready to invoice (TKINV1, owner decisions 2026-12-28): accepted delivery tickets not on an invoice yet, by
 * customer. Tick tickets of one customer (from any of its orders) and press Make invoice: the result is an ordinary
 * draft on the invoice page, checked before it is issued. Money is shown to people who see billing; making the draft
 * needs billing management (checked again on the server and in the database).
 */
export default async function TicketsToInvoicePage({ searchParams }: { searchParams: Promise<{ customer?: string; order?: string; from?: string; to?: string; q?: string; error?: string }> }) {
  const access = await requirePagePermission("billing.view");
  const sp = await searchParams;
  const filters = {
    customer: sp.customer && UUID.test(sp.customer) ? sp.customer : undefined,
    order: sp.order && UUID.test(sp.order) ? sp.order : undefined,
    from: sp.from && isIsoDate(sp.from) ? sp.from : undefined,
    to: sp.to && isIsoDate(sp.to) ? sp.to : undefined,
    site: sp.q?.slice(0, 100) || undefined,
  };
  const [settings, data] = await Promise.all([invoicingSettings(), ticketCandidates(filters)]);
  const manage = can(access, "billing.manage");
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries({ customer: filters.customer, order: filters.order, from: filters.from, to: filters.to, q: filters.site })) if (v) params.set(k, v);
  const back = `/billing/tickets${params.size ? `?${params}` : ""}`;

  const header = (
    <PageHeader
      title="Tickets ready to invoice"
      description="Tick the delivery tickets to bill, for one customer at a time, then press Make invoice. Tickets may come from several orders of that customer. You get a draft to check; nothing is sent until you issue and send it."
      crumbs={[{ label: "Billing", href: "/billing" }, { label: "Tickets ready to invoice" }]}
      actions={<ButtonLink href="/billing/invoices" variant="secondary">Invoices</ButtonLink>}
    />
  );
  if (data.state === "not_installed" || !settings.installed) {
    return <>{header}<Notice title="Not available yet">This needs a database update that has not been installed yet.</Notice></>;
  }
  if (settings.issuer !== "taviron") {
    return (
      <>
        {header}
        <Notice title="Your invoices are issued in QuickBooks">
          Invoices made here come from Taviron. To make them, an owner or billing manager changes who sends your invoices in Settings, Invoicing. Until then, hand orders off from Billing and send them to QuickBooks as usual.
        </Notice>
      </>
    );
  }

  const filtered = Boolean(filters.customer || filters.order || filters.from || filters.to || filters.site);
  return (
    <>
      {header}
      <AdminFlash error={sp.error} />
      {!manage && (
        <div className="mb-4"><Notice title="You can look, not make invoices">Making an invoice needs billing management. Ask an owner or the office.</Notice></div>
      )}
      <Card className="mb-5">
        <FilterBar action="/billing/tickets" query={filters.site} placeholder="Find a job site…" clearHref="/billing/tickets">
          <FilterSelect name="customer" label="Customer" value={filters.customer} options={[{ value: "", label: "All customers" }, ...data.customers.map((c) => ({ value: c.id, label: c.name }))]} />
          <FilterSelect name="order" label="Order" value={filters.order} options={[{ value: "", label: filters.customer ? "All orders" : "All orders (choose a customer)" }, ...data.orders.map((o) => ({ value: o.id, label: o.number }))]} />
          <div>
            <label htmlFor="f-from" className="mb-1 block text-xs font-medium text-muted">Delivered from</label>
            <DateInput id="f-from" name="from" defaultValue={filters.from} className="w-40" />
          </div>
          <div>
            <label htmlFor="f-to" className="mb-1 block text-xs font-medium text-muted">Delivered to</label>
            <DateInput id="f-to" name="to" defaultValue={filters.to} className="w-40" />
          </div>
        </FilterBar>
      </Card>
      {data.limited && (
        <div className="mb-4"><Notice title={`Showing the first ${CANDIDATE_LIMIT} tickets`}>Choose a customer or dates to see the rest.</Notice></div>
      )}
      {data.tickets.length === 0 ? (
        <Card>
          <EmptyState
            title={filtered ? "No tickets match these filters" : "No tickets waiting for an invoice"}
            description={filtered
              ? "Clear the filters to see every ticket ready to invoice."
              : "Accepted delivery tickets that are not on an invoice yet appear here. Tickets are accepted in Tickets, after review."}
            action={filtered ? <ButtonLink href="/billing/tickets" variant="secondary">Clear filters</ButtonLink> : <ButtonLink href="/tickets" variant="secondary">Go to Tickets</ButtonLink>}
          />
        </Card>
      ) : (
        <TicketPicker tickets={data.tickets} canManage={manage} action={createInvoiceFromTickets} back={back} />
      )}
      <p className="mt-4 text-sm text-muted">
        Not listed here: tickets still waiting for review, tickets already on an invoice, and tickets of orders handed off for billing as a whole (invoice those from Billing, Handed off).
      </p>
    </>
  );
}
