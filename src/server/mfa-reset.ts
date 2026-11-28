import "server-only";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { renderEmailHtml } from "@/lib/email/html";
import { resetEmail, resetOutcomeMessage, type EmailStatus, type ResetBy, type ResetOutcome } from "@/lib/mfa-reset";
import type { Access } from "@/lib/permissions";
import { isUsernameEmail } from "@/lib/usernames";
import { getEmailMode } from "@/server/email/provider";
import { env } from "@/server/env";
import { dbErrorMessage } from "@/server/errors";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// Two-step reset (MFA2, migration 20261120025900). The database checks who may reset whom and records it
// (mfa_reset_member_begin, platform_mfa_reset_begin); only then are the person's factors removed here with the Auth
// admin API, the person is emailed where app email is configured (never from a demo), and mfa_reset_finish ends their
// sessions, removes their lost recovery codes and leaves an in-app notice. No code, secret or password is logged.

const MISSING = new Set(["PGRST202", "42883"]);
export const RESET_NOT_INSTALLED = "Resetting two-step verification needs a database update that is not installed yet. Nothing was changed.";

interface Begun { reset: string; name: string; email: string | null; company: string | null; demo: boolean }

async function sendEmail(b: Begun, by: ResetBy, actorName: string): Promise<{ status: EmailStatus; note: string }> {
  if (b.demo) return { status: "not_sent", note: "Demo companies never send email." };
  if (!b.email || isUsernameEmail(b.email)) return { status: "not_sent", note: "This sign-in has no email address." };
  const mode = getEmailMode();
  if (mode.mode === "preview") return { status: "not_sent", note: "Email sending is not set up on this server." };
  const testing = mode.mode === "test";
  const m = resetEmail({ personName: b.name, companyName: b.company ?? "your company", by, actorName, loginUrl: `${env().APP_BASE_URL}/login` });
  const result = await mode.provider.send(
    {
      to: testing ? [mode.testRecipient] : [b.email], cc: [], replyTo: env().EMAIL_REPLY_TO,
      subject: testing ? `[TEST] ${m.subject}` : m.subject,
      text: `${testing ? `TEST MODE. Intended for: ${b.email}\n\n` : ""}${m.paragraphs.join("\n\n")}\n\n${m.action.url}`,
      html: renderEmailHtml({ preheader: m.subject, heading: m.subject, paragraphs: m.paragraphs, action: m.action, footer: "Taviron sends this to keep your sign-in safe." }),
      attachments: [],
    },
    { idempotencyKey: `mfa-reset-${b.reset}` },
  );
  if (!result.ok) return { status: "not_sent", note: "The email could not be sent." };
  return { status: testing ? "test" : "sent", note: "" };
}

/** After a begin: remove the factors, email, finish. A failure is recorded as such and nothing is reported as done. */
async function complete(userId: string, b: Begun, by: ResetBy, actorName: string): Promise<ActionResult<ResetOutcome>> {
  const supabase = await createClient();
  const finishFailed = async (removed: number, message: string) => {
    await supabase.rpc("mfa_reset_finish", { p_reset: b.reset, p_ok: false, p_removed: removed, p_email_status: "not_sent", p_email_note: "" });
    return fail(message);
  };
  if (!adminAvailable()) return finishFailed(0, "Resetting two-step verification needs SUPABASE_SERVICE_ROLE_KEY on the server. Nothing was changed.");
  const admin = createAdminClient();
  const { data: factors, error } = await admin.auth.admin.mfa.listFactors({ userId });
  if (error) return finishFailed(0, "Their two-step verification could not be read. Nothing was changed; try again.");
  let removed = 0;
  for (const f of factors?.factors ?? []) {
    const del = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId });
    if (del.error) return finishFailed(removed, removed ? "Only part of it was removed. Try again to finish." : "It could not be reset. Nothing was changed; try again.");
    removed++;
  }
  const email = await sendEmail(b, by, actorName);
  const fin = await supabase.rpc("mfa_reset_finish", { p_reset: b.reset, p_ok: true, p_removed: removed, p_email_status: email.status, p_email_note: email.note });
  if (fin.error) {
    console.warn("Two-step reset finished in Auth but not recorded", { code: fin.error.code });
    return fail("Their authenticator was removed, but the rest could not be recorded. Check the history and try again.");
  }
  const outcome: ResetOutcome = { name: b.name, emailed: email.status, emailNote: email.note, signedOut: Boolean((fin.data as { signed_out?: boolean } | null)?.signed_out) };
  return ok(outcome, resetOutcomeMessage(outcome));
}

/**
 * An owner resets a person in their company. Call only after the owner entered their password and authenticator
 * code again (confirmPasswordAndCode); the database checks that too (private.require_fresh_reauth), with the owner
 * rule, the same company and every refusal. Never in a role preview or a support visit (those become requests first).
 */
export async function resetMemberAfterReauth(access: Access, userId: string): Promise<ActionResult<ResetOutcome>> {
  if (access.preview) return fail("Not available in a role preview. Previews only show what a role sees.");
  if (access.support) return fail("Taviron support cannot reset two-step verification. Ask an owner of the company.");
  if (access.role !== "owner") return fail("Only an owner can reset two-step verification.");
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("mfa_reset_member_begin", { p_user: userId });
  if (error) return fail(MISSING.has(error.code ?? "") ? RESET_NOT_INSTALLED : dbErrorMessage(error));
  return complete(userId, data as Begun, "owner", access.fullName || "An owner");
}

/** A Taviron Admin resets a company's owner (after the password and code again; the database checks the level). */
export async function resetOwnerByPlatform(companyId: string, userId: string, note: string): Promise<ActionResult<ResetOutcome>> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_mfa_reset_begin", { p_company: companyId, p_user: userId, p_note: note });
  if (error) return fail(MISSING.has(error.code ?? "") ? RESET_NOT_INSTALLED : dbErrorMessage(error));
  return complete(userId, data as Begun, "taviron", "Taviron");
}

export interface ResetCheck { allowed: boolean; reason: string | null; set_up: boolean }

/** For the owner's screen: may this person be reset? Null before the update is installed or when unreadable. */
export async function resetCheck(userId: string): Promise<ResetCheck | null> {
  const { data, error } = await (await createClient()).rpc("mfa_reset_member_check", { p_user: userId });
  return error ? null : (data as ResetCheck);
}
