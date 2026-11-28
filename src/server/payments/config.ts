import "server-only";

// Stripe settings (PAY1, docs/BILLING.md §4). Server-only environment variables set by the owner in Vercel; never
// NEXT_PUBLIC_, never logged, never in an error message. Only names are ever reported.
//
//   STRIPE_SECRET_KEY      sk_test_… or rk_test_… (a restricted key is fine). A live key (sk_live_ / rk_live_) is
//                          REFUSED unless STRIPE_LIVE_APPROVED=yes, which only the owner sets, after approving going live.
//   STRIPE_WEBHOOK_SECRET  whsec_… of the webhook endpoint /api/stripe/webhook.
//   STRIPE_TAX_ENABLED     "yes" turns on Stripe Tax (automatic_tax) for new payments; off by default (decision 4),
//                          on only after the owner's accountant said where Taviron must collect sales tax.
//   STRIPE_API_BASE        tests only: a local mock of the Stripe API (http://127.0.0.1:<port> or localhost), accepted
//                          only with a test key. Anything else is ignored and the real api.stripe.com is used.

export type StripeMode = "test" | "live";

export type StripeConfig =
  | { configured: true; mode: StripeMode; secretKey: string; webhookSecret: string | null; apiBase: string; taxEnabled: boolean; mocked: boolean }
  | { configured: false; reason: "missing" | "invalid" | "live_not_approved"; webhookSecret: null };

export const STRIPE_API = "https://api.stripe.com";

const blank = (v: string | undefined) => (v === undefined || v.trim() === "" ? undefined : v.trim());

/** Parse the settings (exported for unit tests; the app uses stripeConfig()). */
export function parseStripeConfig(source: Record<string, string | undefined>): StripeConfig {
  const key = blank(source.STRIPE_SECRET_KEY);
  if (!key) return { configured: false, reason: "missing", webhookSecret: null };
  const m = /^(sk|rk)_(test|live)_[A-Za-z0-9]{10,250}$/.exec(key);
  if (!m) return { configured: false, reason: "invalid", webhookSecret: null };
  const mode = m[2] as StripeMode;
  if (mode === "live" && blank(source.STRIPE_LIVE_APPROVED) !== "yes") return { configured: false, reason: "live_not_approved", webhookSecret: null };
  const hook = blank(source.STRIPE_WEBHOOK_SECRET);
  const webhookSecret = hook && /^whsec_[A-Za-z0-9+/=_-]{10,250}$/.test(hook) ? hook : null;
  const base = blank(source.STRIPE_API_BASE);
  const local = base && mode === "test" && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(base) ? base : null;
  return { configured: true, mode, secretKey: key, webhookSecret, apiBase: local ?? STRIPE_API, taxEnabled: blank(source.STRIPE_TAX_ENABLED) === "yes", mocked: Boolean(local) };
}

export function stripeConfig(): StripeConfig {
  return parseStripeConfig(process.env);
}

/** What the screens say when billing cannot run (names only, never values). */
export function notConfiguredReason(c: StripeConfig): string | null {
  if (c.configured) return null;
  if (c.reason === "live_not_approved") return "A live Stripe key is set but going live has not been approved (STRIPE_LIVE_APPROVED). Nothing is charged.";
  if (c.reason === "invalid") return "STRIPE_SECRET_KEY is not a valid Stripe secret key. Nothing is charged.";
  return "STRIPE_SECRET_KEY is not set. Nothing is charged.";
}
