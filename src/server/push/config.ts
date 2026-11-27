import "server-only";
import { createPrivateKey } from "node:crypto";

// Keys for lock-screen notifications (APP1, owner decision 2026-11-27): iPhones directly through Apple (APNs, a
// token-based .p8 key), Android phones through Firebase Cloud Messaging (a service account). All server-only: never
// NEXT_PUBLIC_, never committed, never logged. Each channel is off ("not_configured") until its keys are set; a value
// that is set but malformed is "invalid" and the reason is never echoed, so no part of a key reaches a log.

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface ApnsKey {
  keyP8: string;
  keyId: string;
  teamId: string;
  topic: string;
  env: "production" | "sandbox";
}

export type ChannelConfig<T> = { status: "ready"; account: T } | { status: "not_configured" } | { status: "invalid" };
export type PushConfig = ChannelConfig<ServiceAccount>;
export type ApnsConfig = ChannelConfig<ApnsKey>;
export interface PushChannels {
  android: PushConfig;
  ios: ApnsConfig;
}

export const PUSH_ENV = "FIREBASE_SERVICE_ACCOUNT_JSON";
export const APNS_ENV_NAMES = ["APNS_KEY_P8", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_TOPIC", "APNS_ENV"] as const;

/**
 * The Firebase service account (Android): the JSON file Google gives, as is or base64 of it. Only project_id,
 * client_email and private_key are read.
 */
export function parseServiceAccount(raw: string | undefined): PushConfig {
  const text = raw?.trim();
  if (!text) return { status: "not_configured" };
  if (text.length > 10_000) return { status: "invalid" };
  let json: unknown;
  try {
    json = JSON.parse(text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8"));
  } catch {
    return { status: "invalid" };
  }
  if (!json || typeof json !== "object") return { status: "invalid" };
  const o = json as Record<string, unknown>;
  const projectId = o.project_id;
  const clientEmail = o.client_email;
  const privateKey = typeof o.private_key === "string" ? o.private_key.replace(/\\n/g, "\n") : null;
  if (o.type !== "service_account") return { status: "invalid" };
  if (typeof projectId !== "string" || !/^[a-z][a-z0-9-]{4,62}$/.test(projectId)) return { status: "invalid" };
  if (typeof clientEmail !== "string" || !/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(clientEmail)) return { status: "invalid" };
  if (!privateKey || !/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n?$/.test(privateKey)) return { status: "invalid" };
  return { status: "ready", account: { projectId, clientEmail, privateKey } };
}

/**
 * Apple's push key (iOS): the .p8 file's contents (PEM, escaped newlines accepted), its Key ID, the team ID, the app's
 * bundle ID as topic (default com.mytaviron.app) and production or sandbox (default production). Not configured until
 * the key, the key ID and the team ID are all set.
 */
export function parseApns(source: Record<string, string | undefined>): ApnsConfig {
  const get = (k: (typeof APNS_ENV_NAMES)[number]) => source[k]?.trim() || undefined;
  const p8 = get("APNS_KEY_P8")?.replace(/\\n/g, "\n");
  const keyId = get("APNS_KEY_ID");
  const teamId = get("APNS_TEAM_ID");
  if (!p8 && !keyId && !teamId) return { status: "not_configured" };
  if (!p8 || !keyId || !teamId) return { status: "invalid" };
  const topic = get("APNS_TOPIC") ?? "com.mytaviron.app";
  const env = get("APNS_ENV") ?? "production";
  if (!/^[A-Z0-9]{10}$/.test(keyId) || !/^[A-Z0-9]{10}$/.test(teamId)) return { status: "invalid" };
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(topic) || topic.length > 155) return { status: "invalid" };
  if (env !== "production" && env !== "sandbox") return { status: "invalid" };
  if (p8.length > 2_000 || !/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n?$/.test(p8)) return { status: "invalid" };
  try {
    if (createPrivateKey(p8).asymmetricKeyType !== "ec") return { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
  return { status: "ready", account: { keyP8: p8, keyId, teamId, topic, env } };
}

export function pushConfig(source: Record<string, string | undefined> = process.env): PushConfig {
  return parseServiceAccount(source[PUSH_ENV]);
}

export function pushChannels(source: Record<string, string | undefined> = process.env): PushChannels {
  return { android: parseServiceAccount(source[PUSH_ENV]), ios: parseApns(source) };
}
