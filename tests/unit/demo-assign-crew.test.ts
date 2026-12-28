import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { crewRefusal, demoAssignFirstCrew } from "@/server/demo/assign";

// Demo samples look for a crew the dispatch rules accept. The search skips combinations refused for a reason that
// depends on one resource alone, so it makes one try per busy truck instead of one per driver and trailer; it must
// still find the same first crew as trying every combination in order.

describe("crewRefusal", () => {
  it("reads conflicts from the database's messages", () => {
    expect(crewRefusal("Truck 104 is already assigned to ORD-1042 load 2 on Fri, Dec 25 from 4:00 PM to 4:45 PM.")).toMatchObject({ truck: true, trailer: false, driver: false });
    expect(crewRefusal("Trailer T-2 is already assigned to ORD-1042 load 2 on Fri, Dec 25 from 4:00 PM to 4:45 PM.")).toMatchObject({ truck: false, trailer: true, driver: false });
    expect(crewRefusal("Sam Kowalski is already assigned to ORD-1042 load 2 on Fri, Dec 25 from 4:00 PM to 4:45 PM.")).toMatchObject({ truck: false, trailer: false, driver: true });
  });
  it("reads eligibility blockers sentence by sentence", () => {
    expect(crewRefusal("Not eligible on Dec 25, 2026: A tractor needs a trailer for this load.")).toEqual({ truck: false, trailer: false, pair: true, driver: false });
    expect(crewRefusal("Not eligible on Dec 25, 2026: This trailer is not recorded as compatible with this truck type.")).toEqual({ truck: false, trailer: false, pair: true, driver: false });
    expect(crewRefusal("Not eligible on Dec 25, 2026: Truck is in the shop: work is in progress or waiting for parts. It cannot be assigned until the work is done.")).toMatchObject({ truck: true, pair: false, driver: false });
    expect(crewRefusal("Not eligible on Dec 25, 2026: A driver reported a breakdown or inspection problem on this truck that is not resolved yet.")).toMatchObject({ truck: true, driver: false });
    expect(crewRefusal("Not eligible: a hired truck is assigned only through an accepted offer (Hired trucks).")).toMatchObject({ truck: true });
    expect(crewRefusal("Not eligible on Dec 25, 2026: Driver has approved time off on this date. A tractor needs a trailer for this load.")).toEqual({ truck: false, trailer: false, pair: true, driver: true });
  });
  it("names nothing for reasons that depend on the whole combination or are unknown", () => {
    // A CDL class depends on the truck and trailer; capacity on both; anything else is unknown.
    expect(crewRefusal("Not eligible on Dec 25, 2026: Driver's CDL class is not high enough for this combination.")).toEqual({ truck: false, trailer: false, pair: false, driver: false });
    expect(crewRefusal("Not eligible: The load is planned at 30 ton, more than the recorded capacity of 22 ton. Split the load or choose larger equipment.")).toEqual({ truck: false, trailer: false, pair: false, driver: false });
    expect(crewRefusal("ORD-1042 is on credit hold. To go ahead, give a reason; it is recorded.")).toEqual({ truck: false, trailer: false, pair: false, driver: false });
  });
});

describe("demoAssignFirstCrew", () => {
  // A fake dispatch: truck A is in the shop, truck B needs a trailer, trailer t1 is busy, driver d1 is busy.
  const rules = (truck: string, trailer: string | null, driver: string): string | null => {
    if (truck === "A") return "Not eligible on Dec 25, 2026: Truck is in the shop: work is in progress or waiting for parts.";
    if (truck === "B" && trailer === null) return "Not eligible on Dec 25, 2026: A tractor needs a trailer for this load.";
    if (trailer === "t1") return "Trailer T-1 is already assigned to ORD-1 load 1 on Fri, Dec 25 from 4:00 PM to 4:45 PM.";
    if (driver === "d1") return "Dee One is already assigned to ORD-1 load 1 on Fri, Dec 25 from 4:00 PM to 4:45 PM.";
    return null;
  };
  const fake = () => {
    const tries: string[] = [];
    const db = {
      rpc: async (_fn: string, a: { p_truck_id: string; p_trailer_id: string | null; p_driver_id: string }) => {
        tries.push(`${a.p_truck_id}/${a.p_trailer_id}/${a.p_driver_id}`);
        const message = rules(a.p_truck_id, a.p_trailer_id, a.p_driver_id);
        return message ? { data: null, error: { message } } : { data: { assignment_id: "x" }, error: null };
      },
    } as unknown as SupabaseClient;
    return { db, tries };
  };
  const pool = { trucks: ["A", "B", "C"], drivers: ["d1", "d2", "d3"], trailers: [null, "t1", "t2"] };

  it("finds the same first crew as trying every combination, with fewer tries", async () => {
    let brute: string | null = null;
    let bruteTries = 0;
    outer: for (const t of pool.trucks) for (const d of pool.drivers) for (const r of pool.trailers) {
      bruteTries++;
      if (!rules(t, r, d)) { brute = `${t}/${r}/${d}`; break outer; }
    }
    const { db, tries } = fake();
    const crew = await demoAssignFirstCrew(db, "load", pool);
    expect(crew && `${crew.truck}/${crew.trailer}/${crew.driver}`).toBe(brute);
    expect(tries.length).toBeLessThan(bruteTries);
  });
  it("tries the preferred crew first and returns null when nobody can take the load", async () => {
    const { db, tries } = fake();
    expect(await demoAssignFirstCrew(db, "load", pool, { prefer: { truck: "C", trailer: null, driver: "d3" } })).toEqual({ truck: "C", trailer: null, driver: "d3" });
    expect(tries).toEqual(["C/null/d3"]);
    const none = fake();
    expect(await demoAssignFirstCrew(none.db, "load", { trucks: ["A"], drivers: ["d1", "d2"], trailers: [null] })).toBeNull();
    expect(none.tries.length).toBe(1);
  });
});
