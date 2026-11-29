// FUEL3 security review (2026-11-29): the yard fuel photo routes apply the app-side Costs and profit check for invoice
// photos (they show dollars), so a demo role preview without the permission gets nothing even before the database is
// asked. The database checks again (tests/db/yard-fuel.test.ts).
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({ current: null as null | { active: boolean; companyId: string; permissions: string[]; support: null } }));
const rpc = vi.hoisted(() => vi.fn());

vi.mock("@/server/auth", () => ({ getAccess: async () => access.current }));
vi.mock("@/server/supabase/server", () => ({ createClient: async () => ({ rpc }) }));
vi.mock("@/server/supabase/admin", () => ({ adminAvailable: () => true, createAdminClient: () => { throw new Error("not reached"); } }));

const { GET } = await import("@/app/(app)/fleet/yard-fuel/photo/[kind]/[id]/route");
const { POST } = await import("@/app/(app)/fleet/yard-fuel/photo/route");

const ID = "00000000-0000-4000-8000-000000000123";
const as = (permissions: string[]) => { access.current = { active: true, companyId: "c", permissions, support: null }; };

function upload(kind: string) {
  const form = new FormData();
  form.set("kind", kind);
  form.set("id", ID);
  // A tiny JPEG header is enough: the permission check comes before the bytes are read in earnest.
  form.set("file", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])], "p.jpg", { type: "image/jpeg" }));
  return new NextRequest("http://app.test/fleet/yard-fuel/photo", { method: "POST", body: form, headers: { origin: "http://app.test", host: "app.test" } });
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: null, error: { code: "P0002", message: "not found" } });
});

describe("yard fuel photo routes", () => {
  it("an invoice photo is not found without Costs and profit, before the database is asked", async () => {
    as(["fleet.view", "fleet.edit"]);
    const res = await GET(new NextRequest(`http://app.test/fleet/yard-fuel/photo/delivery/${ID}`), { params: Promise.resolve({ kind: "delivery", id: ID }) });
    expect(res.status).toBe(404);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("a meter photo still asks the database (fleet.view may read it)", async () => {
    as(["fleet.view"]);
    const res = await GET(new NextRequest(`http://app.test/fleet/yard-fuel/photo/fill/${ID}`), { params: Promise.resolve({ kind: "fill", id: ID }) });
    expect(res.status).toBe(404);
    expect(rpc).toHaveBeenCalledWith("yard_fuel_fill_photo_path", { p_fill: ID });
  });

  it("adding an invoice photo needs Costs and profit to change (costs.view and costs.manage)", async () => {
    for (const perms of [["fleet.edit"], ["costs.view"], ["costs.manage"]]) {
      as(perms);
      const res = await POST(upload("delivery"));
      expect(res.status, perms.join()).toBe(403);
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("with costs.view and costs.manage the request reaches the database check", async () => {
    as(["costs.view", "costs.manage"]);
    const res = await POST(upload("delivery"));
    expect(res.status).not.toBe(403);
  });
});
