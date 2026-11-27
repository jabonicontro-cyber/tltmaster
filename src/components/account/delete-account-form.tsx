"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FormError, Input } from "@/components/ui/form";
import { PasswordInput } from "@/components/ui/password-input";
import { useFormAction } from "@/components/ui/use-form-action";
import { confirmWordOk } from "@/lib/account-deletion";
import { deleteMyAccount, finishAccountDeletion } from "@/app/account/delete/actions";

/**
 * The confirmation: type DELETE and confirm it is the person on this phone or computer: a code from their
 * authenticator app, their password, or (for someone who signs in without a password) a sign-in in the last 5 minutes.
 * The button stays off until the word is typed; the server and the database check everything again, against this
 * session (never a sign-in somewhere else).
 */
export function DeleteAccountForm({ signedInRecently, confirm }: { signedInRecently: boolean; confirm: "code" | "password" | "signin" }) {
  const action = useFormAction(deleteMyAccount);
  const [word, setWord] = useState("");
  return (
    <form onSubmit={action.onSubmit} className="mt-6 space-y-4 border-t border-line pt-5" aria-label="Confirm deleting my account">
      <FormError message={action.formError} />
      <Field label="Type DELETE to confirm" htmlFor="delete-confirm" error={action.fieldError("confirm")} required>
        <Input id="delete-confirm" name="confirm" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={word} onChange={(e) => setWord(e.target.value)} />
      </Field>
      {confirm === "code" ? (
        <Field label="6-digit code from your authenticator app" htmlFor="delete-code" error={action.fieldError("code")} required={!signedInRecently} hint={signedInRecently ? "You confirmed with your app a moment ago, so you can leave this empty." : undefined}>
          <Input id="delete-code" name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} />
        </Field>
      ) : confirm === "password" ? (
        <Field label="Your password" htmlFor="delete-password" error={action.fieldError("password")} required={!signedInRecently} hint={signedInRecently ? "You signed in with your password a moment ago, so you can leave this empty." : undefined}>
          <PasswordInput id="delete-password" name="password" autoComplete="current-password" />
        </Field>
      ) : (
        <p className="rounded-xl border border-line bg-surface p-3 text-sm text-muted">
          {signedInRecently
            ? "You signed in a moment ago, so nothing else is needed. Delete within 5 minutes of signing in."
            : "To confirm it is you, sign out, sign in again, and come back here within 5 minutes."}
        </p>
      )}
      <Button type="submit" variant="danger" loading={action.pending} disabled={!confirmWordOk(word)} className="w-full">
        Delete My Account
      </Button>
    </form>
  );
}

/** The data part is done but closing the sign-in did not finish: run that step again. */
export function FinishDeletionForm() {
  const action = useFormAction(async () => finishAccountDeletion());
  return (
    <form onSubmit={action.onSubmit} className="mt-4 space-y-3">
      <FormError message={action.formError} />
      <Button type="submit" variant="danger" loading={action.pending} className="w-full">Finish Deleting My Account</Button>
    </form>
  );
}
