import "server-only";

// Phone positions are kept 90 days, then only daily mile totals (GPS1, owner 2026-11-28; migration 20261120027500).
// Runs in the nightly housekeeping job with the service role: first the database adds each driver's daily miles for
// the days about to go (public.driver_positions_rollup, which also returns each company's cut-off), then the phone
// positions before that cut-off are removed. If the roll-up fails nothing is removed; the next run tries again.

type Rollup = { company_id: string; cutoff: string; days: number };
type Db = {
  rpc: (fn: "driver_positions_rollup") => PromiseLike<{ data: unknown; error: { code?: string } | null }>;
  from: (table: "vehicle_positions") => {
    delete: (opts: { count: "exact" }) => {
      eq: (c: "source", v: "phone") => { eq: (c: "company_id", v: string) => { lt: (c: "recorded_at", v: string) => PromiseLike<{ count: number | null; error: unknown }> } };
    };
  };
};

export type RetentionResult = { status: "done"; companies: number; days: number; removed: number; failed: number } | { status: "not_installed" } | { status: "error" };

export async function prunePhonePositions(admin: Db): Promise<RetentionResult> {
  const run = await admin.rpc("driver_positions_rollup");
  if (run.error) return run.error.code === "PGRST202" || run.error.code === "42883" ? { status: "not_installed" } : { status: "error" };
  const rows = (Array.isArray(run.data) ? run.data : []) as Rollup[];
  let removed = 0;
  let failed = 0;
  for (const r of rows) {
    const del = await admin.from("vehicle_positions").delete({ count: "exact" }).eq("source", "phone").eq("company_id", r.company_id).lt("recorded_at", r.cutoff);
    if (del.error) failed += 1;
    else removed += del.count ?? 0;
  }
  return { status: "done", companies: rows.length, days: rows.reduce((n, r) => n + (r.days ?? 0), 0), removed, failed };
}
