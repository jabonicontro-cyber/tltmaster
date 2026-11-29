"use server";

import { assertPermission } from "@/server/auth";
import type { DaySnapshot } from "@/lib/offline/store";
import { loadAssignmentForm, loadDriverHome } from "@/server/data/driver";
import { stopTimesForLoads } from "@/server/data/wait-times";
import { createClient } from "@/server/supabase/server";
import { getWords } from "@/server/industry";
import { getSettings } from "@/server/data/settings";

/**
 * Offline driver app (B133): today's loads for the phone to keep, read through the driver's own session and the same
 * functions as My Day (their own loads only). Called by My Day after it has loaded, never on the critical path.
 */
export async function loadOfflineDay(): Promise<DaySnapshot | null> {
  const access = await assertPermission("driver.portal");
  const home = await loadDriverHome();
  if (!home.ok) return null;
  const h = home.data;
  const todays = h.assignments.filter((a) => a.load.date === h.today);
  const [forms, stops, insp, routeRes, truckDays] = await Promise.all([
    Promise.all(todays.map((a) => (a.can_submit_ticket ? loadAssignmentForm(a.assignment_id) : Promise.resolve(null)))),
    stopTimesForLoads(todays.map((a) => a.load.id)),
    (async () => { const r = await (await createClient()).rpc("inspection_my_trucks"); return r.error ? [] : ((r.data ?? []) as Array<{ id: string; unit: string; pre_trip: boolean; post_trip: boolean; dump?: boolean }>); })(),
    // The order's stops (MK2), so taps at each stop work without signal too; empty before 20261120007800.
    (async () => { const r = await (await createClient()).rpc("driver_load_stops"); return (r.error ? {} : (r.data ?? {})) as Record<string, Array<{ id?: string; seq: number; name: string; reference?: string }>>; })(),
    // Truck-day jobs (UX11): one ticket per trip (SCAN1 load matching); none before 20261120008600.
    (async () => { const r = await (await createClient()).rpc("driver_truck_days"); return new Set((r.error ? [] : ((r.data ?? []) as Array<{ load_id: string }>)).map((t) => t.load_id)); })(),
  ]);
  // The company's name and colour for the offline page; a colour only when it is a valid one (the branding rules).
  const settings = await getSettings().catch(() => null);
  const color = settings && /^#[0-9a-f]{6}$/i.test(settings.brand_color ?? "") ? settings.brand_color : "";
  const units = forms.find((f) => f?.ok)?.ok ? (forms.find((f) => f?.ok) as { ok: true; data: { units: DaySnapshot["units"] } }).data.units : [];
  return {
    userId: access.userId,
    savedAt: new Date().toISOString(),
    today: h.today,
    timezone: h.timezone,
    enterLabel: (await getWords()).enter,
    driverName: h.driver.name,
    brand: { name: (settings?.company_name ?? "").trim().slice(0, 80), color },
    units,
    loads: todays.map((a, i) => {
      const f = forms[i];
      const site = a.site.label || [a.site.line1, a.site.city].filter(Boolean).join(", ");
      return {
        assignmentId: a.assignment_id, loadId: a.load.id, loadNumber: a.load.number, date: a.load.date,
        start: a.load.start_time, end: a.load.end_time, orderNumber: a.order.number, customer: a.order.customer_name,
        project: a.order.project_name, site, instructions: [a.order.job_instructions, a.load.notes, a.assignment_note].filter(Boolean).join("\n"),
        truck: a.truck, trailer: a.trailer, canSubmitTicket: Boolean(a.can_submit_ticket && f?.ok),
        tickets: a.tickets.map((t) => t.number),
        ticketRefs: a.tickets.filter((t) => t.status !== "voided" && t.status !== "superseded").map((t) => ({ id: t.id, number: t.number, paper: t.paper_number || null })),
        lines: f?.ok ? f.data.lines.map((l) => ({ id: l.id, description: l.description, unit_code: l.unit_code })) : [],
        stops: (routeRes[a.load.id]?.length && routeRes[a.load.id].every((r) => r.id)
          ? routeRes[a.load.id].map((r) => ({ stop: `stop:${r.id}` as const, label: `${r.seq}. ${r.name}` }))
          : (["pickup", "site"] as const).map((stop) => ({ stop, label: undefined }))).map(({ stop, label }) => {
          const s = stops.find((x) => x.loadId === a.load.id && x.stop === stop);
          return { stop, label, arrivedAt: s?.arrivedAt ?? null, departedAt: s?.departedAt ?? null };
        }),
        planned: { quantity: a.load.planned_quantity, unit: a.load.unit_code },
        perTrip: truckDays.has(a.load.id),
        refs: (routeRes[a.load.id] ?? []).filter((r) => r.reference?.trim()).map((r) => ({ number: r.reference!.trim(), label: `the reference of stop ${r.seq} (${r.name})` })),
      };
    }),
    inspectionTrucks: insp
      .map((t) => ({ id: t.id, label: `Truck ${t.unit}`, dump: Boolean(t.dump), pending: [...(t.pre_trip ? [] : ["pre_trip" as const]), ...(t.post_trip ? [] : ["post_trip" as const])] }))
      .filter((t) => t.pending.length > 0),
  };
}
