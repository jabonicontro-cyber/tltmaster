"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FormError, Input } from "@/components/ui/form";
import { PasswordInput } from "@/components/ui/password-input";
import { useFormAction } from "@/components/ui/use-form-action";
import { confirmWordOk } from "@/lib/account-deletion";
import { deleteMyAccount, finishAccountDeletion } from "@/app/account/delete/actions";

/**
 * The confirmation: type DELETE and enter the password (or, for someone who signs in without one, a sign-in in the
 * last 5 minutes). The button stays off until the word is typed; the server and the database check everything again.
 */
export function DeleteAccountForm({ signedInRecently }: { signedInRecently: boolean }) {
  const action = useFormAction(deleteMyAccount);
  const [word, setWord] = useState("");
  return (
    <form onSubmit={action.onSubmit} className="mt-6 space-y-4 border-t border-line pt-5" aria-label="Confirm deleting my account">
      <FormError message={action.formError} />
      <Field label="Type DELETE to confirm" htmlFor="delete-confirm" error={action.fieldError("confirm")} required>
        <Input id="delete-confirm" name="confirm" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={word} onChange={(e) => setWord(e.target.value)} />
      </Field>
      <Field
        label="Your password"
        htmlFor="delete-password"
        error={action.fieldError("password")}
        hint={signedInRecently
          ? "You signed in a moment ago, so you can leave this empty if you sign in without a password."
          : "If you sign in without a password (QR code, face or fingerprint), sign out, sign in again, and come back here within 5 minutes."}
      >
        <PasswordInput id="delete-password" name="password" autoComplete="current-password" />
      </Field>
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
