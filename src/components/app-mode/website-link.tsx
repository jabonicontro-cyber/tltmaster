import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/cn";
import { env } from "@/server/env";

/** The secondary button's look, but the words may wrap (long labels on a 360 px phone). */
const BUTTON =
  "flex min-h-12 w-full items-center justify-center gap-2 rounded-full border border-line bg-card px-5 py-2.5 text-center text-base font-semibold text-ink shadow-xs " +
  "transition-colors hover:border-ink/15 hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-strong";

/**
 * A page on the full website, opened outside the store app (APP1): a full https address with target=_blank, which the
 * native shell opens in the phone's browser. On the normal website it simply opens a new tab.
 */
export function WebsiteLink({ path, children, variant = "button", className }: { path: string; children: React.ReactNode; variant?: "button" | "text"; className?: string }) {
  const href = `${env().APP_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener"
      className={variant === "button" ? cn(BUTTON, className) : cn("inline-flex min-h-11 items-center gap-1.5 font-semibold text-brand-fg underline-offset-2 hover:underline", className)}
    >
      <ExternalLink className={cn("shrink-0", variant === "button" ? "size-5" : "size-4")} aria-hidden />
      <span>{children}</span>
    </a>
  );
}
