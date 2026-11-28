"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, type ActionResult } from "@/lib/action-result";
import { identityNoteError, type ResetOutcome } from "@/lib/mfa-reset";
import { guard } from "@/server/errors";
import { resetOwnerByPlatform } from "@/server/mfa-reset";
import { requirePlatformAdmin } from "@/server/platform";
import { reauthRefusal } from "@/server/reauth";

// Taviron resets a company owner's two-step verification (MFA2, owner 2026-11-28): Admin level only, after an identity
// check written as a note, with the Admin's password and authenticator code again. The database checks the level, the
// fresh password and code, that the person is an owner of this company and not on the Taviron team, and records it in
// the platform log and the company's history (20261120025900).

const schema = z.object({ company: z.uuid(), user: z.uuid(), note: z.string().max(400).default(""), password: z.string().max(200).default(""), code: z.string().max(20).default("") });

export async function platformResetOwnerTwoStep(formData: FormData): Promise<ActionResult<ResetOutcome>> {
  return guard(async () => {
    const me = await requirePlatformAdmin();
    const p = schema.safeParse(Object.fromEntries(formData));
    if (!p.success) return fail("Reload the page and try again.");
    if (p.data.user === me.userId) return fail("You cannot reset your own two-step verification here.");
    const noteError = identityNoteError(p.data.note);
    if (noteError) return fail(noteError, { note: noteError });
    const denied = await reauthRefusal(me.email, p.data.password, p.data.code);
    if (denied) return denied;
    const r = await resetOwnerByPlatform(p.data.company, p.data.user, p.data.note.trim());
    revalidatePath(`/admin/companies/${p.data.company}`);
    return r;
  });
}
