import "server-only";
import { hideDeliveryMoney, type DeliveryFacts, type Trip } from "@/lib/billing/delivery";
import { canSeeSalesTotals, type Access } from "@/lib/permissions";
import { adminAvailable, createAdminClient } from "@/server/supabase/admin";
import { createClient } from "@/server/supabase/server";
import { cachedRoadMiles, routingStatus } from "@/server/routing/service";

// Delivery charge per mile from the dispatch base (DLV1, migration 20261120027700). Read with the person's own session;
// the database decides the miles, the rate and who sees money (public.order_delivery).
//
// Road miles: when the database says no typed or town miles exist and both the base and the job site have a location
// (road_wanted), the server asks the routing provider once for the truck road miles and records only the number with
// its source and date (public.record_site_road_miles, service role; the provider's answer is never stored). Demo
// companies never call the provider (routingStatus, DEMO_TENANTS §2): their sample road miles come from the demo seed.
// A provider that is not set up or fails leaves "Miles missing" with the next step.

const MISSING = new Set(["42P01", "PGRST202", "PGRST205", "42883"]);

export type OrderDelivery =
  | { state: "ok"; facts: DeliveryFacts }
  | { state: "not_installed" }
  | { state: "failed" };

async function readFacts(orderId: string): Promise<OrderDelivery> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("order_delivery", { p_order: orderId });
  if (error) return MISSING.has(error.code ?? "") ? { state: "not_installed" } : { state: "failed" };
  if (!data) return { state: "failed" };
  return { state: "ok", facts: data as DeliveryFacts };
}

const num = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? null : Number(v));

/** The order's delivery facts, without money unless this person (role previews included) may see sales money. */
export async function getOrderDelivery(orderId: string, access: Access): Promise<OrderDelivery> {
  const result = await loadFacts(orderId, access);
  if (result.state !== "ok" || canSeeSalesTotals(access)) return result;
  return { state: "ok", facts: hideDeliveryMoney(result.facts) };
}

async function loadFacts(orderId: string, access: Access): Promise<OrderDelivery> {
  const first = await readFacts(orderId);
  if (first.state !== "ok" || !first.facts.road_wanted || first.facts.status === "not_set_up" || first.facts.status === "not_applicable") return first;
  const f = first.facts;
  const status = routingStatus(access);
  const [blat, blng, slat, slng] = [num(f.base?.latitude), num(f.base?.longitude), num(f.site?.latitude), num(f.site?.longitude)];
  if (status.state !== "ready" || !adminAvailable() || !f.base || !f.site || blat === null || blng === null || slat === null || slng === null) return first;
  // Through the routing cache: an answer is reused for hours and a failure is remembered for a while, so opening the
  // page again does not ask the provider again.
  const miles = await cachedRoadMiles({ lat: blat, lng: blng }, { lat: slat, lng: slng }, status.provider);
  if (miles === null) return first;
  const { data } = await createAdminClient().rpc("record_site_road_miles", {
    p_site: f.site.id, p_base: f.base.id, p_miles: miles,
    p_site_latitude: slat, p_site_longitude: slng, p_base_latitude: blat, p_base_longitude: blng,
  });
  return data === true ? await readFacts(orderId) : first;
}

export interface TownRow {
  id: string;
  name: string;
  state: string;
  latitude: number | null;
  longitude: number | null;
  active: boolean;
  is_sample: boolean;
  miles: Record<string, number>;
  sites: number;
}

export interface DeliverySetup {
  installed: boolean;
  trip: Trip;
  item: { id: string; name: string; active: boolean } | null;
  /** The standard price list's current rate per mile for the delivery item (money access only; null = none or hidden). */
  standardRateCents: number | null;
  standardListId: string | null;
  bases: Array<{ id: string; name: string; code: string; active: boolean }>;
  towns: TownRow[];
  sites: Array<{ id: string; label: string; customer: string; townId: string | null }>;
}

/** Everything the Towns page shows, read with the person's own session (row-level security applies). */
export async function getDeliverySetup(opts: { money: boolean; today: string }): Promise<DeliverySetup> {
  const supabase = await createClient();
  const [settings, towns, miles, siteTowns, bases, item] = await Promise.all([
    supabase.from("delivery_settings").select("trip").maybeSingle(),
    supabase.from("delivery_towns").select("id, name, state, latitude, longitude, active, is_sample").order("name"),
    supabase.from("delivery_town_miles").select("town_id, base_id, miles"),
    supabase.from("site_delivery_towns").select("site_id, town_id"),
    supabase.from("dispatch_bases").select("id, name, code, active, is_default").order("is_default", { ascending: false }).order("code"),
    supabase.from("charge_items").select("id, name, active").eq("code", "DELIVERY_MILE").maybeSingle(),
  ]);
  if (towns.error && MISSING.has(towns.error.code ?? "")) {
    return { installed: false, trip: "one_way", item: null, standardRateCents: null, standardListId: null, bases: [], towns: [], sites: [] };
  }
  const byTown = new Map<string, Record<string, number>>();
  for (const m of (miles.data ?? []) as Array<{ town_id: string; base_id: string; miles: number | string }>) {
    byTown.set(m.town_id, { ...(byTown.get(m.town_id) ?? {}), [m.base_id]: Number(m.miles) });
  }
  const siteTown = new Map<string, string>();
  const siteCount = new Map<string, number>();
  for (const s of (siteTowns.data ?? []) as Array<{ site_id: string; town_id: string }>) {
    siteTown.set(s.site_id, s.town_id);
    siteCount.set(s.town_id, (siteCount.get(s.town_id) ?? 0) + 1);
  }
  const it = (item.data ?? null) as { id: string; name: string; active: boolean } | null;
  let standardRateCents: number | null = null;
  let standardListId: string | null = null;
  const std = await supabase.from("price_lists").select("id").eq("is_standard", true).eq("active", true).maybeSingle();
  standardListId = (std.data as { id: string } | null)?.id ?? null;
  if (it && standardListId && opts.money) {
    const e = await supabase.from("price_list_entries").select("rate_cents, effective_from, effective_to")
      .eq("price_list_id", standardListId).eq("charge_item_id", it.id).eq("unit_code", "mile")
      .lte("effective_from", opts.today).order("effective_from", { ascending: false });
    const current = ((e.data ?? []) as Array<{ rate_cents: number | null; effective_to: string | null }>).find((r) => !r.effective_to || r.effective_to >= opts.today);
    standardRateCents = current?.rate_cents ?? null;
  }
  // Job sites to choose a town for: the company's active saved sites (customers.view or quotes.view reads them).
  const sites = await supabase.from("customer_sites").select("id, label, customers(name)").eq("active", true).order("label").limit(500);
  return {
    installed: true,
    trip: ((settings.data as { trip?: Trip } | null)?.trip ?? "one_way") as Trip,
    item: it,
    standardRateCents,
    standardListId,
    bases: ((bases.data ?? []) as Array<{ id: string; name: string; code: string; active: boolean }>).map(({ id, name, code, active }) => ({ id, name, code, active })),
    towns: ((towns.data ?? []) as Array<Omit<TownRow, "miles" | "sites">>).map((t) => ({
      ...t,
      latitude: t.latitude === null ? null : Number(t.latitude),
      longitude: t.longitude === null ? null : Number(t.longitude),
      miles: byTown.get(t.id) ?? {},
      sites: siteCount.get(t.id) ?? 0,
    })),
    sites: ((sites.data ?? []) as unknown as Array<{ id: string; label: string; customers: { name: string } | null }>).map((s) => ({
      id: s.id, label: s.label, customer: s.customers?.name ?? "", townId: siteTown.get(s.id) ?? null,
    })),
  };
}
