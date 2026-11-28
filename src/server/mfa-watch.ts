import "server-only";
import { renderEmailHtml } from "@/lib/email/html";
import { factorChangeEmail } from "@/lib/mfa-reset";
import { isUsernameEmail } from "@/lib/usernames";
import { getEmailMode } from "@/server/email/provider";
import { env } from "@/server/env";
import { createClient } from "@/server/supabase/server";

// Two-step factors changed outside Taviron's own flows (security review 2026-11-28, MFA2): someone holding a session
// could set up an authenticator or remove one through Supabase Auth's own API. mfa_policy reports it (cheap, in the
// call every page already makes); only then is this called. The database records the event, leaves an in-app notice
// and takes the current factors as known; here the person is also emailed where app email is set up (never from a
// demo). Never throws: a failure here must not block the page.

export async function reportFactorChange(): Promise<void> {
  try {
    const { data, error } = await (await createClient()).rpc("mfa_factor_change_ack");
    if (error) return;
    const r = data as { changed: boolean; email?: string | null; name?: string; demo?: boolean };
    if (!r.changed || r.demo || !r.email || isUsernameEmail(r.email)) return;
    const mode = getEmailMode();
    if (mode.mode === "preview") return;
    const testing = mode.mode === "test";
    const m = factorChangeEmail({ personName: r.name ?? "", loginUrl: `${env().APP_BASE_URL}/profile` });
    await mode.provider.send(
      {
        to: testing ? [mode.testRecipient] : [r.email], cc: [], replyTo: env().EMAIL_REPLY_TO,
        subject: testing ? `[TEST] ${m.subject}` : m.subject,
        text: `${testing ? `TEST MODE. Intended for: ${r.email}\n\n` : ""}${m.paragraphs.join("\n\n")}\n\n${m.action.url}`,
        html: renderEmailHtml({ preheader: m.subject, heading: m.subject, paragraphs: m.paragraphs, action: m.action, footer: "Taviron sends this to keep your sign-in safe." }),
        attachments: [],
      },
      { idempotencyKey: `mfa-change-${r.email}-${Math.floor(Date.now() / 60_000)}` },
    );
  } catch (e) {
    console.warn("Two-step change report failed", { name: (e as Error)?.name });
  }
}
