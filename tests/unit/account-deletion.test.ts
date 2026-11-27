import { describe, expect, it } from "vitest";
import { confirmWordOk, deletedAccountEmail, deletionSummary, isDeletedAccountEmail, nameList, refusalText } from "@/lib/account-deletion";
import { displayLogin } from "@/lib/usernames";

// "Delete my account" (APP1, migration 20261120024900): the wording helpers and the placeholder address.
describe("delete my account wording", () => {
  it("uses the same non-routable placeholder as the database and never shows it as an email", () => {
    const id = "6f2c1a3e-0000-4000-8000-000000000123";
    expect(deletedAccountEmail(id)).toBe(`deleted-${id}@deleted.invalid`);
    expect(isDeletedAccountEmail(deletedAccountEmail(id))).toBe(true);
    expect(isDeletedAccountEmail("dana@example.com")).toBe(false);
    expect(displayLogin(deletedAccountEmail(id))).toBe("Deleted account");
    expect(displayLogin("dana@example.com")).toBe("dana@example.com");
  });

  it("accepts DELETE typed in any case with spaces around it, nothing else", () => {
    for (const v of ["DELETE", "delete", " Delete "]) expect(confirmWordOk(v)).toBe(true);
    for (const v of ["", "DELETE ME", "DELET", null, undefined, 1]) expect(confirmWordOk(v)).toBe(false);
  });

  it("names companies plainly", () => {
    expect(nameList([])).toBe("");
    expect(nameList(["A"])).toBe("A");
    expect(nameList(["A", "B"])).toBe("A and B");
    expect(nameList(["A", "B", "C"])).toBe("A, B and C");
  });

  it("explains each refusal with its next step, in plain words", () => {
    const only = refusalText("only_owner", [{ name: "Prairie Haul", role: "owner", only_owner: true }, { name: "Other", role: "driver", only_owner: false }]);
    expect(only.title).toBe("You are the only owner of Prairie Haul");
    expect(only.body).toContain("People → Sign-ins & roles");
    expect(refusalText("platform_team").body).toBe("Ask another Taviron Admin to remove your Taviron access first.");
    expect(refusalText("demo").title).toBe("Not available in a demo");
    // Working inside a demo with a real company too (owner decision 14): switch to the own company first.
    expect(refusalText("demo", [{ name: "Prairie Lantern", role: "owner", only_owner: false, demo: true }]).body).toBe("Demo sign-ins belong to Taviron. Nothing in a demo can be deleted.");
    expect(refusalText("demo", [{ name: "Prairie Lantern", role: "owner", only_owner: false, demo: true }, { name: "Prairie Haul", role: "driver", only_owner: false }]).body)
      .toBe("You are working in a demo right now. Switch to your own company first (tap your picture at the top, then the company), then open Delete my account again.");
    expect(refusalText("support_visit").body).toContain("Only the person can delete their own account");
    for (const code of ["support_visit", "platform_team", "demo", "portal", "only_owner"] as const) {
      const r = refusalText(code);
      expect(`${r.title} ${r.body}`).not.toMatch(/—|42501|auth\.|uuid/);
    }
  });

  it("says what happens, what stays and who is told", () => {
    const s = deletionSummary([{ name: "Prairie Haul", role: "driver", only_owner: false }], "Riley Roadrunner");
    expect(s.kept).toBe("Your work records stay with Prairie Haul because they are business records: tickets, inspections, hours, messages you sent and the history of changes. They stay under your name (Riley Roadrunner). If you drive, your driver record is marked inactive.");
    expect(s.erased).toContain("your earlier phone numbers and email addresses in the history of changes");
    expect(s.told).toBe("The owners of Prairie Haul are told in Taviron that you deleted your account.");
    expect(s.access).toBe("Your access to Prairie Haul ends.");
    // A demo membership (owner decision 14): its access ends; the demo is not named as keeping records or telling owners.
    const withDemo = deletionSummary([{ name: "Prairie Haul", role: "driver", only_owner: false }, { name: "Prairie Lantern (demo)", role: "owner", only_owner: false, demo: true }], "");
    expect(withDemo.access).toBe("Your access to Prairie Haul ends. Your access to the demo Prairie Lantern (demo) ends too; nothing in a demo changes.");
    expect(withDemo.kept).not.toContain("Prairie Lantern");
    expect(withDemo.told).toBe("The owners of Prairie Haul are told in Taviron that you deleted your account.");
    expect(deletionSummary([{ name: "A", role: "owner", only_owner: false, demo: true }, { name: "B", role: "office", only_owner: false, demo: true }], "").access)
      .toBe("Your access to the demos A and B ends too; nothing in a demo changes.");
    const none = deletionSummary([], "");
    expect(none.kept).toBe("");
    expect(none.told).toBe("");
  });
});
