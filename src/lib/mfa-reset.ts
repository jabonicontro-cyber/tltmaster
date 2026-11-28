// Two-step reset (MFA2, owner decisions 2026-11-28). Pure helpers shared by the server and the screens: the email
// the person receives, the outcome message, and the checks of what the forms send. The database decides who may be
// reset (private.mfa_reset_refusal, migration 20261120025900); these never widen that.

export type ResetBy = "owner" | "taviron";
export type EmailStatus = "sent" | "test" | "not_sent";

export interface ResetOutcome {
  name: string;
  emailed: EmailStatus;
  emailNote: string;
  signedOut: boolean;
}

const CODE = /^\d{6}$/;

export function isSixDigitCode(code: string): boolean {
  return CODE.test(code.replace(/\s/g, ""));
}

/** The note a Taviron Admin writes about how they checked who the owner is: required, short. */
export function identityNoteError(note: string): string | null {
  const n = note.trim();
  if (n.length < 5) return "Write how you checked who they are, for example \"Called back on the phone number on file\".";
  if (n.length > 300) return "Keep the note under 300 characters.";
  return null;
}

/** What the person receives by email (and nothing else: no code, link to reset or factor detail). */
export function resetEmail(opts: { personName: string; companyName: string; by: ResetBy; actorName: string; loginUrl: string }) {
  const who = opts.by === "taviron" ? "The Taviron team" : `${opts.actorName}, an owner of ${opts.companyName},`;
  const subject = "Your two-step verification was reset";
  const paragraphs = [
    `Hello ${opts.personName || "there"},`,
    `${who} reset two-step verification for your Taviron sign-in, because the phone with your authenticator app was lost or replaced. Your old authenticator codes and recovery codes no longer work, and you were signed out everywhere.`,
    "The next time you sign in with your password, Taviron asks you to set up an authenticator app on your phone again. It takes about two minutes.",
    "If you did not ask for this, tell your company's owner right away.",
  ];
  return { subject, paragraphs, action: { label: "Sign in to Taviron", url: opts.loginUrl } };
}

/** Two-step verification changed outside Taviron (an authenticator added or removed elsewhere). */
export function factorChangeEmail(opts: { personName: string; loginUrl: string }) {
  const subject = "Your two-step verification was changed";
  const paragraphs = [
    `Hello ${opts.personName || "there"},`,
    "An authenticator was added to or removed from your Taviron sign-in, and it was not done from Taviron's own screens.",
    "If this was not you, change your password now and tell your company's owner. They or Taviron can reset your two-step verification after checking it is you.",
  ];
  return { subject, paragraphs, action: { label: "Open My profile", url: opts.loginUrl } };
}

/** The confirmation the person who reset it sees, in plain words. */
export function resetOutcomeMessage(o: ResetOutcome): string {
  const parts = [`Two-step verification was reset for ${o.name}.`];
  parts.push(o.signedOut ? "They were signed out everywhere." : "They stay signed in on devices already open until that sign-in expires (within an hour).");
  parts.push("They set it up again the next time they sign in.");
  if (o.emailed === "sent") parts.push("They were emailed and told in Taviron.");
  else if (o.emailed === "test") parts.push("The email went to the test inbox (test mode); they were told in Taviron.");
  else parts.push(`They were told in Taviron. No email was sent: ${o.emailNote || "email is not available."}`);
  return parts.join(" ");
}

/** Recent security events, in plain words (My profile → Security). */
export const SECURITY_EVENT_LABELS: Record<string, string> = {
  "mfa.enrolled": "Authenticator set up",
  "mfa.verified": "Verified with authenticator",
  "mfa.removed": "Authenticator removed",
  "mfa.challenge_failed": "Wrong code entered",
  "mfa.recovery_generated": "Recovery codes created",
  "mfa.recovery_confirmed": "Recovery codes saved",
  "mfa.recovery_used": "Recovery code used",
  "mfa.recovery_failed": "Wrong recovery code",
  "mfa.company_policy": "Company policy changed",
  "mfa.move_started": "Started moving to a new phone",
  "mfa.move_failed": "Wrong password or code while moving to a new phone",
  "mfa.moved": "Moved to a new phone",
  "mfa.reset": "Two-step verification reset (lost phone)",
  "mfa.changed_outside": "Two-step verification changed outside Taviron",
};
