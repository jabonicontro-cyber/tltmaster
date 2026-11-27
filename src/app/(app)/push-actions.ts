"use server";

import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { getAccess } from "@/server/auth";
import { dbErrorMessage, guard } from "@/server/errors";
import { createClient } from "@/server/supabase/server";

// The native app registers this phone for lock-screen notifications (APP1). The database checks everything again
// (push_register_device: the signed-in person only, token format, never a Taviron support visit).

const tokenSchema = z.string().trim().min(32).max(1024).regex(/^[A-Za-z0-9_:.-]+$/);
const platformSchema = z.enum(["ios", "android"]);

export async function registerPushDevice(token: string, platform: string): Promise<ActionResult> {
  return guard(async () => {
    const access = await getAccess();
    if (!access?.active || !access.companyId) return fail("Sign in first.");
    if (access.support) return fail("Taviron support cannot turn on notifications for a company.");
    const t = tokenSchema.safeParse(token);
    const p = platformSchema.safeParse(platform);
    if (!t.success || !p.success) return fail("This phone did not give a valid notification token. Try again later.");
    const { error } = await (await createClient()).rpc("push_register_device", { p_token: t.data, p_platform: p.data });
    if (error) {
      if (error.code === "PGRST202") return fail("Notifications are not available yet.");
      return fail(dbErrorMessage(error));
    }
    return ok(undefined, "Notifications are on for this phone.");
  });
}

export async function unregisterPushDevice(token: string): Promise<ActionResult> {
  return guard(async () => {
    const t = tokenSchema.safeParse(token);
    if (!t.success) return ok(undefined);
    const { error } = await (await createClient()).rpc("push_unregister_device", { p_token: t.data });
    if (error && error.code !== "PGRST202") return fail(dbErrorMessage(error));
    return ok(undefined);
  });
}
