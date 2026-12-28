// Delivery charge per mile from the base (DLV1): the rule the database applies (20261120027700), mirrored for the
// pages, and the plain-words line. Charge per load = rate per mile x miles per load (round trip doubles the miles).
import { describe, expect, it, vi } from "vitest";
import { deliveryCharge, deliveryLine, formatMiles, hideDeliveryMoney, milesPerLoad, milesSourceText, pickMiles, roundCents, type DeliveryFacts } from "@/lib/billing/delivery";
import { RoutingError, type RoutingProvider } from "@/server/routing/here";
import { cachedRoadMiles, clearRoutingCacheForTests } from "@/server/routing/service";

vi.mock("server-only", () => ({}));

describe("which miles are used", () => {
  it("most specific first: typed for the order, then the town, then road miles", () => {
    expect(pickMiles({ typed: 20, town: 18, road: 14.3 })).toEqual({ miles: 20, source: "typed" });
    expect(pickMiles({ typed: null, town: 18, road: 14.3 })).toEqual({ miles: 18, source: "town" });
    expect(pickMiles({ town: null, road: 14.3 })).toEqual({ miles: 14.3, source: "road" });
  });
  it("no source means miles missing (never zero miles)", () => {
    expect(pickMiles({})).toBeNull();
    expect(pickMiles({ typed: 0, town: null, road: null })).toBeNull();
  });
});

describe("the charge", () => {
  it("per load: miles x rate; one order line for several loads", () => {
    expect(deliveryCharge(18, "one_way", 400, 1)).toEqual({ milesPerLoad: 18, perLoadCents: 7200, miles: 18, cents: 7200 });
    expect(deliveryCharge(18, "one_way", 400, 3)).toEqual({ milesPerLoad: 18, perLoadCents: 7200, miles: 54, cents: 21600 });
  });
  it("round trip doubles the miles", () => {
    expect(milesPerLoad(18, "round_trip")).toBe(36);
    expect(deliveryCharge(18, "round_trip", 400, 2)).toEqual({ milesPerLoad: 36, perLoadCents: 14400, miles: 72, cents: 28800 });
  });
  it("rounds half away from zero like the database", () => {
    expect(roundCents(6160.5)).toBe(6161);
    expect(deliveryCharge(18.5, "one_way", 333, 1).perLoadCents).toBe(6161);
    expect(deliveryCharge(12.3, "one_way", 275, 2)).toEqual({ milesPerLoad: 12.3, perLoadCents: 3383, miles: 24.6, cents: 6765 });
  });
});

describe("plain words", () => {
  const base = { status: "ready" as const, miles_one_way: 18, miles_per_load: 18, trip: "one_way" as const, rate_cents: 400, per_load_cents: 7200, money_visible: true };
  it("says the line the way the office reads it", () => {
    expect(deliveryLine(base)).toBe("Delivery: 18 mi one way × $4.00 = $72.00 per load");
    expect(deliveryLine({ ...base, trip: "round_trip", miles_per_load: 36, per_load_cents: 14400 })).toBe("Delivery: 36 mi round trip (18 each way) × $4.00 = $144.00 per load");
  });
  it("leaves the money out for people who don't see prices", () => {
    expect(deliveryLine({ ...base, money_visible: false, rate_cents: undefined, per_load_cents: undefined })).toBe("Delivery: 18 mi one way per load");
  });
  it("says miles missing, and a missing rate, plainly", () => {
    expect(deliveryLine({ ...base, status: "miles_missing", miles_one_way: null, miles_per_load: null })).toBe("Delivery: Miles missing");
    expect(deliveryLine({ ...base, status: "rate_missing", rate_cents: null, per_load_cents: null })).toBe("Delivery: 18 mi one way per load, rate per mile missing");
  });
  it("names where the miles came from", () => {
    expect(milesSourceText({ miles_source: "town", town: { id: "t", name: "Millbrook", state: "IN", active: true }, road: null, base: { id: "b", name: "Main base", latitude: null, longitude: null } }))
      .toBe("from the town list (Millbrook, from Main base)");
    expect(milesSourceText({ miles_source: "road", town: null, road: { miles: 9, source: "sample", computed_at: "" }, base: null })).toBe("sample road miles (demo)");
    expect(milesSourceText({ miles_source: "typed", town: null, road: null, base: null })).toBe("typed for this order");
    expect(formatMiles("14.30")).toBe("14.3");
    expect(formatMiles("18.0")).toBe("18");
    expect(formatMiles(null)).toBe("–");
  });
});

describe("money for people who may not see it (role previews included)", () => {
  it("removes the rate and the amounts and says money is hidden", () => {
    const f = { status: "ready", money_visible: true, rate_cents: 400, rate_source: "standard", per_load_cents: 7200, charge_cents: 7200, miles_one_way: 18, miles_per_load: 18, trip: "one_way" } as unknown as DeliveryFacts;
    const h = hideDeliveryMoney(f);
    expect(h.money_visible).toBe(false);
    for (const k of ["rate_cents", "rate_source", "per_load_cents", "charge_cents"]) expect(k in h).toBe(false);
    expect(deliveryLine(h)).toBe("Delivery: 18 mi one way per load");
    expect(JSON.stringify(h)).not.toMatch(/400|7200/);
  });
});

describe("automatic road miles go through the routing cache", () => {
  const a = { lat: 41.5, lng: -87.5 };
  const b = { lat: 41.7, lng: -87.2 };
  it("asks once and reuses the answer", async () => {
    clearRoutingCacheForTests();
    const route = vi.fn(async () => ({ miles: 23.4, minutes: 31, notices: [] }));
    const provider = { route } as unknown as RoutingProvider;
    expect(await cachedRoadMiles(a, b, provider)).toBe(23.4);
    expect(await cachedRoadMiles(a, b, provider)).toBe(23.4);
    expect(route).toHaveBeenCalledTimes(1);
  });
  it("remembers a failure, so the page does not ask the provider again", async () => {
    clearRoutingCacheForTests();
    const route = vi.fn(async () => { throw new RoutingError("timeout", "slow"); });
    const provider = { route } as unknown as RoutingProvider;
    expect(await cachedRoadMiles(a, b, provider)).toBeNull();
    expect(await cachedRoadMiles(a, b, provider)).toBeNull();
    expect(route).toHaveBeenCalledTimes(1);
    clearRoutingCacheForTests();
  });
});
