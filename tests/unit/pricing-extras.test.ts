import { describe, expect, it } from "vitest";
import { EXTRA_BASE_CENTS, EXTRA_TRUCK_CENTS, TIERS, priceFor } from "@/lib/site/pricing";

describe("priceFor (extra trucks and bases, owner 2026-11-30)", () => {
  it("a tier's own size costs the tier", () => {
    expect(priceFor(10, 1)).toMatchObject({ tier: { key: "starter" }, extraTrucks: 0, extraBases: 0, monthlyCents: 24_900 });
  });
  it("just over a limit adds trucks instead of doubling", () => {
    expect(priceFor(12, 1)).toMatchObject({ tier: { key: "starter" }, extraTrucks: 2, monthlyCents: 24_900 + 2 * EXTRA_TRUCK_CENTS });
  });
  it("never more than the next tier", () => {
    for (let trucks = 1; trucks <= 100; trucks++) {
      for (let bases = 1; bases <= 5; bases++) {
        const fit = priceFor(trucks, bases)!;
        const covering = TIERS.find((t) => trucks <= t.trucks && bases <= t.bases)!;
        expect(fit.monthlyCents).toBeLessThanOrEqual(covering.monthlyCents);
      }
    }
  });
  it("switches to the next tier once extras cost as much", () => {
    // Starter + 13 trucks = 249 + 260 = 509 > Essential 499.
    expect(priceFor(23, 1)?.tier.key).toBe("essential");
  });
  it("an extra base instead of a bigger tier", () => {
    // 15 trucks and 2 bases: Starter + 5 trucks + 1 base = $448, instead of Growth at $749.
    expect(priceFor(15, 2)).toMatchObject({ tier: { key: "starter" }, extraTrucks: 5, extraBases: 1, monthlyCents: 24_900 + 5 * EXTRA_TRUCK_CENTS + EXTRA_BASE_CENTS });
  });
  it("above the largest tier is Custom", () => {
    expect(priceFor(101, 1)).toBeNull();
    expect(priceFor(10, 6)).toBeNull();
  });
});
