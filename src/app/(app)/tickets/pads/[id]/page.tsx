import Link from "next/link";
import { notFound } from "next/navigation";
import { PrintButton } from "@/components/portal/print-button";
import { PrintedTicket } from "@/components/tickets/printed-ticket";
import { buttonClasses } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { formatDateTime } from "@/lib/dates";
import { vocabulary } from "@/lib/industry";
import { PAD_FIELDS, PAD_FOOTER, pageCount, padPages, rangeLabel, type PrintedCompany } from "@/lib/tickets/pads";
import { requirePagePermission } from "@/server/auth";
import { businessToday, getSettings } from "@/server/data/settings";
import { getPadRange, printedCompany } from "@/server/data/ticket-pads";

export const metadata = { title: "Blank tickets to print" };

/**
 * The printable sheet of one reserved range (TKP1): two blank tickets per letter page, always light (force-light).
 * Opening it again prints the same numbers again; it never reserves new ones. A demo company's range says SAMPLE.
 */
export default async function TicketPadSheet({ params }: { params: Promise<{ id: string }> }) {
  const access = await requirePagePermission("tickets.edit");
  const { id } = await params;
  const range = await getPadRange(id);
  if (!range) notFound();
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  const [company, { timezone }] = await Promise.all([printedCompany(access.companyId, access.companyName), businessToday()]);
  const pages = padPages(range.first_number, range.last_number);

  return (
    <>
      <div className="no-print">
        <PageHeader
          title={`Blank ${words.many} ${rangeLabel(range.first_number, range.last_number)}`}
          crumbs={[{ label: words.documents, href: "/tickets" }, { label: `Print blank ${words.many}`, href: "/tickets/pads" }, { label: rangeLabel(range.first_number, range.last_number) }]}
          description={`${range.ticket_count} ${range.ticket_count === 1 ? words.one : words.many} on ${pageCount(range.ticket_count)} letter page${pageCount(range.ticket_count) === 1 ? "" : "s"}. Reserved ${formatDateTime(range.printed_at, timezone)}. Print at 100% scale (no "fit to page").`}
          actions={
            <>
              <PrintButton />
              <Link href="/tickets/pads" className={buttonClasses("ghost")}>Back</Link>
            </>
          }
        />
        {range.is_sample ? (
          <div className="mb-4">
            <Notice title="Sample tickets">These are marked SAMPLE: a demo company&apos;s {words.many}, for trying the paper and the ticket scanner. Their numbers are used only in this demo.</Notice>
          </div>
        ) : null}
      </div>
      <div className="force-light print-area mx-auto max-w-[8.5in] space-y-6 print:space-y-0" data-testid="pad-sheet">
        {pages.map((numbers, i) => (
          <div key={numbers[0]} className={pageClass(i === pages.length - 1)} data-testid="pad-page">
            {numbers.map((n) => (
              <BlankTicket key={n} number={n} company={company} title={words.single} sample={range.is_sample} site={words.Site} material={words.Material} />
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

/** One letter page on screen (a sheet with a shadow) and in print (exactly one page, two tickets). */
function pageClass(last: boolean) {
  return [
    "flex flex-col gap-[0.3in] bg-card p-[0.5in] shadow-card ring-1 ring-line",
    "print:p-0 print:shadow-none print:ring-0",
    last ? "" : "print:break-after-page",
  ].join(" ");
}

function BlankTicket({ number, company, title, sample, site, material }: { number: number; company: PrintedCompany; title: string; sample: boolean; site: string; material: string }) {
  const label = (key: string, fallback: string) => (key === "site" ? site : key === "material" ? material : fallback);
  return (
    <PrintedTicket
      className="h-[4.7in]"
      company={company}
      title={title}
      number={String(number)}
      fields={PAD_FIELDS.map((f) => ({ label: label(f.key, f.label), wide: "wide" in f ? f.wide : undefined, units: f.key === "quantity" }))}
      footer={PAD_FOOTER}
      footerRight={sample ? "SAMPLE" : undefined}
    />
  );
}
