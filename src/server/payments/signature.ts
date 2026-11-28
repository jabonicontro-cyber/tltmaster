import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

// Stripe webhook signatures, per Stripe's documented scheme: the Stripe-Signature header is "t=<unix seconds>,v1=<hex>"
// (more than one v1 during a secret roll; v0 and other schemes are ignored). The signed payload is "<t>.<raw body>",
// signed with HMAC-SHA256 and the endpoint's whsec_ secret. The body must be the exact bytes Stripe sent (the route
// reads request.text() and never re-serializes JSON). A timestamp more than 5 minutes from now is refused, so an old
// captured delivery cannot be replayed; a replay inside the window is a no-op anyway (event ids are stored once).

export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureCheck = { ok: true; timestamp: number } | { ok: false; reason: "missing" | "malformed" | "timestamp" | "mismatch" | "no_secret" };

export function signPayload(payload: string, secret: string, timestamp: number): string {
  return createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
}

export function verifyStripeSignature(payload: string, header: string | null | undefined, secret: string | null | undefined, nowSeconds: number,
  tolerance = SIGNATURE_TOLERANCE_SECONDS): SignatureCheck {
  if (!secret) return { ok: false, reason: "no_secret" };
  if (!header) return { ok: false, reason: "missing" };
  if (header.length > 2000) return { ok: false, reason: "malformed" };
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d{1,12}$/.test(v)) timestamp = Number(v);
    else if (k === "v1" && /^[0-9a-f]{64}$/i.test(v)) signatures.push(v.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - timestamp) > tolerance) return { ok: false, reason: "timestamp" };
  const expected = Buffer.from(signPayload(payload, secret, timestamp), "hex");
  // Constant-time comparison against every v1 (all are the same length as the expected digest).
  let match = false;
  for (const s of signatures) {
    const given = Buffer.from(s, "hex");
    if (given.length === expected.length && timingSafeEqual(given, expected)) match = true;
  }
  return match ? { ok: true, timestamp } : { ok: false, reason: "mismatch" };
}

/** A header for tests and the opt-in check script: "t=…,v1=…". */
export function signatureHeader(payload: string, secret: string, timestamp: number): string {
  return `t=${timestamp},v1=${signPayload(payload, secret, timestamp)}`;
}
