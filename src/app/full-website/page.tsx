import { ExternalLink, MonitorSmartphone } from "lucide-react";
import { BackButton } from "@/components/app-mode/back-button";
import { buttonClasses } from "@/components/ui/button";
import { safeNextPath } from "@/lib/safe-redirect";
import { env } from "@/server/env";

export const metadata = { title: "On the full website" };

/**
 * The Taviron store app (APP1, docs/COMPANION_APP.md §2a) shows drivers' My Day, mechanics' My jobs and everyone else's
 * Today. Any other page it is asked to open lands here (src/proxy.ts rewrites it, the address stays the same): a plain
 * explanation, the page on the full website (opened in the phone's browser by the app shell: a full https link with
 * target=_blank), and Back. No company data is read or shown.
 */
export default async function FullWebsitePage({ searchParams }: { searchParams: Promise<{ path?: string }> }) {
  const { path } = await searchParams;
  // Only an address on this site, never another one; without one, the website's start page.
  const target = safeNextPath(typeof path === "string" && path.length <= 2000 ? path : null, "/dashboard");
  const href = `${env().APP_BASE_URL}${target}`;
  return (
    <main id="main" className="flex min-h-dvh flex-col items-center justify-center bg-surface px-4 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <div className="w-full max-w-md rounded-panel border border-line/70 bg-card p-6 text-center shadow-card">
        <span className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-ink/[0.06] text-ink" aria-hidden>
          <MonitorSmartphone className="size-6" />
        </span>
        <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">This is on the full website</h1>
        <p className="mt-2 text-[15px] text-muted">
          The Taviron app keeps to the day: your loads, your jobs, today at a glance. This page opens in your phone&apos;s
          browser. You may need to sign in there the first time.
        </p>
        <div className="mt-6 flex flex-col gap-3">
          <a href={href} target="_blank" rel="noopener" className={buttonClasses("primary", "lg", "w-full")} data-testid="open-full-website">
            <ExternalLink className="size-5" aria-hidden />
            <span className="pill-text">Open the full website</span>
          </a>
          <BackButton className="w-full" />
        </div>
      </div>
    </main>
  );
}
