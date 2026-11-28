// Two-step reset (MFA2): the identity note rule, the email text and the outcome message in plain words.
import { describe, expect, it } from "vitest";
import { factorChangeEmail, identityNoteError, isSixDigitCode, resetEmail, resetOutcomeMessage, SECURITY_EVENT_LABELS } from "@/lib/mfa-reset";
import { REAUTH_KINDS } from "@/lib/support-requests";

describe("two-step reset helpers", () => {
  it("requires a short identity note", () => {
    expect(identityNoteError("")).toMatch(/how you checked/);
    expect(identityNoteError("   ok  ")).toMatch(/how you checked/);
    expect(identityNoteError("Called back on file number")).toBeNull();
    expect(identityNoteError("x".repeat(301))).toMatch(/300/);
  });

  it("checks six-digit codes", () => {
    expect(isSixDigitCode("123 456")).toBe(true);
    expect(isSixDigitCode("12345")).toBe(false);
    expect(isSixDigitCode("abcdef")).toBe(false);
  });

  it("the email names who reset it and carries no code or reset link", () => {
    const owner = resetEmail({ personName: "Dana", companyName: "Ridgeway", by: "owner", actorName: "Pat Owner", loginUrl: "https://app.example/login" });
    expect(owner.paragraphs.join(" ")).toContain("Pat Owner, an owner of Ridgeway,");
    expect(owner.action.url).toBe("https://app.example/login");
    const taviron = resetEmail({ personName: "", companyName: "Ridgeway", by: "taviron", actorName: "Taviron", loginUrl: "https://app.example/login" });
    expect(taviron.paragraphs[0]).toBe("Hello there,");
    expect(taviron.paragraphs.join(" ")).toContain("The Taviron team reset");
    for (const p of [...owner.paragraphs, ...taviron.paragraphs]) expect(p).not.toMatch(/—/);
  });

  it("the outcome says what happened, including an email that was not sent", () => {
    expect(resetOutcomeMessage({ name: "Dana", emailed: "sent", emailNote: "", signedOut: true })).toBe(
      "Two-step verification was reset for Dana. They were signed out everywhere. They set it up again the next time they sign in. They were emailed and told in Taviron.",
    );
    const demo = resetOutcomeMessage({ name: "Dana", emailed: "not_sent", emailNote: "Demo companies never send email.", signedOut: false });
    expect(demo).toContain("No email was sent: Demo companies never send email.");
    expect(demo).toContain("within an hour");
  });

  it("the outside-change email says what happened and what to do, without dashes", () => {
    const m = factorChangeEmail({ personName: "Dana", loginUrl: "https://app.example/profile" });
    expect(m.paragraphs.join(" ")).toMatch(/not done from Taviron's own screens/);
    expect(m.paragraphs.join(" ")).toMatch(/change your password now/);
    for (const p of m.paragraphs) expect(p).not.toMatch(/—/);
  });

  it("labels the new security events", () => {
    for (const e of ["mfa.moved", "mfa.move_failed", "mfa.move_started", "mfa.reset", "mfa.changed_outside"]) expect(SECURITY_EVENT_LABELS[e]).toBeTruthy();
  });

  it("approving a reset request needs the password and code again", () => {
    expect([...REAUTH_KINDS]).toEqual(["signin.mfa_reset"]);
  });
});
