import "server-only";
import { feedHosProvider, NO_HOS_PROVIDER, type HosProvider } from "@/lib/hos";
import { DEFAULT_STATUS, parseStatus, type DutyStatus, type HoursRecord, type RecordSource, type StatusInfo } from "@/lib/telematics";
import { businessToday } from "@/server/data/settings";
import { createClient } from "@/server/supabase/server";

// GPS and hours of service (B101, migration 20261120004900), read through the person's session (dispatch.view or
// fleet.view, RLS). Before the migration is installed the loaders say so instead of failing the page.

const MISSING = new Set(["42P01", "PGRST205", "42883", "PGRST202"]);

export interface Telematics extends StatusInfo { installed: boolean }

export async function telematicsStatus(): Promise<Telematics> {
  const { data, error } = await (await createClient()).rpc("telematics_status");
  if (error) return { ...DEFAULT_STATUS, installed: !MISSING.has(error.code ?? "") };
  return { ...parseStatus(data), installed: true };
}

export interface PositionRecord {
  truckId: string;
  recordedAt: string;
  latitude: number;
  longitude: number;
  speedMph: number | null;
  source: RecordSource;
  note: string;
  enteredBy: string | null;
}

export type PosRow = { truck_id: string; recorded_at: string; latitude: number; longitude: number; speed_mph: string | null; source: RecordSource; note: string; entered_by: string | null };
type HoursRow = { driver_id: string; as_of: string; duty_status: DutyStatus; drive_minutes_left: number | null; shift_minutes_left: number | null; cycle_minutes_left: number | null; source: RecordSource };

const toHours = (r: HoursRow): HoursRecord => ({
  driverId: r.driver_id, asOf: r.as_of, dutyStatus: r.duty_status, driveLeft: r.drive_minutes_left, shiftLeft: r.shift_minutes_left,
  cycleLeft: r.cycle_minutes_left, source: r.source,
});

const POSITION_COLUMNS = "truck_id, recorded_at, latitude, longitude, speed_mph, source, note, entered_by";
/** Rows read per group before falling back to one small query per truck. */
export const POSITION_PAGE = 2000;

/** The first (newest) row per truck of rows sorted newest first. */
export function firstPerTruck<T extends { truck_id: string }>(rows: readonly T[]): Map<string, T> {
  const out = new Map<string, T>();
  for (const r of rows) if (!out.has(r.truck_id)) out.set(r.truck_id, r);
  return out;
}

/** Per truck, the newer of two rows (phone positions and the others). */
export function newerPerTruck<T extends { truck_id: string; recorded_at: string }>(a: Map<string, T>, b: Map<string, T>): Map<string, T> {
  const out = new Map(a);
  for (const [truck, r] of b) {
    const x = out.get(truck);
    if (!x || new Date(r.recorded_at).getTime() > new Date(x.recorded_at).getTime()) out.set(truck, r);
  }
  return out;
}

type Db = Awaited<ReturnType<typeof createClient>>;

/**
 * The newest position of every truck since `since`, read as the person (RLS: phone positions only with dispatch.view).
 * Phone positions (PHONE1, one every 30 seconds per truck on a load) are read apart from provider and hand-entered ones,
 * so a busy day of phone positions never hides another truck's position. When a group fills a whole page, the trucks
 * not seen in it get one small query each, so every truck's newest row is found.
 */
export async function latestPositionRows(db: Db, since: string, page = POSITION_PAGE): Promise<Map<string, PosRow>> {
  const group = async (phone: boolean): Promise<Map<string, PosRow>> => {
    const base = () => {
      const q = db.from("vehicle_positions").select(POSITION_COLUMNS).gte("recorded_at", since);
      return phone ? q.eq("source", "phone") : q.neq("source", "phone");
    };
    const { data, error } = await base().order("recorded_at", { ascending: false }).limit(page);
    if (error || !data) return new Map();
    const rows = data as unknown as PosRow[];
    const found = firstPerTruck(rows);
    if (rows.length < page) return found;
    const trucks = await db.from("trucks").select("id");
    const missing = ((trucks.data ?? []) as Array<{ id: string }>).map((t) => t.id).filter((id) => !found.has(id));
    const more = await Promise.all(missing.map(async (id) => {
      const r = await base().eq("truck_id", id).order("recorded_at", { ascending: false }).limit(1);
      return ((r.data ?? []) as unknown as PosRow[])[0];
    }));
    for (const r of more) if (r) found.set(r.truck_id, r);
    return found;
  };
  const [others, phone] = await Promise.all([group(false), group(true)]);
  return newerPerTruck(others, phone);
}

/** The latest position per truck and the latest hours per driver, from the last 7 days. */
export async function latestTelematics(): Promise<{ positions: Map<string, PositionRecord>; hours: Map<string, HoursRecord> }> {
  const supabase = await createClient();
  const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const [pos, hrs] = await Promise.all([
    latestPositionRows(supabase, since),
    supabase.from("driver_hours").select("driver_id, as_of, duty_status, drive_minutes_left, shift_minutes_left, cycle_minutes_left, source").gte("as_of", since).order("as_of", { ascending: false }).limit(2000),
  ]);
  const positions = new Map<string, PositionRecord>();
  for (const r of pos.values()) {
    positions.set(r.truck_id, {
      truckId: r.truck_id, recordedAt: r.recorded_at, latitude: Number(r.latitude), longitude: Number(r.longitude),
      speedMph: r.speed_mph === null ? null : Number(r.speed_mph), source: r.source, note: r.note, enteredBy: r.entered_by,
    });
  }
  const hours = new Map<string, HoursRecord>();
  for (const r of (hrs.data ?? []) as HoursRow[]) if (!hours.has(r.driver_id)) hours.set(r.driver_id, toHours(r));
  return { positions, hours };
}

/**
 * The hours-of-service provider for an approval: verifies drivers only when the company uses a provider feed and the
 * feed's hours are current (src/lib/telematics hoursVerified). Any error means "not verified" (the dispatcher confirms).
 */
export async function loadHosProvider(driverIds: string[]): Promise<HosProvider> {
  try {
    const status = await telematicsStatus();
    if (!status.installed || status.source !== "feed" || driverIds.length === 0) return NO_HOS_PROVIDER;
    const supabase = await createClient();
    const since = new Date(Date.now() - (status.staleMinutes + 5) * 60_000).toISOString();
    const { data, error } = await supabase.from("driver_hours")
      .select("driver_id, as_of, duty_status, drive_minutes_left, shift_minutes_left, cycle_minutes_left, source")
      .in("driver_id", driverIds).gte("as_of", since).order("as_of", { ascending: false }).limit(500);
    if (error) return NO_HOS_PROVIDER;
    const { today } = await businessToday();
    return feedHosProvider(((data ?? []) as HoursRow[]).map(toHours), status, today);
  } catch {
    return NO_HOS_PROVIDER;
  }
}
