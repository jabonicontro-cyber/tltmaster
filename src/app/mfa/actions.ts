"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { safeNextPath } from "@/lib/safe-redirect";
import { confirmPassword } from "@/server/reauth";
import { assertPermission } from "@/server/auth";
import { mfaState } from "@/server/mfa";
import { env } from "@/server/env";
import { toE164 } from "@/lib/phone";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// Two-step verification (20261120000900): Supabase Auth TOTP factors, and phone factors (codes by text message, B109)
// when the server allows them (MFA_SMS=on, after Phone MFA and an SMS provider are set up in Supabase). Platform
// administrators always use an authenticator app. Codes are checked by Supabase Auth; this file
// only orders the steps, records events and adds recovery codes and limits. Nothing here can raise a session to aal2
// without a valid authenticator code.

const CODE = /^\d{6}$/;
const LOCKED = "Too many wrong codes. Wait 15 minutes and try again, or use a recovery code.";

async function signedIn() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims?.sub) redirect("/login?next=/mfa");
  return { supabase, userId: String(data.claims.sub), email: String(data.claims.email ?? "") };
}

async function tooManyFailures(): Promise<boolean> {
  const s = await mfaState();
  return (s.policy?.recent_failures ?? 0) >= 5;
}

/** Start setting up an authenticator app: a QR code and the secret for manual entry. Nothing is active yet. */
export async function startEnrollment(): Promise<ActionResult<{ factorId: string; qr: string; secret: string }>> {
  const { supabase } = await signedIn();
  // An earlier unfinished setup is replaced (an unverified factor protects nothing).
  const { data: list } = await supabase.auth.mfa.listFactors();
  for (const f of list?.all ?? []) if (f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
  if ((list?.totp ?? []).length) return fail("An authenticator app is already set up for this account.");
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `Authenticator ${new Date().toISOString().slice(0, 10)}` });
  if (error || !data) return fail(error?.status === 422 ? "Two-step verification is not enabled on this server. Ask the platform owner." : "Could not start the setup. Try again.");
  return ok({ factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
}

/** Check a code from the app: completes setup (new factor) or verifies this session (existing factor). */
export async function verifyCode(formData: FormData): Promise<ActionResult<{ next: string; enrolled: boolean }>> {
  const { supabase } = await signedIn();
  const code = String(formData.get("code") ?? "").replace(/\s/g, "");
  if (!CODE.test(code)) return fail("Enter the 6-digit code.", { code: "Six digits." });
  if (await tooManyFailures()) return fail(LOCKED);
  const { data: list } = await supabase.auth.mfa.listFactors();
  const requested = String(formData.get("factorId") ?? "");
  const challengeId = String(formData.get("challengeId") ?? "");
  // A text-message code answers the challenge that sent it; an authenticator code is checked against a new one.
  const kind = challengeId ? "phone" : "totp";
  const factor = (list?.all ?? []).find((f) => f.factor_type === kind && (requested ? f.id === requested : f.status === "verified"));
  if (!factor) return fail(kind === "phone" ? "No phone is set up for text-message codes. Start again." : "No authenticator app is set up. Start the setup again.");
  const { error } = kind === "phone"
    ? await supabase.auth.mfa.verify({ factorId: factor.id, challengeId, code })
    : await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
  if (error) {
    await supabase.rpc("mfa_record_event", { p_event: "mfa.challenge_failed" });
    return fail(error.status === 429 ? LOCKED : kind === "phone" ? "That code did not work. Enter the newest code from the text, or send a new one." : "That code did not work. Check the time on your phone and enter the newest code.");
  }
  const enrolled = factor.status === "unverified";
  await supabase.rpc("mfa_record_event", { p_event: enrolled ? "mfa.enrolled" : "mfa.verified" });
  // After a new setup the page stays put to show the recovery codes once; the browser navigates on afterwards.
  if (!enrolled) revalidatePath("/", "layout");
  const next = safeNextPath(String(formData.get("next") ?? ""), "/command-center");
  return ok({ next, enrolled });
}

/** Whether this person may use text-message codes: the server allows them and they are not a platform administrator. */
async function smsAllowed(): Promise<boolean> {
  if (!env().MFA_SMS) return false;
  const state = await mfaState();
  return !state.policy?.platform;
}

/**
 * Start text-message verification: register the mobile number and text the first code. Supabase sends the text
 * and checks the code; nothing is active until the code is entered.
 */
export async function startPhoneEnrollment(formData: FormData): Promise<ActionResult<{ factorId: string; challengeId: string; phone: string }>> {
  const { supabase } = await signedIn();
  if (!(await smsAllowed())) return fail("Text-message codes are not available. Use an authenticator app.");
  const phone = toE164(String(formData.get("phone") ?? ""));
  if (!phone) return fail("Enter your mobile number, for example (555) 555-0123.", { phone: "Mobile number." });
  if (await tooManyFailures()) return fail(LOCKED);
  const { data: list } = await supabase.auth.mfa.listFactors();
  for (const f of list?.all ?? []) if (f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
  if ((list?.all ?? []).some((f) => f.status === "verified")) return fail("Two-step verification is already set up for this account.");
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "phone", phone, friendlyName: `Phone ${phone.slice(-4)}` });
  if (error || !data) return fail(error?.status === 422 ? "Text-message codes are not turned on for this server. Use an authenticator app." : "Could not start the setup. Try again.");
  const challenge = await supabase.auth.mfa.challenge({ factorId: data.id });
  if (challenge.error || !challenge.data) return fail(challenge.error?.status === 429 ? "Too many texts. Wait a few minutes and try again." : "The text could not be sent. Check the number and try again.");
  return ok({ factorId: data.id, challengeId: challenge.data.id, phone: `•••${phone.slice(-4)}` });
}

/** Text a new code to the phone already set up (sign-in) or being set up (resend). */
export async function sendPhoneCode(formData: FormData): Promise<ActionResult<{ factorId: string; challengeId: string }>> {
  const { supabase } = await signedIn();
  if (!env().MFA_SMS) return fail("Text-message codes are not available. Use your authenticator app.");
  if (await tooManyFailures()) return fail(LOCKED);
  const { data: list } = await supabase.auth.mfa.listFactors();
  const requested = String(formData.get("factorId") ?? "");
  const factor = (list?.all ?? []).find((f) => f.factor_type === "phone" && (requested ? f.id === requested : f.status === "verified"));
  if (!factor) return fail("No phone is set up for text-message codes.");
  const { data, error } = await supabase.auth.mfa.challenge({ factorId: factor.id });
  if (error || !data) return fail(error?.status === 429 ? "Too many texts. Wait a few minutes and try again." : "The text could not be sent. Try again.");
  return ok({ factorId: factor.id, challengeId: data.id }, "Code sent by text message.");
}

/** New recovery codes (all earlier ones stop working). Needs a verified second factor in this session. */
export async function generateRecoveryCodes(): Promise<ActionResult<{ codes: string[] }>> {
  const { supabase } = await signedIn();
  const { data, error } = await supabase.rpc("mfa_recovery_generate");
  if (error) return fail(error.code === "42501" ? "Verify with your authenticator app first." : "Recovery codes are not available on this server yet.");
  return ok({ codes: data as string[] }, "New recovery codes created. Earlier codes no longer work.");
}

/**
 * "I saved my recovery codes" (20261120018000): recorded by the database for this person, for the newest set. Required
 * before anything opens for someone with money access (owner 2026-11-10); recorded for everyone who confirms.
 */
export async function confirmRecoveryCodes(): Promise<ActionResult> {
  const { supabase } = await signedIn();
  const { error } = await supabase.rpc("mfa_recovery_confirm");
  // Before 20261120018000 nothing records it and nothing waits for it.
  if (error && ["PGRST202", "42883"].includes(error.code ?? "")) return ok(undefined);
  if (error) return fail(error.code === "42501" ? "Verify with your authenticator app first." : error.code === "P0001" ? "Create recovery codes first." : "Could not save that. Try again.");
  revalidatePath("/", "layout");
  return ok(undefined, "Recovery codes saved.");
}

/**
 * Lost the phone: a one-time recovery code (with the password already entered at sign-in) removes the authenticator
 * so a new one can be set up right away. The code is checked and used up by the database; factors are removed with
 * the Auth admin API. A password reset alone never does this.
 */
export async function redeemRecoveryCode(formData: FormData): Promise<ActionResult> {
  const { supabase, userId } = await signedIn();
  const { data, error } = await supabase.rpc("mfa_recovery_redeem", { p_code: String(formData.get("code") ?? "") });
  if (error) return fail(error.code === "54000" ? error.message : "Recovery codes are not available on this server yet.");
  if (data !== true) return fail("That recovery code is not valid or was already used.");
  if (!adminAvailable()) return fail("The code was accepted but the authenticator could not be reset on this server. Contact the platform owner.");
  const admin = createAdminClient();
  const { data: factors } = await admin.auth.admin.mfa.listFactors({ userId });
  for (const f of factors?.factors ?? []) await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId });
  await supabase.rpc("mfa_record_event", { p_event: "mfa.removed" });
  // The current session token still names the removed factor; a fresh one is needed.
  await supabase.auth.refreshSession();
  redirect("/mfa?reset=1");
}

/**
 * Turn two-step verification off for my account: needs this session at aal2 and the password again, and is refused
 * while a policy requires it.
 */
export async function removeAuthenticator(formData: FormData): Promise<ActionResult> {
  const { supabase, email } = await signedIn();
  const state = await mfaState();
  if (state.required) return fail(state.reason ?? "Two-step verification is required for your account.");
  if (state.aal !== "aal2") return fail("Verify with your authenticator app first.");
  if (!(await confirmPassword(email, String(formData.get("password") ?? "")))) return fail("The password is not correct.", { password: "Not correct." });
  // The database allows removing a verified factor only with a short permit for it (20261120025900).
  const permit = await supabase.rpc("mfa_remove_permit");
  if (permit.error && !["PGRST202", "42883"].includes(permit.error.code ?? "")) return fail(permit.error.code === "42501" ? permit.error.message : "Could not remove the authenticator. Try again.");
  const { data: list } = await supabase.auth.mfa.listFactors();
  for (const f of list?.all ?? []) {
    const { error } = await supabase.auth.mfa.unenroll({ factorId: f.id });
    if (error) return fail("Could not remove the authenticator. Try again.");
  }
  await supabase.rpc("mfa_record_event", { p_event: "mfa.removed" });
  await supabase.auth.refreshSession();
  revalidatePath("/profile");
  return ok(undefined, "Two-step verification is off for your account.");
}

/** Company policy: everyone in this company must use two-step verification (settings.manage; checked again in the database). */
export async function setCompanyMfaPolicy(formData: FormData): Promise<ActionResult> {
  await assertPermission("settings.manage");
  const { supabase } = await signedIn();
  const { error } = await supabase.rpc("set_company_mfa_policy", { p_required: formData.get("required") === "on" });
  if (error) return fail(error.code === "42501" ? error.message : "Could not save the policy.");
  revalidatePath("/settings");
  return ok(undefined, "Saved.");
}

/**
 * Move to a new phone, step 1 (MFA2, owner 2026-11-28): the password again and a code from the current authenticator
 * (checked in this session) or an unused recovery code. Then a new authenticator is prepared (QR and key) and tied to
 * this move in the database (mfa_move_begin checks the fresh proof again). The old phone keeps working until the new
 * one is verified in step 2. Wrong attempts count towards the same limit as wrong codes.
 */
export async function startPhoneMove(formData: FormData): Promise<ActionResult<{ factorId: string; qr: string; secret: string }>> {
  const { supabase, email } = await signedIn();
  const state = await mfaState();
  if (state.aal !== "aal2") return fail("Verify with your authenticator app first.");
  if (await tooManyFailures()) return fail(LOCKED);
  const method = formData.get("method") === "recovery" ? "recovery" : "code";
  const proof = String(formData.get("proof") ?? "").replace(/\s/g, "");
  const { data: list } = await supabase.auth.mfa.listFactors();
  const current = (list?.totp ?? []).find((f) => f.status === "verified");
  if (!current && method === "code") return fail("Use a recovery code: this account does not use an authenticator app.");
  if (method === "code" && !CODE.test(proof)) return fail("Enter the 6-digit code from your current phone.", { proof: "Six digits." });
  if (!(await confirmPassword(email, String(formData.get("password") ?? "")))) {
    await supabase.rpc("mfa_record_event", { p_event: "mfa.move_failed" });
    return fail("The password is not correct.", { password: "Not correct." });
  }
  if (method === "code" && current) {
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: current.id, code: proof });
    if (error) {
      await supabase.rpc("mfa_record_event", { p_event: "mfa.move_failed" });
      return fail(error.status === 429 ? LOCKED : "That code did not work. Enter the newest code from your current phone.", { proof: "Not correct." });
    }
  } else {
    const { data, error } = await supabase.rpc("mfa_recovery_redeem", { p_code: proof });
    if (error) return fail(error.code === "54000" ? error.message : "Recovery codes are not available on this server yet.");
    if (data !== true) return fail("That recovery code is not valid or was already used.", { proof: "Not valid." });
  }
  for (const f of list?.all ?? []) if (f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `Authenticator (new phone) ${new Date().toISOString().slice(0, 16)}` });
  if (error || !data) return fail("Could not start the new phone setup. Try again.");
  const begun = await supabase.rpc("mfa_move_begin", { p_factor: data.id });
  if (begun.error) {
    await supabase.auth.mfa.unenroll({ factorId: data.id });
    return fail(["PGRST202", "42883"].includes(begun.error.code ?? "") ? "Moving to a new phone is not available on this server yet." : begun.error.message);
  }
  return ok({ factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
}

/**
 * Move to a new phone, step 2: the code from the new phone. Only after it is verified are the old authenticators
 * removed, so the account always has a verified one. Recovery codes stay valid.
 */
export async function finishPhoneMove(formData: FormData): Promise<ActionResult> {
  const { supabase, userId } = await signedIn();
  if (await tooManyFailures()) return fail(LOCKED);
  const code = String(formData.get("code") ?? "").replace(/\s/g, "");
  if (!CODE.test(code)) return fail("Enter the 6-digit code from the new phone.", { code: "Six digits." });
  const factorId = String(formData.get("factorId") ?? "");
  const { data: list } = await supabase.auth.mfa.listFactors();
  const factor = (list?.all ?? []).find((f) => f.id === factorId && f.factor_type === "totp" && f.status === "unverified");
  if (!factor) return fail("Start moving to a new phone again.");
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) {
    await supabase.rpc("mfa_record_event", { p_event: "mfa.challenge_failed" });
    return fail(error.status === 429 ? LOCKED : "That code did not work. Check the time on the new phone and enter the newest code.", { code: "Not correct." });
  }
  const old = await supabase.rpc("mfa_move_finish", { p_factor: factorId });
  if (old.error) return fail(old.error.message);
  for (const id of (old.data as string[] | null) ?? []) {
    const del = adminAvailable()
      ? await createAdminClient().auth.admin.mfa.deleteFactor({ id, userId })
      : await supabase.auth.mfa.unenroll({ factorId: id });
    if (del.error) return fail("The new phone works, but the old one could not be removed yet. Try again from My profile.");
  }
  const done = await supabase.rpc("mfa_move_complete", { p_factor: factorId });
  if (done.error) return fail(done.error.message);
  await supabase.auth.refreshSession();
  revalidatePath("/profile");
  return ok(undefined, "Your new phone is set up. The old phone no longer works. Your recovery codes still work.");
}
