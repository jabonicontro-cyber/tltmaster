import "server-only";
import { createSign } from "node:crypto";
import { pushText, safePushPath, type PushKind } from "@/lib/push";
import type { ServiceAccount } from "./config";

// Firebase Cloud Messaging HTTP v1. An OAuth access token is minted from the service account (a signed JWT, the
// "jwt-bearer" grant) and kept until a minute before it expires. One request per phone. Nothing about the key, the
// token or the phone's token is ever logged; failures are reported as short codes only.

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** The signed assertion Google exchanges for an access token (RS256, valid one hour). */
export function serviceAccountAssertion(account: ServiceAccount, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: account.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600 }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(account.privateKey).toString("base64url")}`;
}

let cached: { key: string; token: string; until: number } | null = null;

/** Forget the cached access token (tests; or after the push service refused it). */
export function resetAccessToken() {
  cached = null;
}

export async function accessToken(account: ServiceAccount, fetchFn: Fetch, now = Date.now()): Promise<string> {
  const key = `${account.projectId}/${account.clientEmail}`;
  if (cached && cached.key === key && cached.until > now) return cached.token;
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: serviceAccountAssertion(account, Math.floor(now / 1000)) }).toString(),
  });
  if (!res.ok) throw new PushAuthError(res.status);
  const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (!body || typeof body.access_token !== "string" || !body.access_token) throw new PushAuthError(0);
  const seconds = typeof body.expires_in === "number" && body.expires_in > 120 ? body.expires_in : 3600;
  cached = { key, token: body.access_token, until: now + (seconds - 60) * 1000 };
  return body.access_token;
}

export class PushAuthError extends Error {
  constructor(readonly status: number) {
    super(`The push service refused the server's credentials (HTTP ${status}).`);
  }
}

export interface PushJob {
  token: string;
  kind: PushKind;
  timeLabel: string;
  count: number;
  path: string;
}

/**
 * The whole message (Android; iPhones go through Apple directly, ./apns.ts): the fixed words for the kind, the path to
 * open, nothing else. "data" carries the kind and the path for the tap.
 */
export function fcmMessage(job: PushJob) {
  const { title, body } = pushText(job.kind, job.timeLabel, job.count);
  const path = safePushPath(job.path) ?? "/driver";
  return {
    message: {
      token: job.token,
      notification: body ? { title, body } : { title },
      data: { kind: job.kind, path },
      android: { priority: job.kind === "critical" ? "HIGH" : "NORMAL", ttl: "21600s", ...(job.kind === "catch_up" ? { notification: { tag: "catch_up" } } : {}) },
    },
  };
}

export type SendOutcome = { outcome: "sent" } | { outcome: "retry" | "failed" | "unregistered"; error: string };

/** What FCM's answer means for this phone: sent, try again later, give up, or the token is dead (turn the phone off). */
export function classify(status: number, errorStatus: string | undefined, fcmCode: string | undefined): SendOutcome {
  if (status >= 200 && status < 300) return { outcome: "sent" };
  const code = (fcmCode || errorStatus || `HTTP_${status}`).toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 40) || "FAILED";
  if (fcmCode === "UNREGISTERED" || status === 404 || errorStatus === "NOT_FOUND") return { outcome: "unregistered", error: "UNREGISTERED" };
  if (errorStatus === "INVALID_ARGUMENT" || fcmCode === "INVALID_ARGUMENT" || status === 400) return { outcome: "unregistered", error: "INVALID_ARGUMENT" };
  if (status === 429 || status >= 500 || fcmCode === "UNAVAILABLE" || fcmCode === "INTERNAL" || fcmCode === "QUOTA_EXCEEDED") return { outcome: "retry", error: code };
  if (status === 401 || status === 403) return { outcome: "retry", error: code };
  return { outcome: "failed", error: code };
}

export async function sendOne(account: ServiceAccount, job: PushJob, fetchFn: Fetch, now = Date.now()): Promise<SendOutcome> {
  let token: string;
  try {
    token = await accessToken(account, fetchFn, now);
  } catch {
    return { outcome: "retry", error: "AUTH" };
  }
  let res: Response;
  try {
    res = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(fcmMessage(job)),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { outcome: "retry", error: "NETWORK" };
  }
  if (res.status === 401) resetAccessToken();
  if (res.ok) return { outcome: "sent" };
  const body = (await res.json().catch(() => null)) as { error?: { status?: string; details?: Array<{ errorCode?: string }> } } | null;
  const fcmCode = body?.error?.details?.find((d) => typeof d?.errorCode === "string")?.errorCode;
  return classify(res.status, body?.error?.status, fcmCode);
}
