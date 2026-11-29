"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { parseSchedule, reminderEmail, reminderIdempotencyKey } from "@/lib/billing/reminders";
import { assertPermission } from "@/server/auth";
import { getInvoice } from "@/server/data/invoices";
import { deliveryProof, withProof } from "@/server/deliveries";
import { getEmailMode, type EmailMode } from "@/server/email/provider";
import { env } from "@/server/env";
import { dbErrorMessage } from "@/server/errors";
import { invoicePayLink } from "@/server/invoices/pay-link";
import { createClient } from "@/server/supabase/server";

// Payment reminders (CASH1, migration 20261120026700). Only a person sends: each button press sends the reminders it
// names, nothing else, and nothing is scheduled. For each reminder the database checks billing.manage, that the draft is
// still due at that step, the "Don't remind" list and the recipients (the customer's billing contacts, chosen by the
// database) right before the send, and holds the step so it cannot go twice. A demo company never sends (a labelled
// simulated send is recorded); without email set up nothing is sent (recorded as a preview); test mode sends to the test
// inbox only. A real send is recorded only with the server's proof that the email service took it.

const PAGE = "/billing/cash";
const MAX_PER_PRESS = 50;
const uuid = z.uuid();
const back = (params: Record<string, string | number>) =>
  redirect(`${PAGE}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v).slice(0, 300)]))}#reminders`);

async function manage() {
  try {
    return await assertPermission("billing.manage");
  } catch {
    return back({ error: "You do not have permission to send payment reminders." });
  }
}

/** "invoice:stage" values from the form (each draft's own hidden input). */
function drafts(formData: FormData): Array<{ invoice: string; stage: number }> {
  const out: Array<{ invoice: string; stage: number }> = [];
  for (const v of formData.getAll("draft").map(String)) {
    const [invoice, stage] = v.split(":");
    if (!uuid.safeParse(invoice).success || !/^-?\d{1,3}$/.test(stage ?? "")) continue;
    if (!out.some((d) => d.invoice === invoice)) out.push({ invoice, stage: Number(stage) });
  }
  return out;
}

export async function sendReminders(formData: FormData) {
  const access = await manage();
  const list = drafts(formData);
  if (!list.length) back({ error: "Choose a reminder to send." });
  if (list.length > MAX_PER_PRESS) back({ error: `Send at most ${MAX_PER_PRESS} reminders at a time.` });
  const mode: EmailMode | { mode: "demo" } = access.isDemo ? { mode: "demo" } : getEmailMode();
  const supabase = await createClient();
  const done = { sent: 0, test: 0, preview: 0, demo: 0, failed: 0 };
  const problems: string[] = [];
  let companyName: string | null = null;

  for (const d of list) {
    const begun = await supabase.rpc("payment_reminder_begin", { p_invoice: d.invoice, p_stage: d.stage, p_mode: mode.mode });
    if (begun.error) {
      done.failed++;
      problems.push(dbErrorMessage(begun.error));
      continue;
    }
    const b = begun.data as { id: string; status: string; to: string[]; balance_cents: number; days_from_due: number };
    if (b.status === "demo_simulated") { done.demo++; continue; }
    if (b.status === "preview") { done.preview++; continue; }
    if (mode.mode !== "live" && mode.mode !== "test") continue; // not reached: begin only holds a send in live or test mode

    // The email, built from the invoice as it is now (the same text the page shows).
    const inv = await getInvoice(d.invoice).catch(() => null);
    if (!inv) {
      await supabase.rpc("payment_reminder_finish", { p_reminder: b.id, p_ok: false, p_message_id: "", p_error: "The invoice could not be read." });
      done.failed++;
      problems.push("An invoice could not be read, so its reminder was not sent.");
      continue;
    }
    if (companyName === null) {
      const { data } = await supabase.from("company_settings").select("company_name").maybeSingle();
      // The name the app shows for the company, as on invoices and printed tickets (src/server/data/company-name.ts).
      companyName = access.companyName?.trim() || (data as { company_name?: string } | null)?.company_name || "Our company";
    }
    const email = reminderEmail({
      invoiceNumber: inv.number, orderNumber: inv.order_number, customerPo: inv.customer_po, customerName: inv.bill_to?.name ?? inv.customer_name,
      issueDate: inv.issue_date, dueDate: inv.due_date ?? "", totalCents: inv.total_cents, balanceCents: Number(b.balance_cents),
      daysFromDue: Number(b.days_from_due), companyName: inv.issued_by_entity?.name || companyName, payLink: await invoicePayLink(inv.id),
    });
    const testing = mode.mode === "test";
    const result = await mode.provider.send(
      {
        to: testing ? [mode.testRecipient] : b.to,
        cc: [],
        replyTo: env().EMAIL_REPLY_TO,
        subject: testing ? `[TEST] ${email.subject}` : email.subject,
        text: testing ? `TEST MODE. Intended for: ${b.to.join(", ")}\n\n${email.text}` : email.text,
        attachments: [],
      },
      // One key per invoice, step and mode (not per record): a send whose recording failed and is tried again is not emailed twice.
      { idempotencyKey: reminderIdempotencyKey(d.invoice, d.stage, mode.mode) },
    );
    if (!result.ok) {
      await supabase.rpc("payment_reminder_finish", { p_reminder: b.id, p_ok: false, p_message_id: "", p_error: result.error });
      done.failed++;
      problems.push(`Invoice ${inv.number ?? ""}: the email was not sent (${result.error}).`);
      continue;
    }
    const proof = await deliveryProof(access.companyId!, "reminder.sent", b.id);
    const finished = await withProof(supabase.rpc("payment_reminder_finish", { p_reminder: b.id, p_ok: true, p_message_id: result.providerMessageId ?? "", p_error: "" }), proof);
    if (finished.error) {
      done.failed++;
      problems.push(`Invoice ${inv.number ?? ""}: the email WAS sent, but it could not be recorded. Do not send it again. (${dbErrorMessage(finished.error)})`);
      continue;
    }
    if (testing) done.test++;
    else done.sent++;
  }

  revalidatePath(PAGE);
  revalidatePath("/command-center");
  const params: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(done)) if (v) params[k] = v;
  if (problems.length) params.error = problems.slice(0, 3).join(" ");
  back(Object.keys(params).length ? params : { error: "Nothing was sent." });
}

/** Put a customer on "Don't remind", or take them off it. */
export async function setDontRemind(formData: FormData) {
  await manage();
  const customer = uuid.safeParse(formData.get("customer"));
  if (!customer.success) back({ error: "Customer not found." });
  const on = formData.get("dont_remind") === "1";
  const { error } = await (await createClient()).rpc("payment_reminder_set_customer", {
    p_customer: customer.data, p_dont_remind: on, p_note: String(formData.get("note") ?? "").trim().slice(0, 200),
  });
  if (error) back({ error: dbErrorMessage(error) });
  revalidatePath(PAGE);
  revalidatePath("/command-center");
  back({ saved: on ? "dont_remind" : "remind_again" });
}

/**
 * The reminder schedule (Settings → Invoicing): days before the due date and days late, as the person types them
 * ("3" and "7, 15, 30"). Both empty turns reminder drafts off.
 */
export async function saveReminderSchedule(formData: FormData) {
  const to = "/settings?tab=invoicing";
  try {
    await assertPermission("billing.manage");
  } catch {
    redirect(`${to}&error=${encodeURIComponent("You do not have permission to change payment reminders.")}`);
  }
  const before = parseSchedule(String(formData.get("before") ?? ""));
  const after = parseSchedule(String(formData.get("after") ?? ""));
  if (!before || !after || before.some((d) => d < 0 || d > 30) || after.some((d) => d < 0 || d > 120)) {
    redirect(`${to}&error=${encodeURIComponent("Days before the due date are 0 to 30 and days after it 0 to 120, separated by commas.")}`);
  }
  const schedule = [...before!.map((d) => -d), ...after!].sort((a, b) => a - b);
  const { error } = await (await createClient()).rpc("payment_reminder_save_schedule", { p_schedule: [...new Set(schedule)] });
  if (error) redirect(`${to}&error=${encodeURIComponent(dbErrorMessage(error))}`);
  revalidatePath("/settings");
  revalidatePath(PAGE);
  revalidatePath("/command-center");
  redirect(`${to}&saved=reminders`);
}
