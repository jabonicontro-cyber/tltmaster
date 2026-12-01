import { describe, expect, it } from "vitest";
import { aiFailureLines } from "@/lib/ai/failures";

describe("aiFailureLines", () => {
  it("groups by capability and reason, newest first, with a count", () => {
    const lines = aiFailureLines([
      { capability: "ticket_reading", error_kind: "auth", created_at: "2026-11-30T03:00:00Z" },
      { capability: "ticket_reading", error_kind: "auth", created_at: "2026-11-30T03:27:00Z" },
      { capability: "ops_assistant", error_kind: "timeout", created_at: "2026-11-29T10:00:00Z" },
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ capability: "Ticket photo reading", count: 2, last: "2026-11-30T03:27:00Z" });
    expect(lines[0].reason).toMatch(/refused Taviron's access key/);
    expect(lines[1]).toMatchObject({ capability: "Ask Taviron", count: 1 });
  });

  it("says something plain for unknown kinds and capabilities", () => {
    const [l] = aiFailureLines([{ capability: "something_new", error_kind: "weird", created_at: "2026-11-30T00:00:00Z" }]);
    expect(l.capability).toBe("AI");
    expect(l.reason).toBe("The AI request did not work.");
  });

  it("is empty with no failures", () => {
    expect(aiFailureLines([])).toEqual([]);
  });
});
