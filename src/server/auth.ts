import "server-only";
import { displayLogin } from "@/lib/usernames";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/server/supabase/server";
import { can, type Access, type AppRole, type Permission } from "@/lib/permissions";
import { missingPermissionText } from "@/lib/permission-words";
import { PREVIEW_COOKIE, applyPreview, parsePreviewRole } from "@/lib/platform/preview";
import { isPlatformAdmin, platformStaffLevel } from "@/server/platform";
import { myPortals } from "@/server/portal";
import { MfaRequiredError, mfaBlock, mfaBlocks, mfaState } from "@/server/mfa";
import { setupRequired } from "@/server/setup";
import { READ_ONLY_MESSAGE, readOnlyAllows } from "@/lib/payments/rules";
import { getBillingNotice } from "@/server/payments/notice";

/** The signed-in user's access, loaded once per request from the database. */
export const getAccess = cache(async (): Promise<Access | null> => {
  const supabase = await createClient();
  // Both checks run on every request and both must pass; they are only sent together (one round trip instead of two).
  // The database checks the session token itself for my_access, and nothing is returned unless getClaims verified it.
  const [{ data: claims }, { data, error }] = await Promise.all([supabase.auth.getClaims(), supabase.rpc("my_access")]);
  if (!claims?.claims?.sub) return null;
  if (error || !data) return null;

  const row = data as {
    user_id: string;
    email: string;
    full_name: string;
    role: AppRole | null;
    active: boolean;
    permissions: Permission[];
    company_id: string | null;
    company_name: string | null;
    support?: { ends_at: string } | null;
    support_inside?: boolean;
    support_requests?: number;
    /** Not returned by my_access yet: when a later database update adds it, the separate lookup below is skipped. */
    is_demo?: boolean;
  };
  const access: Access = {
    userId: row.user_id,
    companyId: row.company_id,
    companyName: row.company_name,
    email: displayLogin(row.email), // a username for username accounts (display only)
    fullName: row.full_name,
    role: row.role,
    active: row.active,
    permissions: row.permissions ?? [],
    isDemo: false,
    preview: null,
    support: row.support?.ends_at ? { endsAt: row.support.ends_at } : null,
    supportInside: Boolean(row.support_inside),
    supportRequests: Number(row.support_requests ?? 0),
  };
  if (!row.company_id) return access;

  // Demo company? (A missing column — database not yet migrated — means no.)
  if (typeof row.is_demo === "boolean") access.isDemo = row.is_demo;
  else {
    const { data: company } = await supabase.from("companies").select("is_demo").eq("id", row.company_id).maybeSingle();
    access.isDemo = Boolean((company as { is_demo?: boolean } | null)?.is_demo);
  }
  if (!access.isDemo) return access;

  // Role preview: only in a demo company, and only ever narrowing.
  const preview = parsePreviewRole((await cookies()).get(PREVIEW_COOKIE)?.value);
  if (!preview) return access;
  const { data: perms } = await supabase.from("role_permissions").select("role, permission");
  return applyPreview(access, preview, (perms as Array<{ role: string; permission: string }> | null) ?? []);
});

/**
 * For a person's own account only (profile, photo): signed in is enough — a platform team member without a company
 * can edit their own profile too. Nothing here can reach company data; the database limits it to the caller's row.
 */
export async function requireSignedIn(): Promise<Access> {
  const access = await getAccess();
  if (!access) redirect("/login");
  // First sign-in with a temporary password: nothing else until the person chose their own (20261120001200).
  if (!access.companyId && (await setupRequired())) redirect("/welcome");
  return access;
}

/** For pages: redirect to sign-in when signed out, to the no-access page when the account has no role. */
export async function requireAccess(): Promise<Access> {
  // Start the two-step check (cached for this request) while access loads: the same check below, one round trip sooner.
  void mfaState().catch(() => undefined);
  const access = await getAccess();
  if (!access) redirect("/login");
  if (!access.active || !access.role || !access.companyId) {
    // First sign-in with a temporary password: the database gives no company until setup is done (20261120001200).
    if (await setupRequired()) redirect("/welcome");
    // Below the second factor the database withholds the company for enrolled people (20261120001100): verify first.
    if (await mfaBlocks()) redirect("/mfa");
    // A platform team member without a company of their own starts at the launchpad (Support staff: company access).
    if (await isPlatformAdmin()) redirect("/admin");
    if (await platformStaffLevel()) redirect("/staff");
    // An invitation waiting for this sign-in (security review 2026-11-06, M1): answer it first.
    if (!access.companyId) {
      const inv = await (await createClient()).rpc("my_membership_invitations");
      if (!inv.error && (inv.data ?? []).length) redirect("/invitations");
    }
    // A trucking company's customer (portal account, not a membership) goes to their portal (B66).
    if (!access.companyId && (await myPortals()).length) redirect("/portal");
    redirect("/no-access");
  }
  // Two-step verification required by the person's role (platform) or company policy (20261120000900).
  if (await mfaBlocks()) redirect("/mfa");
  return access;
}

/** For pages: render the "not permitted" screen when the permission is missing. */
export async function requirePagePermission(permission: Permission): Promise<Access> {
  const access = await requireAccess();
  if (!can(access, permission)) redirect(`/no-access?missing=${encodeURIComponent(permission)}`);
  return access;
}

/** For pages open to people with any of several permissions; the "not permitted" screen names the first one. */
export async function requireAnyPagePermission(...permissions: [Permission, ...Permission[]]): Promise<Access> {
  const access = await requireAccess();
  if (!permissions.some((p) => can(access, p))) redirect(`/no-access?missing=${encodeURIComponent(permissions[0])}`);
  return access;
}

export class PermissionError extends Error {
  constructor(permission: Permission) {
    // Plain words, never the permission code (first-day finding 2026-11-09).
    super(missingPermissionText(permission, null));
    this.name = "PermissionError";
  }
}

/**
 * The company is read-only because a Taviron bill is overdue (PAY1 decision 2, 20261120025710). A PermissionError, so
 * every action's guard() shows its message instead of "something went wrong". The database refuses the same writes.
 */
export class BillingReadOnlyError extends PermissionError {
  constructor(permission: Permission) {
    super(permission);
    this.message = READ_ONLY_MESSAGE;
    this.name = "BillingReadOnlyError";
  }
}

/**
 * Read-only (overdue Taviron bill): only reading, the drivers' day and the owner's own billing run; everything else is
 * refused before it starts. `readOnlyOk` is for the few actions that must always work (turning a person's access off).
 */
async function assertWritable(access: Access, asserted: Permission[], readOnlyOk?: boolean): Promise<void> {
  if (readOnlyOk) return;
  const notice = await getBillingNotice();
  if (notice?.readOnly && !readOnlyAllows(asserted, access.permissions)) throw new BillingReadOnlyError(asserted[0]);
}

/** For server actions and route handlers: throws PermissionError. */
export async function assertPermission(permission: Permission, opts: { readOnlyOk?: boolean } = {}): Promise<Access> {
  const access = await getAccess();
  if (!access || !access.active || !access.companyId || !can(access, permission)) {
    throw new PermissionError(permission);
  }
  const blocked = await mfaBlock();
  if (blocked) throw new MfaRequiredError(blocked);
  await assertWritable(access, [permission], opts.readOnlyOk);
  return access;
}

/** For server actions open to several roles: throws PermissionError unless the person has at least one permission. */
export async function assertAnyPermission(...permissions: [Permission, ...Permission[]]): Promise<Access> {
  const access = await getAccess();
  if (!access || !access.active || !access.companyId || !permissions.some((p) => can(access, p))) {
    throw new PermissionError(permissions[0]);
  }
  const blocked = await mfaBlock();
  if (blocked) throw new MfaRequiredError(blocked);
  await assertWritable(access, permissions);
  return access;
}
