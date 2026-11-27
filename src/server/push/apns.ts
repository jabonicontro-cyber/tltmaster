import "server-only";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { createSign } from "node:crypto";
import { pushText, safePushPath } from "@/lib/push";
import type { ApnsKey } from "./config";
import type { PushJob, SendOutcome } from "./fcm";

// iPhone notifications directly through Apple (APNs HTTP/2, token-based .p8 key; owner decision 2026-11-27). The
// provider token is an ES256 JWT minted on the server and reused for 50 minutes (Apple accepts up to 60 and refuses
// refreshing more often than every 20). Nothing about the key, the provider token or a device token is ever logged.

export const APNS_HOST = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" } as const;
const REUSE_MS = 50 * 60_000;

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** The provider token: header {alg ES256, kid}, claims {iss team, iat}, signed as JOSE expects (r||s, not DER). */
export function apnsProviderToken(key: ApnsKey, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: key.keyId }));
  const claims = b64url(JSON.stringify({ iss: key.teamId, iat: nowSeconds }));
  const signer = createSign("SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign({ key: key.keyP8, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

let cached: { key: string; token: string; until: number } | null = null;

export function resetApnsToken() {
  cached = null;
}

export function apnsToken(key: ApnsKey, now = Date.now()): string {
  const id = `${key.teamId}/${key.keyId}`;
  if (cached && cached.key === id && cached.until > now) return cached.token;
  const token = apnsProviderToken(key, Math.floor(now / 1000));
  cached = { key: id, token, until: now + REUSE_MS };
  return token;
}

export interface ApnsRequest {
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}
export type ApnsTransport = (req: ApnsRequest) => Promise<{ status: number; body: string }>;

/** One request to Apple: the fixed words for the kind and the path to open; nothing else. */
export function apnsRequest(key: ApnsKey, job: PushJob, providerToken: string, now = Date.now()): ApnsRequest {
  const { title, body } = pushText(job.kind, job.timeLabel, job.count);
  const critical = job.kind === "critical";
  const headers: Record<string, string> = {
    authorization: `bearer ${providerToken}`,
    "apns-topic": key.topic,
    "apns-push-type": "alert",
    "apns-priority": critical ? "10" : "5",
    // Not news after six hours (the same limit as the outbox).
    "apns-expiration": String(Math.floor(now / 1000) + 6 * 3600),
  };
  if (job.kind === "catch_up") headers["apns-collapse-id"] = "catch_up";
  return {
    origin: APNS_HOST[key.env],
    path: `/3/device/${job.token}`,
    headers,
    body: JSON.stringify({ aps: { alert: body ? { title, body } : { title }, sound: "default" }, kind: job.kind, path: safePushPath(job.path) ?? "/driver" }),
  };
}

/** What Apple's answer means for this phone. 410 and a bad token turn the phone off; overload and auth issues retry. */
export function classifyApns(status: number, reason: string | undefined): SendOutcome {
  if (status === 200) return { outcome: "sent" };
  const code = (reason || `HTTP_${status}`).replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase().replace(/[^A-Z_]/g, "_").slice(0, 40) || "FAILED";
  if (status === 410 || reason === "Unregistered" || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return { outcome: "unregistered", error: code };
  if (status === 429 || status >= 500 || reason === "ExpiredProviderToken" || reason === "InvalidProviderToken" || reason === "TooManyProviderTokenUpdates") return { outcome: "retry", error: code };
  return { outcome: "failed", error: code };
}

export async function sendApns(key: ApnsKey, job: PushJob, transport: ApnsTransport, now = Date.now()): Promise<SendOutcome> {
  if (!/^[0-9a-fA-F]{64,200}$/.test(job.token)) return { outcome: "unregistered", error: "BAD_DEVICE_TOKEN" };
  let token: string;
  try {
    token = apnsToken(key, now);
  } catch {
    return { outcome: "retry", error: "AUTH" };
  }
  let res: { status: number; body: string };
  try {
    res = await transport(apnsRequest(key, job, token, now));
  } catch {
    return { outcome: "retry", error: "NETWORK" };
  }
  let reason: string | undefined;
  try {
    reason = res.body ? (JSON.parse(res.body) as { reason?: string }).reason : undefined;
  } catch {
    reason = undefined;
  }
  if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") resetApnsToken();
  return classifyApns(res.status, typeof reason === "string" ? reason : undefined);
}

/** An HTTP/2 connection to Apple for one drain (Apple requires HTTP/2); close() when done. */
export function http2Transport(): { send: ApnsTransport; close: () => void } {
  const sessions = new Map<string, ClientHttp2Session>();
  const session = (origin: string) => {
    let s = sessions.get(origin);
    if (!s || s.closed || s.destroyed) {
      s = connect(origin);
      s.on("error", () => sessions.delete(origin));
      sessions.set(origin, s);
    }
    return s;
  };
  const send: ApnsTransport = (req) => new Promise((resolve, reject) => {
    const stream = session(req.origin).request({
      [constants.HTTP2_HEADER_METHOD]: "POST",
      [constants.HTTP2_HEADER_PATH]: req.path,
      "content-type": "application/json",
      ...req.headers,
    });
    let status = 0;
    let body = "";
    stream.setEncoding("utf8");
    stream.setTimeout(10_000, () => { stream.close(constants.NGHTTP2_CANCEL); reject(new Error("timeout")); });
    stream.on("response", (h) => { status = Number(h[constants.HTTP2_HEADER_STATUS] ?? 0); });
    stream.on("data", (chunk: string) => { if (body.length < 4_000) body += chunk; });
    stream.on("end", () => resolve({ status, body }));
    stream.on("error", reject);
    stream.end(req.body);
  });
  return { send, close: () => { for (const s of sessions.values()) s.close(); sessions.clear(); } };
}
