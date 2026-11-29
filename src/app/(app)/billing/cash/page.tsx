import Link from "next/link";
import { BellRing, CalendarClock, CircleDollarSign, Truck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { SubmitButton } from "@/components/ui/submit-button";
import { Input, Select } from "@/components/ui/form";
import { Table, TableWrap, Td, Th } from "@/components/ui/table";
import { EmptyState, Notice } from "@/components/ui/states";
import { cashProjection, habitLabel, type CashWeek, type ExpectedInvoice } from "@/lib/billing/cash-projection";
import { daysBetween } from "@/lib/billing/invoices";
import { reminderEmail, stageLabel } from "@/lib/billing/reminders";
import { formatDate, formatDateTime } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { can } from "@/lib/permissions";
import { requirePagePermission } from "@/server/auth";
import { draftReady, loadCash, recentReminders, reminderDrafts, reminderSettings, type ReminderDraft, type ReminderSent } from "@/server/data/cash";
import { getUserNames } from "@/server/data/quotes";
import { businessToday } from "@/server/data/settings";
import { emailStatusSummary } from "@/server/email/provider";
import { createClient } from "@/server/supabase/server";
import { sendReminders, setDontRemind } from "./actions";

export const metadata = { title: "Cash coming in" };

const SEND_LIMIT = 50;

type Search = { sent?: string; test?: string; preview?: string; demo?: string; failed?: string; error?: string; saved?: string };

/**
 * Cash coming in (CASH1, owner decisions 2026-11-28): what customers are expected to pay in the next 30 days, week by
 * week, from each open invoice's due date and the customer's own paying habit (an estimate, labelled), overdue totals by
 * customer, delivered work not invoiced yet, and the payment reminders the office reviews and sends. billing.view to see
 * it (the database checks it again); billing.manage to send reminders. Nothing is sent by itself.
 */
export default async function CashComingInPage({ searchParams }: { searchParams: Promise<Search> }) {
  const access = await requirePagePermission("billing.view");
  const sp = await searchParams;
  const canSend = can(access, "billing.manage");
  const header = (
    <PageHeader
      title="Cash coming in"
      description="What customers are expected to pay in the next 30 days, who is late, and the payment reminders ready to send. Expected amounts are estimates from due dates and each customer's own paying history."
      actions={<><ButtonLink href="/billing" variant="secondary" size="sm">Billing</ButtonLink><ButtonLink href="/billing/invoices" variant="secondary" size="sm">Invoices</ButtonLink></>}
    />
  );
  const [cash, drafts, settings, history, names, { timezone }, company, customers] = await Promise.all([
    loadCash(), reminderDrafts(), reminderSettings(), recentReminders(), getUserNames(), businessToday(),
    createClient().then((s) => s.from("company_settings").select("company_name").maybeSingle()),
    // Any customer can be put on "Don't remind" before a reminder is drafted for them (walkthrough 2026-11-29).
    canSend ? createClient().then((s) => s.from("customers").select("id, name").eq("active", true).order("name").limit(1000)) : Promise.resolve(null),
  ]);
  if (!cash || !drafts || !settings) {
    return <>{header}<Notice title="Not available yet">Cash coming in needs a database update that has not been installed yet.</Notice></>;
  }
  const today = cash.today;
  const projection = cashProjection(cash.open, cash.habits, today);
  const habits = new Map(cash.habits.map((h) => [h.customer_id, h]));
  const ready = drafts.filter(draftReady);
  // The name the app shows for the company, as on invoices and printed tickets (src/server/data/company-name.ts).
  const companyName = access.companyName?.trim() || (company.data as { company_name?: string } | null)?.company_name || "Your company";
  const notInvoicedCents = (cash.notInvoiced.handedOffCents ?? 0) + cash.notInvoiced.inReviewCents;
  const email = access.isDemo
    ? { mode: "demo" as const, description: "Demo company: reminders are simulated and labelled, never sent to anyone." }
    : emailStatusSummary();

  return (
    <>
      {header}
      {cash.issuer !== "taviron" && cash.openCount === 0 && (
        <div className="mb-5">
          <Notice title="Invoices are issued in QuickBooks">
            Expected cash and reminders come from invoices issued in Taviron, and your company issues its invoices in QuickBooks, so there are no due dates here to work from. Delivered work not invoiced yet is shown below.
          </Notice>
        </div>
      )}

      <div className="mb-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatTile icon={<CalendarClock />} tone="brand" label="Expected in the next 30 days" value={formatCents(projection.horizonCents)} muted={projection.horizonCents === 0}>
          Estimate: {projection.counts.habit} invoice{projection.counts.habit === 1 ? "" : "s"} by paying habit, {projection.counts.dueDate} by due date
        </StatTile>
        <StatTile icon={<CircleDollarSign />} tone={cash.overdueCents > 0 ? "amber" : "green"} label="Overdue" value={formatCents(cash.overdueCents)} muted={cash.overdueCents === 0}>
          {cash.overdueCount ? `On ${cash.overdueCount} invoice${cash.overdueCount === 1 ? "" : "s"}, from ${cash.overdueByCustomer.length} customer${cash.overdueByCustomer.length === 1 ? "" : "s"}` : "Nothing past due"}
        </StatTile>
        <StatTile icon={<Truck />} label="Delivered, not invoiced yet" value={formatCents(notInvoicedCents)} muted={notInvoicedCents === 0}>
          Not in the expected cash. {cash.notInvoiced.inReviewCount ? "Partly estimated (work still in billing review)" : "Handed off and waiting for an invoice"}
        </StatTile>
      </div>

      <Card className="mb-5">
        <CardHeader
          title={<span className="flex flex-wrap items-center gap-2">Next 30 days by week <Badge tone="amber">Estimate</Badge></span>}
          description={`From each open invoice's due date, moved by the customer's usual paying delay when they have at least ${cash.minHistory} invoices paid in the last year; otherwise the due date itself. Open a week to see each invoice and which was used.`}
        />
        {cash.openCount === 0 ? (
          <EmptyState title="No open invoices" description="Every issued invoice is paid. New invoices appear here once they are issued." className="py-8" />
        ) : (
          <TableWrap>
            <Table aria-label="Expected by week">
              <thead><tr><Th>Week</Th><Th align="right">Expected</Th><Th align="right">Invoices</Th><Th>How it was estimated</Th></tr></thead>
              <tbody>
                {projection.weeks.map((w) => <WeekRow key={w.index} week={w} today={today} />)}
                <tr>
                  <Td><span className="font-medium">Later than usual</span><span className="block text-xs text-muted">Overdue and past the customer&apos;s usual payment day: no date expected</span></Td>
                  <Td align="right" className="font-semibold">{formatCents(projection.late.cents)}</Td>
                  <Td align="right">{projection.late.invoices.length}</Td>
                  <Td><InvoiceList invoices={projection.late.invoices} today={today} /></Td>
                </tr>
                <tr>
                  <Td><span className="font-medium">After {formatDate(projection.horizonEnd)}</span></Td>
                  <Td align="right" className="font-semibold">{formatCents(projection.later.cents)}</Td>
                  <Td align="right">{projection.later.invoices.length}</Td>
                  <Td><InvoiceList invoices={projection.later.invoices} today={today} /></Td>
                </tr>
              </tbody>
            </Table>
          </TableWrap>
        )}
      </Card>

      <section id="reminders" aria-label="Payment reminders" className="mb-5 scroll-mt-24">
        <Card>
          <CardHeader
            title={<span className="flex flex-wrap items-center gap-2"><BellRing className="size-5 text-muted" aria-hidden />Payment reminders{ready.length ? <Badge tone="blue">{ready.length} ready</Badge> : null}</span>}
            description={
              <>
                Prepared for unpaid invoices {settings.schedule.length ? `(${settings.schedule.map(stageLabel).join(", ")})` : "(turned off)"}. Nothing is sent until you press Send.{" "}
                {canSend && <Link href="/settings?tab=invoicing" className="font-semibold text-brand-fg underline-offset-2 hover:underline">Change the days</Link>}
              </>
            }
            actions={canSend && ready.length ? (
              <form action={sendReminders}>
                {ready.slice(0, SEND_LIMIT).map((d) => <input key={d.invoice_id} type="hidden" name="draft" value={`${d.invoice_id}:${d.stage}`} />)}
                <SubmitButton pendingLabel="Sending…">{ready.length === 1 ? "Send 1 reminder" : ready.length > SEND_LIMIT ? `Send the first ${SEND_LIMIT}` : `Send all ${ready.length}`}</SubmitButton>
              </form>
            ) : undefined}
          />
          <div className="space-y-3 px-5 pb-4 sm:px-6">
            <SendResult sp={sp} />
            <p className="text-sm text-muted" data-testid="email-mode">{email.description}</p>
          </div>
          {drafts.length === 0 ? (
            <EmptyState title="No reminders to send" description={settings.schedule.length ? "Reminders appear here when an unpaid invoice reaches one of the reminder days." : "Reminder days are turned off in Settings → Invoicing."} className="py-8" />
          ) : (
            <ul className="divide-y divide-line border-t border-line" aria-label="Reminders">
              {drafts.map((d) => (
                <DraftRow key={d.invoice_id} d={d} canSend={canSend} preview={reminderEmail({
                  invoiceNumber: d.invoice_number, orderNumber: d.order_number, customerPo: d.customer_po, customerName: d.customer_name, issueDate: d.issue_date,
                  dueDate: d.due_date, totalCents: d.total_cents, balanceCents: d.balance_cents, daysFromDue: d.days_from_due, companyName, payLink: null,
                })} />
              ))}
            </ul>
          )}
        </Card>
      </section>

      <div className="mb-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="Overdue by customer" description="Still owed on invoices past their due date, with each customer's paying habit." />
          {cash.overdueByCustomer.length === 0 ? (
            <EmptyState title="Nothing overdue" description="No customer owes money past a due date." className="py-8" />
          ) : (
            <TableWrap>
              <Table aria-label="Overdue by customer">
                <thead><tr><Th>Customer</Th><Th align="right">Overdue</Th><Th align="right">Oldest</Th></tr></thead>
                <tbody>
                  {cash.overdueByCustomer.map((c) => {
                    const h = habits.get(c.customer_id);
                    return (
                      <tr key={c.customer_id}>
                        <Td>
                          <Link href={`/customers/${c.customer_id}`} className="font-medium hover:underline">{c.customer_name}</Link>
                          <span className="block text-xs text-muted">{habitLabel({ typicalDaysLate: h?.typical_days_late ?? null, paidCount: h?.paid_count ?? 0 }, cash.minHistory)}</span>
                        </Td>
                        <Td align="right" className="font-semibold">{formatCents(c.cents)}<span className="block text-xs font-normal text-muted">{c.count} invoice{c.count === 1 ? "" : "s"}</span></Td>
                        <Td align="right">{daysBetween(c.oldest_due, today)} days late</Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </TableWrap>
          )}
        </Card>

        <Card>
          <CardHeader title="Delivered, not invoiced yet" description="Work that is not on an issued invoice, so it is not in the expected cash above." />
          <dl className="grid grid-cols-1 gap-3 border-t border-line px-5 py-4 sm:grid-cols-2 sm:px-6">
            <div>
              <dt className="text-sm text-muted">Handed off, waiting for an invoice</dt>
              <dd className="text-lg font-semibold tabular">{cash.notInvoiced.handedOffCents === null ? "Invoiced in QuickBooks" : formatCents(cash.notInvoiced.handedOffCents)}</dd>
              {cash.notInvoiced.handedOffCount !== null && <dd className="text-xs text-muted">{cash.notInvoiced.handedOffCount} order{cash.notInvoiced.handedOffCount === 1 ? "" : "s"}, at the billed totals</dd>}
            </div>
            <div>
              <dt className="text-sm text-muted">Still in billing review <Badge tone="amber">Estimate</Badge></dt>
              <dd className="text-lg font-semibold tabular">{formatCents(cash.notInvoiced.inReviewCents)}</dd>
              <dd className="text-xs text-muted">
                {cash.notInvoiced.inReviewCount} order{cash.notInvoiced.inReviewCount === 1 ? "" : "s"}: delivered tickets at the order&apos;s rates, before percentage charges, discounts and tax
                {cash.notInvoiced.inReviewUnpriced ? `; ${cash.notInvoiced.inReviewUnpriced} without an amount (other units)` : ""}
              </dd>
            </div>
          </dl>
          {cash.notInvoiced.byCustomer.length > 0 && (
            <ul className="divide-y divide-line border-t border-line" aria-label="Not invoiced by customer">
              {cash.notInvoiced.byCustomer.slice(0, 12).map((c) => (
                <li key={c.customer_id} className="flex items-center gap-3 px-5 py-2.5 text-sm sm:px-6">
                  <Link href={`/customers/${c.customer_id}`} className="min-w-0 flex-1 truncate font-medium hover:underline">{c.customer_name}</Link>
                  <span className="text-muted">{c.orders} order{c.orders === 1 ? "" : "s"}</span>
                  <span className="w-28 text-right font-semibold tabular">{formatCents(c.handed_off_cents + c.in_review_cents)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="border-t border-line px-5 py-3 text-sm sm:px-6"><Link href="/billing" className="font-semibold text-brand-fg underline-offset-2 hover:underline">Open Billing to finish them</Link></div>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="Don't remind" description="Customers who never get a payment reminder. Their invoices still count in the figures above." />
          {canSend && (() => {
            const left = new Set(settings.dontRemind.map((c) => c.customer_id));
            const choices = ((customers?.data ?? []) as Array<{ id: string; name: string }>).filter((c) => !left.has(c.id));
            return choices.length ? (
              <form action={setDontRemind} className="flex flex-wrap items-end gap-2 border-t border-line px-5 py-3 sm:px-6" aria-label="Leave a customer out of reminders">
                <input type="hidden" name="dont_remind" value="1" />
                <label className="min-w-48 flex-1 text-sm">
                  <span className="mb-1 block font-semibold">Customer</span>
                  <Select name="customer" required defaultValue="">
                    <option value="" disabled>Choose a customer…</option>
                    {choices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                </label>
                <label className="min-w-48 flex-1 text-sm">
                  <span className="mb-1 block font-semibold">Why (optional)</span>
                  <Input name="note" maxLength={200} placeholder="e.g. Pays by contract; we call instead" />
                </label>
                <SubmitButton size="sm" variant="secondary">Don&apos;t remind</SubmitButton>
              </form>
            ) : null;
          })()}
          {settings.dontRemind.length === 0 ? (
            <p className="border-t border-line px-5 py-4 text-sm text-muted sm:px-6">Every customer can get reminders.{canSend ? " Choose a customer above to leave them out." : ""}</p>
          ) : (
            <ul className="divide-y divide-line border-t border-line" aria-label="Customers not reminded">
              {settings.dontRemind.map((c) => (
                <li key={c.customer_id} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-sm sm:px-6">
                  <span className="min-w-0 flex-1"><Link href={`/customers/${c.customer_id}`} className="font-medium hover:underline">{c.customer_name}</Link>{c.note && <span className="block text-xs text-muted">{c.note}</span>}</span>
                  {canSend && (
                    <form action={setDontRemind}>
                      <input type="hidden" name="customer" value={c.customer_id} />
                      <input type="hidden" name="dont_remind" value="0" />
                      <SubmitButton size="sm" variant="secondary">Remind again</SubmitButton>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader title="Reminders sent" description="Every reminder sent or tried: who, when, to which address, and what happened." />
          <SentList rows={history ?? []} names={names} timezone={timezone} />
        </Card>
      </div>
    </>
  );
}

function WeekRow({ week: w, today }: { week: CashWeek; today: string }) {
  return (
    <tr>
      <Td><span className="font-medium">{formatDate(w.start)}{w.end !== w.start ? ` to ${formatDate(w.end)}` : ""}</span></Td>
      <Td align="right" className="font-semibold">{formatCents(w.cents)}</Td>
      <Td align="right">{w.invoices.length}</Td>
      <Td>
        {w.invoices.length === 0 ? <span className="text-sm text-muted">Nothing expected</span> : (
          <>
            <span className="text-sm text-muted">
              {w.byHabitCents ? `${formatCents(w.byHabitCents)} by paying habit` : ""}{w.byHabitCents && w.byDueDateCents ? ", " : ""}{w.byDueDateCents ? `${formatCents(w.byDueDateCents)} by due date` : ""}
            </span>
            <InvoiceList invoices={w.invoices} today={today} />
          </>
        )}
      </Td>
    </tr>
  );
}

function InvoiceList({ invoices, today }: { invoices: ExpectedInvoice[]; today: string }) {
  if (!invoices.length) return <span className="text-sm text-muted">None</span>;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium text-brand-fg">See {invoices.length === 1 ? "the invoice" : `the ${invoices.length} invoices`}</summary>
      <ul className="mt-2 space-y-1.5">
        {invoices.map((i) => (
          <li key={i.id}>
            <Link href={`/billing/invoices/${i.id}`} className="font-medium hover:underline">{i.number ?? "Invoice"}</Link>{" "}
            <span className="text-muted">{i.customer_name} · {formatCents(i.balance_cents)} · due {formatDate(i.due_date)}{i.due_date < today ? ` (${daysBetween(i.due_date, today)} days late)` : ""}</span>
            <span className="block text-xs text-muted">
              {i.expected ? `Expected ${formatDate(i.expected)}. ` : ""}{habitLabel(i)}{i.dueSoonEarlyPayer ? ", so it is expected now" : ""}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function DraftRow({ d, canSend, preview }: { d: ReminderDraft; canSend: boolean; preview: { subject: string; text: string } }) {
  const ok = draftReady(d);
  return (
    <li className="px-5 py-3 sm:px-6" aria-label={`Reminder for ${d.invoice_number ?? "invoice"}`}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <Link href={`/billing/invoices/${d.invoice_id}`} className="font-semibold hover:underline">{d.invoice_number}</Link>
            <Link href={`/customers/${d.customer_id}`} className="text-muted hover:underline">{d.customer_name}</Link>
            <Badge tone={d.stage < 0 ? "blue" : "amber"}>{stageLabel(d.stage)}</Badge>
          </p>
          <p className="text-sm text-muted">
            {formatCents(d.balance_cents)} owed · due {formatDate(d.due_date)}
            {d.days_from_due > 0 ? ` (${d.days_from_due} days late)` : d.days_from_due < 0 ? ` (in ${-d.days_from_due} days)` : " (today)"}
          </p>
          {d.dont_remind ? (
            <p className="mt-1 text-sm text-muted">Not sent: this customer is on &ldquo;Don&apos;t remind&rdquo;.</p>
          ) : d.to_emails.length === 0 ? (
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              <Badge tone="critical-soft">No billing email</Badge>
              <Link href={`/customers/${d.customer_id}#contacts`} className="font-semibold text-brand-fg underline-offset-2 hover:underline">Add a billing contact with an email</Link>
            </p>
          ) : (
            <p className="mt-1 text-sm break-words">To {d.to_emails.join(", ")}</p>
          )}
          {d.last_sent_at && <p className="text-xs text-muted">Last reminder: {formatDate(d.last_sent_at.slice(0, 10))}{d.last_stage !== null ? ` (${stageLabel(d.last_stage)})` : ""}</p>}
          {!d.invoice_sent && <p className="text-xs text-muted">This invoice was never recorded as sent: the customer may not have it yet.</p>}
          <details className="mt-1.5 text-sm">
            <summary className="cursor-pointer font-medium text-brand-fg">See the email</summary>
            <div className="mt-2 rounded-lg border border-line bg-surface p-3">
              <p className="font-semibold">{preview.subject}</p>
              <pre className="mt-2 font-sans text-sm whitespace-pre-wrap text-ink">{preview.text}</pre>
            </div>
          </details>
        </div>
        {canSend && (
          <div className="flex flex-wrap items-center gap-2">
            {ok && (
              <form action={sendReminders}>
                <input type="hidden" name="draft" value={`${d.invoice_id}:${d.stage}`} />
                <SubmitButton size="sm" pendingLabel="Sending…">Send</SubmitButton>
              </form>
            )}
            {!d.dont_remind && (
              <form action={setDontRemind}>
                <input type="hidden" name="customer" value={d.customer_id} />
                <input type="hidden" name="dont_remind" value="1" />
                <SubmitButton size="sm" variant="ghost">Don&apos;t remind this customer</SubmitButton>
              </form>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

const STATUS: Record<ReminderSent["status"], { label: string; tone: "gray" | "blue" | "green" | "amber" | "critical-soft" }> = {
  sending: { label: "Sending", tone: "blue" },
  sent: { label: "Sent", tone: "green" },
  test_sent: { label: "Sent to the test inbox", tone: "amber" },
  preview: { label: "Not sent: email not set up", tone: "gray" },
  demo_simulated: { label: "Simulated (demo)", tone: "amber" },
  failed: { label: "Not sent", tone: "critical-soft" },
};

function SentList({ rows, names, timezone }: { rows: ReminderSent[]; names: Record<string, string>; timezone: string }) {
  if (!rows.length) return <p className="border-t border-line px-5 py-4 text-sm text-muted sm:px-6">No reminders sent yet.</p>;
  return (
    <ul className="divide-y divide-line border-t border-line" aria-label="Reminders sent">
      {rows.map((r) => (
        <li key={r.id} className="px-5 py-2.5 text-sm sm:px-6">
          <p className="flex flex-wrap items-center gap-2">
            <Link href={`/billing/invoices/${r.invoice_id}`} className="font-medium hover:underline">{r.invoice_number ?? "Invoice"}</Link>
            <span className="text-muted">{r.customer_name}</span>
            <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>
          </p>
          <p className="text-xs text-muted break-words">
            {formatDateTime(r.created_at, timezone)} · {names[r.sent_by] ?? "Former user"} · {stageLabel(r.stage)} · to {r.to_emails.join(", ")}
            {r.error ? ` · ${r.error}` : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

function SendResult({ sp }: { sp: Search }) {
  const n = (v?: string) => Number.parseInt(v ?? "", 10) || 0;
  const parts = [
    n(sp.sent) && `${n(sp.sent)} sent`,
    n(sp.test) && `${n(sp.test)} sent to the test inbox only (not to customers)`,
    n(sp.demo) && `${n(sp.demo)} simulated: demo company, nothing was sent`,
    n(sp.preview) && `${n(sp.preview)} not sent: email is not set up on this server`,
    n(sp.failed) && `${n(sp.failed)} not sent`,
  ].filter(Boolean) as string[];
  const saved = sp.saved === "dont_remind" ? "Saved: this customer will not get payment reminders." : sp.saved === "remind_again" ? "Saved: this customer can get payment reminders again." : null;
  if (!parts.length && !sp.error && !saved) return null;
  return (
    <div className="space-y-2" role="status">
      {saved && <Notice title="Saved">{saved}</Notice>}
      {parts.length > 0 && <Notice tone={n(sp.failed) ? "warning" : "info"} title="Reminders">{parts.join(". ")}.</Notice>}
      {sp.error && <Notice tone="warning" title={parts.length ? "Some were not sent" : "Not sent"}>{sp.error}</Notice>}
    </div>
  );
}
