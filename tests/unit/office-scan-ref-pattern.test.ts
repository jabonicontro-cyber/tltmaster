import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/server/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/server/data/settings", () => ({ businessToday: vi.fn() }));

const { sameRefPattern } = await import("@/server/data/office-scan");

describe("sameRefPattern", () => {
  const re = (key: string) => new RegExp(sameRefPattern(key), "i");
  it("matches the same number with separators and any case", () => {
    expect(re("NF2611033").test("NF-261103-3")).toBe(true);
    expect(re("NF2611033").test("nf 261103.3")).toBe(true);
    expect(re("48217").test("48217")).toBe(true);
  });
  it("does not match look-alikes", () => {
    expect(re("48217").test("482170")).toBe(false);
    expect(re("48217").test("A48217")).toBe(false);
    expect(re("48217").test("4821")).toBe(false);
    expect(re("48217").test("4X8217")).toBe(false);
  });
});
