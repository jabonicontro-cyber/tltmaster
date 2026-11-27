"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { fail, type ActionResult } from "@/lib/action-result";
import { confirmWordOk, refusalText } from "@/lib/account-deletion";
import { SHARED_DEVICE_COOKIE } from "@/lib/shared-device";
import { closeOwnSignIn, deletionConfirm, myDeletionState } from "@/server/account-deletion";
import { getAccess } from "@/server/auth";
import { dbErrorMessage } from "@/server/errors";
import { mfaState } from "@/server/mfa";
import { platformStaffLevel } from "@/server/platform";
import { SIGNIN_LIMIT_MESSAGE, recordSignInFailure, signInAllowed } from "@/server/signin-limit";
import { adminAvailable } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// "Delete my account" (APP1, migration 20261120024900). Everything is checked again here and once more in the
// database, which acts only on auth.uid(): no person or company id comes from the form.

const CODE = /^\d{6}$/;
const CODE_LOCKED = "Too many wrong codes. Wait 15 minutes and try again, or use a recovery code.";
const SIGN_IN_AGAIN =
  "Sign out, sign in again, and delete your account within 5 minutes. This confirms it is you on this phone or computer.";
const NOT_READY = "Deleting an account is not available on this server yet. Ask the Taviron team.";
const CLOSE_FAILED =
  "Your details are erased and your company access has ended, but closing your sign-in did not finish. Press Finish Deleting My Account to try again.";

export async function deleteMyAccount(formData: FormData): Promise<ActionResult> {
  const access = await getAccess();
  if (!access) return fail("Sign in first.");
  // A support visit is not the person's own account. A role preview (demo companies only, a cookie on this server, so
  // the database cannot see it) is refused here; working inside a demo while also having a real company is refused by
  // the database; a sign-in with only demos may delete itself (owner decision 15, DEMO_TENANTS §2).
  if (access.support) return fail(refusalText("support_visit").body);
  if (access.preview) {
    const r = refusalText("preview");
    return fail(`${r.title}. ${r.body}`);
  }
  if (await platformStaffLevel()) return fail(refusalText("platform_team").body);
  if (!confirmWordOk(formData.get("confirm"))) return fail("Type DELETE to confirm.", { confirm: "Type the word DELETE." });
  if (!adminAvailable()) return fail(NOT_READY);

  const supabase = await createClient();
  const state = await myDeletionState(supabase);
  if (state.state === "unavailable") return fail(NOT_READY);
  if (state.state === "deleted") return finishAccountDeletion();
  if (state.refusal) {
    const r = refusalText(state.refusal, state.companies);
    return fail(`${r.title}. ${r.body}`);
  }
  if (state.needsTwoStep) return fail("Verify with your authenticator app first, then try again.");

  // Confirm it is the person, in THIS session (security review L1): the database checks this session's own sign-in
  // methods, never a sign-in somewhere else. An authenticator code or the password is checked here against this
  // session, which refreshes it; anything else means signing in again.
  const password = String(formData.get("password") ?? "");
  const code = String(formData.get("code") ?? "").replace(/\s/g, "");
  const how = deletionConfirm(state);
  if (how === "code" && (code || !state.signedInRecently)) {
    if (!CODE.test(code)) return fail("Enter the 6-digit code from your authenticator app.", { code: "Six digits." });
    // The same limit as the two-step page (5 wrong codes in 15 minutes).
    if (((await mfaState()).policy?.recent_failures ?? 0) >= 5) return fail(CODE_LOCKED);
    const { data: list } = await supabase.auth.mfa.listFactors();
    const factor = (list?.totp ?? []).find((f) => f.status === "verified");
    if (!factor) return fail(SIGN_IN_AGAIN);
    const verified = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    if (verified.error) {
      await supabase.rpc("mfa_record_event", { p_event: "mfa.challenge_failed" });
      return fail(verified.error.status === 429 ? CODE_LOCKED : "That code did not work. Nothing was deleted. Enter the newest code from the app.", { code: "Not correct." });
    }
  } else if (how === "password" && (password || !state.signedInRecently)) {
    if (!password) return fail("Enter your password to confirm it is you.", { password: "Enter your password." });
    const { data } = await supabase.auth.getUser();
    const email = data.user?.email ?? "";
    // The same per-login limit as the sign-in page (the login hashed the same way: the account's sign-in email).
    if (!email || !(await signInAllowed(email))) return fail(SIGNIN_LIMIT_MESSAGE);
    // Signs THIS session in again with the password, so the database sees a fresh password in this session's token.
    // A wrong password leaves the session as it was.
    const again = await supabase.auth.signInWithPassword({ email, password });
    if (again.error || !again.data.session) {
      if (again.error?.status === 400 || again.error?.code === "invalid_credentials") await recordSignInFailure(email);
      return fail("That password is not correct. Nothing was deleted.", { password: "Not correct." });
    }
  } else if (!state.signedInRecently) {
    return fail(SIGN_IN_AGAIN);
  }

  const { error } = await supabase.rpc("delete_my_account", { p_confirm: "DELETE" });
  if (error) return fail(dbErrorMessage(error));
  if (!(await closeOwnSignIn(supabase, access.userId))) return fail(CLOSE_FAILED);
  (await cookies()).delete(SHARED_DEVICE_COOKIE);
  redirect("/account/deleted");
}

/** After a partial failure: the data part is done; close the sign-in again (safe to repeat). */
export async function finishAccountDeletion(): Promise<ActionResult> {
  const access = await getAccess();
  if (!access) return fail("Sign in first.");
  if (access.support) return fail(refusalText("support_visit").body);
  const supabase = await createClient();
  const state = await myDeletionState(supabase);
  if (state.state !== "deleted") return fail("Nothing to finish: this account is not deleted.");
  if (!(await closeOwnSignIn(supabase, access.userId))) return fail(CLOSE_FAILED);
  (await cookies()).delete(SHARED_DEVICE_COOKIE);
  redirect("/account/deleted");
}
