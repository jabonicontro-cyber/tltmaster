import { NextResponse } from "next/server";
import { stripeConfig } from "@/server/payments/config";
import { stripeBilling } from "@/server/payments/stripe";
import { handleWebhook } from "@/server/payments/webhook";
import { createAdminClient } from "@/server/supabase/admin";

// Stripe webhook endpoint (PAY1, docs/BILLING.md §4). No session: Stripe authenticates with the signature, checked
// over the exact raw body (request.text(); a Next.js route handler does no body parsing of its own).

export const dynamic = "force-dynamic";

const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

export async function POST(request: Request) {
  const config = stripeConfig();
  if (!config.configured) return json({ error: "Billing is not set up." }, 503);
  // Stripe events are small; anything far larger is not one.
  if (Number(request.headers.get("content-length") ?? 0) > 1_000_000) return json({ error: "Too large." }, 413);
  const raw = await request.text();
  if (raw.length > 1_000_000) return json({ error: "Too large." }, 413);
  let admin;
  try {
    admin = createAdminClient();
  } catch {
    return json({ error: "The service-role key is not configured." }, 503);
  }
  const r = await handleWebhook(admin, stripeBilling(config), raw, request.headers.get("stripe-signature"));
  return json(r.body, r.status);
}
