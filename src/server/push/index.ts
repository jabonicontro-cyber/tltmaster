import "server-only";
import { after } from "next/server";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { pushChannels } from "./config";
import { drainPush } from "./drain";

// Lock-screen notifications (APP1). Pushes are queued by the database when a notice is created; `pushSoon()` sends
// them right after the response of the action that created the notice, and /api/cron/push is the scheduled safety net.
// The callback needs no request data (cookies cannot be read inside after()): it uses the service-role client, for the
// three push functions only.

/** The phone types Taviron can send to now: iPhone once Apple's key is set, Android once Firebase's is. */
export function pushPlatforms(): Array<"ios" | "android"> {
  if (!adminAvailable()) return [];
  const c = pushChannels();
  return (["ios", "android"] as const).filter((p) => c[p].status === "ready");
}

/** Send what is waiting, after this response. Does nothing (and costs nothing) until the owner adds the keys. */
export function pushSoon() {
  if (!pushPlatforms().length) return;
  after(() =>
    drainPush(createAdminClient()).then(
      () => undefined,
      (e) => console.error("push: send failed", e instanceof Error ? e.name : "unknown"),
    ),
  );
}
