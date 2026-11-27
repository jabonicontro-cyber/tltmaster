// "Delete my account" (APP1, owner decision 2026-11-27; Apple 5.1.1(v)). Pure wording and rules shared by the page,
// the server action and the tests. The database (public.delete_my_account, migration 20261120024900) decides; these
// only explain. Wording is plain on purpose and will be reviewed by the lawyer (January).

/** The reserved, non-routable domain (RFC 2606) that replaces a deleted account's email. */
export const DELETED_EMAIL_DOMAIN = "deleted.invalid";

/** Same as private.deleted_account_email in the database. */
export function deletedAccountEmail(userId: string): string {
  return `deleted-${userId}@${DELETED_EMAIL_DOMAIN}`;
}

export function isDeletedAccountEmail(email: string | null | undefined): boolean {
  return Boolean(email && email.trim().toLowerCase().endsWith(`@${DELETED_EMAIL_DOMAIN}`));
}

/** The person typed the word: DELETE, ignoring case and spaces around it (the database checks the same). */
export function confirmWordOk(value: unknown): boolean {
  return typeof value === "string" && value.trim().toUpperCase() === "DELETE";
}

/**
 * "preview" is decided by the app server only (a role preview is a cookie there, never database state); the others
 * come from the database (private.account_deletion_refusal).
 */
export type DeletionRefusal = "support_visit" | "platform_team" | "preview" | "demo" | "portal" | "only_owner";

export interface DeletionCompany {
  name: string;
  role: string;
  only_owner: boolean;
  /** A demo company (owner decision 14): only the access ends there; nothing in the demo changes. */
  demo?: boolean;
}

/** Plain list of names: "A", "A and B", "A, B and C". */
export function nameList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Why the person cannot delete their account right now, and what to do instead. */
export function refusalText(code: DeletionRefusal, companies: DeletionCompany[] = []): { title: string; body: string } {
  switch (code) {
    case "support_visit":
      return { title: "Not available during a support visit", body: "Only the person can delete their own account. A Taviron support visit cannot." };
    case "platform_team":
      return { title: "You are on the Taviron team", body: "Ask another Taviron Admin to remove your Taviron access first." };
    case "preview":
      // A role preview (demo companies only) shows the demo as another role; it is not the person's own view.
      return {
        title: "Not available while you view the demo as another role",
        body: "Go back to your own view first (tap your picture at the top, Change view, Myself), then open Delete my account again.",
      };
    case "demo":
      // Working inside a demo while also working for a real company (owner decisions 14 and 15): switch to it first. A
      // sign-in that has only demos can delete itself, so the database never refuses it with this code.
      return { title: "Not available in a demo", body: "You are working in a demo right now. Switch to your own company first (tap your picture at the top, then the company), then open Delete my account again." };
    case "portal":
      return {
        title: "This sign-in is also a customer portal account",
        body: "Ask the company that invited you to the customer portal to remove your portal access first, then delete your account here.",
      };
    case "only_owner": {
      const names = nameList(companies.filter((c) => c.only_owner).map((c) => c.name)) || "your company";
      return {
        title: `You are the only owner of ${names}`,
        body: "A company always needs an owner. Make someone else an owner first: People → Sign-ins & roles, open the person, change their role to Owner. Then come back here to delete your account.",
      };
    }
  }
}

/** What happens, in the order the page shows it. */
export function deletionSummary(companies: DeletionCompany[], fullName: string) {
  const names = nameList(companies.filter((c) => !c.demo).map((c) => c.name));
  const demoList = companies.filter((c) => c.demo).map((c) => c.name);
  const demoWord = demoList.length === 1 ? "demo" : "demos";
  // Nothing in a demo changes but the access (owner decisions 14 and 15): the person's own notifications, settings and
  // history there stay with the demo too.
  const demos = !demoList.length
    ? ""
    : names
      ? `Your access to the ${demoWord} ${nameList(demoList)} ends too. Nothing in a demo changes, including your notifications, settings and history there.`
      : `Your access to the ${demoWord} ${nameList(demoList)} ends. The ${demoWord} ${demoList.length === 1 ? "stays" : "stay"} as ${demoList.length === 1 ? "it is" : "they are"}: ${demoList.length === 1 ? "its" : "their"} sample data, and your notifications, settings and history there.`;
  const access = [names ? `Your access to ${names} ends.` : "", demos];
  return {
    closed: "Your sign-in is closed. It stops working on every phone and computer, and you are signed out everywhere.",
    erased: names
      ? "Your own details are erased: your phone number, the name you chose to be shown by, your photo, your settings, your notifications, your saved ways to sign in (authenticator app, face or fingerprint, sign-in QR codes, this phone's notifications), and your earlier phone numbers and email addresses in the history of changes."
      : "Your own details are erased: your phone number, the name you chose to be shown by, your photo, your accessibility settings and your saved ways to sign in (authenticator app, face or fingerprint, sign-in QR codes, this phone's notifications).",
    access: access.filter(Boolean).join(" "),
    kept: names
      ? `Your work records stay with ${names} because they are business records: tickets, inspections, hours, messages you sent and the history of changes. They stay under your name${fullName ? ` (${fullName})` : ""}. If you drive, your driver record is marked inactive.`
      : "",
    told: names ? `The owners of ${names} are told in Taviron that you deleted your account.` : "",
    final: "This cannot be undone. To use Taviron again later, you would need a new account.",
  };
}
