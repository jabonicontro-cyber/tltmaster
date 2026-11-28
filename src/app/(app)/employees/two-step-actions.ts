"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, type ActionResult } from "@/lib/action-result";
import type { ResetOutcome } from "@/lib/mfa-reset";
import { assertPermission } from "@/server/auth";
import { guard } from "@/server/errors";
import { resetMemberAfterReauth } from "@/server/mfa-reset";
import { myAuthEmail, reauthRefusal } from "@/server/reauth";
import { asSupportRequest } from "@/server/support/request";

// "Reset two-step verification" for a person who lost their phone and their recovery codes (MFA2, owner 2026-11-28).
// Owners only, never in a role preview; during a Taviron support visit it becomes a request an owner approves
// (signin.mfa_reset). The owner enters their own password and authenticator code again. The database checks the
// owner rule, the same company, every refusal and the fresh password and code (20261120025900).

const uuid = z.uuid();

export async function resetEmployeeTwoStep(formData: FormData): Promise<ActionResult<ResetOutcome>> {
  return guard(async () => {
    const access = await assertPermission("users.manage");
    if (access.preview) return fail("Not available in a role preview. Previews only show what a role sees.");
    if (access.role !== "owner") return fail("Only an owner can reset two-step verification.");
    const user = uuid.safeParse(formData.get("user"));
    if (!user.success) return fail("Person not found.");
    if (user.data === access.userId) return fail("You cannot reset your own two-step verification here. Use Move to a new phone in My profile, or a recovery code.");
    const req = await asSupportRequest("signin.mfa_reset", [user.data]);
    if (req) return req;
    const denied = await reauthRefusal(await myAuthEmail(), String(formData.get("password") ?? ""), String(formData.get("code") ?? ""));
    if (denied) return denied;
    const r = await resetMemberAfterReauth(access, user.data);
    revalidatePath("/employees", "layout");
    revalidatePath("/settings");
    return r;
  });
}
