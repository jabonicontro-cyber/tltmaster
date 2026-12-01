import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { prunePhonePositions } from "@/server/location/retention";

// Phone positions after 90 days (PHONE1, GPS1): the daily miles are added first; only then are the phone positions
// before each company's cut-off removed, one company at a time, phone rows only.

function fakeDb(rollup: { data: unknown; error: { code?: string } | null }, deleted: Record<string, { count: number | null; error: unknown }> = {}) {
  const calls: Array<{ source: string; company: string; before: string }> = [];
  const db = {
    rpc: vi.fn(async () => rollup),
    from: vi.fn(() => ({
      delete: () => ({
        eq: (_c: "source", source: string) => ({
          eq: (_d: "company_id", company: string) => ({
            lt: async (_e: "recorded_at", before: string) => {
              calls.push({ source, company, before });
              return deleted[company] ?? { count: 0, error: null };
            },
          }),
        }),
      }),
    })),
  };
  return { db, calls };
}

describe("phone position retention", () => {
  it("removes phone positions before each company's cut-off after the roll-up", async () => {
    const { db, calls } = fakeDb(
      { data: [{ company_id: "c1", cutoff: "2026-09-02T05:00:00Z", days: 3 }, { company_id: "c2", cutoff: "2026-09-02T06:00:00Z", days: 0 }], error: null },
      { c1: { count: 120, error: null }, c2: { count: null, error: { message: "x" } } },
    );
    const r = await prunePhonePositions(db);
    expect(calls).toEqual([
      { source: "phone", company: "c1", before: "2026-09-02T05:00:00Z" },
      { source: "phone", company: "c2", before: "2026-09-02T06:00:00Z" },
    ]);
    expect(r).toEqual({ status: "done", companies: 2, days: 3, removed: 120, failed: 1 });
  });

  it("removes nothing when the roll-up fails or is not installed", async () => {
    const failed = fakeDb({ data: null, error: { code: "XX000" } });
    expect(await prunePhonePositions(failed.db)).toEqual({ status: "error" });
    expect(failed.calls).toEqual([]);
    const missing = fakeDb({ data: null, error: { code: "PGRST202" } });
    expect(await prunePhonePositions(missing.db)).toEqual({ status: "not_installed" });
    expect(missing.db.from).not.toHaveBeenCalled();
  });
});
