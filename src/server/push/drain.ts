import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isPushKind } from "@/lib/push";
import { pushChannels, type PushChannels } from "./config";
import { sendOne, type Fetch, type SendOutcome } from "./fcm";
import { http2Transport, sendApns, type ApnsTransport } from "./apns";

// Sending what the database queued (20261120024800): claim due deliveries (the service role only) for the channels
// whose keys are set, send each (iPhone: Apple APNs; Android: Firebase FCM), report the outcome. The database decides
// what is due (holds, catch-up, at most once per phone); this only delivers. A channel without keys is "not_configured":
// nothing of it is claimed or sent, and its waiting pushes expire after six hours.

export type ChannelStatus = "ready" | "not_configured" | "invalid";
export interface DrainResult {
  status: "not_configured" | "not_installed" | "done" | "error";
  channels: { ios: ChannelStatus; android: ChannelStatus };
  sent: number;
  retried: number;
  failed: number;
  disabled: number;
}

type Claimed = { delivery_id: string; token: string; platform: string; kind: string; time_label: string; item_count: number; path: string };

export async function drainPush(
  admin: SupabaseClient,
  opts: { channels?: PushChannels; fetch?: Fetch; apns?: ApnsTransport; batches?: number; batchSize?: number } = {},
): Promise<DrainResult> {
  const channels = opts.channels ?? pushChannels();
  const result: DrainResult = { status: "done", channels: { ios: channels.ios.status, android: channels.android.status }, sent: 0, retried: 0, failed: 0, disabled: 0 };
  const platforms = (["ios", "android"] as const).filter((p) => channels[p].status === "ready");
  if (!platforms.length) {
    // Still tidy: stale waiting pushes expire, so turning keys on later never sends yesterday's news.
    await admin.rpc("push_housekeeping");
    return { ...result, status: "not_configured" };
  }
  const fetchFn = opts.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const own = !opts.apns && channels.ios.status === "ready" ? http2Transport() : null;
  const apns = opts.apns ?? own?.send;
  const size = opts.batchSize ?? 100;
  try {
    for (let batch = 0; batch < (opts.batches ?? 5); batch++) {
      const claimed = await admin.rpc("push_claim", { p_limit: size, p_platforms: platforms });
      if (claimed.error) {
        if (claimed.error.code === "PGRST202" || claimed.error.code === "42883") return { ...result, status: "not_installed" };
        console.error("push: claim failed", claimed.error.code);
        return { ...result, status: "error" };
      }
      const rows = (claimed.data ?? []) as Claimed[];
      if (!rows.length) break;
      const outcomes = await Promise.all(rows.map(async (r): Promise<{ id: string } & SendOutcome> => {
        if (!isPushKind(r.kind)) return { id: r.delivery_id, outcome: "failed", error: "UNKNOWN_KIND" };
        const job = { token: r.token, kind: r.kind, timeLabel: r.time_label, count: r.item_count, path: r.path };
        if (r.platform === "ios" && channels.ios.status === "ready" && apns) return { id: r.delivery_id, ...(await sendApns(channels.ios.account, job, apns)) };
        if (r.platform === "android" && channels.android.status === "ready") return { id: r.delivery_id, ...(await sendOne(channels.android.account, job, fetchFn)) };
        return { id: r.delivery_id, outcome: "retry", error: "NOT_CONFIGURED" };
      }));
      const reported = await admin.rpc("push_report", { p_results: outcomes });
      if (reported.error) {
        // The deliveries stay "sending" and are never sent twice (the lease runs out as failed).
        console.error("push: report failed", reported.error.code);
        return { ...result, status: "error" };
      }
      for (const o of outcomes) {
        if (o.outcome === "sent") result.sent++;
        else if (o.outcome === "retry") result.retried++;
        else if (o.outcome === "unregistered") result.disabled++;
        else result.failed++;
      }
      if (rows.length < size) break;
    }
  } finally {
    own?.close();
  }
  return result;
}
