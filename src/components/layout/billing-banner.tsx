import Link from "next/link";
import { AlertOctagon, CreditCard } from "lucide-react";
import { formatDateTime } from "@/lib/dates";
import type { BillingNotice } from "@/server/payments/notice";

/**
 * Taviron billing (PAY1, decision 2). The owner sees a failed payment and the end of the 14 days of normal use; while
 * the account is read-only everyone sees why nothing can be added or changed, and that drivers keep working. Never
 * dismissible; gone the moment the bill is paid.
 */
export function BillingBanner({ notice, timeZone }: { notice: BillingNotice | null; timeZone?: string }) {
  if (!notice) return null;
  if (notice.readOnly) {
    return (
      <div role="alert" aria-label="Account is read-only" className="urgent-edge mb-5 flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3 text-sm shadow-xs">
        <AlertOctagon className="size-5 shrink-0 text-critical" aria-hidden />
        <p className="min-w-0 flex-1 text-ink">
          <span className="font-semibold text-critical">Read-only: the Taviron bill is overdue.</span>{" "}
          <span className="text-muted">
            {notice.owner ? "You can see and download everything, and drivers can keep working. Pay the bill to add and change things again." : "You can see and download everything, and drivers can keep working. Adding and changing things comes back as soon as the owner pays the bill."}
          </span>
        </p>
        {notice.owner ? <Link href="/settings?tab=plan" className="font-semibold text-brand-fg hover:underline">Pay the bill</Link> : null}
      </div>
    );
  }
  if (notice.owner && (notice.paymentFailed || notice.onboardingFailed)) {
    return (
      <div role="status" aria-label="Taviron payment did not go through" className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card px-4 py-3 text-sm shadow-xs">
        <CreditCard className="size-5 shrink-0 text-amber-700" aria-hidden />
        <p className="min-w-0 flex-1 text-ink">
          <span className="font-semibold">Your last Taviron payment did not go through.</span>{" "}
          <span className="text-muted">
            {notice.paymentFailed && notice.graceEndsAt
              ? `Stripe tries again and emails you. Everything works as usual until ${formatDateTime(notice.graceEndsAt, timeZone)}; after that the account becomes read-only until it is paid.`
              : "Nothing else changed. Try again with another card or bank account."}
          </span>
        </p>
        <Link href="/settings?tab=plan" className="font-semibold text-brand-fg hover:underline">See your plan</Link>
      </div>
    );
  }
  return null;
}
