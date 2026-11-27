import "server-only";
import { randomBytes } from "node:crypto";
import { deletedAccountEmail, type DeletionCompany, type DeletionRefusal } from "@/lib/account-deletion";
import { passkeysAvailable, removePasskeysFor } from "@/server/passkeys";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import type { createClient } from "@/server/supabase/server";

// "Delete my account" (APP1, migration 20261120024900). The database does the data part in one transaction
// (public.delete_my_account, own account only). This closes the sign-in afterwards with the Auth admin API, which is
// used here only for the person's own account, after the database recorded the deletion for auth.uid(). The Auth user
// is never hard-deleted: foreign keys from company records to auth.users would cascade or lose "by whom".

type Db = Awaited<ReturnType<typeof createClient>>;

/** A ban far beyond any working life (100 years), the same value as blocking an unused sign-in (accounts.ts). */
const BAN = "876000h";
const MISSING = new Set(["PGRST202", "42883"]);

export type DeletionState =
  | { state: "unavailable" }
  | { state: "deleted"; signInClosed: boolean }
  | {
      state: "active";
      refusal: DeletionRefusal | null;
      /** THIS session proved who it is in the last 5 minutes (private.account_session_fresh), not any sign-in anywhere. */
      signedInRecently: boolean;
      needsTwoStep: boolean;
      hasPassword: boolean;
      /** A verified authenticator app (totp): its code confirms it is the person. */
      hasAuthenticator: boolean;
      /** Any verified two-step method (an authenticator app, or text messages where the server allows them). */
      hasTwoStep: boolean;
      companies: DeletionCompany[];
    };

/** How the page asks the person to confirm it is them: an authenticator code, the password, or signing in again. */
export type DeletionConfirm = "code" | "password" | "signin";

export function deletionConfirm(state: { hasAuthenticator: boolean; hasTwoStep: boolean; hasPassword: boolean }): DeletionConfirm {
  if (state.hasAuthenticator) return "code";
  // Two-step by text message only: a password sign-in here would lose it, so the person signs in again instead.
  if (state.hasTwoStep) return "signin";
  return state.hasPassword ? "password" : "signin";
}

/** The caller's own state, from the database (never from the request). */
export async function myDeletionState(supabase: Db): Promise<DeletionState> {
  const { data, error } = await supabase.rpc("my_account_deletion");
  if (error) {
    if (!MISSING.has(error.code ?? "")) console.error("Account deletion state failed", { code: error.code });
    return { state: "unavailable" };
  }
  const r = data as {
    state: string; sign_in_closed?: boolean; refusal?: DeletionRefusal | null; signed_in_recently?: boolean; needs_two_step?: boolean;
    has_password?: boolean; has_authenticator?: boolean; has_two_step?: boolean; companies?: DeletionCompany[];
  };
  if (r.state === "deleted") return { state: "deleted", signInClosed: Boolean(r.sign_in_closed) };
  return {
    state: "active", refusal: r.refusal ?? null, signedInRecently: Boolean(r.signed_in_recently), needsTwoStep: Boolean(r.needs_two_step),
    hasPassword: Boolean(r.has_password), hasAuthenticator: Boolean(r.has_authenticator), hasTwoStep: Boolean(r.has_two_step), companies: r.companies ?? [],
  };
}

/**
 * Close the sign-in of the signed-in person whose data part is already done: authenticator factors and passkeys
 * removed, the email replaced by the placeholder (the address can sign up fresh later; Auth also updates the email
 * identity), a random password nobody knows, personal metadata cleared, a permanent ban, then the database confirms
 * from auth.users and every session is signed out. Safe to run again. Returns whether the database confirmed it.
 */
export async function closeOwnSignIn(supabase: Db, userId: string): Promise<boolean> {
  if (!adminAvailable()) return false;
  const admin = createAdminClient();
  const factors = await admin.auth.admin.mfa.listFactors({ userId });
  if (factors.error) return false;
  for (const f of factors.data?.factors ?? []) {
    const { error } = await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId });
    if (error) return false;
  }
  if (await passkeysAvailable()) {
    if ((await removePasskeysFor(userId)) === null) return false;
  }
  const current = await admin.auth.admin.getUserById(userId);
  if (current.error || !current.data.user) return false;
  const cleared = Object.fromEntries(Object.keys(current.data.user.user_metadata ?? {}).filter((k) => k !== "email_verified").map((k) => [k, null]));
  const updated = await admin.auth.admin.updateUserById(userId, {
    email: deletedAccountEmail(userId),
    email_confirm: true,
    password: `${randomBytes(32).toString("base64url")}aA1!`,
    user_metadata: cleared,
    ban_duration: BAN,
  });
  if (updated.error) {
    console.warn("Closing a deleted sign-in failed", { status: updated.error.status, code: updated.error.code });
    return false;
  }
  // The access token in this request still verifies until it expires, so the database can confirm and record it.
  const finished = await supabase.rpc("my_account_deletion_finish");
  if (finished.error || finished.data !== true) return false; // still signed in here, so "Finish" can run it again
  // Every session on every device (the ban already refuses any refresh), this browser included.
  await supabase.auth.signOut({ scope: "global" }).catch(() => undefined);
  return true;
}
