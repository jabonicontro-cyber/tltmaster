import type { ReactNode } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { DeleteAccountForm, FinishDeletionForm } from "@/components/account/delete-account-form";
import { deletionSummary, refusalText } from "@/lib/account-deletion";
import { deletionConfirm, myDeletionState } from "@/server/account-deletion";
import { getAccess } from "@/server/auth";
import { mfaBlocks } from "@/server/mfa";
import { platformStaffLevel } from "@/server/platform";
import { createClient } from "@/server/supabase/server";

export const metadata = { title: "Delete my account" };

/**
 * Delete my account (APP1; Apple 5.1.1(v)). Reached from My profile → Account, and from the no-access page. Says
 * exactly what happens and what stays before anything is asked; a refusal (only owner, inside a demo while also having
 * a real company, a role preview, Taviron team, support visit, portal sign-in) is shown with its next step instead of
 * the form. The database decides (migration
 * 20261120024900); the person's own account only.
 */
export default async function DeleteAccountPage() {
  const access = await getAccess();
  if (!access) redirect("/login?next=/account/delete");
  if (await mfaBlocks()) redirect("/mfa?next=/account/delete");
  const supabase = await createClient();
  const state = await myDeletionState(supabase);
  const back = access.companyId ? "/profile" : "/no-access";

  if (state.state === "unavailable") {
    return (
      <Frame>
        <p className="text-sm text-muted">Deleting an account is not available on this server yet. Nothing was changed. Ask the Taviron team.</p>
        <BackLink href={back} />
      </Frame>
    );
  }
  if (state.state === "deleted") {
    return (
      <Frame>
        <p className="text-sm text-ink">Your details are erased and your company access has ended. One step is left: closing your sign-in.</p>
        <FinishDeletionForm />
      </Frame>
    );
  }

  // The Taviron team is told before anything else, so this never becomes a path around the team rules.
  // A role preview is known only here (a cookie), so it is checked before the database's answer.
  const refusal = access.support ? "support_visit" : (await platformStaffLevel()) ? "platform_team" : access.preview ? "preview" : state.refusal;
  if (refusal) {
    const r = refusalText(refusal, state.companies);
    return (
      <Frame>
        <div className="rounded-xl border border-line bg-surface p-4" role="status">
          <p className="font-semibold text-ink">{r.title}</p>
          <p className="mt-1 text-sm text-muted">{r.body}</p>
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          {refusal === "only_owner" ? <Link href="/employees?view=access" className={buttonClasses("primary")}>Open Sign-ins &amp; Roles</Link> : null}
          <BackLink href={back} inline />
        </div>
      </Frame>
    );
  }

  const s = deletionSummary(state.companies, access.fullName);
  return (
    <Frame>
      <section aria-labelledby="what-happens" className="space-y-4 text-sm">
        <div>
          <h2 id="what-happens" className="font-semibold text-ink">What happens</h2>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-muted">
            <li>{s.closed}</li>
            <li>{s.erased}</li>
            {s.access ? <li>{s.access}</li> : null}
          </ul>
        </div>
        {s.kept ? (
          <div>
            <h2 className="font-semibold text-ink">What stays</h2>
            <p className="mt-1.5 text-muted">{s.kept}</p>
          </div>
        ) : null}
        {s.told ? (
          <div>
            <h2 className="font-semibold text-ink">Who is told</h2>
            <p className="mt-1.5 text-muted">{s.told}</p>
          </div>
        ) : null}
        <p className="flex gap-2 rounded-xl border border-line bg-surface p-3 font-medium text-ink">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {s.final}
        </p>
      </section>
      <DeleteAccountForm signedInRecently={state.signedInRecently} confirm={deletionConfirm(state)} />
      <BackLink href={back} />
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <>
      <h1 className="mb-4 text-xl font-bold">Delete my account</h1>
      {children}
    </>
  );
}

function BackLink({ href, inline = false }: { href: string; inline?: boolean }) {
  const label = href === "/profile" ? "Keep My Account" : "Back";
  return inline ? (
    <Link href={href} className={buttonClasses("secondary")}>{label}</Link>
  ) : (
    <div className="mt-4 text-center">
      <Link href={href} className="text-sm font-semibold text-brand-fg hover:underline">{label}</Link>
    </div>
  );
}
