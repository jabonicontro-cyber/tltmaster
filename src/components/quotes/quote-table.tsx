import Link from "next/link";
import { QuoteStatusBadge, SampleBadge } from "@/components/ui/badge";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatCents } from "@/lib/money";
import { formatDate, todayIn } from "@/lib/dates";
import { activityLabel, type QuoteActivity } from "@/lib/quotes/activity";
import { isPastExpiration } from "@/lib/quotes/status";
import type { QuoteListRow } from "@/server/data/types";
import { getSay } from "@/server/industry";
import { moduleIsOn } from "@/server/modules";
import { seesSalesTotals } from "@/server/data/sales-money";

/**
 * Quotes as a table. Rows sorted by activity (the Quotes list, WK1) carry it, and the table then shows a "Last activity"
 * column so the order explains itself.
 */
export async function QuoteTable({ rows, today, showCustomer = true, timezone }: { rows: Array<QuoteListRow & { activity?: QuoteActivity }>; today: string; showCustomer?: boolean; timezone?: string }) {
  // Quotes only (MOD1): with Orders switched off an accepted quote reads "Won".
  const won = !(await moduleIsOn("orders"));
  const say = await getSay();
  const showActivity = rows.some((r) => r.activity);
  // Quote totals only for billing or pricing access (SEC7).
  const showTotals = await seesSalesTotals();
  return (
    <TableWrap>
      <Table stack>
        <thead>
          <tr>
            <Th>Quote</Th>
            {showCustomer && <Th>Customer</Th>}
            <Th className="hidden md:table-cell">{say("Job site / project")}</Th>
            <Th>Expires</Th>
            {showActivity && <Th className="hidden lg:table-cell">Last activity</Th>}
            <Th>Status</Th>
            {showTotals && <Th align="right">Total</Th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((q) => {
            const overdue = isPastExpiration(q.status, q.valid_until, today);
            return (
              <Tr key={q.id}>
                <Td primary>
                  <Link href={`/quotes/${q.id}`} className="font-semibold text-ink tabular hover:text-brand-fg hover:underline">
                    {q.quote_number}
                  </Link>
                  <div className="mt-0.5 flex items-center gap-1.5 text-sm text-muted">
                    <span>
                      v{q.version_no} · {formatDate(q.quote_date)}
                    </span>
                    <SampleBadge show={q.is_sample} />
                  </div>
                </Td>
                {showCustomer && (
                  <Td label="Customer">
                    <Link href={`/customers/${q.customer_id}`} className="hover:underline">
                      {q.customer_name}
                    </Link>
                  </Td>
                )}
                <Td label={say("Job site / project")} className="hidden md:table-cell">
                  <div>{q.project_name || q.site_label || q.site_line1 || <span className="text-muted">–</span>}</div>
                  {q.site_city && <div className="text-sm text-muted">{q.site_city}</div>}
                </Td>
                <Td label="Expires" className={`whitespace-nowrap ${overdue ? "font-semibold text-amber-800" : ""}`}>
                  {formatDate(q.valid_until)}
                  {overdue && <div className="text-xs">Past expiration</div>}
                </Td>
                {showActivity && (
                  <Td label="Last activity" className="hidden whitespace-nowrap lg:table-cell">
                    {q.activity ? <><span className="text-ink">{activityLabel(q.activity, q.status)}</span> <span className="text-muted">{formatDate(todayIn(timezone, new Date(q.activity.at)))}</span></> : <span className="text-muted">–</span>}
                  </Td>
                )}
                <Td label="Status">
                  <QuoteStatusBadge status={q.status} won={won} />
                </Td>
                {showTotals && (
                  <Td align="right" label="Total" className="font-semibold whitespace-nowrap">
                    {q.total_cents !== null ? formatCents(q.total_cents) : "–"}
                  </Td>
                )}
              </Tr>
            );
          })}
        </tbody>
      </Table>
    </TableWrap>
  );
}
