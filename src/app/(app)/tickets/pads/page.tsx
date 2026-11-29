import Link from "next/link";
import { PadPrintForm, PadStartForm } from "@/components/tickets/pad-forms";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatDateTime } from "@/lib/dates";
import { vocabulary } from "@/lib/industry";
import { can } from "@/lib/permissions";
import { rangeLabel } from "@/lib/tickets/pads";
import { requirePagePermission } from "@/server/auth";
import { businessToday, getSettings } from "@/server/data/settings";
import { padStatus } from "@/server/data/ticket-pads";

export async function generateMetadata() {
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  return { title: `Print blank ${words.many}` };
}

/**
 * Blank ticket pads (TKP1): choose how many, Taviron reserves the next numbers for the company and opens a printable
 * sheet (2 per letter page). tickets.edit: the people who enter delivery tickets (owner, office and dispatcher by
 * default). The starting number is set once by someone with settings.manage, before the first print.
 */
export default async function TicketPadsPage() {
  const access = await requirePagePermission("tickets.edit");
  const words = vocabulary((await getSettings().catch(() => null))?.industry);
  const [status, { timezone }] = await Promise.all([padStatus(), businessToday()]);
  const canSetStart = can(access, "settings.manage") && status.installed && !status.startSetAt && status.recent.length === 0;
  const who = (id: string | null) => (id ? status.people[id] ?? "Former user" : "Unknown");

  return (
    <>
      <PageHeader
        title={`Print blank ${words.many}`}
        crumbs={[{ label: words.documents, href: "/tickets" }, { label: `Print blank ${words.many}` }]}
        description={`Numbered paper ${words.many} with your logo, for trucks without the app or as a backup. Drivers fill them in by hand; the office photographs them into Taviron.`}
      />
      {!status.installed ? (
        <Notice tone="warning" title="Not available yet">Printing blank {words.many} needs a database update that is not applied yet. Nothing was reserved.</Notice>
      ) : (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
          <div className="space-y-5 xl:col-span-2">
            <Card>
              <CardHeader title={`Print ${words.many}`} description={`The next number is ${status.nextNumber}. No two printed ${words.many} ever share a number.`} />
              <CardBody>
                <PadPrintForm nextNumber={status.nextNumber} single={words.single.toLowerCase()} many={words.many} />
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Printed before" description="Each print, with its numbers and who printed it. Open one to print it again." />
              {status.recent.length === 0 ? (
                <CardBody><EmptyState title={`No ${words.many} printed yet`} description="Choose how many above, then print the sheet." /></CardBody>
              ) : (
                <TableWrap className="rounded-none border-0">
                  <Table>
                    <thead>
                      <tr><Th>Numbers</Th><Th>How many</Th><Th className="hidden sm:table-cell">Printed by</Th><Th>When</Th></tr>
                    </thead>
                    <tbody>
                      {status.recent.map((r) => (
                        <Tr key={r.id}>
                          <Td><Link href={`/tickets/pads/${r.id}`} className="font-semibold tabular hover:underline">{rangeLabel(r.first_number, r.last_number)}</Link>{r.is_sample ? <span className="ml-2 text-xs font-semibold text-muted">Sample</span> : null}</Td>
                          <Td className="tabular">{r.ticket_count}</Td>
                          <Td className="hidden sm:table-cell">{who(r.printed_by)}</Td>
                          <Td>{formatDateTime(r.printed_at, timezone)}</Td>
                        </Tr>
                      ))}
                    </tbody>
                  </Table>
                </TableWrap>
              )}
            </Card>
          </div>
          <div className="space-y-5">
            <Card>
              <CardHeader title="Starting number" />
              <CardBody className="space-y-3 text-sm">
                {status.startSetAt ? (
                  <p>Set by {who(status.startSetBy)}, {formatDateTime(status.startSetAt, timezone)}. Numbers continue from the last printed {words.single.toLowerCase()}.</p>
                ) : canSetStart ? (
                  <>
                    <p className="text-muted">Moving from paper books you already use? Start where they end, so numbers do not repeat. Otherwise printing starts at {status.nextNumber}.</p>
                    <PadStartForm nextNumber={status.nextNumber} />
                  </>
                ) : status.recent.length > 0 ? (
                  <p className="text-muted">Numbers continue from the last printed {words.single.toLowerCase()}. The starting number can only be chosen before the first print.</p>
                ) : (
                  <p className="text-muted">Printing starts at {status.nextNumber}. The company owner can choose another starting number before the first print.</p>
                )}
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="After the load" />
              <CardBody className="text-sm text-muted">
                The driver fills in the {words.single.toLowerCase()} and has it signed at the delivery, then photographs it in the Taviron app, so the office sees the paper next to the {words.single.toLowerCase()} in Taviron.
              </CardBody>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
