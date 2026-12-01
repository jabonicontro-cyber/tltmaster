import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/server/supabase/server", () => ({ createClient: vi.fn() }));
import { firstPerTruck, latestPositionRows, newerPerTruck, type PosRow } from "@/server/data/telematics";

// The fleet's latest position per truck (B101 + PHONE1): phone positions (every 30 seconds per truck on a load) must
// never push another truck's provider or hand-entered position out of the list, and every truck's newest row is found.

type Row = PosRow & { id: number };

/** A tiny stand-in for the Supabase query builder over in-memory rows (filters, newest first, limit). */
function fakeDb(rows: Row[], trucks: string[]) {
  const queries: string[] = [];
  const builder = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    let limit = Infinity;
    const label: string[] = [table];
    const q = {
      select: () => q,
      gte: (_c: string, v: string) => { filters.push((r) => r.recorded_at >= v); return q; },
      eq: (c: keyof Row, v: string) => { label.push(`${String(c)}=${v}`); filters.push((r) => r[c] === v); return q; },
      neq: (c: keyof Row, v: string) => { label.push(`${String(c)}!=${v}`); filters.push((r) => r[c] !== v); return q; },
      order: () => q,
      limit: (n: number) => { limit = n; return q; },
      then: (resolve: (x: { data: unknown; error: null }) => void) => {
        queries.push(label.join(" "));
        if (table === "trucks") return resolve({ data: trucks.map((id) => ({ id })), error: null });
        const data = rows.filter((r) => filters.every((f) => f(r))).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at)).slice(0, limit);
        return resolve({ data, error: null });
      },
    };
    return q;
  };
  return { db: { from: builder } as unknown as Parameters<typeof latestPositionRows>[0], queries };
}

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, 0) + min * 60_000).toISOString();
const row = (id: number, truck: string, min: number, source: PosRow["source"]): Row => ({ id, truck_id: truck, recorded_at: at(min), latitude: 40, longitude: -86, speed_mph: null, source, note: "", entered_by: null });
const SINCE = at(-7 * 24 * 60);

describe("latest truck positions", () => {
  it("keeps the newest row per truck and the newer of two groups", () => {
    const first = firstPerTruck([row(1, "a", 5, "feed"), row(2, "a", 4, "feed"), row(3, "b", 1, "manual")]);
    expect([...first.values()].map((r) => r.id)).toEqual([1, 3]);
    const merged = newerPerTruck(first, new Map([["a", row(9, "a", 6, "phone")], ["c", row(8, "c", 0, "phone")]]));
    expect(merged.get("a")!.id).toBe(9);
    expect(merged.get("b")!.id).toBe(3);
    expect(merged.get("c")!.id).toBe(8);
  });

  it("a day of phone positions does not hide a truck with a hand-entered or provider position", async () => {
    const rows: Row[] = [row(1, "feed-truck", -120, "feed"), row(2, "manual-truck", -300, "manual")];
    for (let i = 0; i < 50; i++) rows.push(row(100 + i, "phone-truck", -i, "phone"));
    const { db } = fakeDb(rows, ["feed-truck", "manual-truck", "phone-truck"]);
    // A page of 10 rows: the old single query (newest 10 of all) would have seen only the phone truck.
    const latest = await latestPositionRows(db, SINCE, 10);
    expect((latest.get("feed-truck")! as Row).id).toBe(1);
    expect((latest.get("manual-truck")! as Row).id).toBe(2);
    expect((latest.get("phone-truck")! as Row).id).toBe(100);
  });

  it("finds every truck's newest phone position even when one busy truck fills the page", async () => {
    const rows: Row[] = [row(1, "quiet-phone", -200, "phone")];
    for (let i = 0; i < 30; i++) rows.push(row(100 + i, "busy-phone", -i, "phone"));
    const { db, queries } = fakeDb(rows, ["quiet-phone", "busy-phone", "no-position"]);
    const latest = await latestPositionRows(db, SINCE, 10);
    expect((latest.get("quiet-phone")! as Row).id).toBe(1);
    expect((latest.get("busy-phone")! as Row).id).toBe(100);
    expect(latest.has("no-position")).toBe(false);
    // One small query each for the trucks not on the full page (not for the busy one).
    expect(queries.filter((q) => q.includes("truck_id=") && q.includes("source=phone"))).toEqual([
      "vehicle_positions source=phone truck_id=quiet-phone", "vehicle_positions source=phone truck_id=no-position",
    ]);
  });

  it("does not look truck by truck when a page is not full", async () => {
    const { db, queries } = fakeDb([row(1, "a", 0, "feed"), row(2, "b", 0, "phone")], ["a", "b"]);
    await latestPositionRows(db, SINCE, 10);
    expect(queries.some((q) => q.startsWith("trucks"))).toBe(false);
  });
});
