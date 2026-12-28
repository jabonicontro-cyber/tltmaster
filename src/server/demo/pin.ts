import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * A demo refresh writes through the person's session, and the database resolves "the current company" per request. If
 * that person switches company or starts a Taviron support visit while a refresh is running (another tab), every later
 * write would land in the new company: on 2026-12-02 a Northfield refresh wrote sample billing businesses into Top Line
 * Trucking this way. The client returned here re-checks, before each request, that the current company is still the
 * demo the refresh started in, and stops the refresh with an error otherwise. Requests are only sent once awaited, so
 * the check always runs first.
 */
export class CompanyChangedError extends Error {
  constructor() {
    super("The refresh stopped because this account switched to another company while it was running. Nothing was added there. Open the demo again and refresh it.");
  }
}

type Db = SupabaseClient;

export async function currentCompanyId(db: Db): Promise<string | null> {
  const { data, error } = await db.rpc("my_access");
  if (error) throw new Error("Could not check the current company.");
  return (data as { company_id?: string | null } | null)?.company_id ?? null;
}

/** Clients this module returned, with the company each is pinned to. */
const pinned = new WeakMap<object, string>();

export function pinToCompany(db: Db, companyId: string): Db {
  // Already pinned to this company (a refresh passes its pinned client on to the samples): it checks before every
  // request already. Wrapping it again only repeats the same check, a second and third round trip per request.
  if (pinned.get(db) === companyId) return db;
  const check = async () => {
    if ((await currentCompanyId(db)) !== companyId) throw new CompanyChangedError();
  };
  const wrapBuilder = <T extends object>(builder: T): T =>
    new Proxy(builder, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "then" && typeof value === "function") {
          return (onOk?: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
            check().then(() => (value as (a?: unknown, b?: unknown) => Promise<unknown>).call(target, onOk, onErr), onErr);
        }
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown).apply(target, args);
          // Builder methods return the same builder or a new one; keep both guarded.
          return out && typeof out === "object" && "then" in (out as object) ? wrapBuilder(out as object) : out;
        };
      },
    });
  const client = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if ((prop === "from" || prop === "rpc" || prop === "schema") && typeof value === "function") {
        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown).apply(target, args);
          return out && typeof out === "object" ? wrapBuilder(out as object) : out;
        };
      }
      return value;
    },
  }) as Db;
  pinned.set(client, companyId);
  return client;
}
