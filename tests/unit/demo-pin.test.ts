import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CompanyChangedError, pinToCompany } from "@/server/demo/pin";

// A refresh writes through the person's session; if they switch company (or start a support visit) meanwhile, the
// pinned client must stop before the next request instead of writing into the other company (2026-12-02, Top Line).

function fakeDb() {
  const state = { company: "demo", sent: [] as string[] };
  const builder = (label: string) => {
    const b = {
      select: () => b,
      eq: () => b,
      insert: () => b,
      then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => {
        state.sent.push(label);
        return Promise.resolve({ data: label, error: null }).then(ok, err);
      },
    };
    return b;
  };
  const db = {
    from: (t: string) => builder(`from:${t}`),
    rpc: (fn: string) => (fn === "my_access" ? { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: { company_id: state.company }, error: null }).then(ok) } : builder(`rpc:${fn}`)),
  };
  return { db: db as unknown as SupabaseClient, state };
}

describe("pinToCompany", () => {
  it("sends requests while the current company is still the demo", async () => {
    const { db, state } = fakeDb();
    const pinned = pinToCompany(db, "demo");
    await pinned.from("customers").insert({}).select();
    await pinned.rpc("billing_entity_save", {});
    expect(state.sent).toEqual(["from:customers", "rpc:billing_entity_save"]);
  });

  it("stops before sending anything once the account is in another company", async () => {
    const { db, state } = fakeDb();
    const pinned = pinToCompany(db, "demo");
    await pinned.from("trucks").select();
    state.company = "top-line"; // a support visit started in another tab
    await expect(pinned.rpc("billing_entity_save", {})).rejects.toBeInstanceOf(CompanyChangedError);
    await expect(pinned.from("customers").insert({})).rejects.toBeInstanceOf(CompanyChangedError);
    expect(state.sent).toEqual(["from:trucks"]);
  });
});
