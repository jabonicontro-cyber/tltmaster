// Phone view or full website (MOB1): /api/view-mode answers with a relative Location (path only), so the browser stays
// on the host it is on and keeps its session (driver walkthrough 2026-11-29: behind the walkthrough's proxy the switch
// went to another host and signed the driver out). Only addresses on this site are followed.
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/view-mode/route";
import { relativeLocation } from "@/lib/safe-redirect";

const call = (query: string, host = "internal-host:3000") => GET(new NextRequest(`http://${host}/api/view-mode${query}`, { headers: { host } }));

describe("/api/view-mode", () => {
  it("redirects with a path only, never naming a host, and remembers the choice", () => {
    const res = call("?to=full&next=%2Fdispatch%3Fdate%3D2026-11-28");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/dispatch?date=2026-11-28");
    expect(res.headers.get("set-cookie")).toMatch(/full/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the fragment and encodes what a header cannot carry", () => {
    expect(call("?to=phone&next=%2Fdriver%23today-loads").headers.get("location")).toBe("/driver#today-loads");
    expect(call("?to=phone&next=%2Fdriver%3Fq%3Dcaf%C3%A9").headers.get("location")).toBe("/driver?q=caf%C3%A9");
  });

  it("anything that is not an address on this site opens the start page", () => {
    for (const next of ["//evil.example/x", "https://evil.example/", "/\\evil.example", "/..//evil.example", "dispatch"]) {
      expect(call(`?to=phone&next=${encodeURIComponent(next)}`).headers.get("location"), next).toBe("/dashboard");
    }
    expect(call("?to=phone").headers.get("location")).toBe("/dashboard");
  });

  it("relativeLocation never returns another site", () => {
    expect(relativeLocation("/a/../b?x=1#y")).toBe("/b?x=1#y");
    expect(relativeLocation("/..//evil.example")).toBe("/dashboard");
    expect(relativeLocation("http://evil.example/")).toBe("/dashboard");
  });
});
