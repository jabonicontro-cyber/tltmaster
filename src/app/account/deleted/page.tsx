import Link from "next/link";
import { CircleCheck } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { PUBLIC_WEBSITE_URL } from "@/lib/site/urls";

export const metadata = { title: "Your account is deleted" };

/**
 * Shown after "Delete my account" (APP1). Public (src/proxy.ts PUBLIC_PATHS): the person is already signed out
 * everywhere. Static text only; it reads nothing and reveals nothing about any account.
 */
export default function AccountDeletedPage() {
  return (
    <>
      <h1 className="flex items-center gap-2 text-xl font-bold">
        <CircleCheck className="size-5 shrink-0 text-brand-fg" aria-hidden />
        Your account is deleted
      </h1>
      <div className="mt-3 space-y-2 text-sm text-muted">
        <p>Your sign-in is closed and you are signed out on every phone and computer. Your own details are erased.</p>
        <p>The work records a company must keep stay with that company, under your name, because they are business records. If you worked for a company, its owners are told in Taviron.</p>
        <p>To use Taviron again later, you would need a new account.</p>
      </div>
      <div className="mt-5 flex flex-wrap gap-2">
        <a href={PUBLIC_WEBSITE_URL} className={buttonClasses("secondary")}>Go to the Taviron website</a>
        <Link href="/login" className={buttonClasses("secondary")}>Sign-in page</Link>
      </div>
    </>
  );
}
