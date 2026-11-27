"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { fail, type ActionResult } from "@/lib/action-result";
import { confirmWordOk, refusalText } from "@/lib/account-deletion";
import { SHARED_DEVICE_COOKIE } from "@/lib/shared-device";
import { closeOwnSignIn, myDeletionState } from "@/server/account-deletion";
import { getAccess } from "@/server/auth";
import { dbErrorMessage } from "@/server/errors";
import { platformStaffLevel } from "@/server/platform";
import { confirmPassword } from "@/server/reauth";
import { adminAvailable } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";

// "Delete my account" (APP1, migration 20261120024900). Everything is checked again here and once more in the
// database, which acts only on auth.uid(): no person or company id comes from the form.

const NOT_READY = "Deleting an account is not available on this server yet. Ask the Taviron team.";
const CLOSE_FAILED =
  "Your details are erased and your company access has ended, but closing your sign-in did not finish. Press Finish Deleting My Account to try again.";

export async function deleteMyAccount(formData: FormData): Promise<ActionResult> {
  const access = await getAccess();
  if (!access) return fail("Sign in first.");
  // A support visit is not the person's own account; a demo sign-in belongs to Taviron (DEMO_TENANTS §2).
  if (access.support) return fail(refusalText("support_visit").body);
  if (access.isDemo) return fail(refusalText("demo").title + ".");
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

  const password = String(formData.get("password") ?? "");
  if (password) {
    const { data } = await supabase.auth.getUser();
    const email = data.user?.email ?? "";
    if (!(await confirmPassword(email, password))) return fail("That password is not correct. Nothing was deleted.", { password: "Not correct." });
  } else if (!state.signedInRecently) {
    return fail("Enter your password to confirm it is you.", {
      password: "Enter your password. If you sign in without one (QR code, face or fingerprint), sign out, sign in again, and delete within 5 minutes.",
    });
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
