import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { PhotoUploader } from "@/components/people/photo-uploader";
import { ProfileForm } from "@/components/people/profile-form";
import { can, ROLE_LABELS } from "@/lib/permissions";
import { requireAccess } from "@/server/auth";
import { getMyProfile, photoUrl } from "@/server/data/profile";
import { SecuritySection } from "@/components/security/security-section";
import { AccessibilityForm } from "@/components/accessibility/accessibility-form";
import { getMyAccessibility } from "@/server/data/accessibility";
import { PushOffer } from "@/components/companion/native-push";
import { pushAllowed } from "@/lib/push";
import { pushPlatforms } from "@/server/push";
import { myDeletionState } from "@/server/account-deletion";
import { createClient } from "@/server/supabase/server";

export const metadata = { title: "My profile" };

/**
 * Self-service: every signed-in person can change their photo, the name they
 * are shown by and their phone. Employment details, company membership, role
 * and permissions are managed by the company (People → Sign-ins & roles) and only shown.
 */
export default async function ProfilePage() {
  const access = await requireAccess();
  const [profile, accessibility, deletion] = await Promise.all([getMyProfile(), getMyAccessibility(), createClient().then(myDeletionState)]);
  // Delete my account is offered only once its database update is installed (owner 2026-11-28: no dead end).
  const canOfferDeletion = deletion.state !== "unavailable";
  const name = profile?.displayName || access.fullName || access.email;
  // An owner or administrator manages these themselves (owner walkthrough 2026-11-29): show where, not "ask your administrator".
  const admin = can(access, "users.manage");
  return (
    <div className="max-w-3xl">
      <PageHeader title="My profile" description={admin ? "How you appear in Taviron. You manage roles and company access in People." : "How you appear in Taviron. Your role and company access are managed by your company administrator."} />
      {!profile ? (
        <Notice tone="warning" title="Profile editing is not available yet">
          This server&apos;s database has not been updated for profile photos and display names. Your account works as before.
        </Notice>
      ) : (
        <div className="space-y-5">
          <Card>
            <CardHeader title="Photo" />
            <div className="px-5 pb-5 sm:px-6">
              <PhotoUploader name={name} src={photoUrl(profile.userId, profile.photoUpdatedAt)} />
            </div>
          </Card>
          <Card>
            <CardHeader title="Your details" />
            <div className="px-5 pb-5 sm:px-6">
              <ProfileForm displayName={profile.displayName} phone={profile.phone} fullName={profile.fullName} />
            </div>
          </Card>
        </div>
      )}
      <section aria-label="Accessibility">
        <Card className="mt-5">
          <CardHeader title="Accessibility" description="Make Taviron easier to read and use. Only you see these settings." />
          <AccessibilityForm initial={accessibility} />
        </Card>
      </section>
      {/* Lock-screen notifications (APP1): only inside the store app, while they are not allowed yet. */}
      <div className="mt-5 empty:hidden"><PushOffer userId={access.userId} allowed={pushAllowed(access)} platforms={pushPlatforms()} audience={can(access, "driver.portal") ? "driver" : can(access, "maintenance.view") && !can(access, "dispatch.view") ? "mechanic" : "general"} always /></div>
      <SecuritySection />
      <Card className="mt-5">
        <CardHeader
          title="Managed by your company"
          description={admin
            ? <>You are an administrator: change the name on record, sign-ins and roles in <Link href="/employees?view=access" className="font-semibold text-brand-fg underline">People → Sign-ins &amp; roles</Link>{can(access, "settings.manage") ? <>, and the company in <Link href="/settings?tab=company" className="font-semibold text-brand-fg underline">Settings → Company and branding</Link></> : null}.</>
            : "Ask your company administrator to change these."}
        />
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 px-5 pb-5 text-sm sm:grid-cols-2 sm:px-6">
          <div><dt className="text-muted">Full name on record</dt><dd className="font-medium">{access.fullName || "–"}</dd></div>
          <div><dt className="text-muted">Sign-in</dt><dd className="font-medium break-all">{access.email}</dd></div>
          <div><dt className="text-muted">Company</dt><dd className="font-medium">{access.companyName ?? "–"}</dd></div>
          <div><dt className="text-muted">Role</dt><dd className="font-medium">{access.role ? ROLE_LABELS[access.role] : "–"}</dd></div>
        </dl>
        <div className="border-t border-line px-5 py-4 sm:px-6">
          <Link href="/forgot-password" className={buttonClasses("secondary")}>Change password (sends a reset link)</Link>
        </div>
      </Card>
      {/* APP1: Delete my account (Apple 5.1.1(v)). Folded away: it is never the main action of this page. */}
      {canOfferDeletion && (
      <section aria-label="Account">
        <Card className="mt-5">
          <details className="group px-5 py-4 text-sm sm:px-6">
            <summary className="cursor-pointer font-semibold text-ink">Account</summary>
            <div className="mt-3 space-y-3">
              <p className="text-muted">
                Deleting your account closes your sign-in and erases your own details. The work records your company must keep stay with it, under your name.
                The next page explains everything before anything is deleted.
              </p>
              <Link href="/account/delete" className={buttonClasses("danger", "sm")}>Delete My Account</Link>
            </div>
          </details>
        </Card>
      </section>
      )}
    </div>
  );
}
