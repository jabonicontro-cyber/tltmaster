import "server-only";
import type { StripeConfig } from "@/server/payments/config";

// A small typed client for Stripe's REST API (fetch; no SDK dependency). Only src/server/payments/ calls it.
// Every request pins the API version, carries an idempotency key for anything that creates or changes something, and
// times out. Errors carry Stripe's type, code and HTTP status, never the key or the request body.

/** The Stripe API version Taviron's requests use (objects read back come in this shape; webhooks are parsed for both). */
export const STRIPE_API_VERSION = "2024-06-20";

export type StripeParams = { [key: string]: StripeValue };
type StripeValue = string | number | boolean | null | undefined | StripeValue[] | { [key: string]: StripeValue };

export type StripeResult<T> = { ok: true; data: T } | { ok: false; error: StripeError };

export interface StripeError {
  status: number;
  type: string;
  code: string;
  /** Stripe's message (it never contains the key); for logs and the console, not for customers. */
  message: string;
}

/** Stripe's form encoding: nested objects as a[b]=, arrays as a[0]=. Undefined and null are left out. */
export function encodeForm(params: StripeParams, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) out.push(...encodeForm(item as StripeParams, `${key}[${i}]`));
        else if (item !== undefined && item !== null) out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === "object") {
      out.push(...encodeForm(v as StripeParams, key));
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return out;
}

export interface StripeClient {
  request<T>(method: "GET" | "POST" | "DELETE", path: string, params?: StripeParams, opts?: { idempotencyKey?: string }): Promise<StripeResult<T>>;
}

export function stripeClient(config: Extract<StripeConfig, { configured: true }>, fetchImpl: typeof fetch = fetch): StripeClient {
  return {
    async request<T>(method: "GET" | "POST" | "DELETE", path: string, params: StripeParams = {}, opts: { idempotencyKey?: string } = {}) {
      if (!/^\/v1\/[A-Za-z0-9_/.-]+$/.test(path)) return { ok: false, error: { status: 0, type: "invalid_request", code: "bad_path", message: "Invalid Stripe path." } };
      const body = encodeForm(params).join("&");
      const url = method === "GET" && body ? `${config.apiBase}${path}?${body}` : `${config.apiBase}${path}`;
      const headers: Record<string, string> = {
        authorization: `Bearer ${config.secretKey}`,
        "stripe-version": STRIPE_API_VERSION,
        "user-agent": "Taviron-billing/1",
      };
      if (method !== "GET") headers["content-type"] = "application/x-www-form-urlencoded";
      if (opts.idempotencyKey && method === "POST") headers["idempotency-key"] = opts.idempotencyKey.slice(0, 255);
      let res: Response;
      try {
        res = await fetchImpl(url, { method, headers, body: method === "GET" ? undefined : body, signal: AbortSignal.timeout(15_000), cache: "no-store" });
      } catch {
        return { ok: false, error: { status: 0, type: "api_connection_error", code: "network", message: "Stripe could not be reached." } };
      }
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      if (!res.ok) {
        const e = (json as { error?: { type?: string; code?: string; message?: string } } | null)?.error ?? {};
        return { ok: false, error: { status: res.status, type: String(e.type ?? "api_error"), code: String(e.code ?? ""), message: String(e.message ?? "Stripe refused the request.").slice(0, 300) } };
      }
      return { ok: true, data: json as T };
    },
  };
}
